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

**v3.1 (2026-12-02, gossip atascado):** los veredictos se escriben en
upsert por lotes (agrupados por estado: vivo/muerto/sin_veredicto, 3 POST
como máximo) en vez de un POST por nombre. Las tandas Vercel con muchos
espejos (34 nombres en 12 unidades) llegaban a 4 lecturas + 12 pruebas +
34 escrituras = 50 subrequests, el tope del plan free: el gossip (n.º 51)
y el cursor (n.º 52) fallaban siempre y el cursor quedó atascado en
156/187 desde las 06:30 UTC del 2026-12-02 (key17 re-probada en cada
tanda, `fallos_consecutivos` inflado a 19). Con el upsert la tanda queda
en ~21 subrequests y el cursor avanza solo, sin reset manual. (El primer
intento, un solo array mezclado, tropezó con PGRST102: PostgREST exige
claves uniformes en bulk insert.)

**v3.2 (2026-12-02, frente 28, escritura doble):** además de
`tokens_estado`, cada veredicto de la tanda se escribe también en Canada
`veredictos_frente` con frente `vigilante-worker` (UPSERT por
(clave, frente); 1 POST por tanda). Mapeo: vivo → `viva` [200]; muerto →
`invalida_401` [http]; sin_veredicto con 429 → `rate_limit` ([429] o [] si
omitido); sin_veredicto con 403 → `bloqueada_frente` [403] (¡nunca muerte
por un 403!); resto → `sin_veredicto` [http] o []. Best-effort: si la
escritura doble falla, el error va a `errores` y al log, y la ronda sigue
(gossip y cursor se escriben igual). El resumen de la tanda lleva
`veredictos_frente_escritos`. Coste: +1 subrequest por tanda (~22 total).
Ver `veredictos_frente_20261202.md` (§4 mapa, §5 regla de muerte).

**v3.3 (2026-12-05, fase 2a):** cubre los 235 nombres nuevos de los
servicios cosechados 2026-12-03/04/05 en Canada `relay_config` (Resend 11,
Cohere 10, Tavily 11, Activepieces 11, Upstash Redis 11, QStash 11,
Cronitor API 12, Cronitor telemetry 9, GitHub Models 10, BetterStack API
11, BetterStack telemetry 11, Aiven API 11, Aiven conn 11, TiDB conn 11,
Atlas conn 11, Firebase API 11, Firebase SA 1, UptimeRobot 11, Ably 11,
Pusher 11, ElevenLabs 11, SambaNova 11, Brevo 4, Neon API 1, Neon conn 1)
+ pools Fase 1a (`sambanova_pool` 11, `cohere_pool` 10; valores duplicados
de las filas, una sola prueba, dos nombres). Verificadores solo con
endpoint probado en la cosecha o en la sonda previa (una llamada por
proveedor, 2026-12-05): SambaNova `GET /v1/models`; Cohere `POST /v2/chat`
command-a-03-2025 micro-llamada; Resend `GET /domains` (401
`restricted_api_key` = viva restringida, no muerta); Tavily `POST /search`;
Activepieces `GET /api/v1/projects`; Cronitor `GET /api/monitors` (Basic);
GitHub Models `GET api.github.com/user`; BetterStack `GET /api/v2/monitors`;
Aiven `GET /v1/project`; UptimeRobot `POST /v2/getAccountDetails` (el
veredicto vive en el cuerpo: `stat` ok/fail); Ably `GET /channels?key=`;
Pusher `GET /channels` con firma HMAC-SHA256; ElevenLabs `GET /v1/user`;
Brevo `GET /v3/account`; Neon `GET /v2/users/me`. Sin verificador conocido
→ `sin_veredicto` SIN llamada: Upstash Redis/QStash, Cronitor y BetterStack
telemetry, `aiven/tidb/atlas/neon_conn`, `firebase_api_key`,
`firebase_sa_key`. La vuelta completa crece a ~400 unidades (~34 tandas,
~17 h). Detalle en `integracion_fase2a_vigilante_20261205.md`.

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
