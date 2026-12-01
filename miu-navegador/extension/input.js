/**
 * miu-extension — input.js (motor de entrada, paso 3)
 *
 * Traduce la capa de comportamiento (runner/comportamiento.mjs, v2.3) a
 * comandos CDP vía chrome.debugger, desde dentro del service worker.
 * Módulo ES, sin imports de Playwright ni de Node; solo APIs de
 * extensión + JS puro. `chrome` se resuelve en tiempo de llamada
 * (globalThis.chrome), así el módulo también se puede importar en Node
 * para las pruebas unitarias (con un stub de chrome).
 *
 * Portado SIN CAMBIAR la matemática ni los parámetros de
 * comportamiento.mjs: crearRng (mulberry32 + Box-Muller + lognormal +
 * rango + entero), curvaBezier (puntos de control de un solo lado),
 * pasosFitts, PERFILES v1 idénticos, muestrearPerfil, moverRaton,
 * clicHumano, teclearHumano, scrollInercial, comportarse.
 * Cambios frente a la referencia (solo de transporte, no de matemática):
 *  - `page` (Playwright) -> `canal`: { mover, pulsar, soltar, tecla,
 *    rueda, caja, viewport, evaluar, leer }. El canal CDP despacha
 *    Input.dispatchMouseEvent / Input.dispatchKeyEvent /
 *    Input.dispatchMouseEvent mouseWheel; cada evento es isTrusted:true
 *    porque lo emite CDP, no el código.
 *  - `nuevaSemilla` usa Web Crypto (crypto.getRandomValues) en vez de
 *    node:crypto; con fallback a Math.random.
 *  - `leerTelemetriaDemo(page)` -> `leerTelemetria(tabId)`: anexa,
 *    lee window.__miuTelemetriaResumen() por Runtime.evaluate y
 *    desanexa (la misma telemetría que observa la demo).
 *
 * Huella (§5 del diseño): anexar/des-anexar POR LOTE, nunca mantener
 * el depurador anexado en reposo; nunca habilitar dominios CDP que no
 * se usen (solo Input, Emulation y Runtime.evaluate para la caja y el
 * viewport); las pestañas anexadas se guardan en chrome.storage.session
 * para que una generación posterior del worker pueda cerrarlas.
 * Si DevTools está abierto en la pestaña (el depurador no se puede
 * anexar), se cae a eventos sintéticos vía chrome.scripting y el
 * resultado reporta modo:'sintetico' — nunca se oculta el modo.
 */

// ---- Perfiles versionados (idénticos a comportamiento.mjs v1) ----
export const VERSION_PERFILES = 1;

export const PERFILES = {
  silencioso: {
    descripcion: 'Control. Sin ratón, sin tecleo simulado, solo cargar y esperar.',
    raton: null,
    tecleo: null,
    scroll: null,
    dwell_ms: [3000, 3000],
    idle_move_prob: 0,
  },
  tortuga: {
    descripcion: 'Lento y cuidadoso. Dwell largos, ratón lento, muchas pausas.',
    raton: { pasos_factor: 1.5, jitter_sigma: 2, overshoot_px: 12, hover_ms: [600, 1200] },
    tecleo: { media_ms: 140, sigma_log: 0.45, pausa_puntuacion_ms: 220, pausa_pensamiento_ms: [500, 1200], correccion_prob: 0.05 },
    scroll: { tramo_px: [120, 300], pausa_ms: [600, 1500] },
    dwell_ms: [4000, 7000],
    idle_move_prob: 0.03,
  },
  normal: {
    descripcion: 'Mediana humana. El perfil por defecto.',
    raton: { pasos_factor: 1.0, jitter_sigma: 1.5, overshoot_px: 8, hover_ms: [300, 1000] },
    tecleo: { media_ms: 90, sigma_log: 0.45, pausa_puntuacion_ms: 150, pausa_pensamiento_ms: [300, 800], correccion_prob: 0.03 },
    scroll: { tramo_px: [200, 500], pausa_ms: [400, 1200] },
    dwell_ms: [2000, 5000],
    idle_move_prob: 0.02,
  },
  rapido: {
    descripcion: 'Rápido pero variable. Prueba si la velocidad en sí es la señal.',
    raton: { pasos_factor: 0.7, jitter_sigma: 1, overshoot_px: 5, hover_ms: [150, 500] },
    tecleo: { media_ms: 60, sigma_log: 0.4, pausa_puntuacion_ms: 90, pausa_pensamiento_ms: [200, 500], correccion_prob: 0.02 },
    scroll: { tramo_px: [300, 700], pausa_ms: [200, 700] },
    dwell_ms: [1500, 3000],
    idle_move_prob: 0.01,
  },
};

