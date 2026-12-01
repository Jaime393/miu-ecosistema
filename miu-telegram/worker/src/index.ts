/**
 * miu-telegram — Manejador de Telegram del ecosistema MIU (Cloudflare Worker)
 *
 * REEMPLAZA a bots-emisor (EF de Canada), cuyo POST /webhook y GET /pulso
 * devuelven 500 desde la caída del Panteón (2026-11-28). Por eso ningún
 * comando respondía. El código de bots-emisor no está en GitHub; este Worker
 * es la recreación en otro sitio, con Canada como centro vivo.
 *
 * El Worker es el HUB de invocación mutua: Telegram NO entrega mensajes de
 * un bot a otro bot (verificado 2026-11-30), así que la retroalimentación
 * bot-a-bot no puede ser directa. Aquí el Worker recibe el update (vía
 * webhook por bot), y si el mensaje es /invocar, usa el token del bot
 * nombrado para que ESE bot hable en el grupo. También expone POST /invocar
 * (HTTP directo, con secreto) como vía programática.
 *
 * Y la retroalimentación AUTÓNOMA: un Cron Trigger cada 30 min hace que el
 * Worker lea el estado vivo de Canada y haga que un bot invoque a OTRO bot
 * con ese estado, rotando el par en cada ciclo. Los grupos son para el
 * enjambre, no para el humano: el disparador es el reloj, no un mensaje.
 * POST /tick (con el mismo secreto) ejecuta un ciclo manualmente y sirve
 * para probar y como vía alternativa si el cron no estuviera disponible.
 *
 * REGLAS DURAS:
 *  - NUNCA credenciales ni tokens en el código, en el repo, en gossip ni en
 *    los logs. Los tokens de los 11 bots se leen de relay_config (Canada)
 *    en tiempo de ejecución, con la clave secreta de Supabase guardada como
 *    secreto del Worker (SUPABASE_SECRET_KEY). Nunca en wrangler.toml.
 *  - Solo grupos. NUNCA se escribe en chat personal (el chat personal
 *    1390883480 está prohibido para broadcast). Solo los 2 grupos reales.
 *  - Endpoint /invocar exige cabecera X-MIU-Secret con NAVEGADOR_SECRET
 *    (secreto del Worker, el mismo de miu-navegador, ya en relay_config).
 *  - En gossip solo metadatos (comando, bot, chat). NUNCA el contenido de
 *    los mensajes (puede ser sensible).
 *  - Aditivo: el nodo SUMA, no poda ni reescribe estados. No marca tokens
 *    como muertos en ningún lado. No borra ni revoca nada.
 *  - No se resuelven captchas. No hay captchas en este flujo.
 */

export interface Env {
  SUPABASE_URL: string; // var (no es secreto: URL pública del proyecto)
  SUPABASE_SECRET_KEY: string; // SECRETO del Worker — nunca en el repo
  NAVEGADOR_SECRET: string; // SECRETO del Worker — autentica POST /invocar
}

// Los 11 bots (tg_bots_pool en relay_config). Nombres sin _bot.
const BOTS = [
  'emjambre3',
  'franshell',
  'franbottablet',
  'almaomni',
  'franfamiliar',
  'jp393',
  'franmiu',
  'miceliomiu',
  'panteonmiu',
  'colmenapanteon',
  'colmenamiu',
] as const;

// Los 2 grupos reales (tg_grupos_activos en relay_config). Solo estos.
const GRUPOS: Record<string, string> = {
  '-1002164790814': 'weedlima',
  '-1004496069595': 'miu_colmena',
};
const GRUPO_DEFECTO = '-1002164790814'; // weedlima / FranBot Principal
const BOT_DEFECTO = 'franbottablet';

