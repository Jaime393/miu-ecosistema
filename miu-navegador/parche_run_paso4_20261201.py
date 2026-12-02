"""Parche pasos 4+6+7 (mando vía A, endurecer, mando vía B) sobre runner/run.mjs — anclas exactas, assert de conteo.
Uso: python3 parche_run_paso4_20261201.py  (se ejecuta desde ~/workspace/reconstruccion/miu-navegador/)
Hace backup en run.mjs.v23 (si no existe). No publica nada.
"""
import os, sys

BASE = os.path.dirname(os.path.abspath(__file__))
RUN = os.path.join(BASE, 'runner', 'run.mjs')

def reemplazar(texto, ancla, nuevo, nombre):
    n = texto.count(ancla)
    assert n == 1, f"{nombre}: ancla aparece {n} veces (se esperaba 1)"
    return texto.replace(ancla, nuevo)

texto = open(RUN, encoding='utf-8').read()
bak = os.path.join(BASE, 'runner', 'run.mjs.v23')
if not os.path.exists(bak):
    open(bak, 'w', encoding='utf-8', newline='').write(texto)
    print('backup en runner/run.mjs.v23')

# P1: cabecera de versión
texto = reemplazar(texto,
    " * Versión 2.3-escalon-patrones (2026-12-01)\n",
    " * Versión 2.3-escalon-patrones (2026-12-01)\n"
    " * Versión 2.4-extension (2026-12-01): sub-motor `extension` (vía A del\n"
    " * motor-extensión, paso 4): el runner lanza un contexto persistente de\n"
    " * Chromium con la extensión y habla con su service worker por CDP\n"
    " * (sw.evaluate → globalThis.__miuExtension.configurar/ejecutarTarea;\n"
    " * la pestaña la crea la extensión y el runner la observa después). Los\n"
    " * resultados de la extensión van con motor='github-actions',\n"
    " * datos.desafio.submotor='extension'; los intentos con\n"
    " * motor='extension', submotor='chrome-extension' (mapa MOTORES_REGISTRO).\n"
    " * La autoridad del veredicto sigue siendo detectarDesafio del runner.\n"
    " * El SW se busca por el ID de la extensión (derivado de la ruta o\n"
    " * fijado por `key` en el manifiesto), nunca serviceWorkers()[0].\n"
    " * Versión 2.5-paso67 (2026-12-01): paso 6 (endurecer) + paso 7 (mando\n"
    " * vía B). La extensión devuelve dwell_ms y eventos del lote en el\n"
    " * resultado de ejecutarTarea y el runner los registra en el intento\n"
    " * (antes dwell_ms:null); cada intento de extensión corre la sonda de\n"
    " * detección propia (evidencia.deteccion). Modo mando B: si TAREA_ID\n"
    " * apunta a una tarea `extension-via-b*`, el runner SOLO lanza el\n"
    " * navegador con la extensión preconfigurada mandoB:true (claves anon +\n"
    " * navegadorSecret leídas de relay_config en vivo) y observa hasta que\n"
    " * la tarea se cierre, sin conducirla (modoMandoB).\n",
    "P1 cabecera")

# P2: imports path / fileURLToPath / crypto
texto = reemplazar(texto,
    "import { existsSync } from 'node:fs';\n",
    "import { existsSync } from 'node:fs';\n"
    "import path from 'node:path';\n"
    "import { fileURLToPath } from 'node:url';\n"
    "import { createHash } from 'node:crypto';\n",
    "P2 imports")

