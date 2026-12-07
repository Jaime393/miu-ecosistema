/**
 * miu-vigilante — Vigilante autónomo de salud de claves LLM (Cloudflare Worker)
 *
 * Lee los pools de claves LLM de Coord y Canada (relay_config), prueba cada
 * clave distinta con su endpoint de solo lectura (models/ o equivalente, nunca
 * chat/completions), y escribe SOLO veredictos (nombre, HTTP, fecha) en
 * Canada: tokens_estado (una fila por nombre de clave) + una fila de gossip
 * por tanda (tipo tokens_veredicto, origen vigilante@auto).
 *
 * v2 (2026-12-01, frente 4): además de los LLM de v1, cubre Cloudflare
 * (API tokens cfut_ de Canada + sobres cf_cuenta_* y cf_tokens_pool de
 * Coord, verificados por GET /user/tokens/verify), Global API Keys cfk_
 * del pool (GET /accounts con X-Auth-Email + X-Auth-Key, correo sacado de
 * los mapas de atribución de Coord; sin correo no se verifica), PATs de
 * Supabase supa_sbp_* de Coord y Canada (GET /v1/projects), y los nombres
 * espejados de los pools LLM en ambos proyectos (cada nombre recibe su
 * veredicto aunque el valor ya se pruebe por otro nombre).
 *
 * v3 (2026-12-01, key17): cubre Vercel (llm_vercel_key* en cualquier
 * posición del nombre —espejos ext_*— + llm_venice_key* viejo + vercel_token_*,
 * de ambos proyectos; se prueba con GET /v2/user: 200 vivo, 401/403 muerto).
 * La muerte de key17 (403 invalidToken, 6/6) se marcó a mano en tokens_estado
 * con este mismo formato antes de desplegar v3; v3 la re-verificará sola en
 * su vuelta y subirá fallos_consecutivos.
 *
 * v3.1 (2026-12-02, gossip atascado): los veredictos se escriben en
 * upsert por lotes (agrupados por estado) en vez de un POST por nombre.
 * Las tandas con muchos espejos (Vercel: 34 nombres en 12 unidades)
 * llegaban a 4 lecturas + 12 pruebas + 34 escrituras = 50 subrequests,
 * el tope del plan free: la escritura de gossip (n.º 51) y la del cursor
 * (n.º 52) fallaban siempre y el cursor se quedaba atascado (156/187
 * desde las 06:30 UTC del 2026-12-02; key17 re-probada en cada tanda,
 * fallos_consecutivos inflado a 19). Con el upsert la tanda queda en
 * ~21 subrequests (4 + 12 + 3 + 1 + 1) y el cursor vuelve a avanzar solo,
 * sin reset manual. El primer intento (un solo array mezclado) tropezó
 * con PGRST102: PostgREST exige claves uniformes en bulk insert, por
 * eso el agrupado por estado.
 *
 * v3.2 (2026-12-02, frente 28, escritura doble): además de tokens_estado,
 * cada veredicto de la tanda se escribe también en Canada `veredictos_frente`
 * con frente 'vigilante-worker' (UPSERT por (clave, frente); ver
 * escribirVeredictosFrente). El mapeo es: vivo → viva [200]; muerto →
 * invalida_401 [http]; sin_veredicto con 429 → rate_limit ([429] o [] si
 * omitido_429); sin_veredicto con 403 → bloqueada_frente [403] (¡nunca
 * muerte por un 403!); resto sin_veredicto → sin_veredicto [http] o [].
 * La escritura doble es best-effort: si falla, el error va a `errores` y
 * al log, y la ronda SIGUE (gossip y cursor se escriben igual). Coste:
 * +1 subrequest por tanda (~22 total, lejos del tope 50).
 *
 * v3.3 (2026-12-05, fase 2a, cosecha 2026-12-03/04/05): cubre los nombres
 * nuevos de los servicios cosechados, leídos de Canada relay_config (Coord
 * no trae ninguno de estos prefijos: verificado 2026-12-05 en el dump
 * local, 0/25). 235 nombres en 25 prefijos + pools Fase 1a (sambanova_pool
 * 11, cohere_pool 10; sus valores duplican las filas, misma prueba, dos
 * nombres). Verificadores SOLO con endpoint probado en la cosecha o en la
 * sonda previa v3.3 (una llamada por proveedor, clave jaimepvicente,
 * 2026-12-05, todo 200 salvo Resend): SambaNova GET /v1/models; Cohere
 * POST /v2/chat command-a-03-2025 micro-llamada (max_tokens 5; ~120
 * llamadas/mes por clave, lejos del trial ~1000); Resend GET /domains
 * (401 restricted_api_key = VIVA restringida a solo-envío, no muerta);
 * Tavily POST /search (1 crédito); Activepieces GET /api/v1/projects;
 * Cronitor GET /api/monitors con Basic (clave como usuario); GitHub
 * Models GET api.github.com/user; BetterStack GET /api/v2/monitors;
 * Aiven GET /v1/project; UptimeRobot POST /v2/getAccountDetails (el
 * veredicto vive en el cuerpo: stat ok/fail, no en el HTTP); Ably GET
 * /channels?key=; Pusher GET /channels con firma HMAC-SHA256; ElevenLabs
 * GET /v1/user; Brevo GET /v3/account; Neon GET /v2/users/me. SIN
 * verificador conocido → sin_veredicto SIN llamada (nunca se inventa un
 * endpoint): Upstash Redis/QStash (/ping y /v2/topics quedaron PENDIENTES
 * en la cosecha; el token Redis además no trae su host), Cronitor y
 * BetterStack telemetry (claves de ingesta), aiven/tidb/atlas/neon_conn
 * (connection strings, sin TCP desde un Worker), firebase_api_key (solo
 * guardada) y firebase_sa_key. La vuelta completa crece a ~400 unidades
 * (~34 tandas, ~17 h). Límite de lectura relay_config subido a 1000
 * (las ~485 filas del filtro `or` rozaban el 500 anterior).
 *
 * v3.4 (2026-12-07, frente F1.3, reordenador de pools por cuota): tras
 * cada tanda, reordena los arrays de pool (groq_pool, cohere_pool,
 * sambanova_pool, deepseek_pool) poniendo primero las claves con más
 * cuota restante y las 401 confirmadas al final. NUNCA toca los valores,
 * solo el orden. Señales, en este orden: (1) muerto confirmado (401 en
 * tokens_estado o en la tanda) → al final; (2) 429 recientes: conteo de
 * veredictos `rate_limit` del frente en los últimos 7 días (tabla
 * veredictos_frente) + 429 de la propia tanda — más 429, más atrás;
 * (3) cuota restante del proveedor donde el endpoint la expone gratis
 * (OpenRouter GET /api/v1/auth/key devuelve usage/limit; la sonda ya
 * llama a ese endpoint, así que la cuota se extrae de la misma
 * respuesta sin llamada extra); (4) fallos_consecutivos; (5) orden
 * actual (estable). Los pools de Canada (cohere, sambanova, deepseek)
 * se reescriben EN SU FILA con CANADA_SECRET (el mismo permiso que ya
 * escribe el cursor); groq_pool vive en Coord, donde el Worker solo
 * tiene COORD_ANON de lectura, así que su orden se publica en una fila
 * aditiva de Canada `pool_orden_groq_pool` y los consumidores pueden
 * aplicarlo. Cada escritura se verifica por re-lectura: igualdad de
 * CONJUNTOS antes/después (si un elemento se pierde o aparece uno
 * nuevo, el reorden se marca fallido y queda en `errores`); si el
 * orden calculado ya es el actual, no se escribe nada. Coste: +1
 * lectura por tanda (rate_limit recientes) y, solo cuando el orden
 * cambia, +1 escritura +1 re-lectura por pool (máx. ~9 subrequests
 * extra, lejos del tope 50).
 *
 * v3.5 (2026-12-07, frente F3, vigilante sin ruido): los nombres con
 * veredicto `muerto` en Canada tokens_estado NO se vuelven a probar. En
 * cada tanda se lee tokens_estado (estado=eq.muerto, anon) y esos nombres
 * se quitan de las unidades antes de sondear; las unidades que quedan sin
 * nombres se descartan. El contador de fallos dejaba de ser informativo
 * por re-pruebas: supa_sbp_fcdbe145 llegó a 23 fallos por re-sondeo del
 * propio vigilante (E2, sin atribuir a ningún proyecto). La exclusión es
 * DINÁMICA: si un veredicto cambia de `muerto` a otro estado, el nombre
 * vuelve al sondeo solo. Si la lectura de muertos falla, se sondea todo
 * (fail-open). El resumen de la tanda reporta excluidos_muertos (nombres)
 * y unidades_antes_exclusion. Coste: +1 lectura por tanda (~23
 * subrequests, lejos del tope 50).
 *
 * REGLAS DURAS (skills miu_token_verifier + miu_llm_pool_probe):
 *  - NUNCA valores de claves en el código, en el repo, en gossip, en
 *    tokens_estado ni en los logs. Los valores viven solo en memoria
 *    durante la tanda y se descartan. Las credenciales de acceso a
 *    Supabase llegan como secretos del Worker (CANADA_SECRET y anons).
 *  - Una prueba de solo lectura por clave distinta (deduplicada por valor);
 *    secuencial; pausa de 1 s entre claves del mismo proveedor.
 *  - Timeout 10 s; 1 reintento solo por timeout/transporte, nunca por
 *    401/403/429. Un 429 detiene ese proveedor en la tanda; dos proveedores
 *    con 429 paran la tanda. Un 401 es MUERTO (no se reintenta en 7 días:
 *    el cursor no vuelve a esa clave hasta la siguiente vuelta completa,
 *    y el veredicto queda con su fecha).
 *  - Un 200 en models/ prueba que la clave autentica en el listado, NO
 *    que funcione para chat. Los veredictos son de autenticación.
 *
 * Funcionamiento por tandas (el Worker tiene límite de tiempo por
 * invocación): cada invocación (cron cada 30 min o /correr manual)
 * procesa una tanda de hasta 15 unidades o 25 s, escribe cada veredicto
 * en cuanto se prueba (progreso a salvo si la invocación muere), y guarda
 * el cursor en Canada relay_config (vigilante_claves_cursor). La vuelta
 * completa (~150 valores distintos en v2) tarda unas 12-13 tandas (~6-7 h).
 *
 * Endpoints:
 *  - GET  /salud  — público; dice si el Worker responde y cuándo fue la
 *    última vuelta completa (solo conteos, nunca valores).
 *  - GET|POST /correr — exige cabecera X-MIU-Secret = VIGILANTE_SECRET;
 *    ejecuta una tanda y devuelve su resumen (conteos por proveedor).
 *  - Cron cada 30 min — ejecuta una tanda por disparo.
 */