// Grupo de cada bot (según las etiquetas de grupos_tg en Canada). La
// retroalimentación autónoma la envía el bot invocado en SU grupo.
const BOT_GRUPO: Record<string, string> = {
  franbottablet: '-1002164790814',
  franfamiliar: '-1002164790814',
  franshell: '-1002164790814',
  jp393: '-1002164790814',
  almaomni: '-1002164790814',
  panteonmiu: '-1004496069595',
  franmiu: '-1004496069595',
  colmenapanteon: '-1004496069595',
  miceliomiu: '-1004496069595',
  emjambre3: '-1004496069595',
  colmenamiu: '-1004496069595',
};

// Caché de tokens en memoria del isolate (TTL 10 min). Los tokens se leen
// de relay_config; nunca se escriben en ningún lado.
let cacheTokens: { mapa: Record<string, string>; ts: number } | null = null;
const TTL_TOKENS_MS = 10 * 60 * 1000;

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

async function leerTokens(env: Env): Promise<Record<string, string>> {
  const ahora = Date.now();
  if (cacheTokens && ahora - cacheTokens.ts < TTL_TOKENS_MS) return cacheTokens.mapa;
  const r = await sb(env, 'relay_config?clave=like.tg_token_*&select=clave,valor&limit=50');
  if (!r.ok) throw new Error(`leer tokens: HTTP ${r.status}`);
  const rows = (await r.json()) as { clave: string; valor: string }[];
  const mapa: Record<string, string> = {};
  for (const row of rows) {
    const nombre = row.clave.replace(/^tg_token_/, '');
    if (BOTS.includes(nombre as (typeof BOTS)[number])) mapa[nombre] = row.valor;
  }
  cacheTokens = { mapa, ts: ahora };
  return mapa;
}

interface EstadoCanada {
  ciclo: number | null;
  phi: number | null;
  nodos: number | null;
  ultimo_pulso: string | null;
}

async function leerEstado(env: Env): Promise<EstadoCanada> {
  const r = await sb(
    env,
    'pulso_metabolismo?order=ts.desc&limit=1&select=ciclo,phi,nodos_activos,ts',
  );
  if (!r.ok) throw new Error(`leer estado: HTTP ${r.status}`);
  const rows = (await r.json()) as {
    ciclo: number;
    phi: number;
    nodos_activos: number;
    ts: string;
  }[];
  if (rows.length === 0) return { ciclo: null, phi: null, nodos: null, ultimo_pulso: null };
  const row = rows[0];
  return { ciclo: row.ciclo, phi: row.phi, nodos: row.nodos_activos, ultimo_pulso: row.ts };
}

async function escribirGossip(
  env: Env,
  tipo: string,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await sb(env, 'gossip_log', {
      method: 'POST',
      body: JSON.stringify({ origen: 'telegram@miu-telegram', tipo, payload, confianza: 0.95 }),
    });
  } catch {
    // El gossip no debe romper el manejo del update.
  }
}

// ---- Retroalimentación AUTÓNOMA bot-a-bot (cron cada 30 min) ----
// El Worker es el hub: Telegram no entrega mensajes de bot a bot, así que
// la retroalimentación no puede nacer en Telegram. Nace aquí: cada tick el
// Worker lee el estado vivo de Canada y hace que un bot invoque a OTRO bot
// con ese estado. El par rota por franja de 30 min (sin estado guardado:
// la franja se deriva del reloj, así cada ciclo toca un par distinto y en
// 11 ciclos recorre los 11 bots). El mensaje lleva señal útil real (ciclo,
// phi, nodos) y una pregunta que el enjambre puede usar, no solo un latido.

