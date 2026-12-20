// Servidor de push do Minha Lista.
//
// Recebe os lembretes de compra agendados no app (token FCM + id + titulo +
// data/hora), guarda no Firestore do projeto Firebase e, na hora marcada,
// envia o push via FCM HTTP v1. O aparelho mostra a notificacao com o
// titulo que o usuario colocou e o texto "dd/MM/yyyy as HH:mm, hora de ir
// as compras" (quem formata e o app, a partir dos dados da mensagem).
//
// Sem dependencias: usa so o Node (>= 18, fetch nativo) e a conta de
// servico do Firebase para OAuth2 (JWT RS256), Firestore REST e FCM v1.
//
// Variavel de ambiente obrigatoria:
//   FIREBASE_SERVICE_ACCOUNT = JSON inteiro da conta de servico
//     (firebase/service-account.json do projeto do app; nunca commitar).
// Opcional:
//   PORT (Render define), CHECK_INTERVAL_MS (padrao 20000).

'use strict';

const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 10000);
const CHECK_INTERVAL_MS = Number(process.env.CHECK_INTERVAL_MS || 20000);
const COLLECTION = 'lembretes';

let serviceAccount = null;
try {
  // MODIFICACAO: aceita tambem arquivo secreto do Render (/etc/secrets/service-account.json)
  let raw = process.env.FIREBASE_SERVICE_ACCOUNT || '';
  if (!raw) { try { raw = require('fs').readFileSync(process.env.FIREBASE_SERVICE_ACCOUNT_FILE || '/etc/secrets/service-account.json', 'utf8'); } catch (e) {} }
  serviceAccount = JSON.parse(raw);
} catch (e) {
  serviceAccount = null;
}
if (!serviceAccount || !serviceAccount.private_key || !serviceAccount.project_id) {
  console.error('FIREBASE_SERVICE_ACCOUNT ausente ou invalida; defina a variavel de ambiente com o JSON da conta de servico.');
  process.exit(1);
}
const PROJECT_ID = serviceAccount.project_id;

// ---------------------------------------------------------------- OAuth2
let cachedToken = null;
let cachedTokenExpiresAt = 0;

