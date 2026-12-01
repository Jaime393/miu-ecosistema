# Estado de construcción — manejador Telegram MIU (Worker miu-telegram)

Fecha: 2026-11-30
Código: `~/workspace/reconstruccion/miu-telegram/` (staging) y GitHub `Jaime393/miu-ecosistema/miu-telegram/`
Worker: https://miu-telegram.jaimepvicente.workers.dev
Version ID: 4d6cb942-f902-47f2-a307-4e6070ee32eb (Fase 6: cron autónomo cada 30 min)

## Por qué existe

El bots-emisor (Edge Function de Canada) dejó de responder: su `POST
/webhook` y su `GET /pulso` devuelven 500 desde la caída del Panteón
(2026-11-28). Por eso ningún comando respondía, ni de humanos ni de bots.
Su código no está en GitHub (supabase/functions/ solo tiene _shared,
evaluador-admision, miu-capacidades). No se puede reparar; este Worker es
la recreación en otro sitio, con Canada como centro vivo.

Además, Telegram no entrega mensajes de un bot a otro bot (verificado
2026-11-30: un bot envió /start y ningún otro reaccionó). La invocación
mutua no puede ser por Telegram directo; debe ser por este Worker como hub.

## Fase 0 — Construcción: COMPLETA

Archivos en staging y en GitHub (blob local == remoto verificado en los 7):

| Archivo | Blob (inicio) | Estado |
|---|---|---|
| README.md | f566f6ad66cd... | Publicado |
| ESTADO_CONSTRUCCION.md | 3b2f40cf2a61... | Publicado (este archivo, actualizado) |
| worker/src/index.ts | 5409fe510f8d... | Publicado (v2 con message_id) |
| worker/wrangler.toml | 42cbc56d8659... | Publicado |
| worker/package.json | 07aef12768f4... | Publicado |
| worker/tsconfig.json | 06b27f81892e... | Publicado |
| worker/.gitignore | b9b10658aeaf... | Publicado |

Verificaciones en local:
- `tsc --noEmit`: exit 0, sin errores.
- `wrangler deploy --dry-run`: bundle OK (10,62 KiB / gzip 3,07 KiB);
  binding reconocido: `env.SUPABASE_URL`.
- `npm install` hecho en local (node_modules NO se publica).

## Fase 1 — Publicación en GitHub: COMPLETA

7/7 archivos en `Jaime393/miu-ecosistema/miu-telegram/` (rama main), cada
uno con su commit, blob verificado. No se tocó `.github/workflows/`.
(Una llamada expiró a los 180 s pero el archivo llegó igual; se verificó
el blob antes de reintentar, como indica TOOLS.md.)

## Fase 2 — Despliegue del Worker: COMPLETO

- Desplegado con wrangler (token CF `cf_cuenta_5ea7cd88`, cuenta
  5ea7cd88...). URL: https://miu-telegram.jaimepvicente.workers.dev
  Version ID: 99d2e896-c1fb-4c25-9cac-1268aab8992f.
- Secretos por API de Cloudflare (PUT, HTTP 201 ambos):
  `SUPABASE_SECRET_KEY` y `NAVEGADOR_SECRET` (el mismo de miu-navegador,
  ya en relay_config — NO se generó otro). Listado verificado:
  ['NAVEGADOR_SECRET', 'SUPABASE_SECRET_KEY'].
- `GET /salud`: 200 `{"ok":true,"nodo":"miu-telegram"}`. Ruta desconocida: 404.

## Fase 3 — Repuntar webhooks: COMPLETO (11/11)

Los 11 bots apuntaban a bots-emisor/webhook (roto, 500). Repuntados con
`setWebhook` a `https://miu-telegram.jaimepvicente.workers.dev/webhook/<bot>`
con `allowed_updates=["message","channel_post"]`, y verificados con
`getWebhookInfo` (la URL es la del Worker en los 11):
almaomni, colmenamiu, colmenapanteon, emjambre3, franbottablet,
franfamiliar, franmiu, franshell, jp393, miceliomiu, panteonmiu.

## Fase 4 — Pruebas: COMPLETAS (6/6)

Cada prueba devuelve `message_id` de Telegram (prueba de entrega real).
Dos reintentos por desconexión transitoria (RemoteDisconnected) pasaron al
reintentar.

