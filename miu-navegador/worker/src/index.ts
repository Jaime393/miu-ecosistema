/**
 * miu-navegador — Worker en Cloudflare Browser Run (vía A, principal)
 * Versión 2.1-multimotor (2026-12-01): corrige la comprobación de motores
 * ya probados (las claves son `motor/submotor`; v2.0 comprobaba el nombre
 * pelado y repetía cloudflare sin cerrar la tarea) y clasifica los estados
 * de error con prefijo (`error:CODIGO` de Turnstile).
 * Versión 2.2-multimotor-xvfb (2026-12-01): los sub-motores de
 * github-actions son 4 (chromium, firefox, chromium-headed, firefox-headed);
 * `ghCompleto` y `quedaGithub` los exigen/contabilizan a los 4, para no
 * cerrar la tarea antes de que los headed prueben.
 * Versión 2.3-escalon-patrones (2026-12-01): selector ε-greedy por
 * plataforma (worker/src/selector.ts), registro de cada intento en
 * `intentos_desafio`, sesiones con clave (sitio, sustrato) y sustrato
 * por variable de entorno SUSTRATO (rotación §4). Cableado aplicado
 * por generar_worker_sustrato_20261201.py (modo main).
 * Versión 2.4.1-contador (2026-12-02): sincronizarIntentos + tope 6→8. Antes 2.4-extension (2026-12-01): sub-motor `extension` en
 * GH_SUBMOTORES (vía A del motor-extensión, paso 4); /salud responde
 * `2.4-extension`. La extensión NO corre en el Worker: vive en el
 * runner (github-actions/extension, resultado `github-actions/
 * extension`); aquí solo se evita cerrar la tarea antes de que la
 * pruebe.
 *
 * Lee tareas pendientes de `tareas_navegador` (Supabase Canada), las ejecuta
 * en Chromium gestionado por Cloudflare Browser Run (@cloudflare/puppeteer),
 * y escribe el resultado en `resultados_navegador` + una fila de gossip.
 *
 * NOVEDAD v2 — modo multi-motor (tareas con origen `multimotor*`):
 * Una tarea de desafío NO se resuelve con un solo motor: se reintenta por
 * los motores en orden (cloudflare → github-actions) y cada intento registra
 * en `datos.desafio` si el desafío se superó solo (managed, sin puzzle) o
 * pidió humano. El motor que ya probó una tarea no la repite: se consulta
 * `resultados_navegador` antes de tomarla. Si ningún motor la supera, la
 * tarea pasa a `necesita_humano` con el veredicto de cada motor.
 *
 * REGLAS DURAS (del diseño, sin cambio):
 *  - NUNCA credenciales ni tokens en el código, en el repo, en gossip ni en
 *    los resultados. Las credenciales se leen de relay_config en tiempo de
 *    ejecución, con la clave secreta de Supabase guardada como secreto del
 *    Worker (SUPABASE_SECRET_KEY). Nunca en wrangler.toml ni en el repo.
 *  - Las sesiones guardadas son cookies, no contraseñas.
 *  - Endpoint autenticado: POST /tarea exige cabecera X-MIU-Secret con el
 *    secreto NAVEGADOR_SECRET (secreto del Worker).
 *  - Allowlist de dominios: solo se visitan dominios permitidos.
 *    (groq.com NO está en la lista; no se agrega en esta versión.)
 *  - CAPTCHA: en tareas normales, si aparece, la tarea pasa a
 *    `necesita_humano`. No se resuelve con servicios externos. Nunca.
 *    En tareas multi-motor SOLO SE OBSERVA el desafío (si pasa solo o pide
 *    humano); no se hace clic en el widget ni se resuelve nada.
 *  - Aditivo: el nodo SUMA, no poda ni reescribe estados. No marca tokens
 *    como muertos en ningún lado.
 */

import puppeteer from '@cloudflare/puppeteer';
import { elegirPerfil, limitesPermitido } from './selector';

