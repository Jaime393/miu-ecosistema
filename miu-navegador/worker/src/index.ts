/**
 * miu-navegador — Worker en Cloudflare Browser Run (vía A, principal)
 *
 * Lee tareas pendientes de `tareas_navegador` (Supabase Canada), las ejecuta
 * en Chromium gestionado por Cloudflare Browser Run (@cloudflare/puppeteer),
 * y escribe el resultado en `resultados_navegador` + una fila de gossip.
 *
 * REGLAS DURAS (del diseño):
 *  - NUNCA credenciales ni tokens en el código, en el repo, en gossip ni en
 *    los resultados. Las credenciales se leen de relay_config en tiempo de
 *    ejecución, con la clave secreta de Supabase guardada como secreto del
 *    Worker (SUPABASE_SECRET_KEY). Nunca en wrangler.toml ni en el repo.
 *  - Las sesiones guardadas son cookies, no contraseñas.
 *  - Endpoint autenticado: POST /tarea exige cabecera X-MIU-Secret con el
 *    secreto NAVEGADOR_SECRET (secreto del Worker).
 *  - Allowlist de dominios: solo se visitan dominios permitidos.
 *  - CAPTCHA: si aparece, la tarea pasa a `necesita_humano`. No se resuelve
 *    con servicios externos. Nunca.
 *  - Aditivo: el nodo SUMA, no poda ni reescribe estados. No marca tokens
 *    como muertos en ningún lado.
 */

import puppeteer from '@cloudflare/puppeteer';

export interface Env {
  BROWSER: Fetcher; // binding del navegador (wrangler.toml: browser = { binding = "BROWSER" })
  SUPABASE_URL: string; // var (no es secreto: es la URL pública del proyecto)
  SUPABASE_SECRET_KEY: string; // SECRETO del Worker — nunca en el repo
  NAVEGADOR_SECRET: string; // SECRETO del Worker — autentica el endpoint HTTP
}

// Dominios que el nodo puede visitar. Nada fuera de esta lista.
const DOMINIOS_PERMITIDOS = [
  'supabase.com',
  'cloudflare.com',
  'github.com',
  'huggingface.co',
  'google.com',
  'gmail.com',
  'zenodo.org',
  'wikipedia.org',
  'example.com',
  'raw.githubusercontent.com',
  'api.github.com',
  'huggingface.co',
  'workers.dev',
  'vercel.app',
];

function dominioPermitido(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return DOMINIOS_PERMITIDOS.some((d) => host === d || host.endsWith('.' + d));
  } catch {
    return false;
  }
}

// Señales de CAPTCHA / verificación anti-bot.
const SELECTORES_CAPTCHA = [
  'iframe[src*="captcha"]',
  'iframe[src*="recaptcha"]',
  'iframe[src*="hcaptcha"]',
  'iframe[src*="turnstile"]',
  '[id*="captcha"]',
  '[class*="captcha"]',
];
const TEXTO_CAPTCHA = /captcha|verify you are human|i'm not a robot|comprueba que eres humano|verifica que eres humano/i;

type Paso =
  | { accion: 'ir'; url: string }
  | { accion: 'clic'; selector: string }
  | { accion: 'escribir'; selector: string; texto: string }
  | { accion: 'esperar'; selector?: string; ms?: number }
  | { accion: 'extraer'; selector: string; campo: string; atributo?: string };

interface Tarea {
  id: string;
  origen: string;
  tipo: string;
  url: string;
  pasos: Paso[];
  sitio: string | null;
  estado: string;
  intentos: number;
}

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

async function tomarTareaPendiente(env: Env): Promise<Tarea | null> {
  const r = await sb(
    env,
    'tareas_navegador?estado=eq.pendiente&order=creada_ts.asc&limit=1',
  );
  if (!r.ok) throw new Error(`leer tareas: HTTP ${r.status}`);
  const rows = (await r.json()) as Tarea[];
  if (rows.length === 0) return null;
  const tarea = rows[0];
  // Marcar en_curso (solo un motor a la vez por tarea: el que la toma primero)
  await sb(env, `tareas_navegador?id=eq.${tarea.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ estado: 'en_curso', intentos: tarea.intentos + 1 }),
  });
  return tarea;
}

async function escribirResultado(
  env: Env,
  tarea: Tarea,
  motor: string,
  resumen: string,
  datos: Record<string, unknown>,
  error: string | null,
): Promise<string> {
  const r = await sb(env, 'resultados_navegador?select=id', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      tarea_id: tarea.id,
      motor,
      resumen,
      datos,
      error,
    }),
  });
  if (!r.ok) throw new Error(`escribir resultado: HTTP ${r.status}`);
  const rows = (await r.json()) as { id: string }[];
  return rows[0].id;
}

async function actualizarTarea(env: Env, tarea: Tarea, estado: string, resultadoId?: string) {
  const body: Record<string, unknown> = { estado };
  if (resultadoId) body.resultado_id = resultadoId;
  await sb(env, `tareas_navegador?id=eq.${tarea.id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

async function escribirGossip(env: Env, tarea: Tarea, resumen: string, fid: string) {
  // Solo resumen, sin secretos. El gossip es la señal de que el nodo trabaja.
  await sb(env, 'gossip_log', {
    method: 'POST',
    body: JSON.stringify({
      origen: 'navegador@cloudflare',
      tipo: 'navegador_resultado',
      payload: { fid, resumen, tarea_id: tarea.id, url: tarea.url },
      confianza: 0.95,
    }),
  });
}

// ---- Sesiones (cookies, no contraseñas) ----

async function cargarSesion(env: Env, sitio: string | null) {
  if (!sitio) return null;
  const r = await sb(env, `sesiones_navegador?sitio=eq.${encodeURIComponent(sitio)}&select=storage_state`);
  if (!r.ok) return null;
  const rows = (await r.json()) as { storage_state: Record<string, unknown> }[];
  return rows.length > 0 ? rows[0].storage_state : null;
}

async function guardarSesion(env: Env, sitio: string | null, storageState: Record<string, unknown>) {
  if (!sitio) return;
  await sb(env, 'sesiones_navegador?on_conflict=sitio', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({
      sitio,
      storage_state: storageState,
      actualizada_ts: new Date().toISOString(),
    }),
  });
}

// ---- Ejecución de una tarea en el navegador ----

async function hayCaptcha(page: any): Promise<boolean> {
  for (const sel of SELECTORES_CAPTCHA) {
    try {
      const el = await page.$(sel);
      if (el) return true;
    } catch {
      // selector no válido en esta página; seguir
    }
  }
  try {
    const texto = await page.evaluate(() => document.body?.innerText?.slice(0, 4000) ?? '');
    if (TEXTO_CAPTCHA.test(texto)) return true;
  } catch {
    // sin acceso al texto; seguir
  }
  return false;
}

async function ejecutarPasos(
  page: any,
  tarea: Tarea,
  datos: Record<string, unknown>,
): Promise<void> {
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
        await page.type(paso.selector, paso.texto);
        break;
      }
      case 'esperar': {
        if (paso.selector) await page.waitForSelector(paso.selector, { timeout: paso.ms ?? 15000 });
        else await new Promise((res) => setTimeout(res, paso.ms ?? 3000));
        break;
      }
      case 'extraer': {
        const valor = await page.evaluate(
          (sel: string, attr: string | undefined) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            if (attr) return el.getAttribute(attr);
            return (el as HTMLElement).innerText ?? el.textContent ?? null;
          },
          paso.selector,
          paso.atributo,
        );
        datos[paso.campo] = valor;
        break;
      }
    }
    if (await hayCaptcha(page)) {
      throw new Error('CAPTCHA_DETECTADO');
    }
  }
}