// ---- RNG con semilla (mulberry32) + gaussianas (Box-Muller) ----

export function crearRng(semilla) {
  let a = (semilla >>> 0) || 0x9e3779b9;
  let spare = null;
  const next = () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const gauss = () => {
    if (spare !== null) { const v = spare; spare = null; return v; }
    let u = 0, v = 0;
    while (u === 0) u = next();
    v = next();
    const r = Math.sqrt(-2 * Math.log(u));
    const th = 2 * Math.PI * v;
    spare = r * Math.sin(th);
    return r * Math.cos(th);
  };
  // Lognormal con mediana `mediana` y sigma `sigma` (mediana = exp(mu)).
  const lognormal = (mediana, sigma) => mediana * Math.exp(sigma * gauss());
  const rango = ([min, max]) => min + next() * (max - min);
  const entero = (min, max) => Math.floor(min + next() * (max - min + 1));
  return { next, gauss, lognormal, rango, entero };
}

export function nuevaSemilla() {
  try {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    return buf[0] % 2 ** 31;
  } catch {
    return Math.floor(Math.random() * 2 ** 31);
  }
}

// ---- Utilidades ----

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Math.round(ms))));

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

// Bézier cúbica: B(t) con P0..P3. P1 y P2 se colocan del mismo lado de la
// recta P0→P3 (las curvas que cruzan de lado a lado no las hace nadie).
export function curvaBezier(p0, p3, rng, curvatura = 0.25) {
  const dx = p3.x - p0.x;
  const dy = p3.y - p0.y;
  const dist = Math.hypot(dx, dy) || 1;
  // Perpendicular unitaria; el lado se sortea una vez por curva.
  const lado = rng.next() < 0.5 ? -1 : 1;
  const px = (-dy / dist) * lado;
  const py = (dx / dist) * lado;
  const c1 = rng.rango([0.15, 0.45]) * dist * curvatura * 2;
  const c2 = rng.rango([0.15, 0.45]) * dist * curvatura * 2;
  const t1 = rng.rango([0.25, 0.4]);
  const t2 = rng.rango([0.6, 0.75]);
  const p1 = { x: p0.x + dx * t1 + px * c1, y: p0.y + dy * t1 + py * c1 };
  const p2 = { x: p0.x + dx * t2 + px * c2, y: p0.y + dy * t2 + py * c2 };
  return (t) => {
    const u = 1 - t;
    return {
      x: u ** 3 * p0.x + 3 * u ** 2 * t * p1.x + 3 * u * t ** 2 * p2.x + t ** 3 * p3.x,
      y: u ** 3 * p0.y + 3 * u ** 2 * t * p1.y + 3 * u * t ** 2 * p2.y + t ** 3 * p3.y,
    };
  };
}

// Nº de pasos por la ley de Fitts: pasos ∝ log2(D/W + 1).
export function pasosFitts(distancia, anchoObjetivo, factor = 1) {
  const base = Math.log2(distancia / Math.max(8, anchoObjetivo) + 1);
  return clamp(Math.round(base * 9 * factor), 6, 60);
}

// ---- Estado del cursor (el módulo recuerda dónde está el ratón) ----

export function crearCursor(viewport) {
  return {
    x: viewport.width / 2,
    y: viewport.height / 2,
    eventos: { mousemove: 0, keydown: 0, wheel: 0, click: 0 },
  };
}