export interface Env {
  BROWSER: Fetcher; // binding del navegador (wrangler.toml: browser = { binding = "BROWSER" })
  SUPABASE_URL: string; // var (no es secreto: es la URL pública del proyecto)
  SUPABASE_SECRET_KEY: string; // SECRETO del Worker — nunca en el repo
  NAVEGADOR_SECRET: string; // SECRETO del Worker — autentica el endpoint HTTP
  SUSTRATO: string; // var: sustrato que aporta la IP (p. ej. 'jaime.p.viccente')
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

// ---- Multi-motor (v2) ----

// Motores del ecosistema, en orden de intento para tareas multi-motor.
// El sub-motor se registra en datos.desafio.submotor (el campo `motor` de
// resultados_navegador solo admite cloudflare | github-actions | termux).
const MOTORES_MULTIMOTOR = ['cloudflare', 'github-actions'];
// Sub-motores de github-actions (v2.2: + headed con xvfb; v2.4: + extension).
// La tarea solo se considera probada por github-actions cuando los 5 dejaron
// veredicto. La extensión deja su veredicto como `github-actions/extension`
// (resultados_navegador.motor no admite 'extension': CHECK), así que la
// clave aquí es `github-actions/extension`, NO `extension/...`.
const GH_SUBMOTORES = ['chromium', 'firefox', 'chromium-headed', 'firefox-headed', 'extension'];
// Tope en UNIDADES DE FILA de intentos_desafio (no de tomas): una toma del
// runner escribe hasta 5 filas (un sub-motor por fila) y una del Worker
// escribe 1. El total de combinaciones es 3 sustratos cloudflare + 5
// sub-motores github-actions = 8. Con 6, una tarea con 2 tomas cloudflare
// + 4 filas github-actions (6 filas, 3 tomas) ya cerraba el grifo antes
// de probar el 5.º sub-motor (causa de la discrepancia intentos=3/filas=6
// en 4c2cea2d y 5a30fd79; la sincronización de abajo mantiene el contador
// en filas para que el tope se compare en la misma unidad).
const MAX_INTENTOS_MULTIMOTOR = 8;

function esMultimotor(tarea: Tarea): boolean {
  return (tarea.origen ?? '').startsWith('multimotor');
}

interface Desafio {
  presente: boolean;
  superado: boolean;
  motivo?: string;
  evidencia: Record<string, unknown>;
}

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

// Motores que ya intentaron esta tarea (por resultados previos). El id de
// motor es `motor` + submotor de datos.desafio (p. ej. github-actions/firefox).
async function motoresProbados(env: Env, tareaId: string): Promise<Set<string>> {
  const probados = new Set<string>();
  try {
    const r = await sb(env, `resultados_navegador?tarea_id=eq.${tareaId}&select=motor,datos`);
    if (!r.ok) return probados;
    const rows = (await r.json()) as { motor: string; datos: Record<string, unknown> }[];
    for (const row of rows) {
      const d = (row.datos?.desafio ?? {}) as Record<string, unknown>;
      const sub = typeof d.submotor === 'string' ? d.submotor : '';
      probados.add(sub ? `${row.motor}/${sub}` : row.motor);
    }
  } catch {
    // si no se puede leer, asumir ninguno (el intento se repetirá; no es fatal)
  }
  return probados;
}

// ---- Escalón de patrones (v2.3) ----
// El sustrato es la cuenta CF que aporta la IP. Llega por [vars] SUSTRATO.
function sustratoDe(env: Env): string {
  return env.SUSTRATO || 'jaimepvicente';
}

// Sistema de desafío de las tareas multi-motor: todas van a la demo propia.
const SISTEMA_DESAFIO_MULTIMOTOR = 'turnstile_managed';

interface FilaIntento {
  perfil_id: string;
  ts: string;
  resultado: string;
}

async function leerIntentosSistema(
  env: Env, sistema: string, motor: string, submotor: string, sustrato: string, limite = 100,
): Promise<FilaIntento[]> {
  try {
    const r = await sb(env, `intentos_desafio?sistema_desafio=eq.${encodeURIComponent(sistema)}&motor=eq.${motor}&submotor=eq.${submotor}&sustrato=eq.${encodeURIComponent(sustrato)}&order=ts.desc&limit=${limite}&select=perfil_id,ts,resultado`);
    if (!r.ok) return [];
    return (await r.json()) as FilaIntento[];
  } catch {
    return [];
  }
}

async function leerIntentosTareaHoy(env: Env, tareaId: string, sustrato: string): Promise<{ ts: string }[]> {
  const hoy = new Date();
  hoy.setUTCHours(0, 0, 0, 0);
  try {
    const r = await sb(env, `intentos_desafio?tarea_id=eq.${tareaId}&sustrato=eq.${encodeURIComponent(sustrato)}&ts=gte.${hoy.toISOString()}&order=ts.desc&select=ts`);
    if (!r.ok) return [];
    return (await r.json()) as { ts: string }[];
  } catch {
    return [];
  }
}

async function leerUltimoIntentoTarea(env: Env, tareaId: string): Promise<string | null> {
  try {
    const r = await sb(env, `intentos_desafio?tarea_id=eq.${tareaId}&order=ts.desc&limit=1&select=ts`);
    if (!r.ok) return null;
    const rows = (await r.json()) as { ts: string }[];
    return rows.length > 0 ? rows[0].ts : null;
  } catch {
    return null;
  }
}

async function leerSustratosCloudflare(env: Env): Promise<string[]> {
  try {
    const r = await sb(env, 'relay_config?clave=eq.navegador_sustratos_cloudflare&select=valor');
    if (!r.ok) return [sustratoDe(env)];
    const rows = (await r.json()) as { valor: string }[];
    if (rows.length === 0) return [sustratoDe(env)];
    const lista = JSON.parse(rows[0].valor) as string[];
    return Array.isArray(lista) && lista.length > 0 ? lista : [sustratoDe(env)];
  } catch {
    return [sustratoDe(env)];
  }
}

// ¿Puede este sustrato intentar el desafío ahora? Aplica selector + límites.
// El perfil en cloudflare es siempre `silencioso` (el Worker es el control
// sin comportamiento); la pausa y el agotamiento son por sustrato (§4.2 eje 4).
async function puedeIntentarDesafio(
  env: Env, sustrato: string,
): Promise<{ puede: boolean; razon: string; perfil_id: string | null; semilla: number | null }> {
  const historial = await leerIntentosSistema(env, SISTEMA_DESAFIO_MULTIMOTOR, 'cloudflare', 'chromium', sustrato);
  const eleccion = elegirPerfil({ perfilesDisponibles: ['silencioso'], intentos: historial, rng: Math.random });
  if (!eleccion.perfil_id) return { puede: false, razon: eleccion.razon, perfil_id: null, semilla: null };
  return { puede: true, razon: eleccion.razon, perfil_id: eleccion.perfil_id, semilla: eleccion.semilla };
}

// Elección del intento en curso (recalculada: la semilla registrada es esta).
async function elegirPerfilIntento(
  env: Env, sustrato: string,
): Promise<{ perfil_id: string | null; semilla: number | null; razon: string }> {
  const historial = await leerIntentosSistema(env, SISTEMA_DESAFIO_MULTIMOTOR, 'cloudflare', 'chromium', sustrato);
  return elegirPerfil({ perfilesDisponibles: ['silencioso'], intentos: historial, rng: Math.random });
}

async function sustratoYaIntento(env: Env, tareaId: string, sustrato: string): Promise<boolean> {
  try {
    const r = await sb(env, `intentos_desafio?tarea_id=eq.${tareaId}&sustrato=eq.${encodeURIComponent(sustrato)}&select=id&limit=1`);
    if (!r.ok) return false;
    const rows = (await r.json()) as unknown[];
    return rows.length > 0;
  } catch {
    return false;
  }
}

// ¿Están todos los sustratos cloudflare listos (intentados o vetados) y
// github completo? Solo entonces la tarea se cierra como necesita_humano.
// OJO: mientras el Worker principal (jaimepvicente) siga en v2.2 sin
// cableado, sus intentos no quedan en intentos_desafio y este cierre no se
// activa por su lado; el cierre lo hacen el Worker principal (lógica v2.2)
// o el runner. Al cablear el principal, este camino se activa entero.
async function todosSustratosListos(env: Env, tareaId: string, ghCompleto: boolean): Promise<boolean> {
  if (!ghCompleto) return false;
  const lista = await leerSustratosCloudflare(env);
  for (const s of lista) {
    if (await sustratoYaIntento(env, tareaId, s)) continue;
    const gate = await puedeIntentarDesafio(env, s);
    if (gate.puede) return false;
  }
  return true;
}

function extraerCodigoError(motivo: string | null): string | null {
  if (!motivo) return null;
  const m = motivo.match(/error:(\d+)/);
  return m ? m[1] : null;
}

async function registrarIntento(
  env: Env, tarea: Tarea, resultadoId: string,
  desafio: Record<string, unknown>, inicioMs: number,
): Promise<void> {
  try {
    const sustrato = sustratoDe(env);
    const evidencia = (desafio.evidencia ?? {}) as Record<string, unknown>;
    const telemetria = (evidencia.telemetria ?? null) as Record<string, unknown> | null;
    const fila = {
      tarea_id: tarea.id,
      resultado_id: resultadoId,
      sitio: tarea.sitio ?? 'miu-turnstile-demo.jaimepvicente.workers.dev',
      sistema_desafio: SISTEMA_DESAFIO_MULTIMOTOR,
      motor: 'cloudflare',
      submotor: 'chromium',
      sustrato,
      perfil_id: (desafio.perfil as string) ?? 'silencioso',
      semilla: (desafio.semilla as number) ?? null,
      senales: {
        bezier: false, jitter: false, overshoot: false,
        tecleo_lognormal: false, scroll_inercial: false,
        dwell_ms: 3000, headed: false, stealth: false,
        canal_chrome: false, cookies_presentes: false,
        eventos_raton_observados: (telemetria?.mousemove as number) ?? 0,
        eventos_teclado_observados: (telemetria?.keydown as number) ?? 0,
        eventos_rueda_observados: (telemetria?.wheel as number) ?? 0,
        ip_tipo: 'datacenter',
      },
      resultado: desafio.resultado as string,
      codigo_error: extraerCodigoError((desafio.motivo as string) ?? null),
      duracion_ms: inicioMs > 0 ? Date.now() - inicioMs : null,
      evidencia,
    };
    await sb(env, 'intentos_desafio', { method: 'POST', body: JSON.stringify(fila) });
  } catch {
    // El registro no debe tumbar el resultado principal.
  }
}

// Corrección del contador (frente 4, 2026-12-01): `tareas_navegador.
// intentos` se incrementaba UNA vez por toma (tomarTareaPendiente,
// POST /tarea), pero una toma del runner escribe UNA FILA POR SUB-MOTOR
// en intentos_desafio (hasta 5) y una del Worker escribe 1. El contador
// contaba tomas y la tabla contaba sub-intentos: 3 tomas = 6 filas en
// 4c2cea2d/5a30fd79. La sincronización pone el contador en filas, que es
// la unidad del tope MAX_INTENTOS_MULTIMOTOR. Solo multi-motor: las
// tareas normales no tienen filas en intentos_desafio y su contador
// sigue siendo de tomas. Nunca fatal: un fallo aquí no tumba el resultado.
async function contarIntentosTarea(env: Env, tareaId: string): Promise<number | null> {
  try {
    const r = await sb(env, `intentos_desafio?tarea_id=eq.${tareaId}&select=id&limit=100`);
    if (!r.ok) return null;
    const rows = (await r.json()) as unknown[];
    return rows.length;
  } catch {
    return null;
  }
}

async function sincronizarIntentos(env: Env, tarea: Tarea): Promise<void> {
  try {
    // Sin atajo por igualdad: `tarea.intentos` es el valor previo a la
    // toma (+1 ya aplicado en base), así que comparar contra él dejaría
    // sin corregir justo la toma que no escribió fila (429, fallo antes
    // de detectar). Se escribe siempre el conteo real de filas.
    const n = await contarIntentosTarea(env, tarea.id);
    if (n === null) return;
    await sb(env, `tareas_navegador?id=eq.${tarea.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ intentos: n }),
    });
  } catch {
    // La sincronización no debe tumbar el resultado principal.
  }
}

async function tomarTareaPendiente(env: Env): Promise<Tarea | null> {
  const r = await sb(
    env,
    'tareas_navegador?estado=eq.pendiente&order=creada_ts.asc&limit=5',
  );
  if (!r.ok) throw new Error(`leer tareas: HTTP ${r.status}`);
  const rows = (await r.json()) as Tarea[];
  for (const cand of rows) {
    if (esMultimotor(cand)) {
      // No repetir un motor que ya probó esta tarea; si ya no quedan
      // motores, la tarea se cierra como necesita_humano (con veredictos).
      // OJO: motoresProbados guarda las claves como `motor/submotor`
      // (p. ej. `cloudflare/chromium`); comprobar con prefijo, no con el
      // nombre pelado (v2.0 lo comprobaba mal y repetía cloudflare).
      const probados = await motoresProbados(env, cand.id);
      const ghCompleto = GH_SUBMOTORES.every((s) => probados.has(`github-actions/${s}`));
      // Escalón de patrones: la rotación es por sustrato. Este Worker
      // solo toma la tarea si ESTE sustrato no la intentó aún y el
      // selector no lo veta (pausa 7 días, agotado o límites de
      // sustrato). El cierre a necesita_humano exige github completo
      // + todos los sustratos cloudflare intentados o vetados.
      const sustratoToma = sustratoDe(env);
      if (await sustratoYaIntento(env, cand.id, sustratoToma)) continue;
      if (await todosSustratosListos(env, cand.id, ghCompleto)) {
        await actualizarTarea(env, cand, 'necesita_humano');
        continue;
      }
      const gateToma = await puedeIntentarDesafio(env, sustratoToma);
      if (!gateToma.puede) continue;
      const hoyToma = await leerIntentosTareaHoy(env, cand.id, sustratoToma);
      const ultimoToma = await leerUltimoIntentoTarea(env, cand.id);
      const limiteToma = limitesPermitido({ intentosHoy: hoyToma, ultimoIntentoTs: ultimoToma });
      if (!limiteToma.permitido) continue;
      if (cand.intentos >= MAX_INTENTOS_MULTIMOTOR) {
        await actualizarTarea(env, cand, 'necesita_humano');
        continue;
      }
    }
    await sb(env, `tareas_navegador?id=eq.${cand.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ estado: 'en_curso', intentos: cand.intentos + 1 }),
    });
    return cand;
  }
  return null;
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
      payload: { fid, resumen, tarea_id: tarea.id, url: tarea.url, sustrato: sustratoDe(env) },
      confianza: 0.95,
    }),
  });
}