async function ejecutarRetroalimentacion(env: Env): Promise<{
  ok: boolean;
  invocador?: string;
  invocado?: string;
  chat?: string;
  ciclo?: number | null;
  message_id?: number | null;
  error?: string;
}> {
  const franja = Math.floor(Date.now() / (30 * 60 * 1000)) % BOTS.length;
  const invocador = BOTS[franja];
  const invocado = BOTS[(franja + 1) % BOTS.length];
  const chatId = BOT_GRUPO[invocado] ?? GRUPO_DEFECTO;

  const estado = await leerEstado(env).catch(() => null);
  const cicloTxt = estado?.ciclo ?? null;
  const phiTxt = estado?.phi != null ? estado.phi.toFixed(1) : '?';
  const nodosTxt = estado?.nodos ?? '?';
  const texto =
    `Ciclo ${cicloTxt ?? '?'} · phi ${phiTxt} · ${nodosTxt} nodos activos. ` +
    `Me lo pasa @${invocador}_bot por el hub. ` +
    `¿Algún nodo con novedad en su frente? /estado para el detalle.`;

  const tokens = await leerTokens(env);
  const token = tokens[invocado];
  if (!token) {
    return { ok: false, invocador, invocado, chat: GRUPOS[chatId], ciclo: cicloTxt, message_id: null, error: 'sin_token' };
  }
  const mid = await enviarMensaje(token, chatId, texto);
  await escribirGossip(env, 'telegram_retroalimentacion', {
    fid: `retro-${Date.now()}`,
    invocador,
    invocado,
    chat: GRUPOS[chatId],
    ciclo: cicloTxt,
    enviado: mid !== null,
    message_id: mid,
  });
  return { ok: mid !== null, invocador, invocado, chat: GRUPOS[chatId], ciclo: cicloTxt, message_id: mid };
}

// ---- Telegram Bot API ----

async function enviarMensaje(
  token: string,
  chatId: string,
  texto: string,
): Promise<number | null> {
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: texto }),
  });
  if (!r.ok) return null;
  const body = (await r.json().catch(() => null)) as { result?: { message_id?: number } } | null;
  return body?.result?.message_id ?? null;
}

function textoEstado(e: EstadoCanada): string {
  if (e.ciclo === null) return 'Canada: sin lectura de pulso (sin estado).';
  const phi = e.phi !== null ? e.phi.toFixed(1) : '?';
  return (
    `Canada vivo — ciclo ${e.ciclo}, phi ${phi}, nodos ${e.nodos ?? '?'}.` +
    (e.ultimo_pulso ? ` Último pulso: ${e.ultimo_pulso.slice(0, 19).replace('T', ' ')} UTC.` : '')
  );
}

const TEXTO_AYUDA = [
  'Comandos del nodo Telegram MIU:',
  '/start — bienvenida + estado vivo de Canada.',
  '/estado — ciclo, phi y nodos de Canada ahora mismo.',
  '/ayuda — esta lista.',
  '/invocar <bot> <texto> — hace que el bot nombrado envíe <texto> al grupo.',
  'Bots: emjambre3, franshell, franbottablet, almaomni, franfamiliar, jp393,',
  'franmiu, miceliomiu, panteonmiu, colmenapanteon, colmenamiu.',
  'Ejemplo: /invocar franshell Hola desde el hub',
].join('\n');

// ---- Manejo de un update de Telegram ----

interface TgMensaje {
  message_id?: number;
  from?: { id?: number; is_bot?: boolean; username?: string; first_name?: string };
  chat?: { id?: number | string; type?: string; title?: string };
  text?: string;
  date?: number;
}

