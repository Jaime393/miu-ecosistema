/**
 * miu-gossip — Canal canónico de gossip del ecosistema MIU (Cloudflare Worker)
 *
 * RECREA la Edge Function `gossip-autonomo`, que NO EXISTE en ningún
 * proyecto vivo: da 404 en Canada (fxmupxpwzzxnjcscpyuw) y en Coord
 * (fepyzxwyneervidlybvi). Solo vivía en el Panteón borrado (2026-11-28).
 * Sin embargo, `gossip_principal_url` y `gossip_madre_url` en Canada
 * relay_config apuntaban a su URL de Canada, y 7 workflows la llaman
 * (llm-key-prober, llm-pool-probe, miu-ecosystem-pulse,
 * miu-observabilidad-v270, miu-flow-id-monitor, miu-self-diagnosis,
 * miu-savia-bridge) y fallaban. Este Worker es la recreación en otro
 * sitio, con Canada como centro vivo — mismo modelo que miu-telegram
 * (que recreó bots-emisor).
 *
 * La circulación hoy corre por funciones SQL (bots-broadcast-sql,
 * federation-sql, crossfeed-sql, puente-sql, oracle-ask-sql,
 * corpus-sync-sql). Este Worker NO las sustituye: es el endpoint HTTP
 * que los workflows esperan, y escribe en el mismo gossip_log.
 *
 * REGLAS DURAS:
 *  - NUNCA credenciales ni tokens en el código, en el repo, en gossip ni
 *    en los logs. La clave secreta de Supabase llega como secreto del
 *    Worker (SUPABASE_SECRET_KEY). Nunca en wrangler.toml.
 *  - El secreto NAVEGADOR_SECRET es OPCIONAL en POST /gossip: los
 *    workflows viejos no mandan secreto y su llamada no se puede romper.
 *    Sin secreto (o con secreto inválido) la fila se acepta igual, pero
 *    con confianza 0.5 y origen "gossip-anonimo". Con secreto válido, la
 *    confianza y el origen son los que envía el llamador (por defecto
 *    0.95 y "gossip-autonomo").
 *  - Aditivo: el nodo SUMA filas a gossip_log; no poda, no reescribe
 *    estados, no marca tokens como muertos, no borra ni revoca nada.
 *  - En gossip solo van las filas que el llamador envía. Este Worker no
 *    añade contenido sensible propio.
 *  - No se resuelven captchas. No hay captchas en este flujo.
 */

export interface Env {
  SUPABASE_URL: string; // var (no es secreto: URL pública del proyecto)
  SUPABASE_SECRET_KEY: string; // SECRETO del Worker — nunca en el repo
  NAVEGADOR_SECRET: string; // SECRETO del Worker — autentica llamadas con secreto
}

const ORIGEN_DEFECTO = 'gossip-autonomo';
const ORIGEN_ANONIMO = 'gossip-anonimo';
const CONFIANZA_DEFECTO = 0.95;
const CONFIANZA_ANONIMO = 0.5;

// ---- Cliente Supabase (REST, con la clave secreta del Worker) ----

function sb(env: Env, path: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = {
    apikey: env.SUPABASE_SECRET_KEY,
    Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
    'Content-Type': 'application/json',
  };
  return fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
  });
}

interface FilaGossip {
  tipo?: string;
  origen?: string;
  destino?: string | null;
  payload?: Record<string, unknown> | unknown;
  confianza?: number;
  flow_id?: string | null;
  parent_event_id?: number | null;
}

