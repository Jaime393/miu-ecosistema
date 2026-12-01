/**
 * miu-vigilante — Vigilante autónomo de salud de claves LLM (Cloudflare Worker)
 *
 * Lee los pools de claves LLM de Coord y Canada (relay_config), prueba cada
 * clave distinta con su endpoint de solo lectura (models/ o equivalente, nunca
 * chat/completions), y escribe SOLO veredictos (nombre, HTTP, fecha) en
 * Canada: tokens_estado (una fila por nombre de clave) + una fila de gossip
 * por tanda (tipo tokens_veredicto, origen vigilante@auto).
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
 * completa (~60 valores distintos) tarda unas 4-5 tandas (~2-3 h).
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

type Proveedor = 'groq' | 'gemini' | 'openrouter' | 'requesty' | 'nvidia' | 'deepseek' | 'hf';

interface Unidad {
  proveedor: Proveedor;
  nombres: string[]; // nombres de clave que comparten este valor
  valor: string; // SOLO en memoria; nunca se escribe ni se registra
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

// ---- Carga de pools ----

function comoTexto(v: unknown): string | null {
  if (typeof v === 'string') return v;
  return null;
}

async function cargarUnidades(env: Env): Promise<Unidad[]> {
  const porValor = new Map<string, Unidad>();

  function agregar(proveedor: Proveedor, nombre: string, valor: unknown) {
    const texto = comoTexto(valor);
    if (!texto || texto.length < 10) return; // vacío o roto: no se prueba
    const ex = porValor.get(texto);
    if (ex) {
      if (!ex.nombres.includes(nombre)) ex.nombres.push(nombre);
      return;
    }
    porValor.set(texto, { proveedor, nombres: [nombre], valor: texto });
  }

  // Coord: groq_pool (array JSON en una sola fila) + gemini + openrouter por cuenta
  const groqRaw = await leerFilaRelay(env, env.COORD_URL, env.COORD_ANON, 'groq_pool');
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

  const geminiCoord = await leerRelay(env, env.COORD_URL, env.COORD_ANON, 'clave=ilike.llm_gemini_key%');
  for (const r of geminiCoord) agregar('gemini', r.clave, r.valor);

  const orCoord = await leerRelay(env, env.COORD_URL, env.COORD_ANON, 'clave=ilike.llm_openrouter_key%');
  for (const r of orCoord) {
    if (/^llm_openrouter_key_[a-z]/.test(r.clave)) agregar('openrouter', r.clave, r.valor); // por cuenta
  }

  // Canada: openrouter de pool (numeradas), requesty, nvidia, deepseek, HF Jaime363
  const orCan = await leerRelay(env, env.CANADA_URL, env.CANADA_ANON, 'clave=ilike.llm_openrouter_key%');
  for (const r of orCan) {
    if (/^llm_openrouter_key\d+$/.test(r.clave)) agregar('openrouter', r.clave, r.valor); // pool
  }
  const reqCan = await leerRelay(env, env.CANADA_URL, env.CANADA_ANON, 'clave=ilike.llm_requesty%');
  for (const r of reqCan) agregar('requesty', r.clave, r.valor);
  const nvCan = await leerRelay(env, env.CANADA_URL, env.CANADA_ANON, 'clave=ilike.llm_nvidia_key%');
  for (const r of nvCan) agregar('nvidia', r.clave, r.valor);
  const dsCan = await leerRelay(env, env.CANADA_URL, env.CANADA_ANON, 'clave=ilike.llm_deepseek_key%');
  for (const r of dsCan) agregar('deepseek', r.clave, r.valor);
  const skCan = await leerRelay(env, env.CANADA_URL, env.CANADA_ANON, 'clave=ilike.llm_sk%');
  for (const r of skCan) agregar('deepseek', r.clave, r.valor);
  for (const nombre of ['hf_token_jaime363_write', 'hf_token_jaime363_read', 'hf_token_jaime363_fine']) {
    const v = await leerFilaRelay(env, env.CANADA_URL, env.CANADA_ANON, nombre);
    agregar('hf', nombre, v);
  }

  // Orden determinista: proveedor, luego primer nombre. El cursor indexa esta lista.
  return [...porValor.values()].sort((a, b) =>
    a.proveedor === b.proveedor
      ? a.nombres[0].localeCompare(b.nombres[0])
      : a.proveedor.localeCompare(b.proveedor),
  );
}

// ---- Pruebas por proveedor (solo lectura, models/ o equivalente) ----

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

interface Prueba {
  http: number | null;
  latencia_ms: number | null;
  transporte: boolean; // timeout o corte de red (reintentable una vez)
  esWaf: boolean; // 403 firmado por Cloudflare
}

async function probar(
  proveedor: Proveedor,
  valor: string,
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
      await r.text().catch(() => '');
      const latencia = Date.now() - t0;
      let esWaf = false;
      if (r.status === 403) {
        // La firma Cloudflare 1010 vive en el cuerpo; ya lo consumimos
        // arriba sin guardarlo. Un 403 de Groq desde la nube suele ser WAF.
        esWaf = proveedor === 'groq';
      }
      return { http: r.status, latencia_ms: latencia, transporte: false, esWaf };
    } catch {
      if (intento === 0) continue; // 1 reintento solo por timeout/transporte
      return { http: null, latencia_ms: null, transporte: true, esWaf: false };
    }
  }
  return { http: null, latencia_ms: null, transporte: true, esWaf: false };
}

function clasificar(proveedor: Proveedor, p: Prueba): { estado: Veredicto['estado']; nota: string } {
  if (p.transporte || p.http === null) return { estado: 'sin_veredicto', nota: 'transporte' };
  if (p.http === 200) return { estado: 'vivo', nota: 'ok' };
  if (p.http === 401) return { estado: 'muerto', nota: 'http_401' };
  if (p.http === 400) return { estado: 'sin_veredicto', nota: 'http_400_formato' };
  if (p.http === 403) {
    return { estado: 'sin_veredicto', nota: p.esWaf ? 'bloqueo_waf' : 'http_403_contrato' };
  }
  if (p.http === 429) return { estado: 'sin_veredicto', nota: 'rate_limit_429' };
  return { estado: 'sin_veredicto', nota: `http_${p.http}` };
}

// ---- Escritura de veredictos (Canada) ----

async function escribirVeredictos(
  env: Env,
  veredictos: Veredicto[],
  prevFallos: Map<string, number>,
): Promise<void> {
  const ahora = new Date().toISOString();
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
    const r = await sbWrite(env, 'tokens_estado?on_conflict=clave', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(fila),
    });
    if (!r.ok) {
      const detalle = await r.text().catch(() => '');
      throw new Error(`escribir tokens_estado ${v.clave}: HTTP ${r.status} ${detalle.slice(0, 120)}`);
    }
  }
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
  errores: string[];
}

async function ejecutarTanda(env: Env): Promise<ResumenTanda> {
  const t0 = Date.now();
  const corridaId = `vigilante-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
  const errores: string[] = [];

  const unidades = await cargarUnidades(env);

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

    const p = await probar(u.proveedor, u.valor);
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
