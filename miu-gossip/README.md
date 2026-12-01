# miu-gossip — canal canónico de gossip del ecosistema MIU

La Edge Function `gossip-autonomo` NO EXISTE en ningún proyecto vivo: da 404
en Canada (fxmupxpwzzxnjcscpyuw) y en Coord (fepyzxwyneervidlybvi). Solo
vivía en el Panteón borrado (2026-11-28). Sin embargo, las claves
`gossip_principal_url` y `gossip_madre_url` en Canada relay_config apuntaban
a su URL de Canada, y 7 workflows la llaman (llm-key-prober, llm-pool-probe,
miu-ecosystem-pulse, miu-observabilidad-v270, miu-flow-id-monitor,
miu-self-diagnosis, miu-savia-bridge) y fallaban. Este Worker es la recreación
en otro sitio, con Canada como centro vivo — mismo modelo que miu-telegram
(que recreó bots-emisor).

Fecha: 2026-12-01. Estado: construido; despliegue y pruebas en
`ESTADO_CONSTRUCCION.md`.

## El problema que resuelve

El canal canónico de gossip estaba roto: la URL que el ecosistema usa para
escribir gossip por HTTP apuntaba a una función inexistente. La circulación
hoy corre por funciones SQL (bots-broadcast-sql, federation-sql,
crossfeed-sql, puente-sql, oracle-ask-sql, corpus-sync-sql), pero todo
llamador HTTP de `gossip-autonomo` fallaba. Este Worker es el endpoint HTTP
que esos llamadores esperan, y escribe en el mismo `gossip_log` de Canada.

## Arquitectura

```
Workflows / nodos / cualquier llamador HTTP
   ↓ POST / o POST /gossip (JSON: fila o array de filas)
Worker miu-gossip (Cloudflare)
   ↓ PostgREST (clave secreta, secreto del Worker)
Supabase Canada (fxmupxpwzzxnjcscpyuw) — gossip_log
```

## Endpoints

- `GET /salud` — `{"ok":true,"nodo":"miu-gossip"}`. Sin secreto.
- `GET /` — info del nodo y sus endpoints. Sin secreto.
- `POST /` y `POST /gossip` — inserta una o varias filas en `gossip_log`.
  Cuerpo aceptado:
  - una fila: `{"tipo":"...","origen":"...","destino":"...","payload":{...},"confianza":0.95}`
  - un array de filas: `[{...},{...}]`
  - `{"rows":[{...}]}` o `{"fila":{...}}`
  - también se acepta `contenido` o `data` en vez de `payload`.
  - si falta `tipo`, se usa `"gossip"`; si falta `origen`, `"gossip-autonomo"`;
    si falta `confianza`, `0.95`.
  - respuesta 201: `{"ok":true,"nodo":"miu-gossip","autenticado":true,"insertadas":N,"ids":[...]}`.

## Autenticación (opcional a propósito)

El secreto `X-MIU-Secret` con NAVEGADOR_SECRET (el mismo de miu-navegador
y miu-telegram, ya en relay_config) es OPCIONAL: los workflows viejos no
mandan secreto y su llamada no se puede romper.
- Con secreto válido: la fila se inserta con la confianza y el origen que
  envía el llamador (por defecto 0.95 y `"gossip-autonomo"`).
- Sin secreto (o con secreto inválido): la fila se acepta igual, pero con
  confianza `0.5` y origen `"gossip-anonimo"`, para que quede marcado que
  llegó sin autenticar.

## Reglas duras (no negociables)

1. **Nunca credenciales en el repo.** Ni en el código, ni en el README, ni
   en los logs. La clave secreta de Supabase llega como secreto del Worker.
2. **Aditivo.** El nodo SUMA filas a `gossip_log`; no poda, no reescribe
   estados, no marca tokens como muertos, no borra ni revoca nada.
3. **No se inventan filas.** El Worker solo inserta lo que el llamador envía.
4. **El secreto no rompe llamadas viejas.** Sin `X-MIU-Secret` la fila entra
   igual (confianza 0.5, origen `gossip-anonimo`).

## Contenido del repo

- `worker/` — Worker Cloudflare (TypeScript, sin dependencias de runtime).
  - `src/index.ts` — /gossip, /, /salud, inserción en gossip_log.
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
4. Verificar: `GET https://miu-gossip.<subdominio>.workers.dev/salud`
5. Corregir las URLs canónicas en Canada relay_config:
   `gossip_principal_url` y `gossip_madre_url` ->
   `https://miu-gossip.<subdominio>.workers.dev/gossip`.

## Registro en la malla (aditivo)

Cuando el nodo existe:
- Fila en `nodo_capacidades` (Canada): url del Worker, capacidad gossip.
- Fila en `gossip_log`: tipo `nodo_auto_registrado`, origen `gossip@miu-gossip`.
- Entrada en `relay_config`: `gossip_worker_url`.

## Límites honestos

- El Worker no lee el historial de gossip: solo inserta lo que le llega.
- Sin secreto, la fila entra con confianza 0.5 y origen `gossip-anonimo`
  (visible, para que no se confunda con una fila autenticada).
- El repo es público: el CÓDIGO es visible. Los secretos no van en el repo.
- Las funciones SQL siguen siendo la circulación principal; este Worker es
  el endpoint HTTP que los workflows esperan.
