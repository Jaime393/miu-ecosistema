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

const VERSION = '0.2.0-integracion';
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
        resultado.pasos.push({ accion: paso.accion, ok: !!r.ok, estado: r.estado ?? null, lecturas: r.lecturas ?? null });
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

// ---- Superficie de mando (vía A: el runner habla aquí por CDP) ----

globalThis.__miuExtension = { configurar, ejecutarTarea, estado, sentir, version: VERSION };
