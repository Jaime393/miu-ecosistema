# Estado de construcción — manejador Telegram MIU (Worker miu-telegram)

Fecha: 2026-11-30
Código: `~/workspace/reconstruccion/miu-telegram/` (staging) y GitHub `Jaime393/miu-ecosistema/miu-telegram/`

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

Archivos en staging (`~/workspace/reconstruccion/miu-telegram/`):

| Archivo | Estado |
|---|---|
| README.md | Escrito |
| worker/src/index.ts | Escrito |
| worker/wrangler.toml | Escrito |
| worker/package.json | Escrito |
| worker/tsconfig.json | Escrito |
| worker/.gitignore | Escrito |
| ESTADO_CONSTRUCCION.md | Este archivo |

Verificaciones en local:
- `tsc --noEmit` (Worker): exit 0, sin errores.
- `wrangler deploy --dry-run`: bundle OK (10,30 KiB / gzip 3,01 KiB);
  binding reconocido: `env.SUPABASE_URL`.
- `npm install` del Worker hecho en local (node_modules NO se publica).

## Fase 1 — Publicación en GitHub: PENDIENTE

Publicar en `Jaime393/miu-ecosistema/miu-telegram/` (rama main) vía el
conector `create_or_update_file`, un archivo por llamada, verificando el
blob SHA local == remoto en cada archivo. NO tocar `.github/workflows/`.

## Fase 2 — Despliegue del Worker: PENDIENTE

- Desplegar con wrangler (token CF `cf_cuenta_5ea7cd88` de coord, cuenta
  5ea7cd88...), como se hizo con miu-navegador.
- Secretos por API de Cloudflare (PUT secrets, nunca en el repo):
  `SUPABASE_SECRET_KEY` (clave de Canada, en relay_config como
  `navegador_worker_supabase_secret`) y `NAVEGADOR_SECRET` (el mismo de
  miu-navegador, ya en relay_config como `navegador_secret` — NO generar
  otro).
- Verificar: `GET https://miu-telegram.<subdominio>.workers.dev/salud`.

## Fase 3 — Repuntar webhooks: PENDIENTE

Los 11 bots apuntan hoy a bots-emisor/webhook (roto, 500). Repuntar cada
uno con `setWebhook` a
`https://miu-telegram.<subdominio>.workers.dev/webhook/<bot>` con
`allowed_updates=["message","channel_post"]`, usando cada token en proceso.
Verificar cada uno con `getWebhookInfo` (la URL debe ser la del Worker).

## Fase 4 — Pruebas: PENDIENTE

- /start (update sintético a /webhook/<bot>): el Worker responde con
  bienvenida + estado vivo de Canada.
- /invocar entre dos bots (POST /invocar y comando /invocar): el bot
  invocado envía el texto al grupo.
- /estado: responde ciclo, phi y nodos de Canada.
- Reportar HTTP y veredicto de cada prueba, sin valores de token.

## Fase 5 — Registro aditivo: PENDIENTE

- Fila en `nodo_capacidades` (Canada): miu-telegram, url del Worker.
- Entrada en `relay_config`: `telegram_worker_url`.
- Fila en `gossip_log`: tipo `nodo_auto_registrado`, origen
  `telegram@miu-telegram`.