export interface Env {
  CANADA_URL: string; // var (no secreto: URL pública del proyecto Canada)
  COORD_URL: string; // var (no secreto: URL pública del proyecto Coord)
  CANADA_ANON: string; // SECRETO del Worker — lectura Canada
  COORD_ANON: string; // SECRETO del Worker — lectura Coord
  CANADA_SECRET: string; // SECRETO del Worker — escritura Canada (tokens_estado, gossip, cursor)
  VIGILANTE_SECRET: string; // SECRETO del Worker — autentica /correr
}

const ORIGEN = 'vigilante@auto';
const TIPO_GOSSIP = 'tokens_veredicto';
const MAX_MS_TANDA = 20000;
const MAX_UNIDADES_TANDA = 12;
const PAUSA_MS = 1000; // entre claves del mismo proveedor
const TIMEOUT_MS = 10000;

// ---- Tipos ----

type Proveedor = 'groq' | 'gemini' | 'openrouter' | 'requesty' | 'nvidia' | 'deepseek' | 'hf' | 'cloudflare' | 'cfk' | 'supabase' | 'vercel' | 'sambanova' | 'cohere' | 'resend' | 'tavily' | 'activepieces' | 'upstash_redis' | 'upstash_qstash' | 'cronitor' | 'cronitor_telemetry' | 'github_models' | 'betterstack' | 'betterstack_telemetry' | 'aiven' | 'conn' | 'firebase' | 'firebase_sa' | 'uptimerobot' | 'ably' | 'pusher' | 'elevenlabs' | 'brevo' | 'neon';

// Proveedores SIN verificador conocido (v3.3): se registran y se marcan
// sin_veredicto SIN llamada al proveedor (ver cargarUnidades). Nunca se
// inventa un endpoint para ellos.
const SIN_VERIFICADOR = new Set<Proveedor>([
  'upstash_redis',
  'upstash_qstash',
  'cronitor_telemetry',
  'betterstack_telemetry',
  'conn',
  'firebase',
  'firebase_sa',
]);

interface Unidad {
  proveedor: Proveedor;
  nombres: string[]; // nombres de clave que comparten este valor
  valor: string; // SOLO en memoria; nunca se escribe ni se registra
  email?: string; // solo cfk: el correo que acompaña a la Global API Key
}

interface Veredicto {
  clave: string;
  tipo: Proveedor;
  estado: 'vivo' | 'muerto' | 'sin_veredicto';
  http: number | null;
  nota: string;
  latencia_ms: number | null;
  cuota_restante?: number | null; // v3.4: solo OpenRouter, del /auth/key de la sonda
}

// ---- Cliente Supabase ----

function sbGet(env: Env, base: string, anon: string, path: string): Promise<Response> {
  return fetch(`${base}/rest/v1/${path}`, {
    headers: { apikey: anon, Authorization: `Bearer ${anon}` },
  });
}

function sbWrite(env: Env, path: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = {
    apikey: env.CANADA_SECRET,
    Authorization: `Bearer ${env.CANADA_SECRET}`,
    'Content-Type': 'application/json',
  };
  return fetch(`${env.CANADA_URL}/rest/v1/${path}`, {
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
  });
}

async function leerRelay(
  env: Env,
  base: string,
  anon: string,
  filtro: string,
): Promise<{ clave: string; valor: unknown }[]> {
  const r = await sbGet(env, base, anon, `relay_config?${filtro}&select=clave,valor&limit=500`);
  if (!r.ok) throw new Error(`leer relay_config ${base}: HTTP ${r.status}`);
  return (await r.json()) as { clave: string; valor: unknown }[];
}

async function leerFilaRelay(
  env: Env,
  base: string,
  anon: string,
  clave: string,
): Promise<unknown | null> {
  const rows = await leerRelay(env, base, anon, `clave=eq.${encodeURIComponent(clave)}`);
  return rows.length > 0 ? rows[0].valor : null;
}

// Carga TODAS las filas que el vigilante necesita de un proyecto en UNA
// sola petición (filtro `or` de PostgREST). Sin esto, v2 hacía 24
// lecturas por tanda y la tanda superaba el límite de 50 subrequests
// por invocación del plan free: el cursor no se escribía, la tanda se
// repetía y `fallos_consecutivos` se inflaba (incidencia 2026-12-02
// ~00:40 UTC, 16 tandas atascadas en 48–60). Con 2 lecturas + upsert por
// lotes (v3.1) la tanda queda en ~19 subrequests (4 lecturas + 12 pruebas
// + 1 escritura de veredictos + gossip + cursor); el mismo atasco volvió
// en v3 por el otro lado (34 escrituras de veredicto en tandas Vercel
// con muchos espejos: 4 + 12 + 34 = 50, gossip n.º 51, cursor n.º 52).
async function leerTodoRelay(
  env: Env,
  base: string,
  anon: string,
): Promise<{ clave: string; valor: unknown }[]> {
  const ors = [
    'clave.ilike.llm_gemini_key%',
    'clave.ilike.llm_openrouter_key%',
    'clave.ilike.llm_requesty%',
    'clave.ilike.llm_nvidia_key%',
    'clave.ilike.llm_deepseek_key%',
    'clave.ilike.llm_sk%',
    'clave.ilike.%llm_vercel_key%',
    'clave.ilike.%llm_venice_key%',
    'clave.ilike.vercel_token_%',
    'clave.ilike.cf_token_%',
    'clave.ilike.cf_cuenta_%',
    'clave.ilike.supa_sbp_%',
    'clave.eq.groq_pool',
    'clave.eq.cf_tokens_pool',
    'clave.eq.cf_global_keys_pool',
    'clave.eq.cfk_duenos_asignados_20261114',
    'clave.eq.cfk_reaudit_20261114',
    'clave.eq.hf_token_jaime363_write',
    'clave.eq.hf_token_jaime363_read',
    'clave.eq.hf_token_jaime363_fine',
    'clave.ilike.resend_api_key_%',
    'clave.ilike.cohere_api_key_%',
    'clave.ilike.tavily_api_key_%',
    'clave.ilike.activepieces_api_key_%',
    'clave.ilike.upstash_redis_token_%',
    'clave.ilike.upstash_qstash_token_%',
    'clave.ilike.cronitor_api_key_%',
    'clave.ilike.cronitor_telemetry_key_%',
    'clave.ilike.github_models_token_%',
    'clave.ilike.betterstack_api_key_%',
    'clave.ilike.betterstack_telemetry_key_%',
    'clave.ilike.aiven_api_token_%',
    'clave.ilike.aiven_conn_%',
    'clave.ilike.tidb_conn_%',
    'clave.ilike.atlas_conn_%',
    'clave.ilike.firebase_api_key_%',
    'clave.ilike.firebase_sa_key_%',
    'clave.ilike.uptimerobot_api_key_%',
    'clave.ilike.ably_api_key_%',
    'clave.ilike.pusher_app_%',
    'clave.ilike.elevenlabs_api_key_%',
    'clave.ilike.sambanova_api_key_%',
    'clave.ilike.brevo_api_key_%',
    'clave.ilike.neon_api_key_%',
    'clave.ilike.neon_conn_%',
    'clave.eq.sambanova_pool',
    'clave.eq.cohere_pool',
    'clave.eq.deepseek_pool', // v3.4: el reordenador lo necesita en el mapa
  ].join(',');
  const r = await sbGet(env, base, anon, `relay_config?or=${encodeURIComponent(`(${ors})`)}&select=clave,valor&limit=1000`);
  if (!r.ok) throw new Error(`leer relay_config ${base}: HTTP ${r.status}`);
  return (await r.json()) as { clave: string; valor: unknown }[];
}

// ---- Carga de pools ----

function comoTexto(v: unknown): string | null {
  if (typeof v === 'string') return v;
  return null;
}

// v3.4: un pool es una fila de relay_config cuyo valor es un array JSON
// de valores de clave. `proyecto` dice dónde vive la fila (y por tanto
// si el Worker puede reescribirla: Canada sí, Coord no — ver
// reordenarPools). `elementos` es el orden actual, solo en memoria.
interface PoolFuente {
  fila: string;
  proyecto: 'canada' | 'coord';
  proveedor: Proveedor;
  elementos: string[];
}