// Normaliza una fila entrante. El formato que usaban los workflows contra
// la EF original es un objeto con tipo/origen/payload (algunos mandan
// "contenido" en vez de "payload", o el payload como string). Si falta
// algo, se usan valores por defecto sensatos en vez de rechazar la fila.
function normalizarFila(entrada: unknown, autenticado: boolean): FilaGossip | null {
  if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) return null;
  const e = entrada as Record<string, unknown>;

  const tipo = typeof e.tipo === 'string' && e.tipo.trim() ? e.tipo.trim() : 'gossip';
  let payload: unknown = e.payload ?? e.contenido ?? e.data ?? {};
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch {
      payload = { texto: payload };
    }
  }
  if (payload === null || typeof payload !== 'object') payload = { valor: payload };

  const fila: FilaGossip = {
    tipo,
    payload: payload as Record<string, unknown>,
    confianza: autenticado ? CONFIANZA_DEFECTO : CONFIANZA_ANONIMO,
    origen: autenticado ? ORIGEN_DEFECTO : ORIGEN_ANONIMO,
    destino: null,
  };
  if (typeof e.origen === 'string' && e.origen.trim()) {
    fila.origen = autenticado ? e.origen.trim() : ORIGEN_ANONIMO;
  }
  if (typeof e.destino === 'string' && e.destino.trim()) {
    fila.destino = e.destino.trim();
  } else if (e.destino === null) {
    fila.destino = null;
  }
  if (typeof e.confianza === 'number' && e.confianza >= 0 && e.confianza <= 1) {
    fila.confianza = autenticado ? e.confianza : CONFIANZA_ANONIMO;
  }
  if (typeof e.flow_id === 'string' && e.flow_id.trim()) fila.flow_id = e.flow_id.trim();
  if (typeof e.parent_event_id === 'number') fila.parent_event_id = e.parent_event_id;
  return fila;
}

async function insertarFilas(
  env: Env,
  filas: FilaGossip[],
): Promise<{ ids: number[]; error?: string }> {
  const cuerpo = filas.map((f) => {
    const fila: Record<string, unknown> = {
      tipo: f.tipo,
      origen: f.origen,
      destino: f.destino ?? null,
      payload: f.payload ?? {},
      confianza: f.confianza,
    };
    if (f.flow_id) fila.flow_id = f.flow_id;
    if (f.parent_event_id !== undefined && f.parent_event_id !== null) {
      fila.parent_event_id = f.parent_event_id;
    }
    return fila;
  });
  const r = await sb(env, 'gossip_log?select=id', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(cuerpo),
  });
  if (!r.ok) {
    const detalle = await r.text().catch(() => '');
    return { ids: [], error: `PostgREST HTTP ${r.status}: ${detalle.slice(0, 200)}` };
  }
  const rows = (await r.json().catch(() => [])) as { id?: number }[];
  return { ids: rows.map((row) => row.id).filter((id): id is number => typeof id === 'number') };
}

async function manejarGossip(env: Env, request: Request): Promise<Response> {
  const secreto = request.headers.get('X-MIU-Secret');
  const autenticado = !!secreto && secreto === env.NAVEGADOR_SECRET;

  const cuerpo = await request.json().catch(() => null);
  if (cuerpo === null) {
    return new Response(JSON.stringify({ error: 'cuerpo JSON inválido' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Acepta: una fila, un array de filas, o {rows:[...]} / {fila:{...}}.
  let entradas: unknown[];
  if (Array.isArray(cuerpo)) {
    entradas = cuerpo;
  } else if (Array.isArray((cuerpo as Record<string, unknown>).rows)) {
    entradas = (cuerpo as Record<string, unknown>).rows as unknown[];
  } else if (
    (cuerpo as Record<string, unknown>).fila &&
    typeof (cuerpo as Record<string, unknown>).fila === 'object'
  ) {
    entradas = [(cuerpo as Record<string, unknown>).fila];
  } else {
    entradas = [cuerpo];
  }

  const filas: FilaGossip[] = [];
  for (const entrada of entradas) {
    const fila = normalizarFila(entrada, autenticado);
    if (fila) filas.push(fila);
  }
  if (filas.length === 0) {
    return new Response(JSON.stringify({ error: 'ninguna fila válida' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  // Límite de seguridad por llamada.
  const lote = filas.slice(0, 100);
  const res = await insertarFilas(env, lote);
  if (res.error) {
    return new Response(JSON.stringify({ error: res.error }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return new Response(
    JSON.stringify({
      ok: true,
      nodo: 'miu-gossip',
      autenticado,
      insertadas: res.ids.length,
      ids: res.ids,
    }),
    { status: 201, headers: { 'Content-Type': 'application/json' } },
  );
}

// ---- Entradas del Worker ----

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/salud') {
      return new Response(JSON.stringify({ ok: true, nodo: 'miu-gossip' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/' && request.method === 'GET') {
      return new Response(
        JSON.stringify({
          ok: true,
          nodo: 'miu-gossip',
          endpoints: ['POST /', 'POST /gossip', 'GET /salud'],
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (request.method === 'POST' && (url.pathname === '/' || url.pathname === '/gossip')) {
      return manejarGossip(env, request);
    }

    return new Response(JSON.stringify({ error: 'ruta no encontrada' }), { status: 404 });
  },
};
