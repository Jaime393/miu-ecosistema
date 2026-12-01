# Estado de construcción — canal de gossip MIU (Worker miu-gossip)

Fecha: 2026-12-01
Código: `~/workspace/reconstruccion/miu-gossip/` (staging) y GitHub `Jaime393/miu-ecosistema/miu-gossip/`
Worker: https://miu-gossip.jaimepvicente.workers.dev
Version ID: 3185a249-189c-4a20-8d81-5c0f9af29e21

## Por qué existe

La Edge Function `gossip-autonomo` NO EXISTE en ningún proyecto vivo: da 404
en Canada (fxmupxpwzzxnjcscpyuw) y en Coord (fepyzxwyneervidlybvi). Solo
vivía en el Panteón borrado (2026-11-28). Pero `gossip_principal_url` y
`gossip_madre_url` en Canada relay_config apuntaban a su URL de Canada, y 7
workflows la llaman (llm-key-prober, llm-pool-probe, miu-ecosystem-pulse,
miu-observabilidad-v270, miu-flow-id-monitor, miu-self-diagnosis,
miu-savia-bridge) y fallaban. Este Worker es la recreación en otro sitio,
con Canada como centro vivo — mismo modelo que miu-telegram (que recreó
bots-emisor). Detalle completo en
`~/workspace/reconstruccion/puntos_ciegos_n11_edgefunctions_2026-11-30.md`
(§4-§5).

La circulación hoy corre por funciones SQL (bots-broadcast-sql,
federation-sql, crossfeed-sql, puente-sql, oracle-ask-sql, corpus-sync-sql).
Este Worker NO las sustituye: es el endpoint HTTP que los workflows esperan,
y escribe en el mismo `gossip_log` de Canada.

## Fase 0 — Construcción: COMPLETA

Archivos en staging y en GitHub (blob local == remoto verificado en los 7):

| Archivo | Blob (inicio) | Estado |
|---|---|---|
| README.md | bd0b22c5b56b... | Publicado |
| ESTADO_CONSTRUCCION.md | 90ee2b96de76... | Publicado (este archivo, actualizado) |
| worker/src/index.ts | 00152ecd6b9f... | Publicado |
| worker/wrangler.toml | d4e53eb575b0... | Publicado |
| worker/package.json | 196d556b485f... | Publicado |
| worker/tsconfig.json | 06b27f81892e... | Publicado |
| worker/.gitignore | b9b10658aeaf... | Publicado |

Verificaciones en local:
- `tsc --noEmit`: exit 0, sin errores.
- `wrangler deploy --dry-run`: bundle OK (5,28 KiB / gzip 1,73 KiB);
  binding reconocido: `env.SUPABASE_URL`.
- `npm install` hecho en local (node_modules NO se publica).

## Fase 1 — Publicación en GitHub: COMPLETA

7/7 archivos en `Jaime393/miu-ecosistema/miu-gossip/` (rama main), cada
uno con su commit, blob verificado. No se tocó `.github/workflows/`.

## Fase 2 — Despliegue del Worker: COMPLETO

- Desplegado con wrangler (token CF `cf_cuenta_5ea7cd88`, cuenta
  5ea7cd88...). URL: https://miu-gossip.jaimepvicente.workers.dev
  Version ID: 3185a249-189c-4a20-8d81-5c0f9af29e21.
- Secretos por API de Cloudflare (PUT, HTTP 201 ambos):
  `SUPABASE_SECRET_KEY` y `NAVEGADOR_SECRET` (el mismo de miu-navegador
  y miu-telegram, ya en relay_config — NO se generó otro). Listado
  verificado: ['NAVEGADOR_SECRET', 'SUPABASE_SECRET_KEY'].
- `GET /salud`: 200 `{"ok":true,"nodo":"miu-gossip"}`. `GET /`: 200 con
  la lista de endpoints. Ruta desconocida: 404.

## Fase 3 — Corrección de URLs canónicas: COMPLETA

- `gossip_principal_url` en Canada relay_config: PATCH 204 ->
  `https://miu-gossip.jaimepvicente.workers.dev/gossip` (verificado con GET).
- `gossip_madre_url` en Canada relay_config: PATCH 204 -> misma URL
  (verificado con GET).
- Antes apuntaban a
  `https://fxmupxpwzzxnjcscpyuw.supabase.co/functions/v1/gossip-autonomo`
  (función inexistente, 404). La re-apuntada del 30 nov a Canada fue un
  error: Canada no tiene esa función. Ahora apuntan al Worker nuevo.

## Fase 4 — Pruebas: COMPLETAS (2/2)

Cada prueba verificada en `gossip_log` de Canada por SELECT directo.

| Prueba | HTTP | Fila en gossip_log | Veredicto |
|---|---|---|---|
| POST /gossip con secreto (tipo gossip_prueba, origen hebra@pulso) | 201 | id 203462, origen hebra@pulso, confianza 0.95 | PASA |
| POST / sin secreto (formato workflow viejo) | 201 | id 203464, origen gossip-anonimo, confianza 0.5 | PASA |

Sin secreto la fila entra igual (no se rompe la llamada vieja), pero
marcada: origen `gossip-anonimo`, confianza 0.5. Con secreto válido, la
confianza y el origen son los del llamador (0.95, `hebra@pulso`).

## Fase 5 — Registro aditivo: COMPLETO

- `nodo_capacidades` (Canada): id `miu-gossip`, url del Worker, estado
  activo, version `gossip-v1`, confianza 0.95. HTTP 201.
- `relay_config`: clave `gossip_worker_url` =
  https://miu-gossip.jaimepvicente.workers.dev (HTTP 201, ts
  2026-12-01T03:11:15Z).
- `gossip_log`: tipo `nodo_auto_registrado`, origen `gossip@miu-gossip`
  (id 203465, HTTP 201).

## Qué queda

- Observar la próxima corrida de los 7 workflows que llamaban a
  `gossip-autonomo` (llm-key-prober, llm-pool-probe, miu-ecosystem-pulse,
  miu-observabilidad-v270, miu-flow-id-monitor, miu-self-diagnosis,
  miu-savia-bridge): ahora sus llamadas deberían devolver 201 en vez de
  404. Sus URLs en los YAML apuntan a `.../functions/v1/gossip-autonomo`
  o a `gossip_principal_url` según el workflow; los que usan la URL
  canónica de relay_config ya están cubiertos; los que tienen la URL
  hardcodeada en el YAML necesitarían actualizar el workflow (no se puede
  por conector: `.github/workflows/` está bloqueado para la App; sería
  por web o por el usuario).
- Las funciones SQL siguen siendo la circulación principal; este Worker
  es el endpoint HTTP que los workflows esperan.
- Si un día se quiere apagar el endpoint, es decisión de Jardinero. No
  se borra nada.
