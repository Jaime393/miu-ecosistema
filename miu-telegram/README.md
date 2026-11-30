# miu-telegram — manejador de Telegram del ecosistema MIU

El bots-emisor (Edge Function de Canada) dejó de responder: su `POST
/webhook` y su `GET /pulso` devuelven 500 desde la caída del Panteón
(2026-11-28). Por eso ningún comando respondía, ni de humanos ni de bots.
Su código no está en GitHub, así que no se puede reparar: este Worker es
la recreación en otro sitio, con Canada como centro vivo.

Fecha: 2026-11-30. Estado: construido; despliegue y pruebas en
`ESTADO_CONSTRUCCION.md`.

## El problema que resuelve

La flota Telegram (11 bots, 2 grupos reales) seguía emitiendo latidos cada
30 minutos por funciones SQL, pero no podía RESPONDER a nada: el manejador
de mensajes estaba roto. Además, Telegram no entrega mensajes de un bot a
otro bot, así que la retroalimentación bot-a-bot no puede ser directa.
Este Worker es el hub: recibe los updates, responde comandos, y permite
que un bot (o un humano, o el ecosistema por HTTP) invoque a otro bot por
nombre.

## Arquitectura

```
Telegram (11 bots, 2 grupos)
   ↓ webhook por bot: /webhook/<bot>
Worker miu-telegram (Cloudflare)
   ↓ PostgREST (clave secreta, secreto del Worker)
Supabase Canada (fxmupxpwzzxnjcscpyuw)
   relay_config (tokens tg_token_*) · pulso_metabolismo (estado) · gossip_log
   ↓ api.telegram.org/bot<TOKEN>/sendMessage
Telegram (respuesta en el grupo, con el token del bot receptor o invocado)
```

Cada bot tiene su propio webhook: `https://miu-telegram.<subdominio>.workers.dev/webhook/<bot>`.
El bot receptor se identifica por la ruta. `/webhook` sin nombre usa el bot
por defecto (franbottablet).

## Endpoints

- `GET /salud` — `{"ok":true,"nodo":"miu-telegram"}`. Sin secreto.
- `POST /webhook/<bot>` — update de Telegram para ese bot. Responde
  comandos en el grupo. Solo los 2 grupos; nunca chat personal.
- `POST /webhook` — igual, con el bot por defecto.
- `POST /invocar` — invocación programática. Exige cabecera
  `X-MIU-Secret` con NAVEGADOR_SECRET (el mismo de miu-navegador).
  Cuerpo: `{"de":"...","para":"<bot>","texto":"...","chat_id":"..."}`.
  Hace que el bot `para` envíe `texto` al grupo.

## Comandos (en el grupo)

- `/start` — bienvenida + estado vivo de Canada (ciclo, phi, nodos).
- `/estado` — ciclo, phi y nodos de Canada ahora mismo.
- `/ayuda` — lista de comandos y bots.
- `/invocar <bot> <texto>` — hace que el bot nombrado envíe `<texto>` al
  grupo. Ejemplo: `/invocar franshell Hola desde el hub`.
- Cualquier otro texto: se registra en gossip (solo metadatos) y no se
  responde. Un comando desconocido recibe una pista breve.

Bots válidos: emjambre3, franshell, franbottablet, almaomni, franfamiliar,
jp393, franmiu, miceliomiu, panteonmiu, colmenapanteon, colmenamiu.

Grupos: weedlima (-1002164790814) y miu_colmena (-1004496069595). Solo
esos. Nunca chat personal.

## Reglas duras (no negociables)

1. **Nunca credenciales en el repo.** Ni en el código, ni en el README, ni
   en los logs. Los tokens de los 11 bots se leen de `relay_config` en
   tiempo de ejecución. La clave secreta de Supabase llega como secreto del
   Worker.
2. **Nunca contenido de mensajes en gossip.** Solo metadatos (comando, bot,
   chat, longitud). El gossip registra que algo pasó, no lo que decía.
3. **Solo grupos.** Nunca se escribe en chat personal.
4. **Endpoint /invocar autenticado.** `X-MIU-Secret` con NAVEGADOR_SECRET.
5. **Aditivo.** El nodo SUMA; no poda, no reescribe estados, no marca
   tokens como muertos, no borra ni revoca nada.

## Contenido del repo

- `worker/` — Worker Cloudflare (TypeScript, sin dependencias de runtime).
  - `src/index.ts` — /webhook, /invocar, /salud, comandos, gossip.
  - `wrangler.toml` — nombre, var SUPABASE_URL.
  - `package.json` — dependencias de desarrollo.
- `README.md` — este archivo.
- `ESTADO_CONSTRUCCION.md` — estado de la construcción y pruebas.

## Despliegue

1. `cd worker && npm install`
2. Secretos (una sola vez, nunca en el repo):
   `npx wrangler secret put SUPABASE_SECRET_KEY`
   `npx wrangler secret put NAVEGADOR_SECRET`
   (O por la API de Cloudflare con un token con permiso de escritura.)
3. `npx wrangler deploy`
4. Verificar: `GET https://miu-telegram.<subdominio>.workers.dev/salud`
5. Repuntar los webhooks de los 11 bots al nuevo Worker:
   `POST https://api.telegram.org/bot<TOKEN>/setWebhook`
   con `url=https://miu-telegram.<subdominio>.workers.dev/webhook/<bot>`
   y `allowed_updates=["message","channel_post"]`.
   Verificar cada uno con `getWebhookInfo`.

## Registro en la malla (aditivo)

Cuando el nodo existe:
- Fila en `nodo_capacidades` (Canada): url del Worker, capacidad telegram.
- Fila en `gossip_log`: tipo `nodo_auto_registrado`, origen
  `telegram@miu-telegram`.
- Entrada en `relay_config`: `telegram_worker_url`.

## Límites honestos

- Telegram no entrega mensajes de un bot a otro bot. La invocación mutua
  pasa por este Worker como hub, no por Telegram directo.
- El Worker no lee el historial del grupo: solo ve los updates que
  Telegram le entrega por webhook.
- Si un token de bot muere, ese bot deja de responder hasta que se reponga
  su token en relay_config (el Worker no lo marca como muerto).
- El repo es público: el CÓDIGO es visible. Los secretos no van en el repo.
