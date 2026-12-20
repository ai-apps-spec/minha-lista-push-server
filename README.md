# Minha Lista — servidor de push

Servidor que dispara a notificação das compras agendadas do app Minha Lista
via Firebase Cloud Messaging (FCM), mesmo com o app fechado.

- O app registra cada lembrete aqui (`POST /lembretes`, `POST /lembretes/sync`,
  `DELETE /lembretes/:id?token=...`) com o token FCM do aparelho.
- Os lembretes ficam salvos no **Firestore** do projeto Firebase
  (`minha-lista-85d26`, coleção `lembretes`), então sobrevivem a reinícios.
- A cada 20 segundos o servidor verifica os vencidos e envia o push
  (FCM HTTP v1). O app mostra a notificação com o nome que o usuário
  colocou no título e "data e hora, hora de ir às compras" no texto.
- Sem dependências: só Node >= 18.

## Antes de publicar (uma vez)

1. **Criar o banco Firestore**: no console do Firebase, projeto
   `minha-lista-85d26` → Firestore Database → Criar banco de dados →
   modo de produção → região `southamerica-east1` (São Paulo). Sem isso o
   servidor funciona só com a memória e perde os lembretes ao reiniciar.
2. Ter em mãos o JSON da conta de serviço
   (`firebase/service-account.json` no projeto do app). Ele é secreto:
   nunca commitar no GitHub nem compartilhar.

## Publicar no Render (Free)

1. Subir esta pasta para um repositório no GitHub (sem o
   `service-account.json` — o `.gitignore` já bloqueia).
2. No Render: **New → Blueprint**, escolher o repositório. O `render.yaml`
   cria o serviço web `minha-lista-push-server` no plano Free.
   - Alternativa manual: **New → Web Service**, runtime Node, plano Free,
     Build Command `npm install`, Start Command `npm start`,
     Health Check Path `/health`, nome `minha-lista-push-server`.
3. Em **Environment**, criar a variável `FIREBASE_SERVICE_ACCOUNT` e colar
   o JSON inteiro da conta de serviço como valor.
4. Deploy. Conferir `https://minha-lista-push-server.onrender.com/health`
   respondendo `{"ok":true,...}`.

O nome do serviço define a URL, e o app já vem com
`https://minha-lista-push-server.onrender.com` embutida
(`PushRegistrar.SERVER_URL`). Se o nome estiver ocupado no Render e o
serviço ficar com outro nome/URL, é preciso trocar a URL no app e gerar um
APK novo.

## Limitações do plano Free

- O serviço **dorme** após ~15 min sem uso e demora ~30–60 s para acordar.
  O app acorda o servidor ao abrir/agendar (a chamada de sincronização),
  mas um lembrete pode atrasar se o servidor estiver dormindo na hora
  marcada e ninguém tiver aberto o app pouco antes. O alarme local do app
  continua existindo como reserva.
- A verificação é a cada 20 s, então o push pode chegar até ~20 s depois
  do horário marcado (além do tempo de acordar, se estiver dormindo).

## Rodar local (teste)

```sh
FIREBASE_SERVICE_ACCOUNT="$(cat ../minha-lista-apk/firebase/service-account.json)" \
  PORT=10000 node server.js
curl http://localhost:10000/health
```