# P3: SUBMOTORES + mapa de registro + ruta/args de la extensión
texto = reemplazar(texto,
    "const SUBMOTORES = ['chromium', 'firefox', 'chromium-headed', 'firefox-headed']; // en orden de intento\n",
    "const SUBMOTORES = ['chromium', 'firefox', 'chromium-headed', 'firefox-headed', 'extension']; // en orden de intento\n"
    "\n"
    "// ---- Sub-motor extension (vía A, paso 4 del motor-extensión) ----\n"
    "// Mapa motor/submotor por sub-motor. `resultados_navegador.motor` tiene\n"
    "// CHECK (motor in ('cloudflare','github-actions','termux')), así que los\n"
    "// resultados de la extensión van con motor='github-actions' y\n"
    "// datos.desafio.submotor='extension'; `intentos_desafio.motor` es texto\n"
    "// libre y lleva motor='extension', submotor='chrome-extension' (diseño\n"
    "// paso 9). El selector ε-greedy de la extensión lee el historial con\n"
    "// ese par, NO con ('github-actions','extension').\n"
    "const MOTORES_REGISTRO = {\n"
    "  'chromium': { motorResultado: 'github-actions', motorIntento: 'github-actions', submotorIntento: 'chromium' },\n"
    "  'firefox': { motorResultado: 'github-actions', motorIntento: 'github-actions', submotorIntento: 'firefox' },\n"
    "  'chromium-headed': { motorResultado: 'github-actions', motorIntento: 'github-actions', submotorIntento: 'chromium-headed' },\n"
    "  'firefox-headed': { motorResultado: 'github-actions', motorIntento: 'github-actions', submotorIntento: 'firefox-headed' },\n"
    "  'extension': { motorResultado: 'github-actions', motorIntento: 'extension', submotorIntento: 'chrome-extension' },\n"
    "};\n"
    "// Ruta de la extensión, resuelta desde run.mjs (miu-navegador/extension).\n"
    "const EXT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');\n"
    "const ARGS_EXTENSION = [\n"
    "  '--no-sandbox',\n"
    "  '--disable-blink-features=AutomationControlled',\n"
    "  `--disable-extensions-except=${EXT_PATH}`,\n"
    "  `--load-extension=${EXT_PATH}`,\n"
    "  '--silent-debugger-extension-api', // esconde el infobar del depurador\n"
    "];\n"
    "\n"
    "// ID de la extensión desempaquetada: sin `key` en el manifiesto, Chrome lo\n"
    "// deriva de la ruta absoluta de la carpeta (SHA-256 de la ruta, primeros\n"
    "// 128 bits, nibbles a–p). Verificado en local 2026-12-01 con una extensión\n"
    "// mínima: la ruta .../extension-minima-prueba da\n"
    "// dbjjolnhfpklbdmelgbdkahainipalcl (coincide con el SW vivo).\n"
    "// OJO: context.serviceWorkers()[0] NO es fiable — el navegador trae sus\n"
    "// propios service workers de componentes (p. ej. Gemini) que aparecen\n"
    "// antes; hay que buscar el SW por su ID. Si el manifiesto fija `key`\n"
    "// (diseño §3.4), el ID deja de derivarse de la ruta: el fallback busca por\n"
    "// nombre de manifiesto (miu-extension*).\n"
    "function idExtensionPorRuta(ruta) {\n"
    "  const h = createHash('sha256').update(ruta).digest();\n"
    "  let id = '';\n"
    "  for (let i = 0; i < 16; i++) {\n"
    "    id += String.fromCharCode(97 + (h[i] >> 4));\n"
    "    id += String.fromCharCode(97 + (h[i] & 15));\n"
    "  }\n"
    "  return id;\n"
    "}\n"
    "\n"
    "async function buscarServiceWorkerExtension(context, esperaMs = 15000) {\n"
    "  const esperado = `chrome-extension://${idExtensionPorRuta(EXT_PATH)}/background.js`;\n"
    "  const inicio = Date.now();\n"
    "  while (Date.now() - inicio < esperaMs) {\n"
    "    const sw = context.serviceWorkers().find((w) => w.url() === esperado);\n"
    "    if (sw) return sw;\n"
    "    // Fallback (ID fijado por `key` en el manifiesto): por nombre.\n"
    "    for (const w of context.serviceWorkers()) {\n"
    "      try {\n"
    "        const nombre = await w.evaluate(() => chrome.runtime.getManifest().name);\n"
    "        if (typeof nombre === 'string' && nombre.toLowerCase().startsWith('miu-extension')) return w;\n"
    "      } catch {}\n"
    "    }\n"
    "    await new Promise((r) => setTimeout(r, 1000));\n"
    "  }\n"
    "  return null;\n"
    "}\n",
    "P3 SUBMOTORES+mapa")

# P4: elegirPerfilSubmotor usa el mapa
texto = reemplazar(texto,
    "async function elegirPerfilSubmotor(sub) {\n"
    "  const historial = await leerIntentosSistema(SISTEMA_DESAFIO_MULTIMOTOR, 'github-actions', sub, SUSTRATO_RUNNER);\n"
    "  return elegirPerfil({ perfilesDisponibles: PERFILES_RUNNER, intentos: historial, rng: Math.random });\n"
    "}",
    "async function elegirPerfilSubmotor(sub) {\n"
    "  const reg = MOTORES_REGISTRO[sub] ?? { motorIntento: 'github-actions', submotorIntento: sub };\n"
    "  const historial = await leerIntentosSistema(SISTEMA_DESAFIO_MULTIMOTOR, reg.motorIntento, reg.submotorIntento, SUSTRATO_RUNNER);\n"
    "  return elegirPerfil({ perfilesDisponibles: PERFILES_RUNNER, intentos: historial, rng: Math.random });\n"
    "}",
    "P4 elegirPerfilSubmotor")

