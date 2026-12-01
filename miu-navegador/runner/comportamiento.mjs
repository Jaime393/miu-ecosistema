/**
 * miu-navegador — capa de comportamiento (escalón de patrones, v2.3)
 *
 * Matemática propia para imitar conducta humana en el runner de Playwright.
 * Solo se activa en tareas multi-motor de desafío (detrás del cableado de
 * run.mjs); el motor de Cloudflare queda como control sin comportamiento.
 *
 * Primitivas (§2.2 del diseño):
 *  - Ratón: curvas Bézier cúbicas (puntos de control de un solo lado),
 *    nº de pasos por la ley de Fitts, temporización ease-in-out, micro-jitter
 *    gaussiano, overshoot + corrección en distancias largas, punto de clic
 *    aleatorio dentro del elemento, pausa de hover antes del clic.
 *  - Tecleo: delays lognormales, pausas tras puntuación y de pensamiento,
 *    correcciones (borrar y reteclear). NUNCA pegar ni asignar value por JS
 *    (eso es lo que delató a Comet): siempre keyboard.press por carácter,
 *    que emite keydown → keypress → keyup.
 *  - Scroll: rueda inercial por tramos con pausas y algún cambio de dirección.
 *  - Permanencia: dwell de 2–5 s tras cargar la página antes de interactuar.
 *
 * NO usa ghost-cursor-playwright (fuga window.mousePos/mouseTarget en la
 * página). patchright queda solo como variante opcional documentada, no
 * como base. Sin dependencias externas: solo la API de Playwright.
 *
 * Cada ejecución sortea sus parámetros dentro de los rangos del perfil con
 * una semilla aleatoria por intento (guardada en el registro para
 * reproducir el intento). Ningún perfil se repite tal cual dos veces.
 */

import { randomInt } from 'node:crypto';

// ---- Perfiles versionados (deben coincidir con perfiles_comportamiento v1
//      en Canada; el runner lee los rangos de aquí, el registro los guarda).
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
  return randomInt(0, 2 ** 31);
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
export async function moverRaton(page, cursor, x, y, perfilRaton, rng) {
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
    await page.mouse.move(p.x + jx, p.y + jy);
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
    await page.mouse.move(ux, uy);
    cursor.eventos.mousemove += 1;
    await sleep(rng.rango([30, 80]));
    await page.mouse.move(x, y);
    cursor.eventos.mousemove += 1;
    cursor.x = x; cursor.y = y;
  }
}

// Clic humano: punto aleatorio dentro del elemento (padding 30% desde los
// bordes, nunca el centro exacto), movimiento Bézier, hover, down/up.
export async function clicHumano(page, cursor, selector, perfilRaton, rng) {
  const caja = await page.locator(selector).boundingBox();
  if (!caja) throw new Error(`sin caja para ${selector}`);
  const padX = caja.width * 0.3;
  const padY = caja.height * 0.3;
  const x = rng.rango([caja.x + padX, caja.x + caja.width - padX]);
  const y = rng.rango([caja.y + padY, caja.y + caja.height - padY]);
  await moverRaton(page, cursor, x, y, perfilRaton, rng);
  await sleep(rng.rango(perfilRaton.hover_ms));
  await page.mouse.down();
  await sleep(rng.rango([40, 120]));
  await page.mouse.up();
  cursor.eventos.click += 1;
}

// Tecleo humano: delays lognormales por carácter, pausa tras puntuación y
// espacios, pausa de pensamiento cada ~8–15 caracteres, correcciones
// (2–5%: borrar 1–3 caracteres y reteclear). Siempre keyboard.press
// (keydown → keypress → keyup). Nunca fill() ni portapapeles.
export async function teclearHumano(page, cursor, selector, texto, perfilTecleo, rng) {
  await clicHumano(page, cursor, selector, { pasos_factor: 1, jitter_sigma: 1.5, overshoot_px: 0, hover_ms: [200, 600] }, rng);
  let desdePensamiento = 0;
  const proximoPensamiento = rng.entero(8, 15);
  for (let i = 0; i < texto.length; i++) {
    const ch = texto[i];
    await page.keyboard.press(ch === ' ' ? 'Space' : ch);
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
        await page.keyboard.press('Backspace');
        cursor.eventos.keydown += 1;
        await sleep(rng.lognormal(perfilTecleo.media_ms * 0.7, perfilTecleo.sigma_log));
      }
      for (let r = i - n + 1; r <= i; r++) {
        await page.keyboard.press(texto[r] === ' ' ? 'Space' : texto[r]);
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
// tramos, objetivo aleatorio dentro del 30–70% del viewport, algún cambio
// de dirección y pausas de lectura de 1–4 s entre grupos.
export async function scrollInercial(page, cursor, perfilScroll, rng, viewport) {
  const grupos = rng.entero(1, 3);
  let direccion = 1;
  for (let g = 0; g < grupos; g++) {
    const tramos = rng.entero(2, 5);
    for (let t = 0; t < tramos; t++) {
      const dy = direccion * rng.rango(perfilScroll.tramo_px);
      await page.mouse.wheel(0, dy);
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
// Devuelve el resumen para el registro.
export async function comportarse(page, perfilId, semilla, viewport = { width: 1366, height: 768 }) {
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
  // Hasta 3 huecos; cada uno mueve con probabilidad proporcional a
  // idle_move_prob del perfil (tortuga 0,45 · normal 0,30 · rapido 0,15).
  const pReposo = clamp(perfil.idle_move_prob * 15, 0.15, 0.6);
  for (let i = 0; i < 3; i++) {
    if (rng.next() < pReposo) {
      await moverRaton(page, cursor, rng.rango([100, viewport.width - 100]), rng.rango([100, viewport.height - 100]), perfil.raton, rng);
      await sleep(rng.rango([300, 1200]));
    }
  }
  // Scroll inercial por la página.
  if (perfil.scroll) await scrollInercial(page, cursor, perfil.scroll, rng, viewport);
  return { perfil_id: perfilId, version: VERSION_PERFILES, semilla, duracion_ms: Date.now() - inicio, eventos: cursor.eventos, dwell_ms: perfil.dwell_ms, cursor };
}

// Lee la telemetría que la demo propia observa (window.__miuTelemetria):
// contadores de eventos que la página sí vio. null si la página no la tiene.
export async function leerTelemetriaDemo(page) {
  try {
    return await page.evaluate(() => {
      const t = window.__miuTelemetriaResumen ? window.__miuTelemetriaResumen() : null;
      return t;
    });
  } catch {
    return null;
  }
}