// ---- Sesiones (cookies, no contraseñas) ----

async function cargarSesion(env: Env, sitio: string | null, sustrato?: string) {
  if (!sitio) return null;
  const s = sustrato ?? sustratoDe(env);
  const r = await sb(env, `sesiones_navegador?sitio=eq.${encodeURIComponent(sitio)}&sustrato=eq.${encodeURIComponent(s)}&select=storage_state`);
  if (!r.ok) return null;
  const rows = (await r.json()) as { storage_state: Record<string, unknown> }[];
  return rows.length > 0 ? rows[0].storage_state : null;
}

async function guardarSesion(env: Env, sitio: string | null, storageState: Record<string, unknown>, sustrato?: string) {
  if (!sitio) return;
  const s = sustrato ?? sustratoDe(env);
  await sb(env, 'sesiones_navegador?on_conflict=sitio,sustrato', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify({
      sitio,
      sustrato: s,
      storage_state: storageState,
      actualizada_ts: new Date().toISOString(),
    }),
  });
}

// ---- Detección de desafíos (solo observación, nunca clic ni resolución) ----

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

// Observa un desafío Turnstile en la página durante `esperaMs` y devuelve
// si pasó solo (managed, sin puzzle) o pidió humano. NUNCA hace clic en el
// widget ni escribe en él. La evidencia es solo texto y longitudes: el token
// del desafío no se guarda (solo si está presente y su longitud).
// El veredicto se toma sobre el widget `managed` (el que importa para un
// login real); el `non-interactive` queda como evidencia secundaria.
async function detectarDesafio(page: any, esperaMs = 25000): Promise<Desafio> {
  const inicio = Date.now();
  const evidencia: Record<string, unknown> = {};
  let ultimo: Record<string, string | null> = { managed: 'pendiente', noninteractive: 'pendiente' };
  let iframes = 0;
  while (Date.now() - inicio < esperaMs) {
    try {
      const estado = await page.evaluate(() => {
        const txt = (id: string) => document.getElementById(id)?.textContent?.trim() ?? null;
        const tokenLen = () => {
          const inp = document.querySelector('input[name="cf-turnstile-response"]') as HTMLInputElement | null;
          return inp ? inp.value.length : null;
        };
        return {
          managed: txt('estado-managed'),
          noninteractive: txt('estado-noninteractive'),
          tokenLen: tokenLen(),
          iframes: document.querySelectorAll('iframe[src*="turnstile"], iframe[src*="challenges.cloudflare.com"]').length,
          titulo: document.title,
          telemetria: (window as any).__miuTelemetriaResumen ? (window as any).__miuTelemetriaResumen() : null,
        };
      });
      ultimo = { managed: estado.managed, noninteractive: estado.noninteractive };
      iframes = estado.iframes;
      evidencia.titulo = estado.titulo;
      evidencia.estados = { ...ultimo };
      evidencia.iframes_turnstile = iframes;
      evidencia.token_len_managed = estado.tokenLen;
      evidencia.telemetria = (estado as any).telemetria ?? null;
      const terminal = (s: string | null) =>
        s === 'exito' ||
        (typeof s === 'string' && (s.startsWith('error') || s.startsWith('expirado') || s.startsWith('timeout')));
      if (terminal(ultimo.managed)) {
        const ok = ultimo.managed === 'exito';
        return {
          presente: true,
          superado: ok,
          motivo: ok ? undefined : `managed=${ultimo.managed}`,
          evidencia,
        };
      }
    } catch {
      // reintentar en el siguiente ciclo
    }
    await new Promise((res) => setTimeout(res, 2000));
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

async function ejecutarPasos(
  page: any,
  tarea: Tarea,
  datos: Record<string, unknown>,
  multimotor: boolean,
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
    // En tareas normales, un CAPTCHA corta la tarea. En multi-motor la
    // detección final (detectarDesafio) es la que decide; no se corta aquí.
    if (!multimotor && (await hayCaptcha(page))) {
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
  const multimotor = esMultimotor(tarea);
  let inicioIntentoMs = 0; // escalón de patrones: duración del intento

  if (!dominioPermitido(tarea.url)) {
    error = `dominio no permitido: ${tarea.url}`;
    estadoFinal = 'fallo';
  } else {
    let browser: any = null;
    try {
      browser = await puppeteer.launch(env.BROWSER);
      const page = await browser.newPage();

      // Cargar sesión guardada del sitio (cookies), si existe
      const sesion = await cargarSesion(env, tarea.sitio, sustratoDe(env));
      if (sesion && (sesion as any).cookies) {
        try {
          await page.setCookie(...(sesion as any).cookies);
        } catch {
          // cookies inválidas; seguir sin ellas
        }
      }

      await page.goto(tarea.url, { waitUntil: 'domcontentloaded', timeout: 30000 });

      if (multimotor) {
        // Modo multi-motor: observar el desafío y registrar el veredicto.
        // Escalón de patrones: el perfil lo elige el selector (en
        // cloudflare solo `silencioso`, el control) y el intento queda
        // en intentos_desafio con su semilla, señales y telemetría.
        inicioIntentoMs = Date.now();
        const sustratoIntento = sustratoDe(env);
        const eleccionIntento = await elegirPerfilIntento(env, sustratoIntento);
        if (tarea.pasos && tarea.pasos.length > 0) {
          await ejecutarPasos(page, tarea, datos, true);
        }
        const desafio = await detectarDesafio(page);
        datos.desafio = {
          motor: 'cloudflare',
          submotor: 'chromium',
          resultado: desafio.superado ? 'superado' : 'humano',
          motivo: desafio.motivo ?? null,
          evidencia: desafio.evidencia,
        };
        (datos.desafio as Record<string, unknown>).perfil = eleccionIntento.perfil_id;
        (datos.desafio as Record<string, unknown>).semilla = eleccionIntento.semilla;
        if (!desafio.presente) {
          // No había desafío: lectura normal.
          const titulo = await page.title();
          datos.titulo = titulo;
          resumen = `lectura sin desafio: ${titulo}`;
        } else if (desafio.superado) {
          resumen = 'desafio superado (managed, sin puzzle) en cloudflare';
        } else {
          // ¿Quedan motores por probar?
          const probados = await motoresProbados(env, tarea.id);
          const quedaGithub = GH_SUBMOTORES.some((s) => !probados.has(`github-actions/${s}`));
          if (quedaGithub) {
            estadoFinal = 'pendiente';
            error = `desafio no superado en cloudflare (${desafio.motivo}); reintentando con github-actions`;
            resumen = 'desafio no superado en cloudflare; pasa a github-actions';
          } else {
            estadoFinal = 'necesita_humano';
            error = `desafio no superado por ningun motor (${desafio.motivo}); requiere humano`;
            resumen = 'desafio no superado por ningun motor';
          }
        }
      } else {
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
          await ejecutarPasos(page, tarea, datos, false);
          resumen = `tarea ${tarea.tipo} ejecutada: ${Object.keys(datos).length} campos extraídos`;
        }
      }

      // Guardar sesión actualizada (cookies) para el sitio
      if (tarea.sitio) {
        try {
          const cookies = await page.cookies();
          await guardarSesion(env, tarea.sitio, { cookies }, sustratoDe(env));
        } catch {
          // no es fatal
        }
      }
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (/429|rate limit/i.test(msg)) {
        // Robustez (hallazgo xvfb B3): un rate limit del motor
        // (Browser Rendering 429) no es un fallo de la tarea; queda
        // pendiente para el próximo ciclo, donde otro motor/sustrato
        // puede tomarla.
        estadoFinal = 'pendiente';
        error = `rate_limit_motor: ${msg.slice(0, 200)}`;
        resumen = 'pendiente: rate limit de Browser Rendering; reintento en el próximo ciclo';
      } else if (msg.includes('CAPTCHA_DETECTADO')) {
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
  if (multimotor && datos.desafio) {
    await registrarIntento(env, tarea, resultadoId, datos.desafio as Record<string, unknown>, inicioIntentoMs);
  }
  if (multimotor) await sincronizarIntentos(env, tarea);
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
      return new Response(
        JSON.stringify({ ok: true, nodo: 'miu-navegador', motor: 'cloudflare', version: '2.4.1-contador', sustrato: sustratoDe(env), motores: MOTORES_MULTIMOTOR }),
        { headers: { 'Content-Type': 'application/json' } },
      );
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
