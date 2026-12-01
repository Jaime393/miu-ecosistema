# miu-vigilante — Vigilante autónomo de salud de claves LLM

El ecosistema se auto-verifica sin manos: cada 30 minutos el Worker prueba
una tanda de claves de los pools (Groq, Gemini, OpenRouter, Requesty,
Nvidia, DeepSeek, HF) con su endpoint de solo lectura y escribe SOLO
veredictos (nombre, HTTP, fecha) en Canada `tokens_estado` + una fila de
gossip por tanda (`tokens_veredicto`, origen `vigilante@auto`).

- **Fuente:** `relay_config` de Coord (groq_pool, Gemini, OpenRouter por
  cuenta) y Canada (OpenRouter de pool, Requesty, Nvidia, DeepSeek, HF).
- **Pruebas:** `models/` o equivalente, una por clave distinta, secuencial,
  1 s entre claves del mismo proveedor, timeout 10 s, 1 reintento solo por
  transporte. Un 200 en `models/` prueba autenticación en el listado, no
  que la clave funcione para chat.
- **Nunca** valores de claves en código, repo, gossip, `tokens_estado` ni
  logs. Los valores viven solo en memoria durante la tanda.
- **Tandas:** hasta 15 unidades o 25 s por invocación; el cursor vive en
  Canada `relay_config` (`vigilante_claves_cursor`); la vuelta completa
  tarda ~2-3 h. La última vuelta queda en `vigilante_claves_ultima`.
- **Endpoints:** `GET /salud` (público), `GET|POST /correr` (exige
  `X-MIU-Secret`), cron `*/30`.
- **Despliegue:** `npm install && npm run deploy` con token CF (ver
  `~/workspace/reconstruccion/desplegar_vigilante_20261201.py`); secretos
  con `wrangler secret put` (nunca en archivos).
- **Verificar:** `GET https://miu-vigilante.jaimepvicente.workers.dev/salud`
  y leer Canada `tokens_estado` + `gossip_log` (tipo `tokens_veredicto`).