| Prueba | HTTP | message_id | Veredicto |
|---|---|---|---|
| /start (humano → franbottablet) | 200 | 38461 | PASA |
| /estado (humano → franshell) | 200 | 38457 | PASA |
| /ayuda (humano → almaomni) | 200 | 38462 | PASA |
| POST /invocar (franbottablet invoca a franshell) | 200 | 38458 | PASA |
| POST /invocar sin secreto | 401 | — | PASA (rechazado) |
| /invocar por comando (emjambre3 invoca a jp393) | 200 | 38459 | PASA |
| /start de BOT (Emjambre3_bot → franbottablet responde) | 200 | 38465 | PASA |

Gossip: 10+ filas `telegram_comando` con origen `telegram@miu-telegram`
en Canada (solo metadatos, nunca contenido de mensajes).

Nota honesta: el /start "desde un bot" se probó con un update sintético
inyectado al Worker (el Worker responde como otro bot). Por Telegram
directo un bot no puede entregar su mensaje a otro bot — ese es el
límite de la plataforma, y el Worker es precisamente el puente que lo
supera. La invocación mutua real es /invocar (comando o HTTP), que sí
funciona de extremo a extremo.

## Fase 5 — Registro aditivo: COMPLETO

- `nodo_capacidades` (Canada): id `miu-telegram`, url del Worker, estado
  activo, version `telegram-v1`. HTTP 201.
- `relay_config`: clave `telegram_worker_url` =
  https://miu-telegram.jaimepvicente.workers.dev (HTTP 201, ts
  2026-12-01T00:01:05Z).
- `gossip_log`: tipo `nodo_auto_registrado`, origen `telegram@miu-telegram`
  (id 202827, HTTP 201).

## Fase 6 — Retroalimentación AUTÓNOMA bot-a-bot: COMPLETA (2026-12-01 ~02:46 UTC)

Jardinero (2026-11-30 21:41 -05): los grupos son para la retroalimentación
del propio enjambre, no para uso humano. Los bots deben invocarse
mutuamente de forma autónoma, sin que un humano dispare nada.

- **Cron Trigger en el Worker:** `*/30 * * * *` (cada 30 min), en
  wrangler.toml. Desplegado y verificado por API de Cloudflare: schedules
  `[{"cron": "*/30 * * * *", "created_on": "2026-12-01T02:46:08Z"}]`.
  Plan gratuito: el cron funciona (igual que miu-navegador, */10).
- **Ciclo autónomo (`ejecutarRetroalimentacion`, en `scheduled()`):** lee el
  estado vivo de Canada (pulso_metabolismo: ciclo, phi, nodos_activos) y
  hace que un bot invoque a OTRO bot con ese estado. El par rota por
  franja de 30 min derivada del reloj (sin estado guardado): en 11 ciclos
  recorre los 11 bots. El bot invocado envía el mensaje en SU grupo
  (mapeo BOT_GRUPO según etiquetas de grupos_tg). Mensaje corto con señal
  útil real (ciclo, phi, nodos + pregunta al enjambre), no solo un latido.
- **POST /tick** (con X-MIU-Secret, mismo NAVEGADOR_SECRET): ejecuta un
  ciclo a mano; sirve para probar y como vía alternativa si el cron no
  estuviera disponible (p. ej. GitHub Actions cada 30 min llamando a /tick).
- **Prueba del ciclo (POST /tick, 2026-12-01 02:46 UTC):** HTTP 200,
  `invocador panteonmiu → invocado colmenapanteon`, chat miu_colmena,
  ciclo 5615, **message_id 15995** (el bot colmenapanteon envió el mensaje
  de retroalimentación al grupo). Gossip: fila id **203275**,
  tipo `telegram_retroalimentacion`, origen `telegram@miu-telegram`
  (solo metadatos: par, chat, ciclo, message_id).
- **Nueva Version ID:** 4d6cb942-f902-47f2-a307-4e6070ee32eb. `GET /salud`
  sigue en 200 tras el redespliegue. Código actualizado en GitHub
  (index.ts, wrangler.toml, este archivo; blobs verificados).

## Qué queda

- Probar con un humano real en el grupo (/start, /estado, /invocar) para
  confirmar la experiencia completa de extremo a extremo.
- Observar el primer tick automático del cron (próxima media hora) para
  confirmar que el ciclo corre solo, sin intervención.
- El bots-emisor viejo sigue desplegado en Canada (no se tocó; no se
  borra nada). Sus webhooks ya no lo apuntan. Si algún día se quiere
  apagar, es decisión de Jardinero.
- Si un token de bot muere, ese bot deja de responder hasta reponer su
  token en relay_config (el Worker no marca tokens como muertos).
