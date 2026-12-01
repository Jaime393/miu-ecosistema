/**
 * miu-navegador — extension/sesiones.js (motor-extensión, paso 5)
 * Fecha: 2026-12-01. Módulo ES, solo `chrome.cookies` + JS puro.
 *
 * SIN llamadas a Supabase. Este módulo solo habla con el tarro de
 * galletas del navegador. El dueño de la lectura/escritura en Supabase
 * (`sesiones_navegador`, PK (sitio, sustrato), upsert con
 * on_conflict=sitio,sustrato) es el LLAMADOR, nunca este módulo.
 *
 * CONTRATO CON EL LLAMADOR
 * -------------------------
 * Vía A — el runner manda (Actions / pruebas):
 *   El runner presenta la sesión con `context.addCookies()` (Playwright)
 *   antes de navegar; la extensión SOLO refresca el tarro: el llamador
 *   lee el tarro con `leerTarro(sitio)` y hace el upsert con
 *   `guardarSesion` (runner/run.mjs), como hoy. La extensión NO escribe
 *   en `sesiones_navegador` en vía A.
 * Vía B — la extensión manda (service worker):
 *   El service worker presenta la sesión con `presentar(storageState)`
 *   (lee `sesiones_navegador` él mismo) y al cerrar refresca el tarro
 *   con `leerTarro(sitio)` y escribe el upsert directamente.
 * En ambas vías el formato que viaja es el `storage_state` de
 * Playwright: `{ cookies: [{ name, value, domain, path, expires,
 * httpOnly, secure, sameSite }] }` — el mismo que ya esperan el Worker
 * (worker/src/index.ts: cargarSesion/guardarSesion) y el runner
 * (runner/run.mjs). Una sesión muerta se registra muerta sin romper
 * nada: `presentar` devuelve las fallidas en vez de lanzar, y
 * `sesionViva` devuelve false.
 *
 * CONVERSIÓN DE FORMATOS
 * ----------------------
 * Playwright `storage_state`:
 *   { name, value, domain, path, expires, httpOnly, secure, sameSite }
 *   - expires: segundos desde epoch; -1 = cookie de sesión.
 *   - sameSite: 'Strict' | 'Lax' | 'None'.
 *   - domain: puede llevar punto inicial ('.example.com').
 * chrome.cookies:
 *   { name, value, domain, path, secure, httpOnly, expirationDate, sameSite }
 *   - expirationDate: segundos desde epoch (float); AUSENTE en cookies
 *     de sesión.
 *   - sameSite: 'no_restriction' | 'lax' | 'strict' | 'unspecified'.
 * Mapeos:
 *   - sameSite: 'no_restriction' <-> 'None', 'lax' <-> 'Lax',
 *     'strict' <-> 'Strict'. 'unspecified' (solo al LEER el tarro)
 *     se mapea a 'Lax', el valor por defecto de los navegadores.
 *   - expires -1 (o cualquier valor < 0) <-> sin `expirationDate`.
 *   - Dominio con punto inicial: se conserva tal cual en la conversión
 *     (ambos formatos lo admiten); para construir la URL de
 *     `chrome.cookies.set` se quita el punto inicial, porque la URL
 *     lleva el host pelado (`https://example.com` + path).
 *
 * REGLAS DURAS: nunca credenciales ni tokens en este módulo; las
 * sesiones guardadas son cookies, no contraseñas. Solo se opera sobre
 * sitios de la allowlist del motor (el llamador la aplica antes de
 * llamar a `presentar`); nunca groq.com salvo orden expresa.
 */

// 'no_restriction' <-> 'None', 'lax' <-> 'Lax', 'strict' <-> 'Strict'.
// 'unspecified' solo existe al leer el tarro: se mapea a 'Lax' (defecto).
const MISMO_SITIO_CHROME_A_PW = {
  no_restriction: 'None',
  lax: 'Lax',
  strict: 'Strict',
  unspecified: 'Lax',
};
const MISMO_SITIO_PW_A_CHROME = {
  None: 'no_restriction',
  Lax: 'lax',
  Strict: 'strict',
};

function sinPuntoInicial(dominio) {
  return typeof dominio === 'string' ? dominio.replace(/^\./, '') : dominio;
}