# P5: registrarIntento usa el mapa (motor/submotor del intento)
texto = reemplazar(texto,
    "async function registrarIntento(tarea, resultadoId, desafio, registro) {\n"
    "  try {\n"
    "    const fila = {\n",
    "async function registrarIntento(tarea, resultadoId, desafio, registro) {\n"
    "  try {\n"
    "    // La clave es datos.desafio.submotor ('extension', 'chromium', ...);\n"
    "    // el par (motor, submotor) del intento sale del mapa: la extensión\n"
    "    // registra motor='extension', submotor='chrome-extension'.\n"
    "    const reg = MOTORES_REGISTRO[desafio.submotor] ?? { motorIntento: 'github-actions', submotorIntento: desafio.submotor };\n"
    "    const fila = {\n",
    "P5a registrarIntento mapa")
texto = reemplazar(texto,
    "      sistema_desafio: SISTEMA_DESAFIO_MULTIMOTOR,\n"
    "      motor: 'github-actions',\n"
    "      submotor: desafio.submotor,\n",
    "      sistema_desafio: SISTEMA_DESAFIO_MULTIMOTOR,\n"
    "      motor: reg.motorIntento,\n"
    "      submotor: reg.submotorIntento,\n",
    "P5b registrarIntento fila")

# P6: comentario en tomarTarea (texto viejo: "los dos sub-motores")
texto = reemplazar(texto,
    "      if (!quedan) continue; // esta ya la probaron los dos sub-motores\n",
    "      if (!quedan) continue; // esta ya la probaron todos los sub-motores\n",
    "P6 tomarTarea comentario")

# P7: intentarExtension, después de intentarSubmotor (antes de `async function main()`)
INTENTAR_EXTENSION = r'''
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
  const eleccion = await elegirPerfilSubmotor(sub);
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
    }, { supabaseUrl: SUPABASE_URL, supabaseAnonKey: null, navegadorSecret: null, sustrato: SUSTRATO_RUNNER, mandoB: false, sesionPorRunner: true });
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
      resultado: desafio.superado ? 'superado' : 'humano',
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

async function main() {'''
texto = reemplazar(texto, "\nasync function main() {", INTENTAR_EXTENSION, "P7 intentarExtension")

# P8: despacho en el bucle multi-motor
texto = reemplazar(texto,
    "      const intento = await intentarSubmotor(sub, tarea);\n",
    "      const intento = sub === 'extension' ? await intentarExtension(tarea) : await intentarSubmotor(sub, tarea);\n",
    "P8 despacho multimotor")


# P9: import de la sonda de detección (paso 6)
texto = reemplazar(texto,
    "import { elegirPerfil, limitesPermitido } from './selector.mjs';\n",
    "import { elegirPerfil, limitesPermitido } from './selector.mjs';\n"
    "import { sondearDeteccion } from './sonda_deteccion.mjs';\n",
    "P9 import sonda")

# P10: tomarTarea nunca toma tareas `extension-via-b*` (paso 7: son la
# cola propia del sondeo B; solo modoMandoB las atiende).
texto = reemplazar(texto,
    "  for (const cand of rows) {\n"
    "    if (esMultimotor(cand)) {",
    "  for (const cand of rows) {\n"
    "    // Paso 7: las tareas `extension-via-b*` son la cola propia del\n"
    "    // sondeo B de la extensión; el runner (ni por cron ni por TAREA_ID\n"
    "    // normal) nunca las toma ni las conduce. Solo modoMandoB las atiende.\n"
    "    if ((cand.origen ?? '').startsWith('extension-via-b')) continue;\n"
    "    if (esMultimotor(cand)) {",
    "P10 guardia via B")

# P11: modo mando B + rama en main (paso 7)
MODO_MANDO_B = r'''// ---- Modo mando B (paso 7): el runner SOLO lanza el navegador ----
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
  const anonKey = await leerClaveRelay('canada_anon');
  const navSecret = await leerClaveRelay('navegador_secret');
  if (!anonKey || !navSecret) {
    console.error('Modo mando B: sin claves de via B en relay_config (canada_anon / navegador_secret).');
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
    }, { supabaseUrl: SUPABASE_URL, supabaseAnonKey: anonKey, navegadorSecret: navSecret, sustrato: SUSTRATO_RUNNER, mandoB: true });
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

'''
texto = reemplazar(texto,
    "\nasync function main() {\n  const tarea = await tomarTarea();",
    '\n' + MODO_MANDO_B + "async function main() {\n  // Paso 7: modo mando B. Si TAREA_ID apunta a una tarea\n  // `extension-via-b*`, el runner solo lanza el navegador con la\n  // extensión en mando B y observa; no toma ni conduce la tarea.\n  if (TAREA_ID) {\n    const tareaB = await leerTareaPorId(TAREA_ID);\n    if (tareaB && (tareaB.origen ?? '').startsWith('extension-via-b')) {\n      await modoMandoB(tareaB);\n      return;\n    }\n  }\n  const tarea = await tomarTarea();",
    "P11 modo mando B")

open(RUN, 'w', encoding='utf-8', newline='').write(texto)
print('parche pasos 4+6+7 aplicado a runner/run.mjs')