// Mueve el ratón de la posición actual a (x, y) por una Bézier con
// temporización ease-in-out (lento al arrancar y al llegar). Con overshoot
// y corrección si la distancia supera 500 px.
export async function moverRaton(canal, cursor, x, y, perfilRaton, rng) {
  const p0 = { x: cursor.x, y: cursor.y };
  const p3 = { x, y };
  const dist = Math.hypot(x - p0.x, y - p0.y);
  if (dist < 2) return;
  const ancho = Math.max(20, dist / 4);
  const n = pasosFitts(dist, ancho, perfilRaton.pasos_factor);
  const curva = curvaBezier(p0, p3, rng);
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const p = curva(t);
    // Micro-jitter gaussiano: temblor de mano, σ del perfil.
    const jx = rng.gauss() * perfilRaton.jitter_sigma;
    const jy = rng.gauss() * perfilRaton.jitter_sigma;
    await canal.mover(p.x + jx, p.y + jy);
    cursor.eventos.mousemove += 1;
    cursor.x = p.x; cursor.y = p.y;
    // Ease-in-out: más lento en los extremos (sin(0)=0, sin(π/2)=1).
    const factor = 1.7 - 1.1 * Math.sin(Math.PI * t);
    await sleep(rng.rango([5, 13]) * factor);
  }
  // Overshoot + corrección: pasar el objetivo unos px y volver.
  if (dist > 500 && perfilRaton.overshoot_px > 0) {
    const ux = x + ((x - p0.x) / dist) * perfilRaton.overshoot_px;
    const uy = y + ((y - p0.y) / dist) * perfilRaton.overshoot_px;
    await canal.mover(ux, uy);
    cursor.eventos.mousemove += 1;
    await sleep(rng.rango([30, 80]));
    await canal.mover(x, y);
    cursor.eventos.mousemove += 1;
    cursor.x = x; cursor.y = y;
  }
}

// Clic humano: punto aleatorio dentro del elemento (padding 30% desde los
// bordes, nunca el centro exacto), movimiento Bézier, hover, down/up.
// Integración (2026-12-01): scroll-into-view ANTES de leer la caja — un
// elemento fuera del viewport tras un scroll no enfoca (el tecleo iba al
// body). La caja se lee después del scroll, así las coordenadas ya son
// de viewport visible.
export async function clicHumano(canal, cursor, selector, perfilRaton, rng) {
  if (typeof canal.asegurarVisible === 'function') await canal.asegurarVisible(selector);
  const caja = await canal.caja(selector);
  if (!caja) throw new Error(`sin caja para ${selector}`);
  const padX = caja.width * 0.3;
  const padY = caja.height * 0.3;
  const x = rng.rango([caja.x + padX, caja.x + caja.width - padX]);
  const y = rng.rango([caja.y + padY, caja.y + caja.height - padY]);
  await moverRaton(canal, cursor, x, y, perfilRaton, rng);
  await sleep(rng.rango(perfilRaton.hover_ms));
  await canal.pulsar(cursor.x, cursor.y);
  await sleep(rng.rango([40, 120]));
  await canal.soltar(cursor.x, cursor.y);
  cursor.eventos.click += 1;
}

// Tecleo humano: delays lognormales por carácter, pausa tras puntuación y
// espacios, pausa de pensamiento cada ~8–15 caracteres, correcciones
// (2–5%: borrar 1–3 caracteres y reteclear). Siempre tecla por tecla
// (keydown → keyup por CDP). Nunca fill() ni portapapeles, nunca
// Input.insertText salvo que el campo lo exija (eso lo decide el
// llamador, no esta función).
export async function teclearHumano(canal, cursor, selector, texto, perfilTecleo, rng) {
  await clicHumano(canal, cursor, selector, { pasos_factor: 1, jitter_sigma: 1.5, overshoot_px: 0, hover_ms: [200, 600] }, rng);
  let desdePensamiento = 0;
  const proximoPensamiento = rng.entero(8, 15);
  for (let i = 0; i < texto.length; i++) {
    const ch = texto[i];
    await canal.tecla(ch === ' ' ? 'Space' : ch);
    cursor.eventos.keydown += 1;
    let demora = rng.lognormal(perfilTecleo.media_ms, perfilTecleo.sigma_log);
    if (/[.,;:!?]/.test(ch)) demora += perfilTecleo.pausa_puntuacion_ms;
    if (ch === ' ') demora += rng.rango([20, 60]);
    await sleep(demora);
    desdePensamiento += 1;
    // Corrección: borrar 1–3 caracteres y reteclearlos.
    if (rng.next() < perfilTecleo.correccion_prob && i > 2) {
      const n = rng.entero(1, Math.min(3, i));
      for (let b = 0; b < n; b++) {
        await canal.tecla('Backspace');
        cursor.eventos.keydown += 1;
        await sleep(rng.lognormal(perfilTecleo.media_ms * 0.7, perfilTecleo.sigma_log));
      }
      for (let r = i - n + 1; r <= i; r++) {
        await canal.tecla(texto[r] === ' ' ? 'Space' : texto[r]);
        cursor.eventos.keydown += 1;
        await sleep(rng.lognormal(perfilTecleo.media_ms, perfilTecleo.sigma_log));
      }
    }
    if (desdePensamiento >= proximoPensamiento) {
      await sleep(rng.rango(perfilTecleo.pausa_pensamiento_ms));
      desdePensamiento = 0;
    }
  }
}