/**
 * Playwright storage_state -> chrome.cookies.
 * `expires` -1 (sesión) => sin `expirationDate`. El dominio se conserva
 * tal cual (con punto inicial si lo trae).
 */
export function playrightACookie(c) {
  const cookie = {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path ?? '/',
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
    sameSite: MISMO_SITIO_PW_A_CHROME[c.sameSite] ?? 'lax',
  };
  // Solo las cookies persistentes llevan expirationDate; expires -1 (o
  // < 0) es cookie de sesión y se omite.
  if (typeof c.expires === 'number' && c.expires >= 0) {
    cookie.expirationDate = c.expires;
  }
  return cookie;
}

/**
 * chrome.cookies -> Playwright storage_state.
 * Sin `expirationDate` => `expires: -1` (cookie de sesión).
 */
export function cookieAPlaywright(c) {
  return {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path ?? '/',
    expires:
      typeof c.expirationDate === 'number'
        ? Math.floor(c.expirationDate)
        : -1,
    httpOnly: Boolean(c.httpOnly),
    secure: Boolean(c.secure),
    sameSite: MISMO_SITIO_CHROME_A_PW[c.sameSite] ?? 'Lax',
  };
}

/**
 * Presenta una sesión sembrada (`storageState` en formato Playwright)
 * en el tarro del navegador, cookie a cookie con `chrome.cookies.set`.
 * La URL se construye como `https://<dominio sin punto>` + path.
 * No lanza por una cookie mala: devuelve `{ presentadas, fallidas }`
 * con el nombre y el error de cada cookie que no entró, para que el
 * llamador lo registre sin romper la tarea.
 */
export async function presentar(storageState) {
  const cookies = storageState?.cookies ?? [];
  const presentadas = [];
  const fallidas = [];
  for (const c of cookies) {
    const host = sinPuntoInicial(c.domain);
    const url = `https://${host}${c.path ?? '/'}`;
    const chromeCookie = playrightACookie(c);
    try {
      // chrome.cookies.set exige `url`; el dominio se pasa sin punto
      // inicial (con punto, Chrome lo normaliza igual, pero pelado es
      // el valor que la API documenta). sameSite 'None' exige
      // secure=true: si la semilla trae None sin secure, se fuerza
      // secure para que la cookie entre en vez de perderse.
      await chrome.cookies.set({
        url,
        name: chromeCookie.name,
        value: chromeCookie.value,
        domain: sinPuntoInicial(chromeCookie.domain),
        path: chromeCookie.path,
        secure:
          chromeCookie.secure ||
          chromeCookie.sameSite === 'no_restriction',
        httpOnly: chromeCookie.httpOnly,
        ...(chromeCookie.expirationDate !== undefined
          ? { expirationDate: chromeCookie.expirationDate }
          : {}),
        sameSite: chromeCookie.sameSite,
      });
      presentadas.push(c.name);
    } catch (e) {
      fallidas.push({ name: c.name, error: String(e?.message ?? e) });
    }
  }
  return { presentadas, fallidas };
}

/**
 * Lee el tarro del sitio y lo devuelve en formato Playwright
 * `storage_state` (`{ cookies: [...] }`), listo para `guardarSesion`.
 * `chrome.cookies.getAll({ domain })` casa el dominio y sus
 * subdominios, igual que lo haría el tarro de Playwright.
 */
export async function leerTarro(sitio) {
  const lista = await chrome.cookies.getAll({ domain: sitio });
  return { cookies: (lista ?? []).map(cookieAPlaywright) };
}

// Nombres de cookie que delatan autenticación (heurística, no prueba).
const RE_AUTENTICACION = /sid|session|token|auth/i;

/**
 * Heurística de sesión viva: hay al menos una cookie de autenticación
 * (nombre que case /sid|session|token|auth/i) presente y no expirada
 * (sin `expirationDate`, o con fecha futura). No prueba que el servidor
 * la acepte: eso solo lo dice una navegación real.
 */
export async function sesionViva(sitio) {
  const lista = await chrome.cookies.getAll({ domain: sitio });
  const ahora = Date.now() / 1000;
  return (lista ?? []).some(
    (c) =>
      RE_AUTENTICACION.test(c.name ?? '') &&
      (typeof c.expirationDate !== 'number' || c.expirationDate > ahora),
  );
}