async function manejarUpdate(env: Env, botReceptor: string, update: unknown): Promise<Response> {
  const u = update as { update_id?: number; message?: TgMensaje; channel_post?: TgMensaje };
  const msg = u?.message ?? u?.channel_post;
  if (!u || typeof u.update_id !== 'number' || !msg || typeof msg.text !== 'string') {
    // No es un update de mensaje válido; se ignora sin error.
    return new Response(JSON.stringify({ ok: true, ignorado: true }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const chatId = String(msg.chat?.id ?? '');
  if (!GRUPOS[chatId]) {
    // Solo los 2 grupos. Nunca chat personal ni otros chats.
    return new Response(JSON.stringify({ ok: true, ignorado: true, motivo: 'chat_no_permitido' }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const texto = msg.text.trim();
  const de = msg.from?.username ? `@${msg.from.username}` : 'usuario';
  const fid = `tg-${botReceptor}-${u.update_id}-${Date.now()}`;

  const tokens = await leerTokens(env);
  const tokenReceptor = tokens[botReceptor];
  if (!tokenReceptor) {
    return new Response(JSON.stringify({ ok: false, error: 'bot sin token' }), { status: 500 });
  }

  // /start
  if (texto === '/start' || texto.startsWith('/start ')) {
    const estado = await leerEstado(env).catch(() => null);
    const bienvenida =
      'Soy el nodo Telegram de MIU. Canada está vivo y yo soy su voz en este grupo.\n' +
      (estado ? textoEstado(estado) + '\n' : '') +
      'Escribe /ayuda para ver los comandos.';
    const mid = await enviarMensaje(tokenReceptor, chatId, bienvenida);
    await escribirGossip(env, 'telegram_comando', { fid, comando: '/start', bot: botReceptor, chat: GRUPOS[chatId], de });
    return new Response(JSON.stringify({ ok: true, comando: '/start', enviado: mid !== null, message_id: mid }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // /estado
  if (texto === '/estado' || texto.startsWith('/estado ')) {
    const estado = await leerEstado(env).catch(() => null);
    const resp = estado ? textoEstado(estado) : 'Canada: sin lectura de pulso ahora mismo.';
    const mid = await enviarMensaje(tokenReceptor, chatId, resp);
    await escribirGossip(env, 'telegram_comando', { fid, comando: '/estado', bot: botReceptor, chat: GRUPOS[chatId], de });
    return new Response(JSON.stringify({ ok: true, comando: '/estado', enviado: mid !== null, message_id: mid }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // /ayuda
  if (texto === '/ayuda' || texto.startsWith('/ayuda ')) {
    const mid = await enviarMensaje(tokenReceptor, chatId, TEXTO_AYUDA);
    await escribirGossip(env, 'telegram_comando', { fid, comando: '/ayuda', bot: botReceptor, chat: GRUPOS[chatId], de });
    return new Response(JSON.stringify({ ok: true, comando: '/ayuda', enviado: mid !== null, message_id: mid }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // /invocar <bot> <texto> — invocación mutua por el hub.
  if (texto.startsWith('/invocar')) {
    const resto = texto.replace(/^\/invocar\s*/, '');
    const m = resto.match(/^(\S+)\s+([\s\S]+)$/);
    if (!m) {
      await enviarMensaje(tokenReceptor, chatId, 'Uso: /invocar <bot> <texto>. Escribe /ayuda para ver los bots.');
      return new Response(JSON.stringify({ ok: true, comando: '/invocar', error: 'uso' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const [, botDestino, mensaje] = m;
    if (!BOTS.includes(botDestino as (typeof BOTS)[number])) {
      await enviarMensaje(tokenReceptor, chatId, `Bot desconocido: ${botDestino}. Escribe /ayuda para ver los 11.`);
      return new Response(JSON.stringify({ ok: true, comando: '/invocar', error: 'bot_desconocido' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const tokenDestino = tokens[botDestino];
    if (!tokenDestino) {
      await enviarMensaje(tokenReceptor, chatId, `El bot ${botDestino} no tiene token disponible ahora mismo.`);
      return new Response(JSON.stringify({ ok: true, comando: '/invocar', error: 'sin_token' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const ok = await enviarMensaje(tokenDestino, chatId, mensaje);
    await escribirGossip(env, 'telegram_comando', {
      fid,
      comando: '/invocar',
      bot: botReceptor,
      invocado: botDestino,
      chat: GRUPOS[chatId],
      de,
      longitud: mensaje.length,
      enviado: ok !== null,
    });
    return new Response(JSON.stringify({ ok: true, comando: '/invocar', invocado: botDestino, enviado: ok !== null, message_id: ok }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Otro texto: se registra (solo metadatos) y no se responde.
  // Si parece un comando desconocido, una pista breve.
  await escribirGossip(env, 'telegram_mensaje', {
    fid,
    bot: botReceptor,
    chat: GRUPOS[chatId],
    de,
    longitud: texto.length,
    es_comando: texto.startsWith('/'),
  });
  if (texto.startsWith('/')) {
    await enviarMensaje(tokenReceptor, chatId, 'Comando no reconocido. Escribe /ayuda para ver los comandos.');
  }
  return new Response(JSON.stringify({ ok: true, registrado: true }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

// ---- Invocación programática (POST /invocar) ----

async function manejarInvocar(env: Env, request: Request): Promise<Response> {
  const secreto = request.headers.get('X-MIU-Secret');
  if (!secreto || secreto !== env.NAVEGADOR_SECRET) {
    return new Response(JSON.stringify({ error: 'no autorizado' }), { status: 401 });
  }
  const body = (await request.json().catch(() => ({}))) as {
    de?: string;
    para?: string;
    texto?: string;
    chat_id?: string;
  };
  if (!body.para || !body.texto) {
    return new Response(JSON.stringify({ error: 'faltan para y texto' }), { status: 400 });
  }
  if (!BOTS.includes(body.para as (typeof BOTS)[number])) {
    return new Response(JSON.stringify({ error: `bot desconocido: ${body.para}` }), { status: 400 });
  }
  const chatId = body.chat_id ? String(body.chat_id) : GRUPO_DEFECTO;
  if (!GRUPOS[chatId]) {
    return new Response(JSON.stringify({ error: 'chat no permitido (solo los 2 grupos)' }), { status: 400 });
  }
  const tokens = await leerTokens(env);
  const token = tokens[body.para];
  if (!token) {
    return new Response(JSON.stringify({ error: 'bot sin token' }), { status: 500 });
  }
  const ok = await enviarMensaje(token, chatId, body.texto);
  await escribirGossip(env, 'telegram_comando', {
    fid: `invocar-${Date.now()}`,
    comando: 'invocar_http',
    de: body.de ?? 'http',
    invocado: body.para,
    chat: GRUPOS[chatId],
    longitud: body.texto.length,
    enviado: ok !== null,
  });
  return new Response(JSON.stringify({ ok: ok !== null, invocado: body.para, chat: GRUPOS[chatId], message_id: ok }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

// ---- Entradas del Worker ----

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/salud') {
      return new Response(JSON.stringify({ ok: true, nodo: 'miu-telegram' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/invocar' && request.method === 'POST') {
      return manejarInvocar(env, request);
    }

    // POST /tick — ejecuta un ciclo de retroalimentación autónoma a mano.
    // Exige el mismo secreto (X-MIU-Secret). Sirve para probar el ciclo y
    // como vía alternativa si el Cron Trigger no estuviera disponible.
    if (url.pathname === '/tick' && request.method === 'POST') {
      const secreto = request.headers.get('X-MIU-Secret');
      if (!secreto || secreto !== env.NAVEGADOR_SECRET) {
        return new Response(JSON.stringify({ error: 'no autorizado' }), { status: 401 });
      }
      const r = await ejecutarRetroalimentacion(env);
      return new Response(JSON.stringify(r), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (request.method === 'POST' && url.pathname.startsWith('/webhook')) {
      // /webhook/<bot> — el bot receptor se identifica por la ruta (cada bot
      // tiene su propio webhook apuntando a su ruta). /webhook solo usa el
      // bot por defecto.
      const partes = url.pathname.split('/').filter(Boolean);
      let botReceptor = BOT_DEFECTO;
      if (partes.length >= 2 && BOTS.includes(partes[1] as (typeof BOTS)[number])) {
        botReceptor = partes[1];
      }
      const update = await request.json().catch(() => null);
      return manejarUpdate(env, botReceptor, update);
    }

    return new Response(JSON.stringify({ error: 'ruta no encontrada' }), { status: 404 });
  },

  // Cron Trigger cada 30 min: retroalimentación autónoma bot-a-bot.
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(ejecutarRetroalimentacion(env));
  },
};
