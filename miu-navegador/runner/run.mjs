/**
 * miu-navegador — runner de GitHub Actions + Playwright (vía B, respaldo)
 * v2.6-multihogar (2026-12-08): hogares múltiples (SUPABASE_URLS /
 * SUPABASE_SECRET_KEYS, orden de drenaje Coord → Dieguito → Cipher → T1);
 * el hogar se resuelve una vez por corrida y es fijo para la tarea
 * (sticky); proxy opcional MIU_PROXY_SERVER; groq.com en allowlist.
 * Versión 2.3-escalon-patrones (2026-12-01)
 * Versión 2.4-extension (2026-12-01): sub-motor `extension` (vía A del
 * motor-extensión, paso 4): el runner lanza un contexto persistente de
 * Chromium con la extensión y habla con su service worker por CDP
 * (sw.evaluate → globalThis.__miuExtension.configurar/ejecutarTarea;
 * la pestaña la crea la extensión y el runner la observa después). Los
 * resultados de la extensión van con motor='github-actions',
 * datos.desafio.submotor='extension'; los intentos con
 * motor='extension', submotor='chrome-extension' (mapa MOTORES_REGISTRO).
 * La autoridad del veredicto sigue siendo detectarDesafio del runner.
 * El SW se busca por el ID de la extensión (derivado de la ruta o
 * fijado por `key` en el manifiesto), nunca serviceWorkers()[0].
 * Versión 2.5-paso67 (2026-12-01): paso 6 (endurecer) + paso 7 (mando
 * vía B). La extensión devuelve dwell_ms y eventos del lote en el
 * resultado de ejecutarTarea y el runner los registra en el intento
 * (antes dwell_ms:null); cada intento de extensión corre la sonda de
 * detección propia (evidencia.deteccion). Modo mando B: si TAREA_ID
 * apunta a una tarea `extension-via-b*`, el runner SOLO lanza el
 * navegador con la extensión preconfigurada mandoB:true (claves anon +
 * navegadorSecret leídas de relay_config en vivo) y observa hasta que
 * la tarea se cierre, sin conducirla (modoMandoB).
 * Versión 2.6.4-detector (2026-12-10): corrección del detector de
 * desafíos, espejo del Worker v2.4.3-coord-detector. Criterio general:
 * una fila solo cuenta como intento si su evidencia muestra un widget
 * presente; "sin dato" no es "fallo" (un estado null —elemento
 * ausente— es sin dato, no desafío presente; sin iframe, sin estado
 * observado, sin token y sin contenedor Aliyun no hay desafío: el
 * veredicto es sin_widget y NO se registra intento). El sistema
 * registrado es el detectado en la página (turnstile_managed / aliyun
 * / recaptcha / hcaptcha), nunca el cableado; el observador multi-motor
 * detecta Aliyun Captcha, no solo Turnstile. Un token emitido
 * (longitud > 0) es éxito en cualquier página (nunca se guarda el
 * token, solo su longitud). La pausa solo cuenta filas con widget
 * evidenciado (evidenciaMuestraWidget en leerIntentosSistema); las
 * filas artefacto viejas (estados null) dejan de vetar sin borrar ni
 * falsificar nada.
 *
 * Mismo esquema de tarea que el Worker de Cloudflare: lee la tarea pendiente
 * más antigua de `tareas_navegador` (hogar activo de la corrida: el primero
 * con pendientes, en orden Coord → Dieguito → Cipher → T1), la ejecuta en Chromium
 * real (Playwright), y escribe el resultado en `resultados_navegador` + gossip.
 *
 * NOVEDAD v2 — modo multi-motor (tareas con origen `multimotor*`):
 * La tarea se intenta por los sub-motores en orden y cada intento registra
 * en `datos.desafio` si el desafío se superó solo (managed, sin puzzle) o
 * pidió humano. Un sub-motor que ya probó una tarea no la repite (se consulta
 * `resultados_navegador`). Si ningún motor la supera, la tarea pasa a
 * `necesita_humano` con el veredicto de cada motor.
 *
 * NOVEDAD v2.2 — sub-motores B3 headed con xvfb:
 * `chromium-headed` y `firefox-headed` lanzan el navegador en modo CON
 * VENTANA (headed) bajo un servidor X virtual. Los corredores ubuntu-latest
 * no tienen pantalla, así que el propio runner levanta Xvfb en :99 (si no
 * hay DISPLAY) antes de lanzar el primer sub-motor headed; si no hay Xvfb
 * en el corredor, el sub-motor registra `no_disponible` (sin_display_xvfb)
 * en vez de romper la corrida. El workflow NO cambia: no hace falta
 * `xvfb-run` en el YAML (el conector además no puede escribir workflows).
 * Hipótesis a prueba: headed cambia la huella headless→headed; si Turnstile
 * sigue dando 600010, la señal dominante es la IP, no el modo de ventana.
 *
 * Sigilo (gratuito, sin servicios externos): `playwright-extra` + plugin
 * stealth (oculta las marcas de automatización: navigator.webdriver,
 * plugins, idiomas, etc.), agente de usuario real, ventana real y zona
 * horaria es-ES/America/Lima. Firefox es un segundo motor con otra huella.
 *
 * Uso en GitHub Actions (workflow .github/workflows/navegador.yml):
 *   env: SUPABASE_URLS / SUPABASE_SECRET_KEYS (listas coma-separadas, mismo
 *   orden; SUPABASE_URL / SUPABASE_SECRET_KEY siguen como legado de un solo
 *   hogar), TAREA_ID (opcional), NAVEGADOR_ANON_CLAVE (defecto self_anon),
 *   MIU_PROXY_SERVER / MIU_PROXY_USER / MIU_PROXY_PASS (opcional).
 *
 * REGLAS DURAS (del diseño, sin cambio):
 *  - NUNCA credenciales ni tokens en el código, en el repo, en gossip ni en
 *    los resultados. La clave secreta llega por variable de entorno (secreto
 *    de GitHub Actions), nunca se escribe en ningún archivo ni se imprime.
 *  - Las sesiones guardadas son cookies, no contraseñas.
 *  - Allowlist de dominios: solo se visitan dominios permitidos.
 *    (groq.com entró en v2.6-multihogar como hunk preparado; el riesgo
 *    está en ~/workspace/reconstruccion/navegador_autonomo_groq_20261208.md.)
 *  - CAPTCHA: en tareas normales, si aparece, la tarea pasa a
 *    `necesita_humano`. No se resuelve con servicios externos. Nunca.
 *    En tareas multi-motor SOLO SE OBSERVA el desafío (si pasa solo o pide
 *    humano); no se hace clic en el widget ni se resuelve nada.
 *  - Aditivo: el nodo SUMA, no poda ni reescribe estados.
 */