function base64url(input) {
  return Buffer.from(input).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function accessToken() {
  if (cachedToken && Date.now() < cachedTokenExpiresAt - 60000) return cachedToken;
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(JSON.stringify({
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging '
      + 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = header + '.' + claims;
  const signature = crypto.createSign('RSA-SHA256')
    .update(unsigned)
    .sign(serviceAccount.private_key);
  const jwt = unsigned + '.' + base64url(signature);

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion='
      + encodeURIComponent(jwt),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error('OAuth2 falhou (' + res.status + '): ' + JSON.stringify(data));
  }
  cachedToken = data.access_token;
  cachedTokenExpiresAt = Date.now() + (data.expires_in || 3600) * 1000;
  return cachedToken;
}

// -------------------------------------------------------------- Firestore
// Persistencia no Firestore (REST). Se o Firestore estiver indisponivel
// (ex.: banco ainda nao criado no console), o servidor continua com a
// copia em memoria e registra o erro no log, sem cair.
const memory = new Map(); // docId -> lembrete

function docIdFor(token, id) {
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex').slice(0, 32);
  const safeId = String(id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100);
  return tokenHash + '_' + safeId;
}

function tokenHashOf(token) {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 32);
}

function firestoreUrl(path) {
  return 'https://firestore.googleapis.com/v1/projects/' + PROJECT_ID
    + '/databases/(default)/documents/' + path;
}

async function firestore(method, path, body) {
  const token = await accessToken();
  const res = await fetch(firestoreUrl(path), {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error('Firestore ' + method + ' ' + path + ' -> ' + res.status
      + ': ' + JSON.stringify(data).slice(0, 300));
    err.status = res.status;
    throw err;
  }
  return data;
}

function toFields(reminder) {
  return {
    fields: {
      token: { stringValue: reminder.token },
      tokenHash: { stringValue: reminder.tokenHash },
      reminderId: { stringValue: reminder.id },
      label: { stringValue: reminder.label },
      triggerAtMillis: { integerValue: String(reminder.triggerAtMillis) },
      attempts: { integerValue: String(reminder.attempts || 0) },
      updatedAt: { integerValue: String(Date.now()) },
    },
  };
}

function fromDocument(doc) {
  const f = doc.fields || {};
  return {
    docId: doc.name.split('/').pop(),
    token: f.token && f.token.stringValue,
    tokenHash: f.tokenHash && f.tokenHash.stringValue,
    id: f.reminderId && f.reminderId.stringValue,
    label: (f.label && f.label.stringValue) || '',
    triggerAtMillis: Number(f.triggerAtMillis && f.triggerAtMillis.integerValue),
    attempts: Number((f.attempts && f.attempts.integerValue) || 0),
  };
}

async function saveReminder(reminder) {
  memory.set(reminder.docId, reminder);
  try {
    await firestore('PATCH', COLLECTION + '/' + reminder.docId, toFields(reminder));
  } catch (e) {
    console.error('Firestore: nao salvou', reminder.docId, '-', e.message);
  }
}

async function deleteReminder(docId) {
  memory.delete(docId);
  try {
    await firestore('DELETE', COLLECTION + '/' + docId);
  } catch (e) {
    if (e.status !== 404) {
      console.error('Firestore: nao apagou', docId, '-', e.message);
    }
  }
}

async function loadAllReminders() {
  try {
    const data = await firestore('GET', COLLECTION + '?pageSize=1000');
    const docs = (data.documents || []).map(fromDocument)
      .filter(r => r.token && r.id && r.triggerAtMillis > 0);
    for (const r of docs) memory.set(r.docId, r);
    return docs;
  } catch (e) {
    console.error('Firestore: nao listou lembretes -', e.message);
    return Array.from(memory.values());
  }
}

// ------------------------------------------------------------------- FCM
async function sendPush(reminder) {
  const token = await accessToken();
  const res = await fetch(
    'https://fcm.googleapis.com/v1/projects/' + PROJECT_ID + '/messages:send',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: {
          token: reminder.token,
          // Mensagem de dados: o app (PushService) monta a notificacao no
          // formato do lembrete, mesmo com o app fechado.
          data: {
            id: String(reminder.id),
            label: String(reminder.label || ''),
            triggerAtMillis: String(reminder.triggerAtMillis),
            // MODIFICACAO v4.2.1: 'teste' para o push imediato de teste.
            kind: String(reminder.kind || 'lembrete'),
          },
          android: {
            priority: 'HIGH',
            ttl: '3600s',
          },
        },
      }),
    });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error('FCM -> ' + res.status + ': ' + JSON.stringify(data).slice(0, 300));
    err.status = res.status;
    err.body = data;
    throw err;
  }
  return data;
}

let checking = false;
async function checkDueReminders() {
  if (checking) return;
  checking = true;
  try {
    const now = Date.now();
    const reminders = await loadAllReminders();
    // Une com a memoria (cobre o caso de o Firestore estar fora do ar).
    const byDoc = new Map();
    for (const r of reminders) byDoc.set(r.docId, r);
    for (const r of memory.values()) if (!byDoc.has(r.docId)) byDoc.set(r.docId, r);

    for (const reminder of byDoc.values()) {
      if (reminder.triggerAtMillis > now) continue;
      // Muito atrasado (mais de 1h): descarta sem enviar.
      if (now - reminder.triggerAtMillis > 60 * 60 * 1000) {
        console.log('Descartando lembrete vencido ha mais de 1h:', reminder.docId);
        await deleteReminder(reminder.docId);
        continue;
      }
      try {
        await sendPush(reminder);
        console.log('Push enviado:', reminder.docId, JSON.stringify(reminder.label));
        await deleteReminder(reminder.docId);
      } catch (e) {
        reminder.attempts = (reminder.attempts || 0) + 1;
        console.error('Push falhou (tentativa ' + reminder.attempts + '):',
          reminder.docId, '-', e.message);
        const status = e.body && e.body.error && e.body.error.status;
        // Token invalido/expirado ou tentativas demais: nao adianta repetir.
        if (status === 'UNREGISTERED' || status === 'INVALID_ARGUMENT'
            || reminder.attempts >= 10) {
          await deleteReminder(reminder.docId);
        } else {
          await saveReminder(reminder);
        }
      }
    }
  } catch (e) {
    console.error('Erro na verificacao de lembretes:', e.message);
  } finally {
    checking = false;
  }
}

// ------------------------------------------------------------------ HTTP
function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1024 * 1024) reject(new Error('corpo muito grande'));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function validateReminder(input) {
  if (!input || typeof input.token !== 'string' || !input.token) return 'token obrigatorio';
  if (typeof input.id !== 'string' || !input.id) return 'id obrigatorio';
  if (!Number.isFinite(Number(input.triggerAtMillis))) return 'triggerAtMillis obrigatorio';
  return null;
}