function listaDePool(v: unknown): string[] | null {
  let lista: unknown = v;
  if (typeof lista === 'string') {
    try {
      lista = JSON.parse(lista);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(lista)) return null;
  return lista.filter((el): el is string => typeof el === 'string');
}

async function cargarUnidades(env: Env): Promise<{ unidades: Unidad[]; cfkSinEmail: number; porValor: Map<string, Unidad>; pools: PoolFuente[]; excluidosMuertos: number; unidadesAntesExclusion: number }> {
  const porValor = new Map<string, Unidad>();
  let cfkSinEmail = 0;

  function agregar(proveedor: Proveedor, nombre: string, valor: unknown, email?: string) {
    const texto = comoTexto(valor);
    if (!texto || texto.length < 10) return; // vacío o roto: no se prueba
    const ex = porValor.get(texto);
    if (ex) {
      if (!ex.nombres.includes(nombre)) ex.nombres.push(nombre);
      return;
    }
    porValor.set(texto, { proveedor, nombres: [nombre], valor: texto, email });
  }

  // Un valor guardado como lista JSON (o array) aporta un elemento por
  // nombre indexado: `base#1`, `base#2`... Los elementos que no son
  // cadenas plausibles se ignoran.
  function agregarLista(proveedor: Proveedor, nombreBase: string, valor: unknown, prefijo: (s: string) => boolean) {
    let lista: unknown = valor;
    if (typeof lista === 'string') {
      try {
        lista = JSON.parse(lista);
      } catch {
        lista = null;
      }
    }
    if (!Array.isArray(lista)) {
      // No es lista: tratarlo como valor único si pasa el filtro.
      if (typeof valor === 'string' && prefijo(valor)) agregar(proveedor, nombreBase, valor);
      return;
    }
    lista.forEach((el, i) => {
      if (typeof el === 'string' && prefijo(el)) {
        agregar(proveedor, `${nombreBase}#${i + 1}`, el);
      }
    });
  }

  function comoJson(v: unknown): unknown {
    if (typeof v === 'string') {
      try {
        return JSON.parse(v);
      } catch {
        return null;
      }
    }
    return v;
  }

  // Dos lecturas por tanda (una por proyecto); el filtrado por patrón
  // se hace en memoria. Ver leerTodoRelay: 24 lecturas por tanda
  // rompían el límite de subrequests y atascaban el cursor.
  const filasCoord = await leerTodoRelay(env, env.COORD_URL, env.COORD_ANON);
  const filasCan = await leerTodoRelay(env, env.CANADA_URL, env.CANADA_ANON);
  const mapaCoord = new Map(filasCoord.map((r) => [r.clave, r.valor]));
  const mapaCan = new Map(filasCan.map((r) => [r.clave, r.valor]));
  const porPatron = (filas: { clave: string; valor: unknown }[], prefijo: string) =>
    filas.filter((r) => r.clave.startsWith(prefijo));

  // Coord: groq_pool (array JSON en una sola fila) + gemini + openrouter
  const groqRaw = mapaCoord.get('groq_pool') ?? null;
  let groqKeys: string[] = [];
  if (typeof groqRaw === 'string') {
    try {
      groqKeys = JSON.parse(groqRaw) as string[];
    } catch {
      groqKeys = [];
    }
  } else if (Array.isArray(groqRaw)) {
    groqKeys = groqRaw as string[];
  }
  groqKeys.forEach((k, i) => {
    agregar('groq', `groq_pool_${String(i + 1).padStart(2, '0')}`, k);
  });

  // LLM: los patrones se cargan en AMBOS proyectos y sin filtro de
  // nombre (v2): el espejo dejó los mismos valores bajo nombres nuevos
  // (por cuenta, numerados) y cada nombre merece su veredicto. La
  // deduplicación por valor evita probar dos veces lo mismo. Quedan
  // fuera, como en v1: openrouter_k1–k7, openrouter_keys_pool y los
  // pools Venice/Anthropic/Mistral (no coinciden con estos patrones).
  for (const filas of [filasCoord, filasCan]) {
    for (const [prefijo, proveedor] of [
      ['llm_gemini_key', 'gemini'],
      ['llm_openrouter_key', 'openrouter'],
      ['llm_requesty', 'requesty'],
      ['llm_nvidia_key', 'nvidia'],
      ['llm_deepseek_key', 'deepseek'],
      ['llm_sk', 'deepseek'],
    ] as const) {
      for (const r of porPatron(filas, prefijo)) agregar(proveedor, r.clave, r.valor);
    }
  }
  // ---- Vercel (v3) ----
  // llm_vercel_key* en cualquier posición (espejos ext_*) + el nombre viejo
  // llm_venice_key* (guarda valores Vercel, no Venice: no existe ninguna
  // clave Venice real) + vercel_token_*. Se prueba con GET /v2/user.
  for (const filas of [filasCoord, filasCan]) {
    for (const r of filas) {
      if (r.clave.includes('llm_vercel_key') || r.clave.includes('llm_venice_key') || r.clave.startsWith('vercel_token_')) {
        agregar('vercel', r.clave, r.valor);
      }
    }
  }
  // HF Jaime363 (Canada, 3 tokens). Los de Jaime393 en Coord están
  // muertos verificados (401) y no se cargan.
  for (const nombre of ['hf_token_jaime363_write', 'hf_token_jaime363_read', 'hf_token_jaime363_fine']) {
    agregar('hf', nombre, mapaCan.get(nombre) ?? null);
  }

  // ---- Cloudflare: API tokens cfut_ (v2) ----
  // Canada: cf_token_* — el valor real empieza por `cfut`; las filas
  // de metadatos (cf_tokens_total, cf_tokens_vivos,
  // cf_token_kv_write_sha_activo) no pasan el filtro.
  for (const r of porPatron(filasCan, 'cf_token_')) {
    if (typeof r.valor === 'string' && r.valor.startsWith('cfut')) agregar('cloudflare', r.clave, r.valor);
  }
  // Coord: sobres cf_cuenta_<acct8> (JSON {correo, account_full,
  // tokens: [cfut_, ...]}) + cf_tokens_pool (lista de cfut_).
  for (const r of porPatron(filasCoord, 'cf_cuenta_')) {
    const d = comoJson(r.valor) as Record<string, unknown> | null;
    const toks = d && Array.isArray(d.tokens) ? d.tokens : null;
    if (!toks) continue;
    toks.forEach((t, i) => {
      if (typeof t === 'string' && t.startsWith('cfut')) {
        agregar('cloudflare', `${r.clave}_t${String(i + 1).padStart(2, '0')}`, t);
      }
    });
  }
  agregarLista('cloudflare', 'cf_tokens_pool', mapaCoord.get('cf_tokens_pool') ?? null, (s) => s.startsWith('cfut'));

  // ---- Cloudflare: Global API Keys cfk_ del pool (v2) ----
  // La verificación cfk_ exige correo + clave. Los correos salen de
  // los mapas de atribución de Coord; la clave sin correo NO se puede
  // verificar y se cuenta en cfkSinEmail (no se prueba).
  const emailPorCfk = new Map<string, string>();
  const mapa1 = comoJson(mapaCoord.get('cfk_duenos_asignados_20261114') ?? null) as Record<string, unknown> | null;
  const asig1 = mapa1 && typeof mapa1.asignados_y_verificados_4_de_6 === 'object' ? (mapa1.asignados_y_verificados_4_de_6 as Record<string, unknown>) : {};
  for (const [claveCfk, texto] of Object.entries(asig1)) {
    if (typeof texto === 'string') {
      const email = texto.split(' ')[0];
      if (email.includes('@')) emailPorCfk.set(claveCfk, email);
    }
  }
  const mapa2 = comoJson(mapaCoord.get('cfk_reaudit_20261114') ?? null) as Record<string, unknown> | null;
  const vivos2 = mapa2 && typeof mapa2.vivos_mapeados === 'object' ? (mapa2.vivos_mapeados as Record<string, unknown>) : {};
  for (const [email, claveCfk] of Object.entries(vivos2)) {
    if (typeof claveCfk === 'string' && email.includes('@') && !emailPorCfk.has(claveCfk)) {
      emailPorCfk.set(claveCfk, email);
    }
  }
  const poolCfk = mapaCoord.get('cf_global_keys_pool') ?? null;
  let listaCfk: unknown[] = [];
  if (typeof poolCfk === 'string') {
    try {
      listaCfk = JSON.parse(poolCfk) as unknown[];
    } catch {
      listaCfk = [];
    }
  } else if (Array.isArray(poolCfk)) {
    listaCfk = poolCfk;
  }
  listaCfk.forEach((el, i) => {
    if (typeof el !== 'string' || !el.startsWith('cfk_')) return;
    const email = emailPorCfk.get(el);
    if (!email) {
      cfkSinEmail++;
      return;
    }
    agregar('cfk', `cfk_pool_${String(i + 1).padStart(2, '0')}`, el, email);
  });

  // ---- Supabase: PATs supa_sbp_* en Coord y Canada (v2) ----
  // Coord tenía 0 y ahora trae 14 espejados; Canada trae 16 (uno es
  // lista JSON con 2 PATs). Se filtra por prefijo `sbp_`.
  for (const filas of [filasCoord, filasCan]) {
    for (const r of porPatron(filas, 'supa_sbp_')) {
      agregarLista('supabase', r.clave, r.valor, (s) => s.startsWith('sbp_'));
    }
  }

  // ---- Fase 2a (v3.3, 2026-12-05): servicios cosechados 2026-12-03/04/05 ----
  // 235 nombres en Canada relay_config (verificado en vivo 2026-12-05, dos
  // listados por prefijo + eq puntuales; Coord trae 0 de estos prefijos).
  // Cada prefijo carga por nombre en AMBOS proyectos; la deduplicación por
  // valor evita probar dos veces lo mismo (Resend y Cohere colapsan las
  // variantes con puntos: mismo valor, dos nombres, una sola prueba).
  // Cohere: 10 filas (jaimepvicente, sin jaimepviccente — colapso SÉ);
  // dieguito/dereckcito llevan la fila SIN vg16. SambaNova: 11 filas CON
  // vg16 (dieguitovg16, dereckcitovg16). Cronitor API trae 12 (extra
  // jaime.p.viccente con puntos); Cronitor telemetry 9 (faltan
  // jaimepvicente y jaimepviccente); GitHub Models 10 (falta
  // tabletonephantom); Brevo 4; Neon 1+1. Esos huecos son del frente de
  // registro, no del vigilante: aquí solo se cubre lo que existe.
  for (const filas of [filasCoord, filasCan]) {
    for (const [prefijo, proveedor] of [
      ['resend_api_key_', 'resend'],
      ['tavily_api_key_', 'tavily'],
      ['activepieces_api_key_', 'activepieces'],
      ['cronitor_api_key_', 'cronitor'],
      ['github_models_token_', 'github_models'],
      ['betterstack_api_key_', 'betterstack'],
      ['aiven_api_token_', 'aiven'],
      ['uptimerobot_api_key_', 'uptimerobot'],
      ['ably_api_key_', 'ably'],
      ['pusher_app_', 'pusher'],
      ['elevenlabs_api_key_', 'elevenlabs'],
      ['brevo_api_key_', 'brevo'],
      ['neon_api_key_', 'neon'],
      ['cohere_api_key_', 'cohere'],
      ['sambanova_api_key_', 'sambanova'],
    ] as const) {
      for (const r of porPatron(filas, prefijo)) agregar(proveedor, r.clave, r.valor);
    }
  }
  // Pools Fase 1a (Canada): sus valores duplican las filas individuales,
  // así que cada elemento añade su nombre `pool#N` a la misma unidad (una
  // sola prueba por valor, veredicto para ambos nombres). groq_pool y
  // deepseek_pool quedan FUERA (fuera de alcance).
  agregarLista('cohere', 'cohere_pool', mapaCan.get('cohere_pool') ?? mapaCoord.get('cohere_pool') ?? null, (s) => s.length >= 10);
  agregarLista('sambanova', 'sambanova_pool', mapaCan.get('sambanova_pool') ?? mapaCoord.get('sambanova_pool') ?? null, (s) => s.length >= 10);

  // ---- Sin verificador conocido (v3.3): se registran, sin llamada ----
  // Upstash Redis/QStash: /ping y /v2/topics quedaron PENDIENTES en la
  // cosecha (sin verificación en vivo); el token Redis además no trae su
  // host en relay_config. Cronitor/BetterStack telemetry: claves de
  // ingesta sin endpoint de lectura verificado. aiven_conn/tidb_conn/
  // atlas_conn/neon_conn: connection strings (sin TCP desde un Worker).
  // firebase_api_key: solo guardada, sin verificación. firebase_sa_key:
  // service account sin verificador en la cosecha. Todas quedan en
  // sin_veredicto con nota 'sin_verificador' (ver ejecutarTanda): nunca
  // se inventa un endpoint ni un veredicto.
  for (const filas of [filasCoord, filasCan]) {
    for (const [prefijo, proveedor] of [
      ['upstash_redis_token_', 'upstash_redis'],
      ['upstash_qstash_token_', 'upstash_qstash'],
      ['cronitor_telemetry_key_', 'cronitor_telemetry'],
      ['betterstack_telemetry_key_', 'betterstack_telemetry'],
      ['aiven_conn_', 'conn'],
      ['tidb_conn_', 'conn'],
      ['atlas_conn_', 'conn'],
      ['neon_conn_', 'conn'],
      ['firebase_api_key_', 'firebase'],
      ['firebase_sa_key_', 'firebase_sa'],
    ] as const) {
      for (const r of porPatron(filas, prefijo)) agregar(proveedor, r.clave, r.valor);
    }
  }

  // Orden determinista: proveedor, luego primer nombre. El cursor indexa esta lista.
  const unidadesTodas = [...porValor.values()].sort((a, b) =>
    a.proveedor === b.proveedor
      ? a.nombres[0].localeCompare(b.nombres[0])
      : a.proveedor.localeCompare(b.proveedor),
  );

  // ---- Exclusión de muertos consolidados (v3.5) ----
  // Los nombres con veredicto `muerto` en tokens_estado no se sondean:
  // su contador de fallos crecía en cada vuelta por re-pruebas del
  // propio vigilante (p. ej. supa_sbp_fcdbe145, 23 fallos). La exclusión
  // es DINÁMICA: se lee tokens_estado en cada tanda; si un veredicto
  // cambia de `muerto`, el nombre vuelve al sondeo solo. Si la lectura
  // falla, se sondea todo (fail-open). Solo se filtra la lista de
  // sondeo; porValor queda intacto para el reordenador v3.4.
  let muertos = new Set<string>();
  try {
    const rMuertos = await sbGet(env, env.CANADA_URL, env.CANADA_ANON, 'tokens_estado?select=clave&estado=eq.muerto&limit=1000');
    if (rMuertos.ok) {
      const filasMuertas = (await rMuertos.json()) as { clave: string }[];
      for (const f of filasMuertas) muertos.add(f.clave);
    }
  } catch {
    // fail-open: sin lista de muertos se sondea todo
  }
  let excluidosMuertos = 0;
  const unidades: Unidad[] = [];
  for (const u of unidadesTodas) {
    const nombresVivos = u.nombres.filter((n) => !muertos.has(n));
    excluidosMuertos += u.nombres.length - nombresVivos.length;
    if (nombresVivos.length === 0) continue;
    unidades.push({ ...u, nombres: nombresVivos });
  }
  const unidadesAntesExclusion = unidadesTodas.length;

  // v3.4: pools que el reordenador ordena (ver reordenarPools). groq_pool
  // vive en Coord (el Worker solo lo lee); cohere/sambanova/deepseek en
  // Canada (con fallback a Coord si la fila falta allí). deepseek_pool
  // no se sondea elemento a elemento (fuera de alcance en v3.3), pero
  // sus valores duplican llm_deepseek_key* y el mapa porValor los cubre
  // para puntuar; sin datos, el orden queda estable.
  const pools: PoolFuente[] = [];
  const groqPool = listaDePool(mapaCoord.get('groq_pool') ?? null);
  if (groqPool) pools.push({ fila: 'groq_pool', proyecto: 'coord', proveedor: 'groq', elementos: groqPool });
  for (const [fila, proveedor] of [
    ['cohere_pool', 'cohere'],
    ['sambanova_pool', 'sambanova'],
    ['deepseek_pool', 'deepseek'],
  ] as const) {
    const lista = listaDePool(mapaCan.get(fila) ?? mapaCoord.get(fila) ?? null);
    if (lista) pools.push({ fila, proyecto: (mapaCan.get(fila) != null ? 'canada' : 'coord') as 'canada' | 'coord', proveedor, elementos: lista });
  }

  return { unidades, cfkSinEmail, porValor, pools, excluidosMuertos, unidadesAntesExclusion };
}

// ---- Pruebas por proveedor (solo lectura, models/ o equivalente) ----

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

interface Prueba {
  http: number | null;
  latencia_ms: number | null;
  transporte: boolean; // timeout o corte de red (reintentable una vez)
  esWaf: boolean; // 403 firmado por Cloudflare
  body: string | null; // primeros bytes de la respuesta (solo se lee; nunca se guarda)
  nota?: string; // veredicto forzado sin llamada (p. ej. pusher_json_invalido)
  cuota_restante?: number | null; // OpenRouter: limit - usage de /auth/key (v3.4)
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function probar(
  proveedor: Proveedor,
  valor: string,
  email?: string,
): Promise<Prueba> {
  let url = '';
  let method = 'GET';
  let body: string | undefined;
  const headers: Record<string, string> = {};
  if (proveedor === 'groq') {
    url = 'https://api.groq.com/openai/v1/models';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'gemini') {
    url = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1';
    headers['x-goog-api-key'] = valor;
  } else if (proveedor === 'openrouter') {
    url = 'https://openrouter.ai/api/v1/auth/key';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'requesty') {
    url = 'https://router.requesty.ai/v1/models';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'nvidia') {
    url = 'https://integrate.api.nvidia.com/v1/models';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'deepseek') {
    url = 'https://api.deepseek.com/v1/models';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'cloudflare') {
    // tokens/verify distingue token válido (200 + success + active)
    // de token inválido (400/401/403); es el veredicto entero.
    url = 'https://api.cloudflare.com/client/v4/user/tokens/verify';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'cfk') {
    // Global API Key: solo se verifica con su correo (GET /accounts).
    url = 'https://api.cloudflare.com/client/v4/accounts';
    headers['X-Auth-Email'] = email ?? '';
    headers['X-Auth-Key'] = valor;
  } else if (proveedor === 'supabase') {
    // PAT: listar proyectos es solo lectura y basta para la viveza.
    url = 'https://api.supabase.com/v1/projects';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'vercel') {
    // Token Vercel: GET /v2/user es solo lectura y basta para la viveza.
    url = 'https://api.vercel.com/v2/user';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'sambanova') {
    // Fase 1a: GET /v1/models 200 en 11/11. Es un listado, no una
    // inferencia: no consume la cuota de 20 req/día por modelo.
    url = 'https://api.sambanova.ai/v1/models';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'cohere') {
    // Fase 1a: POST /v2/chat command-a-03-2025, micro-llamada
    // (max_tokens 5), 200 en 10/10. ~4 llamadas/día por clave en la
    // vuelta del vigilante, lejos del trial ~1000/mes por cuenta.
    url = 'https://api.cohere.com/v2/chat';
    headers.Authorization = `Bearer ${valor}`;
    headers['Content-Type'] = 'application/json';
    method = 'POST';
    body = JSON.stringify({ model: 'command-a-03-2025', messages: [{ role: 'user', content: 'hi' }], max_tokens: 5 });
  } else if (proveedor === 'resend') {
    // GET /domains: 200 vivo; 401 restricted_api_key = clave VIVA de
    // solo-envío (cosecha 2026-12-03 + sonda v3.3: 401 con la marca en el
    // cuerpo). Nunca se envía un correo de prueba (escritura).
    url = 'https://api.resend.com/domains';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'tavily') {
    // Micro-búsqueda real: POST /search 200 en la cosecha (1 resultado).
    // Cuesta 1 crédito por llamada (free 1000/mes por cuenta).
    url = 'https://api.tavily.com/search';
    headers.Authorization = `Bearer ${valor}`;
    headers['Content-Type'] = 'application/json';
    method = 'POST';
    body = JSON.stringify({ query: 'test', max_results: 1 });
  } else if (proveedor === 'activepieces') {
    // GET /api/v1/projects 200 en la cosecha.
    url = 'https://cloud.activepieces.com/api/v1/projects';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'cronitor') {
    // GET /api/monitors 200 en la cosecha. Cronitor autentica con HTTP
    // Basic y la API key como usuario (sonda v3.3: Basic 200).
    url = 'https://cronitor.io/api/monitors';
    headers.Authorization = `Basic ${btoa(`${valor}:`)}`;
  } else if (proveedor === 'github_models') {
    // PAT fine-grained models:read: GET api.github.com/user 200 en la
    // cosecha. (La micro-llamada a models.github.ai NO fue verificable.)
    url = 'https://api.github.com/user';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'betterstack') {
    // GET uptime.betterstack.com/api/v2/monitors 200 en la cosecha.
    url = 'https://uptime.betterstack.com/api/v2/monitors';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'aiven') {
    // GET api.aiven.io/v1/project 200 en la cosecha.
    url = 'https://api.aiven.io/v1/project';
    headers.Authorization = `Bearer ${valor}`;
  } else if (proveedor === 'uptimerobot') {
    // POST /v2/getAccountDetails 200 + stat ok en la cosecha. La API v2
    // devuelve HTTP 200 también con clave inválida: el veredicto vive en
    // el cuerpo (ver clasificar). Form-urlencoded, como documenta la API.
    url = 'https://api.uptimerobot.com/v2/getAccountDetails';
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    method = 'POST';
    body = `api_key=${encodeURIComponent(valor)}`;
  } else if (proveedor === 'ably') {
    // GET /channels?key= 200 en la cosecha (canal my-first-chan).
    url = `https://rest.ably.io/channels?key=${encodeURIComponent(valor)}`;
  } else if (proveedor === 'pusher') {
    // GET /channels con firma HMAC-SHA256 200 {"channels":{}} en la
    // cosecha y en la sonda v3.3. El valor es JSON {app_id, key, secret,
    // cluster}; si no parsea, sin veredicto (nunca se inventa la firma).
    let cred: { app_id?: unknown; key?: unknown; secret?: unknown; cluster?: unknown };
    try {
      cred = JSON.parse(valor) as { app_id?: unknown; key?: unknown; secret?: unknown; cluster?: unknown };
    } catch {
      return { http: null, latencia_ms: null, transporte: false, esWaf: false, body: null, nota: 'pusher_json_invalido' };
    }
    const appId = String(cred.app_id ?? '');
    const pkey = String(cred.key ?? '');
    const psecret = String(cred.secret ?? '');
    const cluster = String(cred.cluster ?? '');
    if (!appId || !pkey || !psecret || !cluster) {
      return { http: null, latencia_ms: null, transporte: false, esWaf: false, body: null, nota: 'pusher_json_invalido' };
    }
    const ts = Math.floor(Date.now() / 1000);
    const qs = `auth_key=${pkey}&auth_timestamp=${ts}&auth_version=1.0`;
    const sig = await hmacSha256Hex(psecret, `GET\n/apps/${appId}/channels\n${qs}`);
    url = `https://api-${cluster}.pusher.com/apps/${appId}/channels?${qs}&auth_signature=${sig}`;
  } else if (proveedor === 'elevenlabs') {
    // GET /v1/user con xi-api-key 200 en la cosecha.
    url = 'https://api.elevenlabs.io/v1/user';
    headers['xi-api-key'] = valor;
  } else if (proveedor === 'brevo') {
    // GET /v3/account con api-key 200 (×3) en la cosecha.
    url = 'https://api.brevo.com/v3/account';
    headers['api-key'] = valor;
  } else if (proveedor === 'neon') {
    // GET /v2/users/me 200 en la cosecha.
    url = 'https://console.neon.tech/api/v2/users/me';
    headers.Authorization = `Bearer ${valor}`;
  } else {
    url = 'https://huggingface.co/api/whoami-v2';
    headers.Authorization = `Bearer ${valor}`;
  }

  for (let intento = 0; intento < 2; intento++) {
    const t0 = Date.now();
    try {
      const r = await fetch(url, {
        headers,
        method,
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      // Consumir el cuerpo para cerrar la conexión; el contenido no se guarda.
      const texto = await r.text().catch(() => '');
      const latencia = Date.now() - t0;
      let esWaf = false;
      if (r.status === 403) {
        // La firma Cloudflare 1010 vive en el cuerpo; ya lo consumimos
        // arriba sin guardarlo. Un 403 de Groq desde la nube suele ser WAF.
        esWaf = proveedor === 'groq';
      }
      // v3.4: OpenRouter expone cuota en el mismo /auth/key de la sonda
      // ({usage, limit}); se extrae sin llamada extra. Otros proveedores
      // no exponen cuota por endpoint gratis: para ellos manda el 429.
      let cuotaRestante: number | null = null;
      if (proveedor === 'openrouter' && r.status === 200) {
        try {
          const b = JSON.parse(texto) as { data?: { usage?: unknown; limit?: unknown } };
          const usage = b?.data?.usage;
          const limit = b?.data?.limit;
          if (typeof usage === 'number' && typeof limit === 'number' && limit > 0) {
            cuotaRestante = Math.max(0, limit - usage);
          }
        } catch {
          cuotaRestante = null;
        }
      }
      return { http: r.status, latencia_ms: latencia, transporte: false, esWaf, body: texto.slice(0, 600), cuota_restante: cuotaRestante };
    } catch {
      if (intento === 0) continue; // 1 reintento solo por timeout/transporte
      return { http: null, latencia_ms: null, transporte: true, esWaf: false, body: null };
    }
  }
  return { http: null, latencia_ms: null, transporte: true, esWaf: false, body: null };
}

function clasificar(proveedor: Proveedor, p: Prueba): { estado: Veredicto['estado']; nota: string } {
  if (p.nota) return { estado: 'sin_veredicto', nota: p.nota };
  if (p.transporte || p.http === null) return { estado: 'sin_veredicto', nota: 'transporte' };
  if (p.http === 429) return { estado: 'sin_veredicto', nota: 'rate_limit_429' };
  if (proveedor === 'resend') {
    // GET /domains con clave válida de solo-envío da 401 restricted_api_key
    // (cosecha 2026-12-03 + sonda v3.3): es una clave VIVA restringida, no
    // muerta. Solo los dos casos nombrados deciden; cualquier otro 401
    // queda sin veredicto (nunca muerte por un cuerpo no reconocido).
    if (p.http === 200) return { estado: 'vivo', nota: 'ok' };
    if (p.http === 401) {
      if ((p.body ?? '').includes('restricted_api_key')) return { estado: 'vivo', nota: 'send_only_restricted' };
      if ((p.body ?? '').includes('invalid')) return { estado: 'muerto', nota: 'http_401' };
      return { estado: 'sin_veredicto', nota: 'http_401_sin_marca' };
    }
    return { estado: 'sin_veredicto', nota: `http_${p.http}` };
  }
  if (proveedor === 'uptimerobot') {
    // La API v2 devuelve HTTP 200 también con clave inválida; el veredicto
    // vive en el cuerpo: stat ok → viva; stat fail → muerta (cosecha
    // 2026-12-04 + sonda v3.3: 200 + stat ok). Sin marca, sin veredicto.
    if (p.http === 200) {
      const plano = (p.body ?? '').replace(/\s/g, '');
      if (plano.includes('"stat":"ok"')) return { estado: 'vivo', nota: 'ok' };
      if (plano.includes('"stat":"fail"')) return { estado: 'muerto', nota: 'http_200_stat_fail' };
      return { estado: 'sin_veredicto', nota: 'uptimerobot_respuesta_inesperada' };
    }
    return { estado: 'sin_veredicto', nota: `http_${p.http}` };
  }
  if (proveedor === 'cloudflare') {
    // tokens/verify es un endpoint de verificación: un 4xx es un
    // token inválido (observado 400/401 en tokens viejos del barrido;
    // 403 = error 9109), no un WAF ni un contrato.
    if (p.http === 200) {
      try {
        const b = JSON.parse(p.body ?? '') as { success?: boolean; result?: { status?: string } };
        if (b.success === true) {
          const st = b.result?.status;
          if (st === 'active') return { estado: 'vivo', nota: 'ok' };
          if (typeof st === 'string') return { estado: 'muerto', nota: `cf_estado_${st}` };
        }
      } catch {
        // cuerpo no-JSON con 200: sin veredicto, no se inventa nada
      }
      return { estado: 'sin_veredicto', nota: 'cf_respuesta_inesperada' };
    }
    if (p.http === 400 || p.http === 401 || p.http === 403) {
      return { estado: 'muerto', nota: `http_${p.http}_token_invalido` };
    }
    return { estado: 'sin_veredicto', nota: `http_${p.http}` };
  }
  if (proveedor === 'cfk') {
    // GET /accounts con clave inválida da 403 (2 rotadas del pool
    // dieron 403 en el barrido); 401, lo mismo.
    if (p.http === 200) return { estado: 'vivo', nota: 'ok' };
    if (p.http === 401 || p.http === 403) return { estado: 'muerto', nota: `http_${p.http}_clave_invalida` };
    return { estado: 'sin_veredicto', nota: `http_${p.http}` };
  }
  if (proveedor === 'supabase') {
    // GET /v1/projects con PAT inválido da 401 (observado en
    // supa_sbp_fcdbe145). Un 403 es contrato, no muerte.
    if (p.http === 200) return { estado: 'vivo', nota: 'ok' };
    if (p.http === 401) return { estado: 'muerto', nota: 'http_401_pat_invalido' };
    return { estado: 'sin_veredicto', nota: `http_${p.http}` };
  }
  if (proveedor === 'vercel') {
    // GET /v2/user con token inválido da 401 o 403 (key17: 403 con
    // error.code forbidden / invalidToken, 6/6). Un 403 aquí SÍ es muerte,
    // al contrario que en el resto de proveedores (contrato/WAF).
    if (p.http === 200) return { estado: 'vivo', nota: 'ok' };
    if (p.http === 401 || p.http === 403) return { estado: 'muerto', nota: `http_${p.http}_token_invalido` };
    return { estado: 'sin_veredicto', nota: `http_${p.http}` };
  }
  if (p.http === 200) return { estado: 'vivo', nota: 'ok' };
  if (p.http === 401) return { estado: 'muerto', nota: 'http_401' };
  if (p.http === 400) return { estado: 'sin_veredicto', nota: 'http_400_formato' };
  if (p.http === 403) {
    return { estado: 'sin_veredicto', nota: p.esWaf ? 'bloqueo_waf' : 'http_403_contrato' };
  }
  return { estado: 'sin_veredicto', nota: `http_${p.http}` };
}

// ---- Escritura de veredictos (Canada) ----

// v3.1: UN upsert por lotes en vez de un POST por nombre. Un POST por
// nombre consumía un subrequest por nombre y las tandas con muchos
// espejos (Vercel: 34 nombres en 12 unidades) llegaban a 50 subrequests
// antes del gossip; el gossip y el cursor no se escribían nunca y la
// tanda se repetía (2026-12-02). OJO PostgREST: un bulk insert exige
// las MISMAS claves en todos los objetos (PGRST102 "All object keys
// must match") — por eso se agrupa por estado (vivo/muerto/sin_veredicto,
// cada grupo con sus claves uniformes; 3 POST como máximo) en vez de
// mandar un solo array mezclado, y NO se rellenan con null las claves
// que no aplican (un null en upsert borraría el ultimo_ok/ultimo_fallo
// guardado).
async function escribirVeredictos(
  env: Env,
  veredictos: Veredicto[],
  prevFallos: Map<string, number>,
): Promise<void> {
  if (veredictos.length === 0) return;
  const ahora = new Date().toISOString();
  const grupos: Record<string, Record<string, unknown>[]> = { vivo: [], muerto: [], sin_veredicto: [] };
  for (const v of veredictos) {
    const prev = prevFallos.get(v.clave) ?? 0;
    const fila: Record<string, unknown> = {
      clave: v.clave,
      tipo: v.tipo,
      estado: v.estado,
      ts: ahora,
      latencia_ms: v.latencia_ms,
    };
    if (v.estado === 'vivo') {
      fila.ultimo_ok = ahora;
      fila.fallos_consecutivos = 0;
    } else if (v.estado === 'muerto') {
      fila.ultimo_fallo = ahora;
      fila.fallos_consecutivos = prev + 1;
    } else {
      fila.fallos_consecutivos = prev; // sin veredicto: no cuenta como fallo
    }
    grupos[v.estado].push(fila);
  }
  // Un POST por grupo (claves uniformes dentro del grupo); en trozos de
  // 100 filas por si una tanda futura crece; hoy son 3 POST como máximo.
  for (const [estado, filas] of Object.entries(grupos)) {
    for (let i = 0; i < filas.length; i += 100) {
      const trozo = filas.slice(i, i + 100);
      const r = await sbWrite(env, 'tokens_estado?on_conflict=clave', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(trozo),
      });
      if (!r.ok) {
        const detalle = await r.text().catch(() => '');
        throw new Error(`escribir tokens_estado ${estado} (${trozo.length} filas): HTTP ${r.status} ${detalle.slice(0, 120)}`);
      }
    }
  }
}

// ---- Escritura doble (v3.2, frente 28) ----

// Cada veredicto de la tanda se escribe ADEMÁS en Canada `veredictos_frente`
// (tabla aditiva del frente 26; tokens_estado no se toca). PK (clave, frente):
// el UPSERT guarda el ÚLTIMO veredicto de este frente por clave, que es lo
// que usa la regla de muerte multi-frente (§5 de
// veredictos_frente_20261202.md).
//
// Mapeo Veredicto -> veredicto por frente (desde {estado, http, nota}):
//  - vivo → 'viva', codes [200].
//  - muerto → 'invalida_401', codes [http]. El clasificar del vigilante
//    solo marca muerto con códigos de token inválido (401 en LLM/HF/
//    Supabase, 401/403 en Vercel con la excepción documentada, 400/401/
//    403 en cloudflare/cfk): NUNCA un 403 genérico.
//  - sin_veredicto, nota 'rate_limit_429' u 'omitido_429' → 'rate_limit',
//    codes [429] o [] si omitido (http null: no se probó).
//  - sin_veredicto, http 403 → 'bloqueada_frente', codes [403]. ¡Nunca
//    muerte por un 403! (Groq desde el Worker: WAF/IP del frente.)
//  - sin_veredicto, http 400 u otro → 'sin_veredicto', codes [http].
//  - sin_veredicto, transporte (http null) → 'sin_veredicto', codes [].
// El vigilante prueba una vez por unidad (con 1 reintento solo por
// transporte): codes lleva lo que vio, sin inventar repeticiones.
//
// Best-effort: el llamador envuelve en try/catch; si falla, el error va a
// `errores` y al log, y la ronda SIGUE (gossip y cursor se escriben igual).
// Coste: 1 POST por tanda (trozos de 100 filas), ~22 subrequests en total.
const FRENTE_VIGILANTE = 'vigilante-worker';

function mapearVeredictoFrente(v: Veredicto): { veredicto: string; codes: number[] } {
  if (v.estado === 'vivo') return { veredicto: 'viva', codes: [200] };
  if (v.estado === 'muerto') return { veredicto: 'invalida_401', codes: v.http !== null ? [v.http] : [] };
  if (v.nota === 'rate_limit_429') return { veredicto: 'rate_limit', codes: [429] };
  if (v.nota === 'omitido_429') return { veredicto: 'rate_limit', codes: [] };
  if (v.http === 403) return { veredicto: 'bloqueada_frente', codes: [403] };
  if (v.http !== null) return { veredicto: 'sin_veredicto', codes: [v.http] };
  return { veredicto: 'sin_veredicto', codes: [] };
}

async function escribirVeredictosFrente(env: Env, veredictos: Veredicto[]): Promise<number> {
  if (veredictos.length === 0) return 0;
  const ahora = new Date().toISOString();
  // Claves uniformes en TODAS las filas (PGRST102): {clave, frente,
  // veredicto, codes, ts}. Sin agrupar por veredicto: el upsert es por
  // (clave, frente) y el array mezclado vale.
  const filas: Record<string, unknown>[] = veredictos.map((v) => {
    const m = mapearVeredictoFrente(v);
    return { clave: v.clave, frente: FRENTE_VIGILANTE, veredicto: m.veredicto, codes: m.codes, ts: ahora };
  });
  for (let i = 0; i < filas.length; i += 100) {
    const trozo = filas.slice(i, i + 100);
    const r = await sbWrite(env, 'veredictos_frente?on_conflict=clave,frente', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(trozo),
    });
    if (!r.ok) {
      const detalle = await r.text().catch(() => '');
      throw new Error(`escribir veredictos_frente (${trozo.length} filas): HTTP ${r.status} ${detalle.slice(0, 120)}`);
    }
  }
  return filas.length;
}

async function escribirGossip(
  env: Env,
  resumen: Record<string, unknown>,
): Promise<void> {
  const r = await sbWrite(env, 'gossip_log', {
    method: 'POST',
    body: JSON.stringify({
      origen: ORIGEN,
      tipo: TIPO_GOSSIP,
      payload: resumen,
      confianza: 0.95,
    }),
  });
  if (!r.ok) {
    const detalle = await r.text().catch(() => '');
    throw new Error(`escribir gossip: HTTP ${r.status} ${detalle.slice(0, 120)}`);
  }
}

async function escribirCursor(
  env: Env,
  cursor: Record<string, unknown>,
  clave: string,
): Promise<void> {
  const r = await sbWrite(env, 'relay_config?on_conflict=clave', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ clave, valor: cursor }),
  });
  if (!r.ok) {
    const detalle = await r.text().catch(() => '');
    throw new Error(`escribir cursor ${clave}: HTTP ${r.status} ${detalle.slice(0, 120)}`);
  }
}