import { chromium, firefox } from 'playwright-extra';
import stealth from 'puppeteer-extra-plugin-stealth';
import { execSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { comportarse, leerTelemetriaDemo, muestrearPerfil, teclearHumano, crearRng } from './comportamiento.mjs';
import { elegirPerfil, limitesPermitido } from './selector.mjs';
import { sondearDeteccion } from './sonda_deteccion.mjs';

chromium.use(stealth());
firefox.use(stealth());

// ---- Hogares (v2.6-multihogar) ----
// La cola de tareas ya no vive en un solo proyecto: se drena en orden
// Coord → Dieguito → Cipher → T1. Cada hogar es una URL + su service key,
// en el MISMO orden, coma-separados. El legado de un solo hogar
// (SUPABASE_URL / SUPABASE_SECRET_KEY) sigue funcionando.
// Ningún hogar es punto único: si uno cae o no tiene pendientes, la
// corrida pasa al siguiente. La tarea, una vez tomada en un hogar, vive
// entera en ese hogar (sticky por corrida): su resultado no se puede
// escribir en otro hogar porque el tarea_id no existiría allí.
function nombreHogar(url) {
  const m = String(url).match(/https?:\/\/([a-z0-9]+)\.supabase\.co/i);
  return m ? m[1] : url;
}
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || '';
const HOGARES = (() => {
  const urls = (process.env.SUPABASE_URLS || SUPABASE_URL).split(',').map((s) => s.trim()).filter(Boolean);
  const keys = (process.env.SUPABASE_SECRET_KEYS || SUPABASE_SECRET_KEY).split(',').map((s) => s.trim()).filter(Boolean);
  if (urls.length === 0 || keys.length === 0) {
    console.error('Faltan SUPABASE_URLS/SUPABASE_SECRET_KEYS (o el legado SUPABASE_URL/SUPABASE_SECRET_KEY).');
    process.exit(1);
  }
  if (urls.length !== keys.length) {
    console.error(`SUPABASE_URLS (${urls.length}) y SUPABASE_SECRET_KEYS (${keys.length}) no coinciden en número; revisar los Secrets.`);
    process.exit(1);
  }
  return urls.map((url, i) => ({ url, key: keys[i], nombre: nombreHogar(url) }));
})();
// Clave anon del hogar para el modo mando B (fila en relay_config del
// hogar activo; Coord ya tiene 'self_anon'). Ya no es 'canada_anon'.
const ANON_CLAVE = process.env.NAVEGADOR_ANON_CLAVE || 'self_anon';
const TAREA_ID = process.env.TAREA_ID || null;

// Proxy opcional para Playwright (v2.6-multihogar): MIU_PROXY_SERVER
// (URL sin credenciales) + MIU_PROXY_USER / MIU_PROXY_PASS por separado
// (Playwright no autentica credenciales dentro de la URL del servidor;
// 2026-12-09: las credenciales dentro de la URL hicieron fallar los tres
// proxies probados — AstroProxy, TrueProxies y AceProxies — con timeout
// 30 s vacío; con usuario/clave por separado el AceProxies pasa tráfico).
// Apagado por defecto (vacío = sin proxy). Proxy activo 2026-12-09:
// AceProxies residencial US, 200 MB, plan D8931B86DVR15-091226.
const PROXY_SERVER = process.env.MIU_PROXY_SERVER || '';
const OPCIONES_PROXY = PROXY_SERVER
  ? { proxy: { server: PROXY_SERVER, ...(process.env.MIU_PROXY_USER ? { username: process.env.MIU_PROXY_USER } : {}), ...(process.env.MIU_PROXY_PASS ? { password: process.env.MIU_PROXY_PASS } : {}) } }
  : {};

const DOMINIOS_PERMITIDOS = [
  'supabase.com',
  'cloudflare.com',
  'workers.dev',
  'vercel.app',
  'github.com',
  'huggingface.co',
  // groq.com (v2.6-multihogar, hunk preparado): la consola de Groq solo
  // se visita para crear claves con la variante jaimep.vicente@gmail.com
  // (la base sin puntos está RESTRINGIDA por ToS; ver informe). El riesgo:
  // Turnstile 600010 en IP de centro de datos — el runner de GitHub no
  // pasa el desafío hoy; con proxy residencial la consola CARGA (verificado
  // 2026-12-09), pero la creación de claves necesita sesión Groq y el
  // enlace mágico no puede llegar al runner (credencial protegida).
  'groq.com',
  // Frentes bloqueados por Cloudflare 2026-12-08, a verificar por el runner
  // con el proxy residencial (orden 2026-12-08 14:40; v2.6.2, 2026-12-09):
  // solo lectura, sin cuentas ni pagos. Sin estos dominios el runner los
  // rechaza con "dominio no permitido" antes de navegar.
  'decodo.com',
  'proxying.io',
  'cliproxy.com',
  'requesty.ai',
  // peak.fo (v2.6.3, 2026-12-09): demo en vivo de Turnstile con widget REAL
  // y verificación server-side contra siteverify (el demo oficial de
  // Cloudflare usa la sitekey dummy 1x...AA que siempre pasa y no prueba
  // nada). Prueba de entorno: marcar el checkbox y ver si pasa sin el
  // error habitual. Solo lectura del widget, sin cuentas ni pagos.
  'peak.fo',
  'google.com',
  'gmail.com',
  'zenodo.org',
  'wikipedia.org',
  'example.com',
  'raw.githubusercontent.com',
  'api.github.com',
];

function dominioPermitido(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return DOMINIOS_PERMITIDOS.some((d) => host === d || host.endsWith('.' + d));
  } catch {
    return false;
  }
}

const SELECTORES_CAPTCHA = [
  'iframe[src*="captcha"]',
  'iframe[src*="recaptcha"]',
  'iframe[src*="hcaptcha"]',
  'iframe[src*="turnstile"]',
  '[id*="captcha"]',
  '[class*="captcha"]',
];
const TEXTO_CAPTCHA = /captcha|verify you are human|i'm not a robot|comprueba que eres humano|verifica que eres humano/i;

// ---- Multi-motor (v2) ----

const SUBMOTORES = ['chromium', 'firefox', 'chromium-headed', 'firefox-headed', 'extension']; // en orden de intento

// ---- Sub-motor extension (vía A, paso 4 del motor-extensión) ----
// Mapa motor/submotor por sub-motor. `resultados_navegador.motor` tiene
// CHECK (motor in ('cloudflare','github-actions','termux')), así que los
// resultados de la extensión van con motor='github-actions' y
// datos.desafio.submotor='extension'; `intentos_desafio.motor` es texto
// libre y lleva motor='extension', submotor='chrome-extension' (diseño
// paso 9). El selector ε-greedy de la extensión lee el historial con
// ese par, NO con ('github-actions','extension').
const MOTORES_REGISTRO = {
  'chromium': { motorResultado: 'github-actions', motorIntento: 'github-actions', submotorIntento: 'chromium' },
  'firefox': { motorResultado: 'github-actions', motorIntento: 'github-actions', submotorIntento: 'firefox' },
  'chromium-headed': { motorResultado: 'github-actions', motorIntento: 'github-actions', submotorIntento: 'chromium-headed' },
  'firefox-headed': { motorResultado: 'github-actions', motorIntento: 'github-actions', submotorIntento: 'firefox-headed' },
  'extension': { motorResultado: 'github-actions', motorIntento: 'extension', submotorIntento: 'chrome-extension' },
};
// Ruta de la extensión, resuelta desde run.mjs (miu-navegador/extension).
const EXT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
const ARGS_EXTENSION = [
  '--no-sandbox',
  '--disable-blink-features=AutomationControlled',
  `--disable-extensions-except=${EXT_PATH}`,
  `--load-extension=${EXT_PATH}`,
  '--silent-debugger-extension-api', // esconde el infobar del depurador
];

// ID de la extensión desempaquetada: sin `key` en el manifiesto, Chrome lo
// deriva de la ruta absoluta de la carpeta (SHA-256 de la ruta, primeros
// 128 bits, nibbles a–p). Verificado en local 2026-12-01 con una extensión
// mínima: la ruta .../extension-minima-prueba da
// dbjjolnhfpklbdmelgbdkahainipalcl (coincide con el SW vivo).
// OJO: context.serviceWorkers()[0] NO es fiable — el navegador trae sus
// propios service workers de componentes (p. ej. Gemini) que aparecen
// antes; hay que buscar el SW por su ID. Si el manifiesto fija `key`
// (diseño §3.4), el ID deja de derivarse de la ruta: el fallback busca por
// nombre de manifiesto (miu-extension*).
function idExtensionPorRuta(ruta) {
  const h = createHash('sha256').update(ruta).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + (h[i] >> 4));
    id += String.fromCharCode(97 + (h[i] & 15));
  }
  return id;
}