function makeReminder(token, item) {
  return {
    docId: docIdFor(token, item.id),
    token,
    tokenHash: tokenHashOf(token),
    id: String(item.id),
    label: String(item.label || ''),
    triggerAtMillis: Number(item.triggerAtMillis),
    attempts: 0,
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;

    if (req.method === 'GET' && path === '/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'minha-lista-push-server',
        project: PROJECT_ID,
        remindersInMemory: memory.size,
        time: new Date().toISOString(),
      });
    }

    if (req.method === 'POST' && path === '/lembretes') {
      const body = await readJson(req);
      const error = validateReminder(body);
      if (error) return sendJson(res, 400, { ok: false, error });
      const reminder = makeReminder(body.token, body);
      await saveReminder(reminder);
      console.log('Lembrete registrado:', reminder.docId,
        new Date(reminder.triggerAtMillis).toISOString());
      return sendJson(res, 200, { ok: true, docId: reminder.docId });
    }

    if (req.method === 'POST' && path === '/lembretes/sync') {
      const body = await readJson(req);
      if (!body || typeof body.token !== 'string' || !body.token
          || !Array.isArray(body.reminders)) {
        return sendJson(res, 400, { ok: false, error: 'token e reminders obrigatorios' });
      }
      const wanted = new Set();
      for (const item of body.reminders) {
        if (!item || !item.id || !Number.isFinite(Number(item.triggerAtMillis))) continue;
        if (Number(item.triggerAtMillis) <= Date.now()) continue;
        const reminder = makeReminder(body.token, item);
        wanted.add(reminder.docId);
        await saveReminder(reminder);
      }
      // Apaga os registros deste aparelho que nao estao mais na lista.
      const hash = tokenHashOf(body.token);
      const all = await loadAllReminders();
      const byDoc = new Map();
      for (const r of all) byDoc.set(r.docId, r);
      for (const r of memory.values()) if (!byDoc.has(r.docId)) byDoc.set(r.docId, r);
      let removed = 0;
      for (const r of byDoc.values()) {
        if (r.tokenHash === hash && !wanted.has(r.docId)) {
          await deleteReminder(r.docId);
          removed++;
        }
      }
      console.log('Sync:', wanted.size, 'lembrete(s),', removed, 'removido(s)');
      return sendJson(res, 200, { ok: true, saved: wanted.size, removed });
    }

    // MODIFICACAO v4.2.1: push imediato de teste para o token do aparelho
    // (botao "Testar push" no app). Nao grava nada.
    if (req.method === 'POST' && path === '/teste') {
      const body = await readJson(req);
      if (!body || typeof body.token !== 'string' || !body.token) {
        return sendJson(res, 400, { ok: false, error: 'token obrigatorio' });
      }
      try {
        await sendPush({
          id: 'teste-push',
          token: body.token,
          label: 'Teste do Minha Lista',
          triggerAtMillis: Date.now(),
          kind: 'teste',
        });
        console.log('Push de teste enviado');
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        console.error('Push de teste falhou:', e.message);
        return sendJson(res, 502, { ok: false, error: 'FCM recusou o envio' });
      }
    }

    const deleteMatch = path.match(/^\/lembretes\/(.+)$/);
    if (req.method === 'DELETE' && deleteMatch) {
      const id = decodeURIComponent(deleteMatch[1]);
      let token = url.searchParams.get('token');
      if (!token) {
        const body = await readJson(req).catch(() => ({}));
        token = body && body.token;
      }
      if (!token) return sendJson(res, 400, { ok: false, error: 'token obrigatorio' });
      const docId = docIdFor(token, id);
      await deleteReminder(docId);
      console.log('Lembrete apagado:', docId);
      return sendJson(res, 200, { ok: true, docId });
    }

    return sendJson(res, 404, { ok: false, error: 'rota nao encontrada' });
  } catch (e) {
    console.error('Erro na requisicao:', e.message);
    return sendJson(res, 500, { ok: false, error: 'erro interno' });
  }
});

server.listen(PORT, () => {
  console.log('minha-lista-push-server ouvindo na porta', PORT,
    '| projeto', PROJECT_ID, '| verificacao a cada', CHECK_INTERVAL_MS, 'ms');
  loadAllReminders().then(list => {
    console.log('Lembretes carregados do Firestore:', list.length);
  }).catch(e => console.error('Carga inicial falhou:', e.message));
  setInterval(checkDueReminders, CHECK_INTERVAL_MS);
});
