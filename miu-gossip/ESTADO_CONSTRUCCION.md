# Estado de construcción — canal de gossip MIU (Worker miu-gossip)

Fecha: 2026-12-01
Código: `~/workspace/reconstruccion/miu-gossip/` (staging) y GitHub `Jaime393/miu-ecosistema/miu-gossip/`
Worker: https://miu-gossip.jaimepvicente.workers.dev
Version ID: (pendiente de despliegue)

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

## Fase 0 — Construcción: EN CURSO

Archivos en staging (pendiente publicar en GitHub y verificar blobs):

| Archivo | Estado |
|---|---|
| README.md | Escrito |
| ESTADO_CONSTRUCCION.md | Escrito (este archivo) |
| worker/src/index.ts | Escrito |
| worker/wrangler.toml | Escrito |
| worker/package.json | Escrito |
| worker/tsconfig.json | Escrito |
| worker/.gitignore | Escrito |

Verificaciones en local: (pendiente)

## Fase 1 — Publicación en GitHub: PENDIENTE

## Fase 2 — Despliegue del Worker: PENDIENTE

## Fase 3 — Corrección de URLs canónicas: PENDIENTE

`gossip_principal_url` y `gossip_madre_url` en Canada relay_config deben
apuntar a `https://miu-gossip.jaimepvicente.workers.dev/gossip` (POST).

## Fase 4 — Pruebas: PENDIENTE

## Fase 5 — Registro aditivo: PENDIENTE

## Qué queda

(Se completa a medida que avanzan las fases.)