// Scroll inercial: rueda por tramos de tamaño variable con pausas entre
// tramos, algún cambio de dirección y pausas de lectura de 1–4 s entre grupos.
export async function scrollInercial(canal, cursor, perfilScroll, rng, viewport) {
  const grupos = rng.entero(1, 3);
  let direccion = 1;
  for (let g = 0; g < grupos; g++) {
    const tramos = rng.entero(2, 5);
    for (let t = 0; t < tramos; t++) {
      const dy = direccion * rng.rango(perfilScroll.tramo_px);
      await canal.rueda(0, dy, cursor.x, cursor.y);
      cursor.eventos.wheel += 1;
      await sleep(rng.rango(perfilScroll.pausa_ms));
    }
    if (rng.next() < 0.3) direccion *= -1; // cambio de dirección
    await sleep(rng.rango([1000, 4000])); // pausa de lectura
  }
  void viewport;
}

// Muestrea los parámetros concretos de un perfil con una semilla (para el
// registro: los valores sorteados son los que se guardan en `senales`).
export function muestrearPerfil(perfilId, semilla) {
  const base = PERFILES[perfilId];
  if (!base) throw new Error(`perfil desconocido: ${perfilId}`);
  const rng = crearRng(semilla);
  return {
    perfil_id: perfilId,
    version: VERSION_PERFILES,
    semilla,
    dwell_ms: base.dwell_ms ? Math.round(rng.rango(base.dwell_ms)) : 0,
    raton: base.raton ? { ...base.raton } : null,
    tecleo: base.tecleo ? { ...base.tecleo } : null,
    scroll: base.scroll ? { ...base.scroll } : null,
    idle_move_prob: base.idle_move_prob,
  };
}

// Sesión de comportamiento sobre una página ya cargada: dwell, movimientos
// de reposo, scroll. No interactúa con el desafío (no hace clic en widgets).
// Devuelve el resumen para el registro. `canal` es el transporte CDP
// (o sintético) ya anexado; no anexa ni desanexa aquí.
export async function comportarse(canal, perfilId, semilla, viewport = { width: 1366, height: 768 }) {
  const inicio = Date.now();
  const perfil = muestrearPerfil(perfilId, semilla);
  const rng = crearRng(semilla ^ 0x5f3759df);
  const cursor = crearCursor(viewport);
  if (perfilId === 'silencioso') {
    await sleep(perfil.dwell_ms);
    return { perfil_id: perfilId, version: VERSION_PERFILES, semilla, duracion_ms: Date.now() - inicio, eventos: cursor.eventos, dwell_ms: perfil.dwell_ms, cursor };
  }
  // Dwell tras cargar, antes de la primera interacción.
  await sleep(perfil.dwell_ms);
  // Movimientos aleatorios de reposo (el usuario ocioso mueve el ratón).
  const pReposo = clamp(perfil.idle_move_prob * 15, 0.15, 0.6);
  for (let i = 0; i < 3; i++) {
    if (rng.next() < pReposo) {
      await moverRaton(canal, cursor, rng.rango([100, viewport.width - 100]), rng.rango([100, viewport.height - 100]), perfil.raton, rng);
      await sleep(rng.rango([300, 1200]));
    }
  }
  // Scroll inercial por la página.
  if (perfil.scroll) await scrollInercial(canal, cursor, perfil.scroll, rng, viewport);
  return { perfil_id: perfilId, version: VERSION_PERFILES, semilla, duracion_ms: Date.now() - inicio, eventos: cursor.eventos, dwell_ms: perfil.dwell_ms, cursor };
}

// ---- Transporte CDP (chrome.debugger) ----

// Tecla -> { key, code, text } para Input.dispatchKeyEvent.
const CODIGOS_TECLA = {
  ' ': 'Space', '.': 'Period', ',': 'Comma', ';': 'Semicolon', ':': 'Semicolon',
  '!': 'Digit1', '?': 'Slash', '/': 'Slash', '-': 'Minus', '_': 'Minus',
  '=': 'Equal', '+': 'Equal', "'": 'Quote', '"': 'Quote', '(': 'Digit9',
  ')': 'Digit0', '[': 'BracketLeft', ']': 'BracketRight', '@': 'Digit2',
  '#': 'Digit3', '$': 'Digit4', '%': 'Digit5', '^': 'Digit6', '&': 'Digit7',
  '*': 'Digit8', '<': 'Comma', '>': 'Period', '\\': 'Backslash',
  '|': 'Backslash', '`': 'Backquote', '~': 'Backquote',
};