// ---- Reordenador de pools por cuota (v3.4, frente F1.3) ----

// Tras cada tanda, reordena cada array de pool poniendo primero las
// claves con más cuota restante y las 401 confirmadas al final. NUNCA
// toca los valores, solo el orden. Regla leer-antes-de-escribir para
// arrays (excepción vigente): leer → verificar que todos los elementos
// viejos se preservan → escribir el nuevo orden → re-leer y comparar
// conjuntos; si la re-lectura difiere, el reorden se marca fallido.
//
// Dónde vive el nuevo orden (decisión verificada en vivo 2026-12-07):
// el Worker escribe en Canada relay_config con CANADA_SECRET (el mismo
// permiso que ya escribe el cursor `vigilante_claves_cursor`), así que
// los pools de Canada se reescriben EN SU FILA. groq_pool vive en
// Coord, donde el Worker solo tiene COORD_ANON (lectura): su orden se
// publica en una fila ADITIVA de Canada `pool_orden_groq_pool` (mismo
// formato: array JSON de valores) y los consumidores pueden aplicarlo.
// Nunca se escribe en Coord desde el Worker (no hay secreto Coord).
//
// Puntuación por elemento (valor → unidad porValor → sus nombres):
//   muerto: algún nombre con estado 'muerto' en tokens_estado o
//     'muerto' en la tanda → último grupo (401 confirmado).
//   n429: 429 recientes (veredictos_frente rate_limit últimos 7 días,
//     una fila por clave) + 429 de la propia tanda → más 429, más atrás.
//   cuota: OpenRouter limit-usage de la sonda (null = desconocida,
//     se trata como 0: detrás de las de cuota conocida positiva).
//   fallos: máx. fallos_consecutivos de sus nombres.
//   Estable: a igualdad de todo, conserva el orden actual.

