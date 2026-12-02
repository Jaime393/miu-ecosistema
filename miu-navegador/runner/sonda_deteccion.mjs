/**
 * miu-navegador — sonda de detección propia (paso 6, endurecer)
 *
 * Mide desde la página (mundo MAIN) qué puede ver un sitio de la
 * extensión: presencia de chrome.runtime, sondeo de
 * web_accessible_resources por ID, huellas DOM (ids/clases, host del
 * overlay, globales filtrados) y navigator.webdriver. El infobar del
 * depurador y el service worker listado no son visibles desde la
 * página: se documentan como no-detectables-desde-página, no se miden.
 *
 * Uso en el runner (vía A): `sondearDeteccion(page)` tras ejecutarTarea;
 * el informe va en datos.desafio.evidencia.deteccion.
 * Uso local (la Chromium local NO tiene internet): contra una fixture
 * servida por route.fulfill (dominio de la allowlist):
 *   node runner/sonda_deteccion.mjs --fixture verificacion_extension_paso012/fixture.html
 * Uso contra una URL real (solo donde hay internet, p. ej. Actions):
 *   node runner/sonda_deteccion.mjs --url https://miu-turnstile-demo.jaimepvicente.workers.dev
 * No toca Supabase ni crea tareas. Solo observa.
 */
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXTENSION_ID = 'ocjmneddimjkponapmjpiakaiggpgoeh';

// Corre en el mundo MAIN de la página (page.evaluate). Autocontenida:
// no cierra sobre nada del módulo (Playwright serializa la función).
// El ID va literal dentro: la página lo conoce igual (es público).
export async function probarDeteccion() {
  const ID = 'ocjmneddimjkponapmjpiakaiggpgoeh';
  const informe = {
    chrome: typeof chrome,
    chromeRuntime: (typeof chrome !== 'undefined' && chrome && chrome.runtime) ? 'presente' : 'ausente',
    war: {},
    dom: { miu: 0, extension: 0, anonimosOcultos: 0, hijosBody: 0 },
    globales: {},
    webdriver: navigator.webdriver,
    infobar: 'no-detectable-desde-pagina',
    serviceWorkerListado: 'no-detectable-desde-pagina',
  };
  informe.dom.miu = document.querySelectorAll('[id*="miu"], [class*="miu"]').length;
  informe.dom.extension = document.querySelectorAll('[id*="extension"], [class*="extension"]').length;
  if (document.body) {
    informe.dom.hijosBody = document.body.children.length;
    for (const hijo of document.body.children) {
      // Solo divs: el host del overlay es un div. Un <script> inline
      // también es hijo sin atributos con display:none (es de la página,
      // no de la extensión) y no debe contar.
      const sinAtributos = hijo.attributes.length === 0;
      const oculto = getComputedStyle(hijo).display === 'none';
      if (hijo.tagName === 'DIV' && sinAtributos && oculto) informe.dom.anonimosOcultos += 1;
    }
  }
  for (const g of ['__miuExtension', '__miuSintetico', '__miuTelemetria', '__miuTelemetriaResumen']) {
    informe.globales[g] = typeof window[g];
  }
  // Sondeo WAR: si un recurso cargara, la extensión estaría probada
  // como instalada. Con cero WAR, todos deben dar error.
  for (const ruta of ['background.js', 'content.js', 'input.js', 'sesiones.js', 'manifest.json']) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 3000);
      const r = await fetch(`chrome-extension://${ID}/${ruta}`, { signal: ctrl.signal });
      clearTimeout(t);
      informe.war[ruta] = `cargado:${r.status}`;
    } catch (e) {
      informe.war[ruta] = `error:${e?.name ?? '?'}`;
    }
  }
  return informe;
}

// Corre la sonda en la página dada y añade url/ts. No lanza si la
// página no responde: devuelve el error como informe.
export async function sondearDeteccion(page) {
  try {
    const informe = await page.evaluate(probarDeteccion);
    return { url: page.url(), ts: new Date().toISOString(), ...informe };
  } catch (e) {
    return { url: page.url(), ts: new Date().toISOString(), error: String(e?.message ?? e).slice(0, 200) };
  }
}

// ---- CLI local (solo para pruebas; en Actions la llama run.mjs) ----

const ES_CLI = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (ES_CLI) {
  const args = process.argv.slice(2);
  const opt = (nombre, defecto = null) => {
    const i = args.indexOf(nombre);
    return i >= 0 && args[i + 1] ? args[i + 1] : defecto;
  };
  const fixture = opt('--fixture');
  const url = opt('--url', 'https://miu-turnstile-demo.jaimepvicente.workers.dev');
  const extPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension');
  const { chromium } = await import('playwright-extra');
  const { default: stealth } = await import('puppeteer-extra-plugin-stealth');
  chromium.use(stealth());
  const contextoArgs = ['--no-sandbox', '--disable-blink-features=AutomationControlled',
    `--disable-extensions-except=${extPath}`, `--load-extension=${extPath}`,
    '--silent-debugger-extension-api'];
  const context = await chromium.launchPersistentContext('', {
    ...(existsSync('/opt/hatch/bin/hatch-chromium-sandbox')
      ? { executablePath: '/opt/hatch/bin/hatch-chromium-sandbox' }
      : { channel: 'chromium' }),
    headless: true,
    args: contextoArgs,
    viewport: { width: 1366, height: 768 },
    locale: 'es-ES',
    timezoneId: 'America/Lima',
  });
  try {
    let page;
    if (fixture) {
      const html = readFileSync(path.resolve(fixture), 'utf-8');
      page = await context.newPage();
      await page.route('http://example.com:8123/fixture.html', (route) => route.fulfill({
        status: 200, contentType: 'text/html', body: html,
      }));
      await page.goto('http://example.com:8123/fixture.html', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(3000);
    } else {
      page = await context.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(3000);
    }
    console.log(JSON.stringify(await sondearDeteccion(page), null, 2));
  } finally {
    await context.close();
  }
}
