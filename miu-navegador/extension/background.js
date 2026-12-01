// miu-extension — background.js (service worker, MV3, type: module)
// El cerebro de la extensión: guarda la configuración, coordina los
// puertos con los content scripts y ejecuta el bucle de tareas.
// Pasos 0-2: esqueleto + sentir. La ejecución real de acciones (paso 3)
// y las sesiones (paso 5) se integran en los puntos marcados abajo.
//
// Reglas duras (diseño §3.5, §5):
// - La config vive SOLO en chrome.storage.session (nunca en archivos,
//   nunca en chrome.storage.local). El service worker es efímero; la
//   sesión sobrevive a sus reciclajes.
// - Vocabulario cerrado de acciones. Nunca eval de cadenas remotas.
// - Sin externally_connectable, sin web_accessible_resources (manifiesto).
// - Sin websocket ni puerto local: el mando llega por la cola de tareas
//   (vía A: el runner habla con este worker por CDP; vía B: sondeo
//   propio, apagado por defecto).

import { ejecutarAccion } from './input.js';
// sesiones.js ya NO es un stub: el agente del paso 5 entregó la
// implementación real en paralelo (presentar/leerTarro/sesionViva,
// solo chrome.cookies, sin Supabase). La lectura/escritura en
// sesiones_navegador es del llamador: en vía A la hace el runner,
// en vía B el propio worker (paso 7).
import { presentar, leerTarro, sesionViva } from './sesiones.js';

const VERSION = '0.3.0-paso67';
const CONFIG_CLAVE = 'miu-config';
const PUERTO_NOMBRE = 'miu-sensor';
const SENTIR_TIMEOUT_MS = 15000;
const PUERTO_ESPERA_MS = 10000;

// Allowlist del motor: unión de la del Worker y la del runner, SIN
// groq.com. Espejo de manifest.json; la validación aquí es defensa en
// profundidad (el manifiesto ya limita dónde se inyecta y a dónde
// se puede llegar).
const DOMINIOS_PERMITIDOS = [
  'api.github.com',
  'cloudflare.com',
  'example.com',
  'github.com',
  'gmail.com',
  'google.com',
  'huggingface.co',
  'raw.githubusercontent.com',
  'supabase.com',
  'vercel.app',
  'wikipedia.org',
  'workers.dev',
  'zenodo.org',
];

// Vocabulario cerrado. Nada fuera de esta lista se ejecuta jamás.
// Integración (2026-12-01): 'mover' se añade para alinear con el lote
// del paso 3 (input.js lo admite y el worker de fondo lo rechazaba);
// 'leer' ya estaba aquí y ahora también lo admite el lote (ver input.js).
const ACCIONES_VALIDAS = new Set([
  'ir',
  'sentir',
  'clic',
  'escribir',
  'scroll',
  'leer',
  'esperar',
  'parar',
  'mover',
]);

function dominioPermitido(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return DOMINIOS_PERMITIDOS.some((d) => host === d || host.endsWith('.' + d));
  } catch {
    return false;
  }
}

// ---- Configuración (chrome.storage.session) ----

function validarConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new Error('configurar: cfg inválida');
  const { supabaseUrl, supabaseAnonKey, navegadorSecret, sustrato } = cfg;
  if (typeof supabaseUrl !== 'string' || !supabaseUrl.startsWith('https://')) {
    throw new Error('configurar: supabaseUrl debe ser https');
  }
  // Vía A (mandoB === false): el runner presenta la sesión y guarda los
  // secretos (SECRET_KEY); la extensión NO los recibe: anonKey y
  // navegadorSecret pueden ser null. La SECRET_KEY del runner NUNCA va
  // a la extensión ni a chrome.storage.session. Vía B (mandoB === true):
  // el sondeo propio sí los necesita y siguen siendo obligatorios.
  const mandoB = cfg.mandoB === true;
  if (mandoB) {
    if (typeof supabaseAnonKey !== 'string' || supabaseAnonKey.length === 0) {
      throw new Error('configurar: supabaseAnonKey vacía');
    }
    if (typeof navegadorSecret !== 'string' || navegadorSecret.length === 0) {
      throw new Error('configurar: navegadorSecret vacío');
    }
  }
  return {
    supabaseUrl,
    supabaseAnonKey: typeof supabaseAnonKey === 'string' && supabaseAnonKey.length > 0 ? supabaseAnonKey : null,
    navegadorSecret: typeof navegadorSecret === 'string' && navegadorSecret.length > 0 ? navegadorSecret : null,
    sustrato: typeof sustrato === 'string' && sustrato.length > 0 ? sustrato : 'sin-sustrato',
    mandoB,
  };
}

