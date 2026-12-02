# miu-vigilante — Vigilante autónomo de salud de claves LLM

El ecosistema se auto-verifica sin manos: cada 30 minutos el Worker prueba
una tanda de claves de los pools (Groq, Gemini, OpenRouter, Requesty,
Nvidia, DeepSeek, HF) con su endpoint de solo lectura y escribe SOLO
veredictos (nombre, HTTP, fecha) en Canada `tokens_estado` + una fila de
gossip por tanda (`tokens_veredicto`, origen `vigilante@auto`).

**v3 (2026-12-01, key17):** además cubre Vercel (`llm_vercel_key*` en
cualquier posición del nombre + `llm_venice_key*` viejo + `vercel_token_*`,
de ambos proyectos, por `GET /v2/user`: 200 vivo, 401/403 muerto). La
vuelta completa crece a ~180 valores (~15 tandas, ~7-8 h). La muerte de
key17 (403 invalidToken, 6/6) quedó marcada a mano en `tokens_estado`
antes de desplegar v3; v3 la re-verificará sola en su vuelta. El
resolvedor `fn_clave_viva` (Canada) usa estos veredictos para devolver
siempre un valor vivo: ver `key17_muerte_reemplazo_20261201.md`.

- **Fuente:** `relay_config` de Coord (groq_pool, Gemini, OpenRouter,
  Requesty, Nvidia, DeepSeek, cfut_ en sobres + pool, cfk_ en pool +
  mapas de correo, PATs Supabase) y Canada (mismos patrones LLM,
  cf_token_*, PATs Supabase, HF Jaime363).
- **Pruebas:** `models/` o equivalente, una por clave distinta, secuencial,
  1 s entre claves del mismo proveedor, timeout 10 s, 1 reintento solo por
  transporte. Un 200 en `models/` prueba autenticación en el listado, no
  que la clave funcione para chat.
- **Nunca** valores de claves en código, repo, gossip, `tokens_estado` ni
  logs. Los valores viven solo en memoria durante la tanda.
- **Tandas:** hasta 12 unidades o 20 s por invocación; el cursor vive en
  Canada `relay_config` (`vigilante_claves_cursor`); la vuelta completa
  tarda ~6-7 h. La última vuelta queda en `vigilante_claves_ultima`
  (OJO: guarda los conteos de la última tanda, no el acumulado de la vuelta).
- **Endpoints:** `GET /salud` (público), `GET|POST /correr` (exige
  `X-MIU-Secret`), cron `*/30`.
- **Despliegue:** `npm install && npm run deploy` con token CF (ver
  `~/workspace/reconstruccion/desplegar_vigilante_20261201.py`); secretos
  con `wrangler secret put` (nunca en archivos).
- **Verificar:** `GET https://miu-vigilante.jaimepvicente.workers.dev/salud`
  y leer Canada `tokens_estado` + `gossip_log` (tipo `tokens_veredicto`).