const DIAS_429 = 7;

interface ResumenReorden {
  pool: string;
  proyecto: string;
  elementos: number;
  cambiado: boolean;
  preservado: boolean;
  destino: string; // 'fila_pool' | 'pool_orden_<fila>' | 'ninguno'
  motivo: string; // 'orden_optimo' | 'reordenado' | 'sin_cambios' | 'verificacion_fallo' | 'escritura_fallo' | 'lectura_fallo'
}

async function leerRateLimitReciente(env: Env): Promise<Set<string>> {
  const desde = new Date(Date.now() - DIAS_429 * 24 * 60 * 60 * 1000).toISOString();
  const r = await sbGet(
    env,
    env.CANADA_URL,
    env.CANADA_ANON,
    `veredictos_frente?frente=eq.${FRENTE_VIGILANTE}&veredicto=eq.rate_limit&ts=gte.${encodeURIComponent(desde)}&select=clave&limit=1000`,
  );
  if (!r.ok) throw new Error(`leer rate_limit recientes: HTTP ${r.status}`);
  const rows = (await r.json()) as { clave: string }[];
  return new Set(rows.map((row) => row.clave));
}

function mismoConjunto(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

async function reordenarPools(
  env: Env,
  args: {
    porValor: Map<string, Unidad>;
    pools: PoolFuente[];
    prevEstados: Map<string, string>;
    prevFallos: Map<string, number>;
    veredictos: Veredicto[];
    errores: string[];
  },
): Promise<ResumenReorden[]> {
  const { porValor, pools, prevEstados, prevFallos, veredictos, errores } = args;
  let rateReciente = new Set<string>();
  try {
    rateReciente = await leerRateLimitReciente(env);
  } catch (e) {
    // Sin historial 429 no se inventa nada: se puntúa solo con la tanda.
    errores.push(`reorden: sin historial 429 (${String((e as Error)?.message ?? e).slice(0, 120)})`);
  }

  const veredictoPorNombre = new Map<string, Veredicto>();
  for (const v of veredictos) veredictoPorNombre.set(v.clave, v);

  const resumenes: ResumenReorden[] = [];
  for (const pool of pools) {
    const actual = pool.elementos;
    const puntuados = actual.map((valor, idx) => {
      const unidad = porValor.get(valor);
      const nombres = unidad ? unidad.nombres : [];
      const muerto =
        nombres.some((n) => prevEstados.get(n) === 'muerto') ||
        nombres.some((n) => veredictoPorNombre.get(n)?.estado === 'muerto');
      let n429 = nombres.filter((n) => rateReciente.has(n)).length;
      let cuota: number | null = null;
      let fallos = 0;
      for (const n of nombres) {
        const v = veredictoPorNombre.get(n);
        if (v && (v.nota === 'rate_limit_429' || v.nota === 'omitido_429')) n429++;
        if (v && typeof v.cuota_restante === 'number') {
          cuota = cuota === null ? v.cuota_restante : Math.min(cuota, v.cuota_restante);
        }
        fallos = Math.max(fallos, prevFallos.get(n) ?? 0);
      }
      return { valor, idx, muerto, n429, cuota, fallos };
    });
    const ordenados = [...puntuados].sort((a, b) => {
      if (a.muerto !== b.muerto) return a.muerto ? 1 : -1;
      if (a.n429 !== b.n429) return a.n429 - b.n429;
      const qa = a.cuota ?? 0;
      const qb = b.cuota ?? 0;
      if (qa !== qb) return qb - qa;
      if (a.fallos !== b.fallos) return a.fallos - b.fallos;
      return a.idx - b.idx;
    });
    const nuevoOrden = ordenados.map((p) => p.valor);
    const cambiado = JSON.stringify(nuevoOrden) !== JSON.stringify(actual);
    if (!cambiado) {
      resumenes.push({ pool: pool.fila, proyecto: pool.proyecto, elementos: actual.length, cambiado: false, preservado: true, destino: 'ninguno', motivo: 'orden_optimo' });
      continue;
    }

    // Escritura: Canada → la fila del pool; Coord → fila aditiva
    // pool_orden_<fila> en Canada (mismo formato, array JSON).
    const destinoFila = pool.proyecto === 'canada' ? pool.fila : `pool_orden_${pool.fila}`;
    const destino = pool.proyecto === 'canada' ? 'fila_pool' : `pool_orden_${pool.fila}`;
    try {
      const r = await sbWrite(env, 'relay_config?on_conflict=clave', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ clave: destinoFila, valor: JSON.stringify(nuevoOrden) }),
      });
      if (!r.ok) {
        const detalle = await r.text().catch(() => '');
        throw new Error(`escribir ${destinoFila}: HTTP ${r.status} ${detalle.slice(0, 120)}`);
      }
    } catch (e) {
      const msg = String((e as Error)?.message ?? e).slice(0, 200);
      errores.push(`reorden ${pool.fila}: ${msg}`);
      resumenes.push({ pool: pool.fila, proyecto: pool.proyecto, elementos: actual.length, cambiado: true, preservado: false, destino, motivo: 'escritura_fallo' });
      continue;
    }

    // Re-lectura de verificación: conjunto preservado + orden aplicado.
    try {
      const releido = await leerFilaRelay(env, env.CANADA_URL, env.CANADA_ANON, destinoFila);
      const lista = listaDePool(releido);
      const preservado = lista !== null && mismoConjunto(lista, actual);
      const ordenAplicado = lista !== null && JSON.stringify(lista) === JSON.stringify(nuevoOrden);
      if (!preservado || !ordenAplicado) {
        errores.push(`reorden ${pool.fila}: re-lectura no coincide (preservado=${preservado}, orden=${ordenAplicado})`);
      }
      resumenes.push({ pool: pool.fila, proyecto: pool.proyecto, elementos: actual.length, cambiado: true, preservado: preservado && ordenAplicado, destino, motivo: preservado && ordenAplicado ? 'reordenado' : 'verificacion_fallo' });
    } catch (e) {
      const msg = String((e as Error)?.message ?? e).slice(0, 200);
      errores.push(`reorden ${pool.fila}: re-lectura fallo: ${msg}`);
      resumenes.push({ pool: pool.fila, proyecto: pool.proyecto, elementos: actual.length, cambiado: true, preservado: false, destino, motivo: 'lectura_fallo' });
    }
  }
  return resumenes;
}