async function procesarTarea(env: Env, tarea: Tarea): Promise<void> {
  const fid = `navegador-${tarea.id.slice(0, 8)}-${Date.now()}`;
  const datos: Record<string, unknown> = {};
  let resumen = '';
  let error: string | null = null;
  let estadoFinal = 'hecho';

  if (!dominioPermitido(tarea.url)) {
    error = `dominio no permitido: ${tarea.url}`;
    estadoFinal = 'fallo';
  } else {
    let browser: any = null;
    try {
      browser = await puppeteer.launch(env.BROWSER);
      const page = await browser.newPage();

      // Cargar sesión guardada del sitio (cookies), si existe
      const sesion = await cargarSesion(env, tarea.sitio);
      if (sesion && (sesion as any).cookies) {
        try {
          await page.setCookie(...(sesion as any).cookies);
        } catch {
          // cookies inválidas; seguir sin ellas
        }
      }

      await page.goto(tarea.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      if (await hayCaptcha(page)) throw new Error('CAPTCHA_DETECTADO');

      if (!tarea.pasos || tarea.pasos.length === 0) {
        // Lectura por defecto: título + primer h1 + fragmento de texto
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

      // Guardar sesión actualizada (cookies) para el sitio
      if (tarea.sitio) {
        try {
          const cookies = await page.cookies();
          await guardarSesion(env, tarea.sitio, { cookies });
        } catch {
          // no es fatal
        }
      }
    } catch (e: any) {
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
        } catch {
          // ignorar
        }
      }
    }
  }

  const resultadoId = await escribirResultado(env, tarea, 'cloudflare', resumen, datos, error);
  await actualizarTarea(env, tarea, estadoFinal, resultadoId);
  await escribirGossip(env, tarea, resumen, fid);
}

// ---- Entradas del Worker ----

export default {
  // Cron Trigger (cada 10 min): procesa la tarea pendiente más antigua.
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        try {
          const tarea = await tomarTareaPendiente(env);
          if (tarea) await procesarTarea(env, tarea);
        } catch (e) {
          // El cron no debe fallar ruidosamente; la tarea queda pendiente
          // para el siguiente ciclo (o la toma el motor B).
          console.error('miu-navegador cron:', e);
        }
      })(),
    );
  },

  // Endpoint HTTP autenticado: POST /tarea (disparo manual de una tarea por id)
  // y GET /salud (sin secreto, solo dice si el Worker responde).
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/salud') {
      return new Response(JSON.stringify({ ok: true, nodo: 'miu-navegador', motor: 'cloudflare' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname === '/tarea' && request.method === 'POST') {
      const secreto = request.headers.get('X-MIU-Secret');
      if (!secreto || secreto !== env.NAVEGADOR_SECRET) {
        return new Response(JSON.stringify({ error: 'no autorizado' }), { status: 401 });
      }
      const body = (await request.json().catch(() => ({}))) as { tarea_id?: string };
      if (!body.tarea_id) {
        return new Response(JSON.stringify({ error: 'falta tarea_id' }), { status: 400 });
      }
      const r = await sb(env, `tareas_navegador?id=eq.${body.tarea_id}&select=*`);
      const rows = (await r.json()) as Tarea[];
      if (rows.length === 0) {
        return new Response(JSON.stringify({ error: 'tarea no encontrada' }), { status: 404 });
      }
      const tarea = rows[0];
      await sb(env, `tareas_navegador?id=eq.${tarea.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ estado: 'en_curso', intentos: tarea.intentos + 1 }),
      });
      await procesarTarea(env, tarea);
      return new Response(JSON.stringify({ ok: true, tarea_id: tarea.id }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: 'ruta no encontrada' }), { status: 404 });
  },
};