async function configurar(cfg) {
  const normalizada = validarConfig(cfg);
  await chrome.storage.session.set({ [CONFIG_CLAVE]: normalizada });
  // Mando B (paso 7): con mandoB true arranca el sondeo propio (alarma
  // + sondeo inmediato); con mandoB false se apaga (defecto en la nube).
  if (normalizada.mandoB) await iniciarMandoB();
  else await pararMandoB();
  return { ok: true, mandoB: normalizada.mandoB, sustrato: normalizada.sustrato };
}

async function leerConfig() {
  const guardado = await chrome.storage.session.get(CONFIG_CLAVE);
  return guardado[CONFIG_CLAVE] ?? null;
}

async function estado() {
  const cfg = await leerConfig();
  return {
    version: VERSION,
    configurada: cfg !== null,
    mandoB: cfg?.mandoB ?? false,
    sustrato: cfg?.sustrato ?? null,
    puertos: [...puertos.keys()],
    pendientes: pendientes.size,
    cola: cola.length,
    sondeoB: await leerSondeoB(),
  };
}

// ---- Puertos con los content scripts ----

const puertos = new Map(); // tabId -> chrome.runtime.Port
const pendientes = new Map(); // id -> { resolve, reject, timer, tabId }
let secuencia = 0;

function registrarPuerto(puerto, tabId) {
  puertos.set(tabId, puerto);
  puerto.onMessage.addListener((msg) => alRecibirMensaje(msg, tabId));
  puerto.onDisconnect.addListener(() => {
    if (puertos.get(tabId) === puerto) puertos.delete(tabId);
    for (const [id, p] of pendientes) {
      if (p.tabId === tabId) {
        clearTimeout(p.timer);
        pendientes.delete(id);
        p.reject(new Error('puerto cerrado antes de responder'));
      }
    }
  });
}

function conectarPuerto(tabId) {
  const existente = puertos.get(tabId);
  if (existente) return existente;
  const puerto = chrome.tabs.connect(tabId, { name: PUERTO_NOMBRE });
  registrarPuerto(puerto, tabId);
  return puerto;
}

function alRecibirMensaje(msg, tabId) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.tipo === 'pedir-telemetria') {
    // El content script pide la telemetría del mundo MAIN. Se lee
    // con chrome.scripting.executeScript({ world: 'MAIN' }) — sin
    // bridge-main.js (la función viaja serializada) y sin sonda
    // inline (la CSP la bloquea). Si falla, telemetría null.
    void responderTelemetria(tabId, msg.id);
    return;
  }
  if (msg.tipo === 'sentir-respuesta' && pendientes.has(msg.id)) {
    const p = pendientes.get(msg.id);
    clearTimeout(p.timer);
    pendientes.delete(msg.id);
    p.resolve(msg.informe);
    return;
  }
  if (msg.tipo === 'solicitud-parar') {
    // El overlay pide parar. En el esqueleto no hay ejecución que
    // detener; queda registrado para el paso 3.
    console.warn('miu-extension: solicitud de parada desde la pestaña', tabId);
  }
  // 'listo' (anuncio del content script) no necesita respuesta.
}

chrome.runtime.onConnect.addListener((puerto) => {
  if (puerto.name !== PUERTO_NOMBRE) return;
  const tabId = puerto.sender?.tab?.id;
  if (tabId == null) return;
  registrarPuerto(puerto, tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  puertos.delete(tabId);
});

async function esperarPuerto(tabId, timeoutMs = PUERTO_ESPERA_MS) {
  const inicio = Date.now();
  while (!puertos.has(tabId)) {
    if (Date.now() - inicio > timeoutMs) {
      throw new Error(`sin content script en la pestaña ${tabId} tras ${timeoutMs} ms`);
    }
    await new Promise((res) => setTimeout(res, 250));
  }
}

// ---- Sentir ----

// Corre en el mundo MAIN de la pestaña (serializada por
// chrome.scripting.executeScript). Lee el resumen de telemetría de
// la demo; null si la página no lo expone.
function leerTelemetriaMain() {
  try {
    return typeof window.__miuTelemetriaResumen === 'function'
      ? window.__miuTelemetriaResumen()
      : null;
  } catch {
    return null;
  }
}

async function responderTelemetria(tabId, id) {
  let telemetria = null;
  try {
    const inyecciones = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: leerTelemetriaMain,
    });
    const valor = inyecciones?.[0]?.result;
    telemetria = valor && typeof valor === 'object' ? valor : null;
  } catch {
    telemetria = null;
  }
  try {
    puertos.get(tabId)?.postMessage({ tipo: 'telemetria-respuesta', id, telemetria });
  } catch {
    // Puerto muerto; el content script resuelve por timeout.
  }
}

