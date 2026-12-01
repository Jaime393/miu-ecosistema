/**
 * miu-navegador — runner de GitHub Actions + Playwright (vía B, respaldo)
 * Versión 2.2-multimotor-xvfb (2026-12-01)
 *
 * Mismo esquema de tarea que el Worker de Cloudflare: lee la tarea pendiente
 * más antigua de `tareas_navegador` (Supabase Canada), la ejecuta en Chromium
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
 *   env: SUPABASE_URL, SUPABASE_SECRET_KEY (GitHub Secrets), TAREA_ID (opcional)
 *
 * REGLAS DURAS (del diseño, sin cambio):
 *  - NUNCA credenciales ni tokens en el código, en el repo, en gossip ni en
 *    los resultados. La clave secreta llega por variable de entorno (secreto
 *    de GitHub Actions), nunca se escribe en ningún archivo ni se imprime.
 *  - Las sesiones guardadas son cookies, no contraseñas.
 *  - Allowlist de dominios: solo se visitan dominios permitidos.
 *    (groq.com NO está en la lista; no se agrega en esta versión.)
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

chromium.use(stealth());
firefox.use(stealth());

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const TAREA_ID = process.env.TAREA_ID || null;

if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
  console.error('Faltan SUPABASE_URL o SUPABASE_SECRET_KEY (GitHub Secrets).');
  process.exit(1);
}

const DOMINIOS_PERMITIDOS = [
  'supabase.com',
  'cloudflare.com',
  'workers.dev',
  'vercel.app',
  'github.com',
  'huggingface.co',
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

const SUBMOTORES = ['chromium', 'firefox', 'chromium-headed', 'firefox-headed']; // en orden de intento
const MAX_INTENTOS_MULTIMOTOR = 6;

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

async function sb(path, init) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SUPABASE_SECRET_KEY,
      Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  return r;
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
    if (esMultimotor(cand)) {
      const probados = await motoresProbados(cand.id);
      const quedan = SUBMOTORES.some((s) => !probados.has(`github-actions/${s}`));
      if (!quedan) continue; // esta ya la probaron los dos sub-motores
      if ((cand.intentos || 0) >= MAX_INTENTOS_MULTIMOTOR) {
        await actualizarTarea(cand, 'necesita_humano');
        continue;
      }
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

async function cargarSesion(sitio) {
  if (!sitio) return null;
  const r = await sb(`sesiones_navegador?sitio=eq.${encodeURIComponent(sitio)}&select=storage_state`);
  if (!r.ok) return null;
  const rows = await r.json();
  return rows.length > 0 ? rows[0].storage_state : null;
}

async function guardarSesion(sitio, storageState) {
  if (!sitio) return;
  await sb('sesiones_navegador?on_conflict=sitio', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({ sitio, storage_state: storageState, actualizada_ts: new Date().toISOString() }),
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

// Igual que en el Worker: observa el Turnstile durante `esperaMs` y dice si
// pasó solo (managed, sin puzzle) o pidió humano. Nunca hace clic en el
// widget. El token del desafío no se guarda (solo si está presente y su
// longitud). El veredicto se toma sobre el widget `managed`.
async function detectarDesafio(page, esperaMs = 25000) {
  const inicio = Date.now();
  const evidencia = {};
  let ultimo = { managed: 'pendiente', noninteractive: 'pendiente' };
  let iframes = 0;
  const terminal = (s) => s === 'exito' || (typeof s === 'string' && (s.startsWith('error') || s.startsWith('expirado') || s.startsWith('timeout')));
  while (Date.now() - inicio < esperaMs) {
    try {
      const estado = await page.evaluate(() => {
        const txt = (id) => document.getElementById(id)?.textContent?.trim() ?? null;
        const tokenLen = () => {
          const inp = document.querySelector('input[name="cf-turnstile-response"]');
          return inp ? inp.value.length : null;
        };
        return {
          managed: txt('estado-managed'),
          noninteractive: txt('estado-noninteractive'),
          tokenLen: tokenLen(),
          iframes: document.querySelectorAll('iframe[src*="turnstile"], iframe[src*="challenges.cloudflare.com"]').length,
          titulo: document.title,
        };
      });
      ultimo = { managed: estado.managed, noninteractive: estado.noninteractive };
      iframes = estado.iframes;
      evidencia.titulo = estado.titulo;
      evidencia.estados = { ...ultimo };
      evidencia.iframes_turnstile = iframes;
      evidencia.token_len_managed = estado.tokenLen;
      if (terminal(ultimo.managed)) {
        const ok = ultimo.managed === 'exito';
        return { presente: true, superado: ok, motivo: ok ? undefined : `managed=${ultimo.managed}`, evidencia };
      }
    } catch {}
    await page.waitForTimeout(2000);
  }
  if (iframes > 0 || ultimo.managed !== 'pendiente' || ultimo.noninteractive !== 'pendiente') {
    return {
      presente: true,
      superado: false,
      motivo: `sin_exito_tras_espera managed=${ultimo.managed} noninteractive=${ultimo.noninteractive}`,
      evidencia,
    };
  }
  return { presente: false, superado: false, motivo: 'sin_widget', evidencia };
}

async function ejecutarPasos(page, tarea, datos, multimotor) {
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
        await page.fill(paso.selector, paso.texto);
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
    return await tipo.launch({ headless: !headed, args });
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (base === 'firefox' && msg.includes("Executable doesn't exist")) {
      console.log('Firefox no instalado; intentando instalarlo...');
      try {
        execSync('npx playwright install firefox', { stdio: 'inherit', timeout: 240000 });
        return await tipo.launch({ headless: !headed, args });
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
    if (tarea.pasos && tarea.pasos.length > 0) {
      await ejecutarPasos(page, tarea, datos, true);
    }
    const desafio = await detectarDesafio(page);
    datos.desafio = {
      motor: 'github-actions',
      submotor: sub,
      resultado: desafio.superado ? 'superado' : 'humano',
      motivo: desafio.motivo ?? null,
      evidencia: desafio.evidencia,
    };
    if (!desafio.presente) {
      const titulo = await page.title();
      datos.titulo = titulo;
      return { paso: true, datos, resumen: `lectura sin desafio (${sub}): ${titulo}`, error: null };
    }
    if (desafio.superado) {
      return { paso: true, datos, resumen: `desafio superado (managed, sin puzzle) en github-actions/${sub}`, error: null };
    }
    return {
      paso: false,
      datos,
      resumen: `desafio no superado en github-actions/${sub} (${desafio.motivo})`,
      error: `desafio no superado en github-actions/${sub} (${desafio.motivo})`,
    };
  } catch (e) {
    const msg = String(e?.message ?? e).slice(0, 500);
    datos.desafio = { motor: 'github-actions', submotor: sub, resultado: 'error', motivo: msg.slice(0, 120), evidencia: {} };
    return { paso: false, datos, resumen: `fallo en github-actions/${sub}: ${msg.slice(0, 120)}`, error: msg };
  } finally {
    try {
      await browser.close();
    } catch {}
  }
}

async function main() {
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
      const intento = await intentarSubmotor(sub, tarea);
      ultimoResultadoId = await escribirResultado(tarea, intento.resumen, intento.datos, intento.error);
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
    browser = await chromium.launch({ args: ARGS_LANZAMIENTO });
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
