/**
 * miu-navegador — runner de GitHub Actions + Playwright (vía B, respaldo)
 *
 * Mismo esquema de tarea que el Worker de Cloudflare: lee la tarea pendiente
 * más antigua de `tareas_navegador` (Supabase Canada), la ejecuta en Chromium
 * real (Playwright), y escribe el resultado en `resultados_navegador` + gossip.
 *
 * Uso en GitHub Actions (workflow .github/workflows/navegador.yml):
 *   env: SUPABASE_URL, SUPABASE_SECRET_KEY (GitHub Secrets), TAREA_ID (opcional)
 *
 * REGLAS DURAS (del diseño):
 *  - NUNCA credenciales ni tokens en el código, en el repo, en gossip ni en
 *    los resultados. La clave secreta llega por variable de entorno (secreto
 *    de GitHub Actions), nunca se escribe en ningún archivo ni se imprime.
 *  - Las sesiones guardadas son cookies, no contraseñas.
 *  - Allowlist de dominios: solo se visitan dominios permitidos.
 *  - CAPTCHA: si aparece, la tarea pasa a `necesita_humano`. No se resuelve
 *    con servicios externos. Nunca.
 *  - Aditivo: el nodo SUMA, no poda ni reescribe estados.
 */

import { chromium } from 'playwright';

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

async function tomarTarea() {
  const query = TAREA_ID
    ? `tareas_navegador?id=eq.${TAREA_ID}&select=*`
    : 'tareas_navegador?estado=eq.pendiente&order=creada_ts.asc&limit=1&select=*';
  const r = await sb(query);
  if (!r.ok) throw new Error(`leer tareas: HTTP ${r.status}`);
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

// ---- Ejecución ----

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

async function ejecutarPasos(page, tarea, datos) {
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
    if (await hayCaptcha(page)) throw new Error('CAPTCHA_DETECTADO');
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
  const datos = {};
  let resumen = '';
  let error = null;
  let estadoFinal = 'hecho';

  if (!dominioPermitido(tarea.url)) {
    error = `dominio no permitido: ${tarea.url}`;
    estadoFinal = 'fallo';
  } else {
    let browser = null;
    try {
      browser = await chromium.launch({ args: ['--no-sandbox'] });
      const context = await browser.newContext();
      // Cargar sesión guardada del sitio (cookies), si existe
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
        await ejecutarPasos(page, tarea, datos);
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
