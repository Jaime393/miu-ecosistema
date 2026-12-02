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

type Proveedor = 'groq' | 'gemini' | 'openrouter' | 'requesty' | 'nvidia' | 'deepseek' | 'hf' | 'cloudflare' | 'cfk' | 'supabase' | 'vercel';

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
  ].join(',');
  const r = await sbGet(env, base, anon, `relay_config?or=${encodeURIComponent(`(${ors})`)}&select=clave,valor&limit=500`);
  if (!r.ok) throw new Error(`leer relay_config ${base}: HTTP ${r.status}`);
  return (await r.json()) as { clave: string; valor: unknown }[];
}

// ---- Carga de pools ----

function comoTexto(v: unknown): string | null {
  if (typeof v === 'string') return v;
  return null;
}

async function cargarUnidades(env: Env): Promise<{ unidades: Unidad[]; cfkSinEmail: number }> {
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

  // Orden determinista: proveedor, luego primer nombre. El cursor indexa esta lista.
  const unidades = [...porValor.values()].sort((a, b) =>
    a.proveedor === b.proveedor
      ? a.nombres[0].localeCompare(b.nombres[0])
      : a.proveedor.localeCompare(b.proveedor),
  );
  return { unidades, cfkSinEmail };
}

// ---- Pruebas por proveedor (solo lectura, models/ o equivalente) ----

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

interface Prueba {
  http: number | null;
  latencia_ms: number | null;
  transporte: boolean; // timeout o corte de red (reintentable una vez)
  esWaf: boolean; // 403 firmado por Cloudflare
  body: string | null; // primeros bytes de la respuesta (solo se lee; nunca se guarda)
}

async function probar(
  proveedor: Proveedor,
  valor: string,
  email?: string,
): Promise<Prueba> {
  let url = '';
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
  } else {
    url = 'https://huggingface.co/api/whoami-v2';
    headers.Authorization = `Bearer ${valor}`;
  }

  for (let intento = 0; intento < 2; intento++) {
    const t0 = Date.now();
    try {
      const r = await fetch(url, {
        headers,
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
      return { http: r.status, latencia_ms: latencia, transporte: false, esWaf, body: texto.slice(0, 600) };
    } catch {
      if (intento === 0) continue; // 1 reintento solo por timeout/transporte
      return { http: null, latencia_ms: null, transporte: true, esWaf: false, body: null };
    }
  }
  return { http: null, latencia_ms: null, transporte: true, esWaf: false, body: null };
}

function clasificar(proveedor: Proveedor, p: Prueba): { estado: Veredicto['estado']; nota: string } {
  if (p.transporte || p.http === null) return { estado: 'sin_veredicto', nota: 'transporte' };
  if (p.http === 429) return { estado: 'sin_veredicto', nota: 'rate_limit_429' };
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
  errores: string[];
}

async function ejecutarTanda(env: Env): Promise<ResumenTanda> {
  const t0 = Date.now();
  const corridaId = `vigilante-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
  const errores: string[] = [];

  const { unidades, cfkSinEmail } = await cargarUnidades(env);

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

  // Fallos consecutivos previos (para no perder la cuenta).
  const prevFallos = new Map<string, number>();
  try {
    const r = await sbGet(env, env.CANADA_URL, env.CANADA_ANON, 'tokens_estado?select=clave,fallos_consecutivos&limit=500');
    if (r.ok) {
      const rows = (await r.json()) as { clave: string; fallos_consecutivos: number }[];
      for (const row of rows) prevFallos.set(row.clave, row.fallos_consecutivos ?? 0);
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
        veredictos.push({ clave: nombre, tipo: u.proveedor, estado: 'sin_veredicto', http: null, nota: 'omitido_429', latencia_ms: null });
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
      veredictos.push({ clave: nombre, tipo: u.proveedor, estado: c.estado, http: p.http, nota: c.nota, latencia_ms: p.latencia_ms });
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
      return json({ ok: true, nodo: 'miu-vigilante', ultima_vuelta: ultima });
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