async function buscarServiceWorkerExtension(context, esperaMs = 15000) {
  const esperado = `chrome-extension://${idExtensionPorRuta(EXT_PATH)}/background.js`;
  const inicio = Date.now();
  while (Date.now() - inicio < esperaMs) {
    const sw = context.serviceWorkers().find((w) => w.url() === esperado);
    if (sw) return sw;
    // Fallback (ID fijado por `key` en el manifiesto): por nombre.
    for (const w of context.serviceWorkers()) {
      try {
        const nombre = await w.evaluate(() => chrome.runtime.getManifest().name);
        if (typeof nombre === 'string' && nombre.toLowerCase().startsWith('miu-extension')) return w;
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return null;
}
const MAX_INTENTOS_MULTIMOTOR = 8; // filas de intentos_desafio: 3 sustratos cloudflare + 5 sub-motores github-actions (ver Worker)

// Escalón de patrones (v2.3): el sustrato del runner es el pool compartido
// de GitHub Actions; los perfiles disponibles incluyen conducta (el runner
// sí simula ratón/tecleo/scroll, a diferencia del Worker).
const SUSTRATO_RUNNER = 'github-actions';
const PERFILES_RUNNER = ['silencioso', 'tortuga', 'normal', 'rapido'];
const SISTEMA_DESAFIO_MULTIMOTOR = 'turnstile_managed';
// Versión del detector de desafíos (queda en evidencia.detector_version
// de cada intento registrado; permite auditar qué detector escribió qué).
// Espejo del Worker (v2.4.3-coord-detector): mismo criterio, misma
// semántica; solo cambia el número de versión.
const DETECTOR_VERSION = '2.6.4';

// Sub-motores headed (B3): necesitan un servidor X. En los corredores de
// Actions no hay pantalla; el runner levanta Xvfb en :99 si hace falta.
let xvfbProc = null;
let displayAsegurado = false;
async function asegurarDisplay() {
  if (displayAsegurado) return true;
  if (process.env.DISPLAY) {
    displayAsegurado = true;
    return true;
  }
  try {
    execSync('which Xvfb', { stdio: 'ignore' });
  } catch {
    return false; // sin Xvfb en este entorno
  }
  try {
    xvfbProc = spawn('Xvfb', [':99', '-screen', '0', '1366x768x24', '-nolisten', 'tcp'], {
      detached: true,
      stdio: 'ignore',
    });
    xvfbProc.unref();
    process.env.DISPLAY = ':99';
    for (let i = 0; i < 25; i++) {
      if (existsSync('/tmp/.X11-unix/X99')) {
        displayAsegurado = true;
        console.log('Xvfb levantado en :99 (DISPLAY=:99).');
        return true;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  } catch {
    return false;
  }
}

function esMultimotor(tarea) {
  return (tarea.origen ?? '').startsWith('multimotor');
}

// Agente de usuario y contexto realistas (iguales para los dos sub-motores).
const UA_REAL =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ARGS_LANZAMIENTO = ['--no-sandbox', '--disable-blink-features=AutomationControlled'];

// ---- Cliente Supabase (REST) ----

// Hogar activo de esta corrida (fijado por resolverHogar antes de tomar
// la tarea). null = aún sin resolver; entonces sb() usa el primer hogar.
let HOGAR_ACTIVO = null;
function hogarActivo() { return HOGAR_ACTIVO || HOGARES[0]; }
function urlHogar() { return hogarActivo().url; }

async function sb(path, init) {
  const h = hogarActivo();
  const r = await fetch(`${h.url}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: h.key,
      Authorization: `Bearer ${h.key}`,
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  return r;
}

// Sonda un hogar sin reclamar nada: devuelve su estado para la resolución.
//   ok + conPendientes: tiene la tabla y hay al menos una pendiente (o la
//   tarea pedida, si TAREA_ID está fijado).
//   ok + sinPendientes: responde y tiene la tabla, pero nada que tomar.
//   sin_esquema: responde pero la tabla no existe (404 PGRST205).
//   auth: 401/403 (clave del hogar incorrecta).
//   no_responde: red/5xx/timeout.
async function probarHogar(h, tareaId) {
  const q = tareaId
    ? `tareas_navegador?id=eq.${encodeURIComponent(tareaId)}&select=id&limit=1`
    : 'tareas_navegador?estado=eq.pendiente&order=creada_ts.asc&select=id&limit=1';
  try {
    const r = await fetch(`${h.url}/rest/v1/${q}`, {
      headers: { apikey: h.key, Authorization: `Bearer ${h.key}` },
      signal: AbortSignal.timeout(20000),
    });
    if (r.status === 404) return { estado: 'sin_esquema', motivo: 'HTTP 404 (sin tabla tareas_navegador)' };
    if (r.status === 401 || r.status === 403) return { estado: 'auth', motivo: `HTTP ${r.status} (clave)` };
    if (!r.ok) return { estado: 'no_responde', motivo: `HTTP ${r.status}` };
    const rows = await r.json();
    if (Array.isArray(rows) && rows.length > 0) return { estado: 'ok', conPendientes: true, motivo: 'pendiente disponible' };
    return { estado: 'ok', conPendientes: false, motivo: 'sin pendientes' };
  } catch (e) {
    return { estado: 'no_responde', motivo: String(e?.message ?? e).slice(0, 120) };
  }
}

// Resuelve el hogar de la corrida: el primero (en orden de drenaje) que
// tenga algo que tomar. Si ningún hogar tiene pendientes pero al menos uno
// responde con el esquema, devuelve null (salida limpia, no error). Si
// ningún hogar responde, lanza con el motivo de cada uno.
async function resolverHogar() {
  const motivos = [];
  let algunoResponde = false;
  for (const h of HOGARES) {
    const p = await probarHogar(h, TAREA_ID);
    console.log(`Hogar ${h.nombre}: ${p.estado} — ${p.motivo}`);
    motivos.push(`${h.nombre}: ${p.estado} (${p.motivo})`);
    if (p.estado === 'ok') {
      algunoResponde = true;
      if (p.conPendientes) { HOGAR_ACTIVO = h; console.log(`Hogar activo: ${h.nombre}`); return h; }
    }
  }
  if (algunoResponde) return null; // sin pendientes en ningún hogar
  throw new Error(`ningún hogar navegable — ${motivos.join('; ')}`);
}

async function motoresProbados(tareaId) {
  const probados = new Set();
  try {
    const r = await sb(`resultados_navegador?tarea_id=eq.${tareaId}&select=motor,datos`);
    if (!r.ok) return probados;
    const rows = await r.json();
    for (const row of rows) {
      const d = row.datos?.desafio ?? {};
      const sub = typeof d.submotor === 'string' ? d.submotor : '';
      probados.add(sub ? `${row.motor}/${sub}` : row.motor);
    }
  } catch {}
  return probados;
}

// ---- Escalón de patrones (v2.3) ----

// Criterio de conteo (v2.6.4, espejo del Worker v2.4.3): una fila solo
// cuenta como intento de desafío si su evidencia muestra un widget
// presente. Las filas con evidencia de widget ausente (iframes 0, sin
// token, estados nulos) son "sin dato" y no cuentan para rachas,
// agotamiento ni tasas: el detector viejo las escribió como 'humano' en
// páginas sin widget (p. ej. Clipproxy/Aliyun) y tres de ellas
// auto-pausaron el sustrato 7 días sin que ningún desafío existiera.
// Sin evidencia que juzgar (filas antiguas sin el campo), la fila cuenta
// (criterio conservador). El criterio es general: no nombra ninguna fila
// ni fecha; cualquier fila futura con evidencia de widget ausente queda
// excluida igual. Diferencia con el Worker: el runner registra además
// iframes_recaptcha / iframes_hcaptcha en la evidencia, y el filtro los
// cuenta como widget presente (el Worker no los lleva en evidencia).
function evidenciaMuestraWidget(ev) {
  if (!ev || typeof ev !== 'object') return true; // sin evidencia: cuenta
  const estados = ev.estados ?? {};
  if (typeof ev.iframes_turnstile === 'number' && ev.iframes_turnstile > 0) return true;
  if (typeof ev.token_len_managed === 'number' && ev.token_len_managed > 0) return true;
  if (Array.isArray(ev.token_lens) && ev.token_lens.some((n) => typeof n === 'number' && n > 0)) return true;
  if (typeof estados.managed === 'string' || typeof estados.noninteractive === 'string') return true;
  if (ev.aliyun === true) return true;
  if (typeof ev.iframes_recaptcha === 'number' && ev.iframes_recaptcha > 0) return true;
  if (typeof ev.iframes_hcaptcha === 'number' && ev.iframes_hcaptcha > 0) return true;
  // Evidencia completa y sin rastro de widget: sin dato, no cuenta.
  if ('iframes_turnstile' in ev || 'estados' in ev || 'token_len_managed' in ev) return false;
  return true;
}

async function leerIntentosSistema(sistema, motor, submotor, sustrato, limite = 100) {
  try {
    const r = await sb(`intentos_desafio?sistema_desafio=eq.${encodeURIComponent(sistema)}&motor=eq.${motor}&submotor=eq.${submotor}&sustrato=eq.${encodeURIComponent(sustrato)}&order=ts.desc&limit=${limite}&select=perfil_id,ts,resultado,evidencia`);
    if (!r.ok) return [];
    const filas = await r.json();
    // Solo cuentan los intentos con widget evidenciado (v2.6.4).
    return filas.filter((f) => evidenciaMuestraWidget(f.evidencia));
  } catch {
    return [];
  }
}

// Sistema de desafío de una tarea: el de su intento más reciente (de
// cualquier motor), si lo hay; si no, el de sus resultados previos; si
// no, el sistema por defecto. El sistema se aprende de la observación,
// no se cablea por origen: una tarea de Clipproxy observada como Aliyun
// se veta por Aliyun, no por Turnstile. Espejo del Worker (v2.4.3).
async function sistemaDeTarea(tareaId) {
  try {
    const r = await sb(`intentos_desafio?tarea_id=eq.${tareaId}&order=ts.desc&limit=1&select=sistema_desafio`);
    if (r.ok) {
      const rows = await r.json();
      if (rows.length > 0 && typeof rows[0].sistema_desafio === 'string' && rows[0].sistema_desafio) {
        return rows[0].sistema_desafio;
      }
    }
  } catch {
    // seguir con los resultados
  }
  try {
    const r = await sb(`resultados_navegador?tarea_id=eq.${tareaId}&order=ts.desc&limit=5&select=datos`);
    if (r.ok) {
      const rows = await r.json();
      for (const row of rows) {
        const d = row.datos?.desafio ?? {};
        if (typeof d.sistema === 'string' && d.sistema) return d.sistema;
      }
    }
  } catch {}
  return SISTEMA_DESAFIO_MULTIMOTOR;
}

async function leerIntentosTareaHoy(tareaId, sustrato) {
  const hoy = new Date();
  hoy.setUTCHours(0, 0, 0, 0);
  try {
    const r = await sb(`intentos_desafio?tarea_id=eq.${tareaId}&sustrato=eq.${encodeURIComponent(sustrato)}&ts=gte.${hoy.toISOString()}&order=ts.desc&select=ts`);
    if (!r.ok) return [];
    return await r.json();
  } catch {
    return [];
  }
}

async function leerUltimoIntentoTarea(tareaId) {
  try {
    const r = await sb(`intentos_desafio?tarea_id=eq.${tareaId}&order=ts.desc&limit=1&select=ts`);
    if (!r.ok) return null;
    const rows = await r.json();
    return rows.length > 0 ? rows[0].ts : null;
  } catch {
    return null;
  }
}

async function sustratoYaIntento(tareaId, sustrato) {
  try {
    const r = await sb(`intentos_desafio?tarea_id=eq.${tareaId}&sustrato=eq.${encodeURIComponent(sustrato)}&select=id&limit=1`);
    if (!r.ok) return false;
    const rows = await r.json();
    return rows.length > 0;
  } catch {
    return false;
  }
}

// Elección del perfil para un sub-motor (selector ε-greedy; la pausa y el
// agotamiento son por sustrato, §4.2 eje 4). El sistema se aprende de la
// tarea (sistemaDeTarea), no se cablea: una tarea observada como Aliyun
// se veta por Aliyun, no por Turnstile (v2.6.4, espejo del Worker v2.4.3).
async function elegirPerfilSubmotor(sub, tareaId) {
  const reg = MOTORES_REGISTRO[sub] ?? { motorIntento: 'github-actions', submotorIntento: sub };
  const sistema = tareaId ? await sistemaDeTarea(tareaId) : SISTEMA_DESAFIO_MULTIMOTOR;
  const historial = await leerIntentosSistema(sistema, reg.motorIntento, reg.submotorIntento, SUSTRATO_RUNNER);
  return elegirPerfil({ perfilesDisponibles: PERFILES_RUNNER, intentos: historial, rng: Math.random });
}

function extraerCodigoError(motivo) {
  if (!motivo) return null;
  const m = motivo.match(/error:(\d+)/);
  return m ? m[1] : null;
}

async function registrarIntento(tarea, resultadoId, desafio, registro) {
  // Sin desafío no hay intento que registrar: un 'sin_desafio' no es un
  // intento fallido y no debe alimentar rachas ni pausas (v2.6.4).
  if (desafio.resultado === 'sin_desafio') return;
  try {
    // La clave es datos.desafio.submotor ('extension', 'chromium', ...);
    // el par (motor, submotor) del intento sale del mapa: la extensión
    // registra motor='extension', submotor='chrome-extension'.
    const reg = MOTORES_REGISTRO[desafio.submotor] ?? { motorIntento: 'github-actions', submotorIntento: desafio.submotor };
    const fila = {
      tarea_id: tarea.id,
      resultado_id: resultadoId,
      sitio: tarea.sitio ?? 'miu-turnstile-demo.jaimepvicente.workers.dev',
      // El sistema es el detectado en la página; el valor por defecto
      // solo es respaldo defensivo, nunca el sistema de todas las tareas.
      sistema_desafio: desafio.sistema ?? SISTEMA_DESAFIO_MULTIMOTOR,
      motor: reg.motorIntento,
      submotor: reg.submotorIntento,
      sustrato: SUSTRATO_RUNNER,
      perfil_id: registro.perfil_id,
      semilla: registro.semilla,
      senales: registro.senales,
      resultado: desafio.resultado,
      codigo_error: extraerCodigoError(desafio.motivo ?? null),
      duracion_ms: registro.duracion_ms,
      evidencia: desafio.evidencia ?? {},
    };
    await sb('intentos_desafio', { method: 'POST', body: JSON.stringify(fila) });
  } catch {
    // El registro no debe tumbar el resultado principal.
  }
}

// Corrección del contador (frente 4, 2026-12-01): `tareas_navegador.
// intentos` se incrementaba UNA vez por toma (tomarTarea), pero una toma
// del runner escribe UNA FILA POR SUB-MOTOR en intentos_desafio (hasta 5)
// y una del Worker escribe 1. El contador contaba tomas y la tabla
// contaba sub-intentos: 3 tomas = 6 filas en 4c2cea2d/5a30fd79. La
// sincronización pone el contador en filas, que es la unidad del tope
// MAX_INTENTOS_MULTIMOTOR. Solo multi-motor. Nunca fatal.
async function contarIntentosTarea(tareaId) {
  try {
    const r = await sb(`intentos_desafio?tarea_id=eq.${tareaId}&select=id&limit=100`);
    if (!r.ok) return null;
    const rows = await r.json();
    return rows.length;
  } catch {
    return null;
  }
}

async function sincronizarIntentos(tarea) {
  try {
    // Sin atajo por igualdad: `tarea.intentos` es el valor previo a la
    // toma (+1 ya aplicado en base); comparar contra él dejaría sin
    // corregir justo la toma que no escribió fila. Se escribe siempre
    // el conteo real de filas.
    const n = await contarIntentosTarea(tarea.id);
    if (n === null) return;
    await sb(`tareas_navegador?id=eq.${tarea.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ intentos: n }),
    });
  } catch {
    // La sincronización no debe tumbar el resultado principal.
  }
}

async function tomarTarea() {
  if (TAREA_ID) {
    const r = await sb(`tareas_navegador?id=eq.${TAREA_ID}&select=*`);
    if (!r.ok) throw new Error(`leer tarea: HTTP ${r.status}`);
    const rows = await r.json();
    if (rows.length === 0) return null;
    const tarea = rows[0];
    if (tarea.estado !== 'en_curso') {
      await sb(`tareas_navegador?id=eq.${tarea.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ estado: 'en_curso', intentos: (tarea.intentos || 0) + 1 }),
      });
    }
    return tarea;
  }
  const r = await sb('tareas_navegador?estado=eq.pendiente&order=creada_ts.asc&limit=5&select=*');
  if (!r.ok) throw new Error(`leer tareas: HTTP ${r.status}`);
  const rows = await r.json();
  for (const cand of rows) {
    // Paso 7: las tareas `extension-via-b*` son la cola propia del
    // sondeo B de la extensión; el runner (ni por cron ni por TAREA_ID
    // normal) nunca las toma ni las conduce. Solo modoMandoB las atiende.
    if ((cand.origen ?? '').startsWith('extension-via-b')) continue;
    if (esMultimotor(cand)) {
      const probados = await motoresProbados(cand.id);
      const quedan = SUBMOTORES.some((s) => !probados.has(`github-actions/${s}`));
      if (!quedan) continue; // esta ya la probaron todos los sub-motores
      if ((cand.intentos || 0) >= MAX_INTENTOS_MULTIMOTOR) {
        await actualizarTarea(cand, 'necesita_humano');
        continue;
      }
      // Escalón de patrones: límites duros de sustrato (máx 2 intentos
      // por (tarea, sustrato, día); mín 10 min entre intentos de la tarea).
      const hoyR = await leerIntentosTareaHoy(cand.id, SUSTRATO_RUNNER);
      const ultimoR = await leerUltimoIntentoTarea(cand.id);
      if (!limitesPermitido({ intentosHoy: hoyR, ultimoIntentoTs: ultimoR }).permitido) continue;
    }
    await sb(`tareas_navegador?id=eq.${cand.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ estado: 'en_curso', intentos: (cand.intentos || 0) + 1 }),
    });
    return cand;
  }
  return null;
}

async function escribirResultado(tarea, resumen, datos, error) {
  const r = await sb('resultados_navegador?select=id', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ tarea_id: tarea.id, motor: 'github-actions', resumen, datos, error }),
  });
  if (!r.ok) throw new Error(`escribir resultado: HTTP ${r.status}`);
  const rows = await r.json();
  return rows[0].id;
}

async function actualizarTarea(tarea, estado, resultadoId) {
  const body = { estado };
  if (resultadoId) body.resultado_id = resultadoId;
  await sb(`tareas_navegador?id=eq.${tarea.id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

async function escribirGossip(tarea, resumen, fid) {
  await sb('gossip_log', {
    method: 'POST',
    body: JSON.stringify({
      origen: 'navegador@github-actions',
      tipo: 'navegador_resultado',
      payload: { fid, resumen, tarea_id: tarea.id, url: tarea.url },
      confianza: 0.95,
    }),
  });
}

async function cargarSesion(sitio, sustrato = SUSTRATO_RUNNER) {
  if (!sitio) return null;
  const r = await sb(`sesiones_navegador?sitio=eq.${encodeURIComponent(sitio)}&sustrato=eq.${encodeURIComponent(sustrato)}&select=storage_state`);
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length > 0 ? rows[0].storage_state : null;
}

async function guardarSesion(sitio, storageState, sustrato = SUSTRATO_RUNNER) {
  if (!sitio) return;
  await sb('sesiones_navegador?on_conflict=sitio,sustrato', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({ sitio, sustrato, storage_state: storageState, actualizada_ts: new Date().toISOString() }),
  });
}

// ---- Detección de desafíos (solo observación, nunca clic ni resolución) ----

async function hayCaptcha(page) {
  for (const sel of SELECTORES_CAPTCHA) {
    try {
      const el = await page.$(sel);
      if (el) return true;
    } catch {}
  }
  try {
    const texto = await page.evaluate(() => document.body?.innerText?.slice(0, 4000) ?? '');
    if (TEXTO_CAPTCHA.test(texto)) return true;
  } catch {}
  return false;
}

// Igual que en el Worker (v2.4.3): observa TODOS los sistemas de desafío
// durante `esperaMs` y dice si pasó solo o pidió humano. Nunca hace clic
// en el widget. El token del desafío no se guarda (solo si está presente
// y su longitud). Un estado null (elemento ausente) es "sin dato", no
// "desafío presente": los elementos estado-managed / estado-noninteractive
// solo existen en la demo propia del MIU; en cualquier otra página son
// null. Sin iframe, sin estado observado, sin token y sin contenedor
// Aliyun no hay desafío: el veredicto es sin_widget y NO se registra
// intento. El sistema registrado es el detectado en la página
// (turnstile_managed / aliyun / recaptcha / hcaptcha), nunca el cableado.
async function detectarDesafio(page, esperaMs = 25000) {
  const inicio = Date.now();
  const evidencia = { detector_version: DETECTOR_VERSION };
  let ultimo = { managed: 'pendiente', noninteractive: 'pendiente' };
  let iframes = 0;
  let tokenLens = [];
  let aliyun = false;
  let recaptcha = 0;
  let hcaptcha = 0;
  // Un estado solo cuenta si el elemento existe (no nulo): null es "sin
  // dato", no "desafío presente".
  const estadoObservado = (s) => typeof s === 'string' && s !== 'pendiente';
  const terminal = (s) => s === 'exito' || (typeof s === 'string' && (s.startsWith('error') || s.startsWith('expirado') || s.startsWith('timeout')));
  while (Date.now() - inicio < esperaMs) {
    try {
      const estado = await page.evaluate(() => {
        const txt = (id) => document.getElementById(id)?.textContent?.trim() ?? null;
        const lens = [...document.querySelectorAll('input[name="cf-turnstile-response"]')].map((i) => i.value.length);
        return {
          managed: txt('estado-managed'),
          noninteractive: txt('estado-noninteractive'),
          tokenLens: lens,
          iframes: document.querySelectorAll('iframe[src*="turnstile"], iframe[src*="challenges.cloudflare.com"]').length,
          aliyun: !!document.querySelector('[id*="aliyun-captcha"], [id*="aliyun"]'),
          recaptcha: document.querySelectorAll('iframe[src*="recaptcha"]').length,
          hcaptcha: document.querySelectorAll('iframe[src*="hcaptcha"]').length,
          titulo: document.title,
        };
      });
      ultimo = { managed: estado.managed, noninteractive: estado.noninteractive };
      iframes = estado.iframes;
      tokenLens = estado.tokenLens;
      aliyun = estado.aliyun;
      recaptcha = estado.recaptcha;
      hcaptcha = estado.hcaptcha;
      evidencia.titulo = estado.titulo;
      evidencia.estados = { ...ultimo };
      evidencia.iframes_turnstile = iframes;
      evidencia.token_len_managed = tokenLens.length > 0 ? tokenLens[0] : null;
      evidencia.token_lens = [...tokenLens];
      evidencia.aliyun = aliyun;
      evidencia.iframes_recaptcha = recaptcha;
      evidencia.iframes_hcaptcha = hcaptcha;
      // Señal genérica de éxito (vale en cualquier página, no solo en la
      // demo propia): el widget emitió un token cf-turnstile-response.
      if (tokenLens.some((n) => n > 0)) {
        return { presente: true, superado: true, sistema: 'turnstile_managed', evidencia };
      }
      if (terminal(ultimo.managed)) {
        const ok = ultimo.managed === 'exito';
        return {
          presente: true,
          superado: ok,
          sistema: 'turnstile_managed',
          motivo: ok ? undefined : `managed=${ultimo.managed}`,
          evidencia,
        };
      }
    } catch {}
    await page.waitForTimeout(2000);
  }
  // Sistema detectado por evidencia positiva (nunca por el cableado):
  // Turnstile si hay iframe o estado de la demo; Aliyun si hay su
  // contenedor; reCAPTCHA/hCaptcha por su iframe. Sin ninguna de ellas
  // no hay desafío que registrar: es sin_widget, no un fallo.
  const sistemaDetectado =
    iframes > 0 || estadoObservado(ultimo.managed) || estadoObservado(ultimo.noninteractive)
      ? 'turnstile_managed'
      : aliyun
        ? 'aliyun'
        : recaptcha > 0
          ? 'recaptcha'
          : hcaptcha > 0
            ? 'hcaptcha'
            : null;
  if (sistemaDetectado) {
    const motivo =
      sistemaDetectado === 'aliyun'
        ? 'aliyun_sin_token_tras_espera'
        : sistemaDetectado === 'turnstile_managed'
          ? `sin_exito_tras_espera managed=${ultimo.managed} noninteractive=${ultimo.noninteractive}`
          : `${sistemaDetectado}_sin_exito_tras_espera`;
    return {
      presente: true,
      superado: false,
      sistema: sistemaDetectado,
      motivo,
      evidencia,
    };
  }
  return { presente: false, superado: false, sistema: null, motivo: 'sin_widget', evidencia };
}

async function ejecutarPasos(page, tarea, datos, multimotor, comportamiento = null) {
  const pasos = tarea.pasos ?? [];
  for (const paso of pasos) {
    switch (paso.accion) {
      case 'ir': {
        if (!dominioPermitido(paso.url)) throw new Error(`dominio no permitido: ${paso.url}`);
        await page.goto(paso.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        break;
      }
      case 'clic': {
        await page.waitForSelector(paso.selector, { timeout: 15000 });
        await page.click(paso.selector);
        break;
      }
      case 'escribir': {
        await page.waitForSelector(paso.selector, { timeout: 15000 });
        if (comportamiento) {
          // Escalón de patrones: tecleo humano (lognormal, sin fill).
          await teclearHumano(page, comportamiento.cursor, paso.selector, paso.texto, comportamiento.tecleo, comportamiento.rng);
        } else {
          await page.fill(paso.selector, paso.texto);
        }
        break;
      }
      case 'esperar': {
        if (paso.selector) await page.waitForSelector(paso.selector, { timeout: paso.ms ?? 15000 });
        else await page.waitForTimeout(paso.ms ?? 3000);
        break;
      }
      case 'extraer': {
        const valor = await page.evaluate(
          ({ sel, attr }) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            if (attr) return el.getAttribute(attr);
            return el.innerText ?? el.textContent ?? null;
          },
          { sel: paso.selector, attr: paso.atributo },
        );
        datos[paso.campo] = valor;
        break;
      }
    }
    if (!multimotor && (await hayCaptcha(page))) throw new Error('CAPTCHA_DETECTADO');
  }
}

// Lanza un sub-motor (chromium, firefox, chromium-headed o firefox-headed)
// con sigilo. Los headed lanzan con headless:false bajo Xvfb (ver
// asegurarDisplay). Si Firefox no está instalado, intenta instalarlo una
// vez; si sigue sin arrancar, devuelve `no_disponible` en vez de romper la
// corrida.
const ARGS_HEADED = [...ARGS_LANZAMIENTO, '--disable-dev-shm-usage'];
async function lanzarSubmotor(sub) {
  const headed = sub.endsWith('-headed');
  const base = headed ? sub.slice(0, -'-headed'.length) : sub;
  const tipo = base === 'firefox' ? firefox : chromium;
  const args = headed ? ARGS_HEADED : ARGS_LANZAMIENTO;
  try {
    return await tipo.launch({ headless: !headed, args, ...OPCIONES_PROXY });
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (base === 'firefox' && msg.includes("Executable doesn't exist")) {
      console.log('Firefox no instalado; intentando instalarlo...');
      try {
        execSync('npx playwright install firefox', { stdio: 'inherit', timeout: 240000 });
        return await tipo.launch({ headless: !headed, args, ...OPCIONES_PROXY });
      } catch (e2) {
        console.error('Firefox sigue sin arrancar:', String(e2?.message ?? e2).slice(0, 200));
        return null;
      }
    }
    throw e;
  }
}

async function nuevoContexto(browser) {
  return browser.newContext({
    userAgent: UA_REAL,
    viewport: { width: 1366, height: 768 },
    locale: 'es-ES',
    timezoneId: 'America/Lima',
  });
}

// Un intento de un sub-motor sobre una tarea multi-motor. Devuelve el
// veredicto y los datos; el resultado se escribe aparte (un resultado por
// sub-motor).
async function intentarSubmotor(sub, tarea) {
  const datos = {};
  // Escalón de patrones: el perfil lo elige el selector (por sub-motor).
  // Si el selector veta el combo (pausa/agotado), no se lanza el navegador.
  const eleccion = await elegirPerfilSubmotor(sub, tarea.id);
  if (!eleccion.perfil_id) {
    return {
      paso: false,
      noDisponible: true,
      datos: { desafio: { motor: 'github-actions', submotor: sub, resultado: 'no_disponible', motivo: `selector:${eleccion.razon}`, evidencia: {} } },
      resumen: `sub-motor ${sub} vetado por el selector (${eleccion.razon})`,
      error: `selector:${eleccion.razon}`,
    };
  }
  const perfilId = eleccion.perfil_id;
  const semilla = eleccion.semilla;
  let inicioIntento = 0;
  let registroParcial = null;
  // Sub-motores headed (B3): sin DISPLAY no hay ventana; registrar
  // no_disponible y seguir con el resto (no romper la corrida).
  if (sub.endsWith('-headed') && !(await asegurarDisplay())) {
    return {
      paso: false,
      noDisponible: true,
      datos: { desafio: { motor: 'github-actions', submotor: sub, resultado: 'no_disponible', motivo: 'sin_display_xvfb', evidencia: {} } },
      resumen: `sub-motor ${sub} no disponible (sin Xvfb/DISPLAY en el corredor)`,
      error: 'headed_sin_display',
    };
  }
  let browser;
  try {
    browser = await lanzarSubmotor(sub);
  } catch (e) {
    // El lanzamiento falló (p. ej. headed sin X): registrar el error como
    // veredicto del sub-motor y seguir con el siguiente, sin tumbar la corrida.
    const msg = String(e?.message ?? e).slice(0, 500);
    datos.desafio = { motor: 'github-actions', submotor: sub, resultado: 'error', motivo: msg.slice(0, 120), evidencia: {} };
    return { paso: false, datos, resumen: `fallo al lanzar github-actions/${sub}: ${msg.slice(0, 120)}`, error: msg };
  }
  if (!browser) {
    return {
      paso: false,
      noDisponible: true,
      datos: { desafio: { motor: 'github-actions', submotor: sub, resultado: 'no_disponible', motivo: 'firefox_no_instalado', evidencia: {} } },
      resumen: `sub-motor ${sub} no disponible (Firefox no instalable en el runner)`,
      error: 'firefox_no_disponible',
    };
  }
  try {
    const context = await nuevoContexto(browser);
    const sesion = await cargarSesion(tarea.sitio);
    if (sesion && sesion.cookies) {
      try {
        await context.addCookies(sesion.cookies);
      } catch {}
    }
    const page = await context.newPage();
    await page.goto(tarea.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    // Escalón de patrones: conducta del perfil antes de observar el
    // desafío (dwell + ratón + scroll; silencioso solo espera).
    inicioIntento = Date.now();
    const conducta = await comportarse(page, perfilId, semilla);
    let comportamientoCtx = null;
    if (perfilId !== 'silencioso') {
      const muestreo = muestrearPerfil(perfilId, semilla);
      comportamientoCtx = { tecleo: muestreo.tecleo, cursor: conducta.cursor, rng: crearRng(semilla ^ 0x5f3759df) };
    }
    if (tarea.pasos && tarea.pasos.length > 0) {
      await ejecutarPasos(page, tarea, datos, true, comportamientoCtx);
    }
    const desafio = await detectarDesafio(page);
    const telemetria = await leerTelemetriaDemo(page);
    if (telemetria) desafio.evidencia.telemetria = telemetria;
    datos.desafio = {
      motor: 'github-actions',
      submotor: sub,
      sistema: desafio.sistema ?? null,
      // Sin desafío presente no hay intento que registrar: es
      // 'sin_desafio', nunca 'humano' (v2.6.4, espejo del Worker v2.4.3).
      resultado: !desafio.presente ? 'sin_desafio' : desafio.superado ? 'superado' : 'humano',
      motivo: desafio.motivo ?? null,
      evidencia: desafio.evidencia,
    };
    datos.desafio.perfil = perfilId;
    datos.desafio.semilla = semilla;
    registroParcial = {
      perfil_id: perfilId,
      semilla,
      senales: {
        bezier: perfilId !== 'silencioso',
        jitter: perfilId !== 'silencioso',
        overshoot: perfilId !== 'silencioso',
        tecleo_lognormal: false,
        scroll_inercial: perfilId !== 'silencioso',
        dwell_ms: conducta?.dwell_ms ?? null,
        headed: sub.endsWith('-headed'),
        stealth: true,
        canal_chrome: false,
        cookies_presentes: !!sesion,
        eventos_raton_observados: telemetria?.mousemove ?? conducta?.eventos.mousemove ?? 0,
        eventos_teclado_observados: telemetria?.keydown ?? conducta?.eventos.keydown ?? 0,
        eventos_rueda_observados: telemetria?.wheel ?? conducta?.eventos.wheel ?? 0,
        ip_tipo: 'datacenter',
      },
      duracion_ms: Date.now() - inicioIntento,
    };
    if (!desafio.presente) {
      const titulo = await page.title();
      datos.titulo = titulo;
      return { paso: true, datos, registro: registroParcial, resumen: `lectura sin desafio (${sub}): ${titulo}`, error: null };
    }
    if (desafio.superado) {
      return { paso: true, datos, registro: registroParcial, resumen: `desafio superado (managed, sin puzzle) en github-actions/${sub}`, error: null };
    }
    return {
      paso: false,
      datos,
      registro: registroParcial,
      resumen: `desafio no superado en github-actions/${sub} (${desafio.motivo})`,
      error: `desafio no superado en github-actions/${sub} (${desafio.motivo})`,
    };
  } catch (e) {
    const msg = String(e?.message ?? e).slice(0, 500);
    datos.desafio = { motor: 'github-actions', submotor: sub, resultado: 'error', motivo: msg.slice(0, 120), evidencia: {} };
    if (registroParcial) registroParcial.duracion_ms = inicioIntento > 0 ? Date.now() - inicioIntento : null;
    return { paso: false, datos, registro: registroParcial, resumen: `fallo en github-actions/${sub}: ${msg.slice(0, 120)}`, error: msg };
  } finally {
    try {
      await browser.close();
    } catch {}
  }
}

// Sub-motor `extension` (vía A, paso 4 del motor-extensión): el runner
// lanza un contexto persistente de Chromium con la extensión cargada y
// habla con su service worker por CDP (sw.evaluate). La extensión ejecuta
// los pasos (paso 3: actuar, con los 4 perfiles de comportamiento); el
// veredicto del desafío sigue siendo el del runner (detectarDesafio),
// igual que los demás sub-motores. CAPTCHA → necesita_humano: en
// multi-motor solo se observa, nunca clic en el widget.
// Contrato con la extensión (miu-navegador/extension/background.js, module
// worker): la superficie vive en `globalThis.__miuExtension` (NO en
// globales pelados: el worker es `type: module` y sus declaraciones no
// llegan al global):
//   __miuExtension.configurar({ supabaseUrl, supabaseAnonKey, navegadorSecret, sustrato, mandoB, sesionPorRunner })
//   __miuExtension.ejecutarTarea({ id, url, sitio, pasos, perfil, semilla }, { tabId })
// La sesión la presenta el runner (context.addCookies), como hoy: la
// extensión NO recibe la clave secreta (supabaseAnonKey: null,
// navegadorSecret: null; sesionPorRunner: true) y el mando B queda
// apagado (mandoB: false). La pestaña la crea la propia extensión
// (ejecutarTrabajo hace chrome.tabs.create cuando no se le pasa tabId):
// el runner NO navega antes — tras ejecutarTarea, busca la pestaña en
// context.pages() y observa EL DESAFÍO EN ESA PESTAÑA con detectarDesafio.
// Si el lanzamiento falla o no aparece el service worker, el sub-motor
// registra `error` sin tumbar la corrida, igual que los demás.
// Contrato ya verificado (integración 2026-12-01): configurar acepta
// los nulls de vía A con mandoB:false y perfil/semilla llegan a la
// acción; el resultado de ejecutarTarea trae dwell_ms y eventos del
// lote (paso 6) y se registran en el intento.
async function intentarExtension(tarea) {
  const datos = {};
  const sub = 'extension';
  // Escalón de patrones: el perfil lo elige el selector (por sub-motor,
  // con el historial de motor='extension', submotor='chrome-extension').
  // Si el selector veta el combo (pausa/agotado), no se lanza el navegador.
  const eleccion = await elegirPerfilSubmotor(sub, tarea.id);
  if (!eleccion.perfil_id) {
    return {
      paso: false,
      noDisponible: true,
      datos: { desafio: { motor: 'github-actions', submotor: sub, resultado: 'no_disponible', motivo: `selector:${eleccion.razon}`, evidencia: {} } },
      resumen: `sub-motor ${sub} vetado por el selector (${eleccion.razon})`,
      error: `selector:${eleccion.razon}`,
    };
  }
  const perfilId = eleccion.perfil_id;
  const semilla = eleccion.semilla;
  if (!existsSync(EXT_PATH)) {
    datos.desafio = { motor: 'github-actions', submotor: sub, resultado: 'error', motivo: 'extension_no_encontrada', evidencia: {} };
    return { paso: false, datos, resumen: `sub-motor ${sub} no disponible (carpeta extension no encontrada: ${EXT_PATH})`, error: 'extension_no_encontrada' };
  }
  if (!dominioPermitido(tarea.url)) {
    datos.desafio = { motor: 'github-actions', submotor: sub, resultado: 'error', motivo: 'dominio_no_permitido', evidencia: {} };
    return { paso: false, datos, resumen: `sub-motor ${sub} no disponible (dominio no permitido: ${tarea.url})`, error: 'dominio_no_permitido' };
  }
  let inicioIntento = 0;
  let registroParcial = null;
  let context;
  try {
    context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless: true,
      args: ARGS_EXTENSION,
      ...OPCIONES_PROXY,
      userAgent: UA_REAL,
      viewport: { width: 1366, height: 768 },
      locale: 'es-ES',
      timezoneId: 'America/Lima',
    });
  } catch (e) {
    const msg = String(e?.message ?? e).slice(0, 500);
    datos.desafio = { motor: 'github-actions', submotor: sub, resultado: 'error', motivo: msg.slice(0, 120), evidencia: {} };
    return { paso: false, datos, resumen: `fallo al lanzar github-actions/${sub}: ${msg.slice(0, 120)}`, error: msg };
  }
  try {
    // El SW se busca por el ID derivado de la ruta de la extensión (o por
    // nombre de manifiesto si el ID está fijado por `key`); nunca [0].
    const sw = await buscarServiceWorkerExtension(context);
    if (!sw) {
      datos.desafio = { motor: 'github-actions', submotor: sub, resultado: 'error', motivo: 'sin_service_worker', evidencia: {} };
      return { paso: false, datos, resumen: `sub-motor ${sub} sin service worker (la extension no arranco)`, error: 'sin_service_worker' };
    }
    // Configurar la extensión: sustrato github-actions, mando B apagado.
    // supabaseAnonKey: null, navegadorSecret: null — el runner usa la
    // SECRET_KEY, no la anon, y no tiene el secreto del Worker; la sesión
    // la presenta el runner con addCookies (sesionPorRunner: true).
    await sw.evaluate((cfg) => {
      const api = globalThis.__miuExtension;
      if (!api || typeof api.configurar !== 'function') throw new Error('__miuExtension.configurar no disponible en el service worker');
      return api.configurar(cfg);
    }, { supabaseUrl: urlHogar(), supabaseAnonKey: null, navegadorSecret: null, sustrato: SUSTRATO_RUNNER, mandoB: false, sesionPorRunner: true });
    const sesion = await cargarSesion(tarea.sitio);
    if (sesion && sesion.cookies) {
      try {
        await context.addCookies(sesion.cookies);
      } catch {}
    }
    inicioIntento = Date.now();
    // Ejecutar la tarea por la extensión (crea su pestaña y actúa en
    // ella, con el perfil sorteado; el comportamiento vive en la extensión).
    // El resultado trae dwell_ms y eventos del lote (paso 6): se
    // registran en el intento, no se descartan.
    const resExt = await sw.evaluate((args) => {
      const api = globalThis.__miuExtension;
      if (!api || typeof api.ejecutarTarea !== 'function') throw new Error('__miuExtension.ejecutarTarea no disponible en el service worker');
      return api.ejecutarTarea(args.tarea, args.opts);
    }, { tarea: { id: tarea.id, url: tarea.url, sitio: tarea.sitio ?? null, pasos: tarea.pasos ?? [], perfil: perfilId, semilla }, opts: {} });
    // La pestaña de la tarea es la que creó la extensión: observar el
    // desafío en ESA pestaña (la autoridad del veredicto es el runner).
    const paginas = context.pages().filter((p) => {
      const u = p.url();
      return u && u !== 'about:blank';
    });
    const page = paginas[paginas.length - 1];
    if (!page) {
      datos.desafio = { motor: 'github-actions', submotor: sub, resultado: 'error', motivo: 'sin_pagina_observacion', evidencia: {} };
      return { paso: false, datos, registro: registroParcial, resumen: `sub-motor ${sub} sin pagina para observar tras ejecutarTarea`, error: 'sin_pagina_observacion' };
    }
    const desafio = await detectarDesafio(page);
    const telemetria = await leerTelemetriaDemo(page);
    if (telemetria) desafio.evidencia.telemetria = telemetria;
    // Paso 6: sonda de detección propia contra la página (qué ve el
    // sitio de la extensión). No tumba el intento si falla.
    try {
      desafio.evidencia.deteccion = await sondearDeteccion(page);
    } catch {}
    datos.desafio = {
      motor: 'github-actions',
      submotor: sub,
      sistema: desafio.sistema ?? null,
      // Sin desafío presente no hay intento que registrar: es
      // 'sin_desafio', nunca 'humano' (v2.6.4, espejo del Worker v2.4.3).
      resultado: !desafio.presente ? 'sin_desafio' : desafio.superado ? 'superado' : 'humano',
      motivo: desafio.motivo ?? null,
      evidencia: desafio.evidencia,
    };
    datos.desafio.perfil = perfilId;
    datos.desafio.semilla = semilla;
    // Paso 6: dwell_ms y eventos del lote, desde el resultado de la
    // extensión. Los eventos observados por la página (telemetría de la
    // demo) mandan; si la demo no los expone, caen a los del lote.
    const eventosLote = resExt?.eventos ?? null;
    if (eventosLote) desafio.evidencia.eventos_lote = eventosLote;
    if (typeof resExt?.dwell_ms === 'number') desafio.evidencia.dwell_ms_lote = resExt.dwell_ms;
    registroParcial = {
      perfil_id: perfilId,
      semilla,
      senales: {
        bezier: perfilId !== 'silencioso',
        jitter: perfilId !== 'silencioso',
        overshoot: perfilId !== 'silencioso',
        tecleo_lognormal: (eventosLote?.keydown ?? 0) > 0,
        scroll_inercial: perfilId !== 'silencioso',
        dwell_ms: typeof resExt?.dwell_ms === 'number' ? resExt.dwell_ms : null,
        headed: false,
        stealth: true,
        canal_chrome: true, // actúa por chrome.debugger desde dentro
        extension: true,
        cookies_presentes: !!sesion,
        eventos_raton_observados: telemetria?.mousemove ?? eventosLote?.mousemove ?? 0,
        eventos_teclado_observados: telemetria?.keydown ?? eventosLote?.keydown ?? 0,
        eventos_rueda_observados: telemetria?.wheel ?? eventosLote?.wheel ?? 0,
        ip_tipo: 'datacenter',
      },
      duracion_ms: Date.now() - inicioIntento,
    };
    if (!desafio.presente) {
      const titulo = await page.title();
      datos.titulo = titulo;
      return { paso: true, datos, registro: registroParcial, resumen: `lectura sin desafio (${sub}): ${titulo}`, error: null };
    }
    if (desafio.superado) {
      return { paso: true, datos, registro: registroParcial, resumen: `desafio superado (managed, sin puzzle) en github-actions/${sub}`, error: null };
    }
    return {
      paso: false,
      datos,
      registro: registroParcial,
      resumen: `desafio no superado en github-actions/${sub} (${desafio.motivo})`,
      error: `desafio no superado en github-actions/${sub} (${desafio.motivo})`,
    };
  } catch (e) {
    const msg = String(e?.message ?? e).slice(0, 500);
    datos.desafio = { motor: 'github-actions', submotor: sub, resultado: 'error', motivo: msg.slice(0, 120), evidencia: {} };
    if (registroParcial) registroParcial.duracion_ms = inicioIntento > 0 ? Date.now() - inicioIntento : null;
    return { paso: false, datos, registro: registroParcial, resumen: `fallo en github-actions/${sub}: ${msg.slice(0, 120)}`, error: msg };
  } finally {
    try {
      await context.close();
    } catch {}
  }
}

// ---- Modo mando B (paso 7): el runner SOLO lanza el navegador ----
//
// Criterio de aceptación del paso 7: con el runner solo lanzando el
// navegador (sin conducir), la extensión toma y cierra sola una tarea.
// El modo se activa cuando TAREA_ID apunta a una tarea `extension-via-b*`
// (ver main): el runner lanza el contexto persistente con la extensión
// preconfigurada mandoB:true y observa hasta que la tarea se cierre.
// No llama a tomarTarea (no marca la tarea) ni a ejecutarTarea (no la
// conduce): la toma y el cierre los hace el sondeo propio del service
// worker. Las claves de vía B se leen en vivo de relay_config con la
// SECRET_KEY del runner (nunca se imprimen, nunca van a disco): la anon
// para PostgREST y el secreto del navegador para X-MIU-Secret. La
// SECRET_KEY del runner NUNCA va a la extensión.

async function leerClaveRelay(clave) {
  try {
    const r = await sb(`relay_config?clave=eq.${encodeURIComponent(clave)}&select=valor`);
    if (!r.ok) return null;
    const rows = await r.json();
    const valor = rows.length > 0 ? rows[0].valor : null;
    return typeof valor === 'string' && valor.length > 0 ? valor : null;
  } catch {
    return null;
  }
}

async function leerTareaPorId(id) {
  try {
    const r = await sb(`tareas_navegador?id=eq.${id}&select=*`);
    if (!r.ok) return null;
    const rows = await r.json();
    return rows.length > 0 ? rows[0] : null;
  } catch {
    return null;
  }
}

async function modoMandoB(tarea) {
  console.log(`Modo mando B: tarea ${tarea.id} (${tarea.origen}); el runner solo lanza el navegador, la extension conduce.`);
  const anonKey = await leerClaveRelay(ANON_CLAVE);
  const navSecret = await leerClaveRelay('navegador_secret');
  if (!anonKey || !navSecret) {
    console.error(`Modo mando B: sin claves de via B en relay_config del hogar (${ANON_CLAVE} / navegador_secret).`);
    process.exitCode = 1;
    return;
  }
  if (!existsSync(EXT_PATH)) {
    console.error(`Modo mando B: carpeta extension no encontrada: ${EXT_PATH}`);
    process.exitCode = 1;
    return;
  }
  let context;
  try {
    context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      headless: true,
      args: ARGS_EXTENSION,
      ...OPCIONES_PROXY,
      userAgent: UA_REAL,
      viewport: { width: 1366, height: 768 },
      locale: 'es-ES',
      timezoneId: 'America/Lima',
    });
  } catch (e) {
    console.error(`Modo mando B: fallo al lanzar: ${String(e?.message ?? e).slice(0, 200)}`);
    process.exitCode = 1;
    return;
  }
  try {
    const sw = await buscarServiceWorkerExtension(context);
    if (!sw) {
      console.error('Modo mando B: sin service worker (la extension no arranco).');
      process.exitCode = 1;
      return;
    }
    const cfg = await sw.evaluate((c) => {
      const api = globalThis.__miuExtension;
      if (!api || typeof api.configurar !== 'function') throw new Error('__miuExtension.configurar no disponible en el service worker');
      return api.configurar(c);
    }, { supabaseUrl: urlHogar(), supabaseAnonKey: anonKey, navegadorSecret: navSecret, sustrato: SUSTRATO_RUNNER, mandoB: true });
    console.log(`Modo mando B: extension configurada: ${JSON.stringify(cfg)}`);
    // Observar hasta que la tarea se cierre (25 min, dentro del timeout
    // de 30 min del workflow). Sin conducir: ni tomarTarea ni
    // ejecutarTarea pasan por aquí.
    const LIMITE_MS = 25 * 60 * 1000;
    const inicio = Date.now();
    while (Date.now() - inicio < LIMITE_MS) {
      await new Promise((r) => setTimeout(r, 20000));
      const actual = await leerTareaPorId(tarea.id);
      if (!actual) {
        console.error('Modo mando B: la tarea desaparecio.');
        process.exitCode = 1;
        return;
      }
      let sondeo = null;
      try { sondeo = await sw.evaluate(() => globalThis.__miuExtension.estado()); } catch {}
      console.log(`Modo mando B: estado=${actual.estado} intentos=${actual.intentos} sondeo=${JSON.stringify(sondeo?.sondeoB ?? null)}`);
      if (['hecho', 'necesita_humano', 'fallo'].includes(actual.estado)) {
        try {
          const rRes = await sb(`resultados_navegador?tarea_id=eq.${tarea.id}&order=ts.asc&select=id,motor,datos`);
          if (rRes.ok) {
            for (const row of await rRes.json()) {
              console.log(`  resultado ${row.id} motor=${row.motor} submotor=${row.datos?.desafio?.submotor} resultado=${row.datos?.desafio?.resultado}`);
            }
          }
          const rAtt = await sb(`intentos_desafio?tarea_id=eq.${tarea.id}&select=id,motor,submotor,sustrato,perfil_id,semilla,resultado,senales`);
          if (rAtt.ok) {
            for (const row of await rAtt.json()) {
              console.log(`  intento ${row.id} ${row.motor}/${row.submotor} sustrato=${row.sustrato} perfil=${row.perfil_id} semilla=${row.semilla} resultado=${row.resultado} dwell_ms=${row.senales?.dwell_ms}`);
            }
          }
        } catch {}
        console.log(`Modo mando B: tarea cerrada como ${actual.estado}.`);
        return;
      }
    }
    console.error('Modo mando B: tiempo agotado (25 min) sin que la tarea se cerrara.');
    process.exitCode = 1;
  } finally {
    try { await context.close(); } catch {}
  }
}

async function main() {
  // v2.6-multihogar: resolver el hogar ANTES de leer ninguna tarea.
  // Sin hogar con pendientes, salida limpia; sin hogar navegable, error
  // con el motivo de cada hogar.
  const hogar = await resolverHogar();
  if (!hogar) {
    console.log('Sin tareas pendientes en ningún hogar. Nada que hacer.');
    return;
  }
  // Paso 7: modo mando B. Si TAREA_ID apunta a una tarea
  // `extension-via-b*`, el runner solo lanza el navegador con la
  // extensión en mando B y observa; no toma ni conduce la tarea.
  if (TAREA_ID) {
    const tareaB = await leerTareaPorId(TAREA_ID);
    if (tareaB && (tareaB.origen ?? '').startsWith('extension-via-b')) {
      await modoMandoB(tareaB);
      return;
    }
  }
  const tarea = await tomarTarea();
  if (!tarea) {
    console.log('Sin tareas pendientes. Nada que hacer.');
    return;
  }
  console.log(`Tarea ${tarea.id} (${tarea.tipo}): ${tarea.url}`);
  const fid = `navegador-${tarea.id.slice(0, 8)}-${Date.now()}`;
  const multimotor = esMultimotor(tarea);

  if (!dominioPermitido(tarea.url)) {
    const resultadoId = await escribirResultado(tarea, `dominio no permitido: ${tarea.url}`, {}, `dominio no permitido: ${tarea.url}`);
    await actualizarTarea(tarea, 'fallo', resultadoId);
    await escribirGossip(tarea, `fallo: dominio no permitido`, fid);
    console.log('Resultado: dominio no permitido (estado: fallo)');
    return;
  }

  if (multimotor) {
    // Modo multi-motor: probar los sub-motores que falten, en orden.
    const probados = await motoresProbados(tarea.id);
    let estadoFinal = null;
    let ultimoResumen = '';
    let ultimoResultadoId = null;
    for (const sub of SUBMOTORES) {
      if (probados.has(`github-actions/${sub}`)) {
        console.log(`Sub-motor ${sub} ya probó esta tarea; se salta.`);
        continue;
      }
      console.log(`Probando sub-motor ${sub}...`);
      const intento = sub === 'extension' ? await intentarExtension(tarea) : await intentarSubmotor(sub, tarea);
      ultimoResultadoId = await escribirResultado(tarea, intento.resumen, intento.datos, intento.error);
      // Solo se registra intento si hubo desafío: un 'sin_desafio' no es
      // un intento fallido y no debe alimentar rachas ni pausas (v2.6.4,
      // espejo del Worker v2.4.3).
      if (intento.registro && intento.datos.desafio && intento.datos.desafio.resultado !== 'sin_desafio') {
        await registrarIntento(tarea, ultimoResultadoId, intento.datos.desafio, intento.registro);
      }
      ultimoResumen = intento.resumen;
      console.log(`Sub-motor ${sub}: ${intento.resumen}`);
      if (intento.paso) {
        estadoFinal = 'hecho';
        break;
      }
    }
    if (!estadoFinal) {
      const probadosAhora = await motoresProbados(tarea.id);
      // OJO: las claves son `motor/submotor` (p. ej. `cloudflare/chromium`);
      // comprobar con prefijo (v2.0 usaba 'cloudflare' pelado y nunca cerraba).
      const cfProbado = [...probadosAhora].some((k) => k === 'cloudflare' || k.startsWith('cloudflare/'));
      if (!cfProbado) {
        estadoFinal = 'pendiente';
        ultimoResumen += '; pasa a cloudflare';
      } else {
        estadoFinal = 'necesita_humano';
        ultimoResumen += '; ningun motor lo supero';
      }
    }
    await sincronizarIntentos(tarea);
    await actualizarTarea(tarea, estadoFinal, ultimoResultadoId);
    await escribirGossip(tarea, ultimoResumen, fid);
    console.log(`Resultado: ${ultimoResumen} (estado: ${estadoFinal})`);
    return;
  }

  // ---- Tarea normal (comportamiento v1, sin cambio) ----
  const datos = {};
  let resumen = '';
  let error = null;
  let estadoFinal = 'hecho';

  let browser = null;
  try {
    browser = await chromium.launch({ args: ARGS_LANZAMIENTO, ...OPCIONES_PROXY });
    const context = await nuevoContexto(browser);
    const sesion = await cargarSesion(tarea.sitio);
    if (sesion && sesion.cookies) {
      try {
        await context.addCookies(sesion.cookies);
      } catch {}
    }
    const page = await context.newPage();
    await page.goto(tarea.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    if (await hayCaptcha(page)) throw new Error('CAPTCHA_DETECTADO');

    if (!tarea.pasos || tarea.pasos.length === 0) {
      const titulo = await page.title();
      datos.titulo = titulo;
      try {
        datos.h1 = await page.evaluate(() => document.querySelector('h1')?.innerText ?? null);
      } catch {
        datos.h1 = null;
      }
      try {
        datos.fragmento = await page.evaluate(
          () => document.body?.innerText?.replace(/\s+/g, ' ').slice(0, 500) ?? null,
        );
      } catch {
        datos.fragmento = null;
      }
      resumen = `lectura: ${titulo}`;
    } else {
      await ejecutarPasos(page, tarea, datos, false);
      resumen = `tarea ${tarea.tipo} ejecutada: ${Object.keys(datos).length} campos extraídos`;
    }

    if (tarea.sitio) {
      try {
        const cookies = await context.cookies();
        await guardarSesion(tarea.sitio, { cookies });
      } catch {}
    }
    await context.close();
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (msg.includes('CAPTCHA_DETECTADO')) {
      estadoFinal = 'necesita_humano';
      error = 'CAPTCHA detectado; requiere intervención humana (no se resuelve por servicio externo)';
      resumen = 'necesita_humano: CAPTCHA en la página';
    } else {
      estadoFinal = 'fallo';
      error = msg.slice(0, 500);
      resumen = `fallo: ${msg.slice(0, 120)}`;
    }
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch {}
    }
  }

  const resultadoId = await escribirResultado(tarea, resumen, datos, error);
  await actualizarTarea(tarea, estadoFinal, resultadoId);
  await escribirGossip(tarea, resumen, fid);
  console.log(`Resultado: ${resumen} (estado: ${estadoFinal})`);
}

main().catch((e) => {
  console.error('Error fatal del runner:', e);
  process.exit(1);
});