async function sentir(tabId) {
  if (!Number.isInteger(tabId)) throw new Error('sentir: tabId inválido');
  const puerto = conectarPuerto(tabId);
  const id = `s${++secuencia}-${Date.now()}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendientes.delete(id);
      reject(new Error(`sentir: sin respuesta de la pestaña ${tabId} en ${SENTIR_TIMEOUT_MS} ms`));
    }, SENTIR_TIMEOUT_MS);
    pendientes.set(id, { resolve, reject, timer, tabId });
    try {
      puerto.postMessage({ tipo: 'sentir', id });
    } catch (e) {
      clearTimeout(timer);
      pendientes.delete(id);
      reject(e);
    }
  });
}

// ---- Bucle de tareas (esqueleto) ----

function validarTarea(tarea) {
  if (!tarea || typeof tarea !== 'object') throw new Error('ejecutarTarea: tarea inválida');
  if (tarea.url !== undefined && tarea.url !== null && !dominioPermitido(tarea.url)) {
    throw new Error(`ejecutarTarea: dominio no permitido: ${tarea.url}`);
  }
  const pasos = Array.isArray(tarea.pasos) && tarea.pasos.length > 0
    ? tarea.pasos
    : [{ accion: 'sentir' }];
  for (const paso of pasos) {
    if (!paso || !ACCIONES_VALIDAS.has(paso.accion)) {
      throw new Error(`ejecutarTarea: acción fuera del vocabulario: ${paso?.accion}`);
    }
    if (paso.accion === 'ir' && paso.url && !dominioPermitido(paso.url)) {
      throw new Error(`ejecutarTarea: dominio no permitido: ${paso.url}`);
    }
  }
  return {
    id: typeof tarea.id === 'string' ? tarea.id : null,
    url: tarea.url ?? null,
    sitio: typeof tarea.sitio === 'string' ? tarea.sitio : null,
    storageState: tarea.storageState && typeof tarea.storageState === 'object' ? tarea.storageState : null,
    // Integración (2026-12-01): perfil/semilla se conservan (antes se
    // descartaban y la acción corría con 'normal' + semilla aleatoria).
    perfil: typeof tarea.perfil === 'string' && tarea.perfil.length > 0 ? tarea.perfil : 'normal',
    semilla: Number.isInteger(tarea.semilla) ? tarea.semilla : null,
    pasos,
  };
}

async function ejecutarTrabajo(trabajo, opts) {
  const cfg = await leerConfig();
  const inicio = Date.now();
  const resultado = {
    tareaId: trabajo.id,
    estado: 'esqueleto',
    perfil: trabajo.perfil,
    semilla: trabajo.semilla,
    pasos: [],
    sentir: null,
    sesion: null,
    sesionRefrescada: null,
    duracionMs: null,
    // Paso 6: el dwell y los eventos del lote vuelven en el resultado
    // para que el llamador (runner vía A, mando B) los registre en el
    // intento. Antes el dwell vivía solo dentro de la extensión y el
    // runner registraba dwell_ms:null.
    dwell_ms: 0,
    eventos: { mousemove: 0, keydown: 0, wheel: 0, click: 0 },
    tabId: null,
  };

  // INTEGRACIÓN PASO 5: sesiones.js — presentar(storageState).
  // El storageState (formato Playwright) lo aporta el llamador: en
  // vía A el runner ya siembra con context.addCookies() y aquí solo
  // se refresca; en vía B el worker lo lee de sesiones_navegador
  // (paso 7). Sin storageState no hay nada que presentar.
  if (trabajo.sitio && trabajo.storageState) {
    resultado.sesion = await presentar(trabajo.storageState);
  } else if (trabajo.sitio) {
    resultado.sesion = { estado: 'sin-storage-state', nota: 'vía A: el runner siembra; vía B (paso 7) leerá sesiones_navegador' };
  }

  // Resolver pestaña: la de opts.tabId, o una nueva con la url.
  let tabId = opts.tabId ?? null;
  if (tabId == null && trabajo.url) {
    const tab = await chrome.tabs.create({ url: trabajo.url, active: true });
    tabId = tab.id;
  }
  if (tabId == null) throw new Error('ejecutarTarea: sin pestaña ni url');
  // La pestaña vuelve en el resultado: el mando B la necesita para
  // observar el desafío y cerrarla al terminar (vía A la ignora: el
  // runner cierra el contexto entero).
  resultado.tabId = tabId;

  await esperarPuerto(tabId);

  for (const paso of trabajo.pasos) {
    if (paso.accion === 'sentir') {
      resultado.sentir = await sentir(tabId);
      resultado.pasos.push({ accion: 'sentir', ok: true });
    } else if (paso.accion === 'parar') {
      resultado.pasos.push({ accion: 'parar', ok: true, nota: 'parada solicitada' });
      break;
    } else if (paso.accion === 'ir') {
      // 'ir' navega y vuelve a sentir. La navegación la hace el worker
      // (chrome.tabs.update); el clic/tecleo/scroll es del paso 3.
      if (!paso.url) throw new Error("paso 'ir' sin url");
      await chrome.tabs.update(tabId, { url: paso.url });
      await esperarPuerto(tabId);
      resultado.pasos.push({ accion: 'ir', ok: true, url: paso.url });
    } else {
      // INTEGRACIÓN PASO 3: input.js
      // ejecutarAccion lanza si el paso falla (p. ej. selector sin
      // caja, perfil sin esa capacidad): se registra el fallo, la
      // tarea queda en 'fallo-paso' y el bucle se detiene, igual que
      // un lote del paso 3 se detiene en su primer fallo.
      try {
        const r = await ejecutarAccion(tabId, paso, trabajo.perfil, trabajo.semilla ?? undefined);
        // Paso 6: el dwell y los eventos de este lote se suman al
        // resultado (el dwell es determinista por perfil+semilla, así
        // que cada lote de una acción repite el mismo valor; la suma es
        // el dwell total sorteado antes de actuar).
        if (typeof r.dwell_ms === 'number') resultado.dwell_ms += r.dwell_ms;
        if (r.eventos && typeof r.eventos === 'object') {
          for (const k of ['mousemove', 'keydown', 'wheel', 'click']) {
            if (typeof r.eventos[k] === 'number') resultado.eventos[k] += r.eventos[k];
          }
        }
        resultado.pasos.push({ accion: paso.accion, ok: !!r.ok, estado: r.estado ?? null, lecturas: r.lecturas ?? null, dwell_ms: r.dwell_ms ?? null, eventos: r.eventos ?? null, modo: r.modo ?? null });
      } catch (e) {
        resultado.pasos.push({ accion: paso.accion, ok: false, error: String(e?.message ?? e).slice(0, 200) });
        resultado.estado = 'fallo-paso';
        break;
      }
    }
  }

  // INTEGRACIÓN PASO 5: sesiones.js — leerTarro(sitio) + sesionViva(sitio).
  // El tarro vuelve en formato Playwright; el upsert en
  // sesiones_navegador lo hace el llamador (vía A: el runner).
  if (trabajo.sitio) {
    try {
      const tarro = await leerTarro(trabajo.sitio);
      resultado.sesionRefrescada = {
        ok: true,
        cookies: tarro.cookies.length,
        viva: await sesionViva(trabajo.sitio),
      };
    } catch (e) {
      resultado.sesionRefrescada = { ok: false, error: String(e?.message ?? e) };
    }
  }

  resultado.duracionMs = Date.now() - inicio;
  return resultado;
}

const cola = [];
let procesando = false;

async function procesarCola() {
  if (procesando) return;
  procesando = true;
  try {
    while (cola.length > 0) {
      const item = cola.shift();
      try {
        item.resolve(await ejecutarTrabajo(item.trabajo, item.opts));
      } catch (e) {
        item.reject(e);
      }
    }
  } finally {
    procesando = false;
  }
}

function ejecutarTarea(tarea, opts = {}) {
  const trabajo = validarTarea(tarea);
  return new Promise((resolve, reject) => {
    cola.push({ trabajo, opts, resolve, reject });
    void procesarCola();
  });
}

// ---- Mando vía B (paso 7): el service worker sondea por sí mismo ----
//
// El sondeo vive en el service worker desde el día uno, apagado por
// defecto (mandoB:false; configurar lo enciende solo con configuración
// explícita). Con mandoB:true, el worker lee tareas_navegador por
// PostgREST con la clave anon + NAVEGADOR_SECRET (cabecera X-MIU-Secret,
// mismo patrón que el endpoint del Worker), toma una tarea, presenta la
// sesión desde sesiones_navegador, la ejecuta, y escribe resultado +
// intento + gossip. La SECRET_KEY del runner NUNCA llega aquí.
//
// Qué tareas toma: SOLO origen `extension-via-b*` (su propia cola).
// Nunca toca el flujo multimotor ni las tareas normales: el Worker y el
// runner las toman por su lado. Dos formas de tomar:
//   - pendiente: la toma (PATCH en_curso + intentos+1), como el resto.
//   - reserva: una tarea creada en `en_curso` con intentos=0 (ni el
//     Worker por cron ni el runner toman tareas en_curso): el sondeo la
//     acepta como reserva propia y marca intentos=1. Es la forma de
//     probar B sin carrera contra el cron de 10 min del Worker.
// Sustrato de vía B: 'github-actions' (la nube). El sustrato de
// dispositivo está FUERA por principio (orden del Jardinero 2026-12-01).

const ORIGEN_VIA_B = 'extension-via-b';
const SISTEMA_DESAFIO_B = 'turnstile_managed';
const SUSTRATO_VIA_B = 'github-actions';
const ALARMA_SONDEO_B = 'miu-sondeo-b';
const SONDEO_PERIODO_MIN = 1;
const CLAVE_SONDEO_B = 'miu-sondeo-b';
const PERFILES_B = ['silencioso', 'tortuga', 'normal', 'rapido'];
const MAX_INTENTOS_TAREA_B = 6;

async function sbB(cfg, path, init = {}) {
  const headers = {
    apikey: cfg.supabaseAnonKey,
    Authorization: `Bearer ${cfg.supabaseAnonKey}`,
    'X-MIU-Secret': cfg.navegadorSecret,
    'Content-Type': 'application/json',
    ...(init.headers || {}),
  };
  // Timeout por petición: sin red, un fetch colgado no debe bloquear el
  // sondeo indefinidamente (el service worker es efímero).
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    return await fetch(`${cfg.supabaseUrl}/rest/v1/${path}`, { ...init, headers, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function guardarSondeoB(info) {
  try {
    await chrome.storage.session.set({ [CLAVE_SONDEO_B]: { ...info, ts: new Date().toISOString() } });
  } catch {}
}

async function leerSondeoB() {
  try {
    const g = await chrome.storage.session.get(CLAVE_SONDEO_B);
    return g[CLAVE_SONDEO_B] ?? null;
  } catch {
    return null;
  }
}

async function extensionYaProbo(cfg, tareaId) {
  try {
    const r = await sbB(cfg, `resultados_navegador?tarea_id=eq.${tareaId}&select=motor,datos`);
    if (!r.ok) return false;
    const rows = await r.json();
    return (rows || []).some((row) => row?.datos?.desafio?.submotor === 'extension');
  } catch {
    return false;
  }
}

async function tomarTareaB(cfg) {
  const r = await sbB(cfg, `tareas_navegador?origen=like.${ORIGEN_VIA_B}*&order=creada_ts.asc&limit=5&select=*`);
  if (!r.ok) throw new Error(`sondeo B: leer tareas HTTP ${r.status}`);
  const rows = await r.json();
  for (const cand of rows || []) {
    if (!dominioPermitido(cand.url)) continue;
    const esPendiente = cand.estado === 'pendiente';
    const esReserva = cand.estado === 'en_curso' && (cand.intentos || 0) === 0;
    if (!esPendiente && !esReserva) continue;
    if ((cand.intentos || 0) >= MAX_INTENTOS_TAREA_B) {
      await sbB(cfg, `tareas_navegador?id=eq.${cand.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ estado: 'necesita_humano' }),
      });
      continue;
    }
    if (await extensionYaProbo(cfg, cand.id)) continue;
    const cuerpo = esReserva
      ? { intentos: 1 }
      : { estado: 'en_curso', intentos: (cand.intentos || 0) + 1 };
    const toma = await sbB(cfg, `tareas_navegador?id=eq.${cand.id}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(cuerpo),
    });
    if (!toma.ok) throw new Error(`sondeo B: tomar tarea HTTP ${toma.status}`);
    const tomadas = await toma.json();
    if (Array.isArray(tomadas) && tomadas.length > 0) return tomadas[0];
  }
  return null;
}

function semillaAleatoriaB() {
  try {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    return buf[0] % 2 ** 31;
  } catch {
    return Math.floor(Math.random() * 2 ** 31);
  }
}

// Perfil menos intentado en el historial de la extensión (rotación por
// conteo, sin ε-greedy: el sondeo B no trae el selector del runner).
async function elegirPerfilB(cfg) {
  const conteo = { silencioso: 0, tortuga: 0, normal: 0, rapido: 0 };
  try {
    const r = await sbB(cfg, `intentos_desafio?sistema_desafio=eq.${SISTEMA_DESAFIO_B}&motor=eq.extension&submotor=eq.chrome-extension&sustrato=eq.${SUSTRATO_VIA_B}&order=ts.desc&limit=200&select=perfil_id`);
    if (r.ok) {
      for (const fila of await r.json()) {
        if (fila.perfil_id in conteo) conteo[fila.perfil_id] += 1;
      }
    }
  } catch {}
  const minimo = Math.min(...PERFILES_B.map((p) => conteo[p]));
  const candidatos = PERFILES_B.filter((p) => conteo[p] === minimo);
  const perfil = candidatos[Math.floor(Math.random() * candidatos.length)];
  return { perfil, semilla: semillaAleatoriaB() };
}

async function cargarSesionB(cfg, sitio) {
  if (!sitio) return null;
  const r = await sbB(cfg, `sesiones_navegador?sitio=eq.${encodeURIComponent(sitio)}&sustrato=eq.${encodeURIComponent(SUSTRATO_VIA_B)}&select=storage_state`);
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length > 0 ? rows[0].storage_state : null;
}

// Observa el desafío en la pestaña (misma regla que el runner: el
// veredicto es lo observado). Reutiliza sentir() por el puerto.
async function observarDesafioB(tabId, esperaMs = 25000) {
  const inicio = Date.now();
  const evidencia = { titulo: null, estados: { managed: 'pendiente', noninteractive: 'pendiente' }, iframes_turnstile: 0, token_len_managed: null, telemetria: null };
  const terminal = (s) => s === 'exito' || (typeof s === 'string' && (s.startsWith('error') || s.startsWith('expirado') || s.startsWith('timeout')));
  let fallos = 0;
  while (Date.now() - inicio < esperaMs) {
    try {
      const informe = await sentir(tabId);
      fallos = 0;
      evidencia.titulo = informe.titulo ?? null;
      evidencia.estados = { managed: informe.desafio?.managed ?? null, noninteractive: informe.desafio?.noninteractive ?? null };
      evidencia.iframes_turnstile = informe.desafio?.iframes?.length ?? 0;
      evidencia.token_len_managed = informe.desafio?.token_len_managed ?? null;
      evidencia.telemetria = informe.telemetria ?? null;
      if (terminal(evidencia.estados.managed)) {
        const ok = evidencia.estados.managed === 'exito';
        return { presente: true, superado: ok, motivo: ok ? undefined : `managed=${evidencia.estados.managed}`, evidencia };
      }
    } catch {
      fallos += 1;
      if (fallos >= 3) break;
    }
    await new Promise((res) => setTimeout(res, 2000));
  }
  if (evidencia.iframes_turnstile > 0 || evidencia.estados.managed !== 'pendiente' || evidencia.estados.noninteractive !== 'pendiente') {
    return {
      presente: true,
      superado: false,
      motivo: `sin_exito_tras_espera managed=${evidencia.estados.managed} noninteractive=${evidencia.estados.noninteractive}`,
      evidencia,
    };
  }
  return { presente: false, superado: false, motivo: 'sin_widget', evidencia };
}

function extraerCodigoErrorB(motivo) {
  if (!motivo) return null;
  const m = motivo.match(/error:(\d+)/);
  return m ? m[1] : null;
}

async function escribirResultadoB(cfg, tarea, resumen, datos, error) {
  const r = await sbB(cfg, 'resultados_navegador?select=id', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ tarea_id: tarea.id, motor: 'github-actions', resumen, datos, error: error ?? null }),
  });
  if (!r.ok) throw new Error(`sondeo B: escribir resultado HTTP ${r.status}`);
  const rows = await r.json();
  return rows[0].id;
}

async function actualizarTareaB(cfg, tarea, estado, resultadoId) {
  const body = { estado };
  if (resultadoId) body.resultado_id = resultadoId;
  await sbB(cfg, `tareas_navegador?id=eq.${tarea.id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

async function registrarIntentoB(cfg, tarea, resultadoId, desafio, registro) {
  try {
    const fila = {
      tarea_id: tarea.id,
      resultado_id: resultadoId,
      sitio: tarea.sitio ?? 'miu-turnstile-demo.jaimepvicente.workers.dev',
      sistema_desafio: SISTEMA_DESAFIO_B,
      motor: 'extension',
      submotor: 'chrome-extension',
      sustrato: SUSTRATO_VIA_B,
      perfil_id: registro.perfil_id,
      semilla: registro.semilla,
      senales: registro.senales,
      resultado: desafio.resultado,
      codigo_error: extraerCodigoErrorB(desafio.motivo ?? null),
      duracion_ms: registro.duracion_ms,
      evidencia: desafio.evidencia ?? {},
    };
    await sbB(cfg, 'intentos_desafio', { method: 'POST', body: JSON.stringify(fila) });
  } catch {
    // El registro no debe tumbar el resultado principal.
  }
}

async function guardarSesionB(cfg, sitio, storageState) {
  if (!sitio || !storageState) return;
  try {
    await sbB(cfg, 'sesiones_navegador?on_conflict=sitio,sustrato', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({ sitio, sustrato: SUSTRATO_VIA_B, storage_state: storageState, actualizada_ts: new Date().toISOString() }),
    });
  } catch {}
}

async function escribirGossipB(cfg, tarea, resumen) {
  try {
    await sbB(cfg, 'gossip_log', {
      method: 'POST',
      body: JSON.stringify({
        origen: 'navegador@github-actions',
        tipo: 'navegador_resultado',
        payload: { fid: `navegador-via-b-${tarea.id.slice(0, 8)}-${Date.now()}`, resumen, tarea_id: tarea.id, url: tarea.url, sustrato: SUSTRATO_VIA_B, via: 'B' },
        confianza: 0.95,
      }),
    });
  } catch {}
}

// Ejecuta UNA tarea tomada por el sondeo B, de principio a fin, y la
// cierra (hecho / necesita_humano / fallo). CAPTCHA → necesita_humano:
// en vía B también solo se observa, nunca clic en el widget.
async function ejecutarTareaB(cfg, tarea) {
  const inicio = Date.now();
  const eleccion = await elegirPerfilB(cfg);
  const perfil = eleccion.perfil;
  const semilla = eleccion.semilla;
  let storageState = null;
  if (tarea.sitio) {
    try { storageState = await cargarSesionB(cfg, tarea.sitio); } catch { storageState = null; }
  }
  // Si la tarea trae su propio storageState, se presenta tal cual
  // (sesionViva + leerTarro los aplica ejecutarTrabajo vía presentar).
  if (tarea.storageState && typeof tarea.storageState === 'object') storageState = tarea.storageState;
  let resultado;
  try {
    resultado = await ejecutarTarea({
      id: tarea.id, url: tarea.url, sitio: tarea.sitio ?? null,
      pasos: tarea.pasos ?? [], perfil, semilla, storageState,
    }, {});
  } catch (e) {
    const msg = String(e?.message ?? e).slice(0, 500);
    const datos = { desafio: { motor: 'github-actions', submotor: 'extension', resultado: 'error', motivo: msg.slice(0, 120), evidencia: {}, perfil, semilla } };
    const resultadoId = await escribirResultadoB(cfg, tarea, `fallo (via B): ${msg.slice(0, 120)}`, datos, msg);
    await actualizarTareaB(cfg, tarea, 'fallo', resultadoId);
    await escribirGossipB(cfg, tarea, `fallo (via B): ${msg.slice(0, 120)}`);
    return { ok: false, estadoFinal: 'fallo', resultadoId, error: msg };
  }
  const tabId = resultado.tabId ?? null;
  if (tabId == null) {
    const msg = 'sin pagina para observar tras ejecutarTarea';
    const datos = { desafio: { motor: 'github-actions', submotor: 'extension', resultado: 'error', motivo: msg, evidencia: {}, perfil, semilla } };
    const resultadoId = await escribirResultadoB(cfg, tarea, `fallo (via B): ${msg}`, datos, msg);
    await actualizarTareaB(cfg, tarea, 'fallo', resultadoId);
    await escribirGossipB(cfg, tarea, `fallo (via B): ${msg}`);
    return { ok: false, estadoFinal: 'fallo', resultadoId, error: msg };
  }
  const veredicto = await observarDesafioB(tabId);
  const telemetria = veredicto.evidencia.telemetria ?? null;
  const resultadoVeredicto = veredicto.superado ? 'superado' : 'humano';
  const estadoFinal = !veredicto.presente ? 'hecho' : (veredicto.superado ? 'hecho' : 'necesita_humano');
  const resumen = !veredicto.presente
    ? `via B: lectura sin desafio: ${veredicto.evidencia.titulo ?? tarea.url}`
    : `via B: desafio ${resultadoVeredicto} (${veredicto.motivo ?? 'sin motivo'})`;
  const datos = {
    desafio: {
      motor: 'github-actions',
      submotor: 'extension',
      resultado: resultadoVeredicto,
      motivo: veredicto.motivo ?? null,
      evidencia: veredicto.evidencia,
      perfil,
      semilla,
    },
    dwell_ms: resultado.dwell_ms ?? null,
    eventos_lote: resultado.eventos ?? null,
    duracion_ms: Date.now() - inicio,
  };
  const registro = {
    perfil_id: perfil,
    semilla,
    senales: {
      bezier: perfil !== 'silencioso',
      jitter: perfil !== 'silencioso',
      overshoot: perfil !== 'silencioso',
      tecleo_lognormal: (resultado.eventos?.keydown ?? 0) > 0,
      scroll_inercial: perfil !== 'silencioso',
      dwell_ms: resultado.dwell_ms ?? null,
      headed: false,
      stealth: true,
      canal_chrome: true,
      extension: true,
      cookies_presentes: !!storageState,
      eventos_raton_observados: telemetria?.mousemove ?? resultado.eventos?.mousemove ?? 0,
      eventos_teclado_observados: telemetria?.keydown ?? resultado.eventos?.keydown ?? 0,
      eventos_rueda_observados: telemetria?.wheel ?? resultado.eventos?.wheel ?? 0,
      ip_tipo: 'datacenter',
    },
    duracion_ms: Date.now() - inicio,
  };
  const resultadoId = await escribirResultadoB(cfg, tarea, resumen, datos, null);
  await registrarIntentoB(cfg, tarea, resultadoId, datos.desafio, registro);
  await actualizarTareaB(cfg, tarea, estadoFinal, resultadoId);
  await escribirGossipB(cfg, tarea, resumen);
  // Refrescar la sesión (tarro post-visita) y cerrar la pestaña.
  if (tarea.sitio) {
    try {
      const tarro = await leerTarro(tarea.sitio);
      await guardarSesionB(cfg, tarea.sitio, tarro);
    } catch {}
  }
  try { await chrome.tabs.remove(tabId); } catch {}
  return { ok: true, estadoFinal, resultadoId, resumen };
}

let sondeandoB = false;

// Un sondeo: toma a lo sumo una tarea y la ejecuta. Nunca lanza: un
// fallo queda registrado en el último sondeo y el siguiente tick lo
// reintenta (la tarea sigue pendiente o en_curso según donde cayera).
async function sondearTareasB() {
  if (sondeandoB) return { ok: false, razon: 'ya-sondeando' };
  sondeandoB = true;
  try {
    const cfg = await leerConfig();
    if (!cfg || cfg.mandoB !== true || !cfg.supabaseAnonKey || !cfg.navegadorSecret) {
      await pararMandoB();
      return { ok: false, razon: 'mandoB-apagado-o-sin-claves' };
    }
    const tarea = await tomarTareaB(cfg);
    if (!tarea) {
      await guardarSondeoB({ tomadas: 0, tareaId: null, error: null });
      return { ok: true, tomadas: 0 };
    }
    const r = await ejecutarTareaB(cfg, tarea);
    await guardarSondeoB({ tomadas: 1, tareaId: tarea.id, error: r.error ?? null, estado: r.estadoFinal ?? null });
    return { ok: true, tomadas: 1, tareaId: tarea.id, estadoFinal: r.estadoFinal ?? null, resultadoId: r.resultadoId ?? null };
  } catch (e) {
    const msg = String(e?.message ?? e).slice(0, 200);
    try { await guardarSondeoB({ tomadas: 0, tareaId: null, error: msg }); } catch {}
    return { ok: false, error: msg };
  } finally {
    sondeandoB = false;
  }
}

async function iniciarMandoB() {
  try {
    if (globalThis.chrome?.alarms?.create) {
      await globalThis.chrome.alarms.create(ALARMA_SONDEO_B, { delayInMinutes: 0, periodInMinutes: SONDEO_PERIODO_MIN });
    }
  } catch {}
  // Sondeo inmediato: la alarma puede tardar hasta un minuto y el
  // service worker es efímero; no esperar a que suene.
  void sondearTareasB();
}

async function pararMandoB() {
  try {
    if (globalThis.chrome?.alarms?.clear) await globalThis.chrome.alarms.clear(ALARMA_SONDEO_B);
  } catch {}
}

if (globalThis.chrome?.alarms?.onAlarm) {
  globalThis.chrome.alarms.onAlarm.addListener((alarma) => {
    if (alarma?.name === ALARMA_SONDEO_B) void sondearTareasB();
  });
}

// ---- Superficie de mando (vía A: el runner habla aquí por CDP) ----

globalThis.__miuExtension = { configurar, ejecutarTarea, estado, sentir, version: VERSION, sondearAhora: sondearTareasB, iniciarMandoB, pararMandoB };