// ---- Una tanda ----

interface ResumenTanda {
  ok: boolean;
  nodo: string;
  corrida_id: string;
  tanda_inicio: number;
  tanda_fin: number;
  unidades_totales: number;
  procesadas: number;
  vivos: number;
  muertos: number;
  sin_veredicto: number;
  muertos_nombres: string[];
  por_proveedor: Record<string, { probadas: number; vivos: number; muertos: number; sin_veredicto: number }>;
  vuelta_completa: boolean;
  cfk_sin_email: number;
  veredictos_frente_escritos: number;
  excluidos_muertos: number;
  unidades_antes_exclusion: number;
  reorden_pools: ResumenReorden[];
  errores: string[];
}

async function ejecutarTanda(env: Env): Promise<ResumenTanda> {
  const t0 = Date.now();
  const corridaId = `vigilante-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
  const errores: string[] = [];

  const { unidades, cfkSinEmail, porValor, pools, excluidosMuertos, unidadesAntesExclusion } = await cargarUnidades(env);

  // Cursor: índice de la siguiente unidad a probar.
  // OJO: relay_config.valor es TEXT: el JSON vuelve como cadena, no objeto.
  let indice = 0;
  try {
    const curRaw = await leerFilaRelay(env, env.CANADA_URL, env.CANADA_ANON, 'vigilante_claves_cursor');
    let cur: unknown = curRaw;
    if (typeof curRaw === 'string') {
      try {
        cur = JSON.parse(curRaw);
      } catch {
        cur = null;
      }
    }
    if (cur && typeof cur === 'object') {
      const n = (cur as Record<string, unknown>).indice;
      if (typeof n === 'number' && n >= 0 && n < unidades.length) indice = n;
    }
  } catch {
    indice = 0;
  }

  // Fallos consecutivos previos (para no perder la cuenta) + estado
  // previo (para el reordenador: las 401 confirmadas van al final).
  const prevFallos = new Map<string, number>();
  const prevEstados = new Map<string, string>();
  try {
    const r = await sbGet(env, env.CANADA_URL, env.CANADA_ANON, 'tokens_estado?select=clave,estado,fallos_consecutivos&limit=1000');
    if (r.ok) {
      const rows = (await r.json()) as { clave: string; estado: string; fallos_consecutivos: number }[];
      for (const row of rows) {
        prevFallos.set(row.clave, row.fallos_consecutivos ?? 0);
        if (row.estado) prevEstados.set(row.clave, row.estado);
      }
    }
  } catch {
    // sin prev: se empieza de 0
  }

  const veredictos: Veredicto[] = [];
  const porProveedor: ResumenTanda['por_proveedor'] = {};
  const bloqueados429 = new Set<Proveedor>();
  let proveedores429 = 0;
  let waf403 = 0;
  let ultimoProveedor: Proveedor | null = null;
  let procesadas = 0;

  let i = indice;
  while (i < unidades.length && procesadas < MAX_UNIDADES_TANDA && Date.now() - t0 < MAX_MS_TANDA) {
    const u = unidades[i];
    i++;
    if (bloqueados429.has(u.proveedor)) {
      // Proveedor con 429 en esta tanda: se salta, sin gastar llamada.
      for (const nombre of u.nombres) {
        veredictos.push({ clave: nombre, tipo: u.proveedor, estado: 'sin_veredicto', http: null, nota: 'omitido_429', latencia_ms: null, cuota_restante: null });
      }
      procesadas++;
      continue;
    }
    if (SIN_VERIFICADOR.has(u.proveedor)) {
      // v3.3: sin verificador conocido → sin_veredicto SIN llamada al
      // proveedor (nunca se inventa un endpoint). No consume pausa ni
      // tiempo de red; solo avanza el cursor y deja el veredicto honesto.
      const pp = (porProveedor[u.proveedor] ??= { probadas: 0, vivos: 0, muertos: 0, sin_veredicto: 0 });
      pp.probadas += u.nombres.length;
      pp.sin_veredicto += u.nombres.length;
      for (const nombre of u.nombres) {
        veredictos.push({ clave: nombre, tipo: u.proveedor, estado: 'sin_veredicto', http: null, nota: 'sin_verificador', latencia_ms: null, cuota_restante: null });
      }
      procesadas++;
      continue;
    }
    if (ultimoProveedor === u.proveedor) await sleep(PAUSA_MS);
    ultimoProveedor = u.proveedor;

    const p = await probar(u.proveedor, u.valor, u.email);
    const c = clasificar(u.proveedor, p);
    if (p.http === 429 && !bloqueados429.has(u.proveedor)) {
      bloqueados429.add(u.proveedor);
      proveedores429++;
    }
    if (p.http === 403 && p.esWaf) waf403++;

    const pp = (porProveedor[u.proveedor] ??= { probadas: 0, vivos: 0, muertos: 0, sin_veredicto: 0 });
    pp.probadas += u.nombres.length;
    if (c.estado === 'vivo') pp.vivos += u.nombres.length;
    else if (c.estado === 'muerto') pp.muertos += u.nombres.length;
    else pp.sin_veredicto += u.nombres.length;

    for (const nombre of u.nombres) {
      veredictos.push({ clave: nombre, tipo: u.proveedor, estado: c.estado, http: p.http, nota: c.nota, latencia_ms: p.latencia_ms, cuota_restante: p.cuota_restante ?? null });
    }
    procesadas++;

    // Paradas de la skill: dos proveedores con 429, o dos WAF 403, paran la tanda.
    if (proveedores429 >= 2 || waf403 >= 2) break;
  }

  // Escribir veredictos en cuanto se prueban (progreso a salvo).
  try {
    await escribirVeredictos(env, veredictos, prevFallos);
  } catch (e) {
    errores.push(String((e as Error)?.message ?? e).slice(0, 200));
  }

  // Escritura doble (v3.2, frente 28): best-effort. Si falla, el error va
  // a `errores` y al log, y la ronda SIGUE (gossip y cursor se escriben igual).
  let veredictosFrenteEscritos = 0;
  try {
    veredictosFrenteEscritos = await escribirVeredictosFrente(env, veredictos);
  } catch (e) {
    const msg = String((e as Error)?.message ?? e).slice(0, 200);
    errores.push(msg);
    console.error('miu-vigilante veredictos_frente:', msg);
  }

  // Reordenador de pools por cuota (v3.4, frente F1.3): best-effort
  // como la escritura doble — si falla, el error va a `errores` y la
  // ronda SIGUE (gossip y cursor se escriben igual). El resumen lleva
  // `reorden_pools` con un renglón por pool (conteos, nunca valores).
  let reordenResumen: ResumenReorden[] = [];
  try {
    reordenResumen = await reordenarPools(env, { porValor, pools, prevEstados, prevFallos, veredictos, errores });
  } catch (e) {
    const msg = String((e as Error)?.message ?? e).slice(0, 200);
    errores.push(`reorden: ${msg}`);
    console.error('miu-vigilante reorden_pools:', msg);
  }

  const vivos = veredictos.filter((v) => v.estado === 'vivo').length;
  const muertos = veredictos.filter((v) => v.estado === 'muerto').length;
  const sinVeredicto = veredictos.filter((v) => v.estado === 'sin_veredicto').length;
  const muertosNombres = veredictos.filter((v) => v.estado === 'muerto').map((v) => v.clave);
  const vueltaCompleta = i >= unidades.length;

  const resumen: Record<string, unknown> = {
    corrida_id: corridaId,
    tanda_inicio: indice,
    tanda_fin: i,
    unidades_totales: unidades.length,
    procesadas,
    vivos,
    muertos,
    sin_veredicto: sinVeredicto,
    muertos_nombres: muertosNombres,
    por_proveedor: porProveedor,
    vuelta_completa: vueltaCompleta,
    cfk_sin_email: cfkSinEmail,
    veredictos_frente_escritos: veredictosFrenteEscritos,
    excluidos_muertos: excluidosMuertos,
    unidades_antes_exclusion: unidadesAntesExclusion,
    reorden_pools: reordenResumen,
    errores,
    ts: new Date().toISOString(),
  };

  try {
    await escribirGossip(env, resumen);
  } catch (e) {
    errores.push(String((e as Error)?.message ?? e).slice(0, 200));
  }

  const siguiente = vueltaCompleta ? 0 : i;
  try {
    await escribirCursor(env, {
      indice: siguiente,
      total: unidades.length,
      ultima_corrida: corridaId,
      vuelta_completa: vueltaCompleta,
      ts: new Date().toISOString(),
    }, 'vigilante_claves_cursor');
    if (vueltaCompleta) {
      await escribirCursor(env, {
        corrida_id: corridaId,
        unidades_totales: unidades.length,
        vivos,
        muertos,
        sin_veredicto: sinVeredicto,
        muertos_nombres: muertosNombres,
        por_proveedor: porProveedor,
        excluidos_muertos: excluidosMuertos,
        unidades_antes_exclusion: unidadesAntesExclusion,
        ts: new Date().toISOString(),
      }, 'vigilante_claves_ultima');
    }
  } catch (e) {
    errores.push(String((e as Error)?.message ?? e).slice(0, 200));
  }

  return {
    ok: errores.length === 0,
    nodo: 'miu-vigilante',
    corrida_id: corridaId,
    tanda_inicio: indice,
    tanda_fin: i,
    unidades_totales: unidades.length,
    procesadas,
    vivos,
    muertos,
    sin_veredicto: sinVeredicto,
    muertos_nombres: muertosNombres,
    por_proveedor: porProveedor,
    vuelta_completa: vueltaCompleta,
    cfk_sin_email: cfkSinEmail,
    veredictos_frente_escritos: veredictosFrenteEscritos,
    excluidos_muertos: excluidosMuertos,
    unidades_antes_exclusion: unidadesAntesExclusion,
    reorden_pools: reordenResumen,
    errores,
  };
}

// ---- Entradas del Worker ----

export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        try {
          await ejecutarTanda(env);
        } catch (e) {
          console.error('miu-vigilante cron:', e);
        }
      })(),
    );
  },

  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const json = (obj: unknown, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

    if (url.pathname === '/salud') {
      let ultima: unknown = null;
      try {
        const raw = await leerFilaRelay(env, env.CANADA_URL, env.CANADA_ANON, 'vigilante_claves_ultima');
        ultima = typeof raw === 'string' ? JSON.parse(raw) : raw;
      } catch {
        ultima = null;
      }
      return json({ ok: true, nodo: 'miu-vigilante', version: '3.4', ultima_vuelta: ultima });
    }

    if (url.pathname === '/correr' && (request.method === 'GET' || request.method === 'POST')) {
      const secreto = request.headers.get('X-MIU-Secret');
      if (!secreto || secreto !== env.VIGILANTE_SECRET) {
        return json({ error: 'no autorizado' }, 401);
      }
      try {
        const resumen = await ejecutarTanda(env);
        return json(resumen);
      } catch (e) {
        return json({ error: String((e as Error)?.message ?? e).slice(0, 300) }, 500);
      }
    }

    return json({ error: 'ruta no encontrada' }, 404);
  },
};