// windowsVirtualKeyCode por carácter de puntuación (los de letras y
// dígitos se derivan del propio carácter en describirTecla).
const CODIGOS_TECLA_CODIGO = {
  ' ': 32, '.': 190, ',': 188, ';': 186, ':': 186, '!': 49, '?': 191,
  '/': 191, '-': 189, '_': 189, '=': 187, '+': 187, "'": 222, '"': 222,
  '(': 57, ')': 48, '[': 219, ']': 221, '@': 50, '#': 51, '$': 52,
  '%': 53, '^': 54, '&': 55, '*': 56, '<': 188, '>': 190, '\\': 220,
  '|': 220, '`': 192, '~': 192,
};

export function describirTecla(ch) {
  if (ch === 'Backspace') return { key: 'Backspace', code: 'Backspace', keyCode: 8 };
  if (ch === 'Enter') return { key: 'Enter', code: 'Enter', text: '\r', keyCode: 13 };
  if (ch === 'Space') return { key: ' ', code: 'Space', text: ' ', keyCode: 32 };
  if (/^[a-zA-Z]$/.test(ch)) return { key: ch, code: 'Key' + ch.toUpperCase(), text: ch, keyCode: ch.toUpperCase().charCodeAt(0) };
  if (/^[0-9]$/.test(ch)) return { key: ch, code: 'Digit' + ch, text: ch, keyCode: ch.charCodeAt(0) };
  const code = CODIGOS_TECLA[ch];
  const keyCode = CODIGOS_TECLA_CODIGO[ch];
  if (code) return { key: ch, code, text: ch, keyCode };
  return { key: ch, code: '', text: ch };
}

function canalCDP(tabId) {
  const enviar = (metodo, params) => globalThis.chrome.debugger.sendCommand({ tabId }, metodo, params);
  const evaluar = async (expression) => {
    const res = await enviar('Runtime.evaluate', { expression, returnByValue: true });
    return res?.result?.value ?? null;
  };
  return {
    modo: 'debugger',
    mover: async (x, y) => {
      await enviar('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x), y: Math.round(y), button: 'none', clickCount: 0 });
    },
    pulsar: async (x, y) => {
      await enviar('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
    },
    soltar: async (x, y) => {
      await enviar('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
    },
    tecla: async (ch) => {
      const d = describirTecla(ch);
      // rawKeyDown para teclas sin texto (Backspace y familia): es lo
      // que hace que el navegador ejecute su acción por defecto
      // (borrar); un keyDown sin text ni windowsVirtualKeyCode no borra.
      const down = { type: d.text === undefined ? 'rawKeyDown' : 'keyDown', key: d.key, code: d.code };
      if (d.keyCode !== undefined) down.windowsVirtualKeyCode = d.keyCode;
      if (d.text !== undefined) { down.text = d.text; down.unmodifiedText = d.text; }
      await enviar('Input.dispatchKeyEvent', down);
      const up = { type: 'keyUp', key: d.key, code: d.code };
      if (d.keyCode !== undefined) up.windowsVirtualKeyCode = d.keyCode;
      await enviar('Input.dispatchKeyEvent', up);
    },
    rueda: async (dx, dy, x = 0, y = 0) => {
      await enviar('Input.dispatchMouseEvent', { type: 'mouseWheel', x: Math.round(x), y: Math.round(y), button: 'none', clickCount: 0, deltaX: Math.round(dx), deltaY: Math.round(dy) });
    },
    caja: async (selector) => evaluar(
      `(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return null;const r=el.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};})()`,
    ),
    // Lleva el elemento al viewport (centrado) antes de actuar sobre él.
    asegurarVisible: async (selector) => evaluar(
      `(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return false;el.scrollIntoView({block:'center',inline:'center'});return true;})()`,
    ),
    viewport: async () => evaluar('({width: window.innerWidth, height: window.innerHeight})'),
    evaluar,
    // Lectura tipada de texto visible (sin actuar). El canal sintético
    // la implementa sin evaluar nada (paso 6).
    leer: async (selector) => (selector
      ? evaluar(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});return el ? (el.innerText ?? el.textContent ?? '') : null;})()`)
      : evaluar(`(()=>document.body ? (document.body.innerText ?? document.body.textContent ?? '').slice(0,500) : null)()`)),
  };
}

// ---- Transporte sintético (fallback si DevTools está abierto) ----
//
// Función autocontenida y SIN ESTADO: corre en la página vía
// chrome.scripting (sin depurador). Cada llamada lleva sus coordenadas
// en los argumentos; el estado del cursor (x, y) lo guarda el canal en
// el service worker, NO en la página — antes vivía en
// window.__miuSintetico, un global visible desde la página que delataba
// la extensión (paso 6: eliminado). Sin `new Function` ni `eval`: el
// caso 'evaluar' genérico se eliminó; la lectura de texto es la acción
// tipada 'leer'. Sus eventos son isTrusted:false — por eso el lote
// que la usa reporta modo:'sintetico' y nunca se presenta como de
// confianza. Solo se usa cuando chrome.debugger.attach falla porque
// otro depurador ya está anexado a la pestaña.
export function paginaSintetica(a) {
  const elEn = (x, y) => document.elementFromPoint(x, y) || document.body;
  if (a.tipo === 'mover') {
    elEn(a.x, a.y).dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: a.x, clientY: a.y }));
    return true;
  }
  if (a.tipo === 'pulsar') {
    elEn(a.x, a.y).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: a.x, clientY: a.y, button: 0 }));
    return true;
  }
  if (a.tipo === 'soltar') {
    const el = elEn(a.x, a.y);
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: a.x, clientY: a.y, button: 0 }));
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: a.x, clientY: a.y, button: 0 }));
    return true;
  }
  if (a.tipo === 'tecla') {
    const ae = document.activeElement || document.body;
    const init = { bubbles: true, cancelable: true, key: a.key, code: a.code || '' };
    ae.dispatchEvent(new KeyboardEvent('keydown', init));
    if (a.text) {
      ae.dispatchEvent(new KeyboardEvent('keypress', init));
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) {
        const proto = ae.tagName === 'INPUT' ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        if (a.key === 'Backspace') setter.call(ae, ae.value.slice(0, -1));
        else setter.call(ae, ae.value + a.text);
        ae.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } else if (a.key === 'Backspace') {
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) {
        const proto = ae.tagName === 'INPUT' ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(ae, ae.value.slice(0, -1));
        ae.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    ae.dispatchEvent(new KeyboardEvent('keyup', init));
    return true;
  }
  if (a.tipo === 'rueda') {
    elEn(a.x, a.y).dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: a.dx, deltaY: a.dy, clientX: a.x, clientY: a.y }));
    return true;
  }
  if (a.tipo === 'caja') {
    const el = document.querySelector(a.selector);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }
  if (a.tipo === 'asegurarVisible') {
    const el = document.querySelector(a.selector);
    if (!el) return false;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    return true;
  }
  if (a.tipo === 'viewport') return { width: window.innerWidth, height: window.innerHeight };
  if (a.tipo === 'leer') {
    // Lectura tipada de texto visible (sin actuar): el selector, o el
    // body si no hay selector. Sustituye al 'evaluar' genérico.
    const el = a.selector ? document.querySelector(a.selector) : document.body;
    if (!el) return null;
    return (el.innerText ?? el.textContent ?? '').slice(0, 500);
  }
  return null;
}

function canalSintetico(tabId) {
  // El estado del cursor vive aquí (service worker), no en la página:
  // cada acción sintética lleva sus coordenadas en los argumentos y
  // paginaSintetica es sin estado (paso 6: sin window.__miuSintetico).
  let sx = 0;
  let sy = 0;
  const enPagina = async (accion) => {
    const res = await globalThis.chrome.scripting.executeScript({ target: { tabId }, func: paginaSintetica, args: [accion] });
    return res?.[0]?.result ?? null;
  };
  return {
    modo: 'sintetico',
    mover: async (x, y) => { sx = x; sy = y; await enPagina({ tipo: 'mover', x, y }); },
    pulsar: async (x, y) => { await enPagina({ tipo: 'pulsar', x: x ?? sx, y: y ?? sy }); },
    soltar: async (x, y) => { await enPagina({ tipo: 'soltar', x: x ?? sx, y: y ?? sy }); },
    tecla: async (ch) => {
      const d = describirTecla(ch);
      await enPagina({ tipo: 'tecla', key: d.key, code: d.code, text: d.text });
    },
    rueda: async (dx, dy, x, y) => { await enPagina({ tipo: 'rueda', dx, dy, x: x ?? sx, y: y ?? sy }); },
    caja: async (selector) => enPagina({ tipo: 'caja', selector }),
    asegurarVisible: async (selector) => enPagina({ tipo: 'asegurarVisible', selector }),
    viewport: async () => enPagina({ tipo: 'viewport' }),
    leer: async (selector) => enPagina({ tipo: 'leer', selector: selector ?? null }),
  };
}

// ---- Anexar / desanexar (por lote, nunca en reposo) ----

const CLAVE_PESTANAS = 'miu_pestanas_depurador';
const pestanasEnMemoria = new Set();

async function registrarPestana(tabId) {
  pestanasEnMemoria.add(tabId);
  try {
    const guardado = await globalThis.chrome.storage.session.get(CLAVE_PESTANAS);
    const lista = Array.isArray(guardado?.[CLAVE_PESTANAS]) ? guardado[CLAVE_PESTANAS] : [];
    if (!lista.includes(tabId)) {
      await globalThis.chrome.storage.session.set({ [CLAVE_PESTANAS]: [...lista, tabId] });
    }
  } catch {
    // Sin storage.session, la memoria del worker es el único registro.
  }
}

async function quitarPestana(tabId) {
  pestanasEnMemoria.delete(tabId);
  try {
    const guardado = await globalThis.chrome.storage.session.get(CLAVE_PESTANAS);
    const lista = Array.isArray(guardado?.[CLAVE_PESTANAS]) ? guardado[CLAVE_PESTANAS] : [];
    await globalThis.chrome.storage.session.set({ [CLAVE_PESTANAS]: lista.filter((t) => t !== tabId) });
  } catch {
    // Sin storage.session, basta la memoria.
  }
}

// Error con el que anexar señala "otro depurador ya anexado" (DevTools
// abierto): ejecutarLote lo convierte en fallback sintético.
function esErrorOtroDepurador(e) {
  return /another debugger|already attached|devtools/i.test(String(e?.message || e));
}

export async function anexar(tabId) {
  const chromeApi = globalThis.chrome;
  if (!chromeApi?.debugger) throw new Error('chrome.debugger no disponible');
  if (pestanasEnMemoria.has(tabId)) return true; // ya anexada por nosotros
  await chromeApi.debugger.attach({ tabId }, '1.3');
  // Emulación de foco: las pestañas en segundo plano pierden la
  // entrada de teclado sin ella. Solo durante el lote.
  try {
    await chromeApi.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true });
  } catch {
    // Si la emulación no se puede activar, el lote sigue: el ratón y
    // la rueda no dependen de ella.
  }
  await registrarPestana(tabId);
  return true;
}

export async function desanexar(tabId) {
  const chromeApi = globalThis.chrome;
  if (chromeApi?.debugger) {
    try {
      await chromeApi.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: false });
    } catch { /* ya desanexado o pestaña cerrada */ }
    try {
      await chromeApi.debugger.detach({ tabId });
    } catch { /* ya desanexado o pestaña cerrada */ }
  }
  await quitarPestana(tabId);
  return true;
}

// Lee la telemetría que la demo propia observa
// (window.__miuTelemetriaResumen): contadores de eventos que la página
// sí vio. null si la página no la tiene. Anexa y desanexa por la lectura.
export async function leerTelemetria(tabId) {
  let anexado = false;
  try {
    await anexar(tabId);
    anexado = true;
    const canal = canalCDP(tabId);
    return await canal.evaluar('window.__miuTelemetriaResumen ? window.__miuTelemetriaResumen() : null');
  } catch {
    return null;
  } finally {
    if (anexado) await desanexar(tabId);
  }
}

// ---- Ejecución de un lote ----

// Vocabulario cerrado de acciones:
//   {accion:'clic',selector} {accion:'escribir',selector,texto}
//   {accion:'scroll'} {accion:'esperar',ms} {accion:'mover',x,y}
//   {accion:'leer',selector?} — lee texto visible sin actuar (integración
//   2026-12-01: alinea con el vocabulario del worker de fondo, donde
//   'leer' ya existía pero caía en fallo-paso al llegar al lote).
const ACCIONES_LOTE = new Set(['clic', 'escribir', 'scroll', 'esperar', 'mover', 'leer']);

export async function ejecutarLote(tabId, acciones, perfilId, semilla = nuevaSemilla()) {
  const inicio = Date.now();
  const perfil = muestrearPerfil(perfilId, semilla);
  const rng = crearRng((semilla ^ 0x5f3759df) >>> 0);
  const cursor = { x: 0, y: 0, eventos: { mousemove: 0, keydown: 0, wheel: 0, click: 0 } };
  const lista = Array.isArray(acciones) ? acciones : [];
  for (const a of lista) {
    if (!a || !ACCIONES_LOTE.has(a.accion)) throw new Error(`acción fuera del vocabulario: ${a?.accion}`);
  }
  let modo = 'debugger';
  let canal;
  let anexado = false;
  const lecturas = [];
  try {
    try {
      await anexar(tabId);
      anexado = true;
      canal = canalCDP(tabId);
    } catch (e) {
      if (esErrorOtroDepurador(e)) {
        // DevTools abierto en la pestaña: el depurador no se puede
        // anexar. Caída a eventos sintéticos, con el modo reportado.
        modo = 'sintetico';
        canal = canalSintetico(tabId);
      } else {
        throw e;
      }
    }
    let viewport = { width: 1366, height: 768 };
    try {
      const vp = await canal.viewport();
      if (vp && typeof vp.width === 'number' && typeof vp.height === 'number') viewport = vp;
    } catch { /* viewport por defecto */ }
    cursor.x = viewport.width / 2;
    cursor.y = viewport.height / 2;
    // Dwell tras cargar, antes de la primera interacción.
    await sleep(perfil.dwell_ms);
    for (const a of lista) {
      if (a.accion === 'clic') {
        if (!perfil.raton) throw new Error(`perfil ${perfilId} sin ratón: no puede 'clic'`);
        await clicHumano(canal, cursor, a.selector, perfil.raton, rng);
      } else if (a.accion === 'escribir') {
        if (!perfil.tecleo) throw new Error(`perfil ${perfilId} sin tecleo: no puede 'escribir'`);
        await teclearHumano(canal, cursor, a.selector, a.texto ?? '', perfil.tecleo, rng);
      } else if (a.accion === 'scroll') {
        if (!perfil.scroll) throw new Error(`perfil ${perfilId} sin scroll: no puede 'scroll'`);
        await scrollInercial(canal, cursor, perfil.scroll, rng, viewport);
      } else if (a.accion === 'esperar') {
        await sleep(a.ms ?? 0);
      } else if (a.accion === 'mover') {
        if (!perfil.raton) throw new Error(`perfil ${perfilId} sin ratón: no puede 'mover'`);
        await moverRaton(canal, cursor, a.x, a.y, perfil.raton, rng);
      } else if (a.accion === 'leer') {
        // Lectura sin actuar: texto visible del selector, o del body si
        // no hay selector. No mueve el ratón ni teclea. Usa el método
        // tipado del canal; el fallback a evaluar solo existe para
        // canales viejos sin `leer` (el sintético ya no evalúa nada).
        const texto = typeof canal.leer === 'function'
          ? await canal.leer(a.selector ?? null)
          : (a.selector
            ? await canal.evaluar(`(()=>{const el=document.querySelector(${JSON.stringify(a.selector)});return el ? (el.innerText ?? el.textContent ?? '') : null;})()`)
            : await canal.evaluar(`(()=>document.body ? (document.body.innerText ?? document.body.textContent ?? '').slice(0,500) : null)()`));
        lecturas.push({ selector: a.selector ?? null, texto: typeof texto === 'string' ? texto.slice(0, 500) : texto });
      }
    }
  } finally {
    if (anexado) await desanexar(tabId);
  }
  return { eventos: cursor.eventos, modo, duracion_ms: Date.now() - inicio, dwell_ms: perfil.dwell_ms, lecturas };
}

// Adaptador para el esqueleto (background.js): ejecuta UN paso del
// vocabulario cerrado como lote de una acción. No cambia la API de
// ejecutarLote; es solo el puente que el worker ya importa.
// Devuelve { ok, estado, ...resultado del lote }.
export async function ejecutarAccion(tabId, paso, perfilId = 'normal', semilla = nuevaSemilla()) {
  if (!paso || !ACCIONES_LOTE.has(paso.accion)) {
    throw new Error(`ejecutarAccion: acción fuera del vocabulario: ${paso?.accion}`);
  }
  const r = await ejecutarLote(tabId, [paso], perfilId, semilla);
  return { ok: true, estado: 'completado', ...r };
}
