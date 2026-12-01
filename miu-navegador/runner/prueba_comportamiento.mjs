/**
 * Pruebas de la capa de comportamiento + selector SIN navegador.
 * Stub de `page` (mouse/keyboard/locator/evaluate) que registra llamadas.
 * Uso: node --test runner/prueba_comportamiento.mjs  (o node <archivo>)
 * No toca Canada ni la demo: pura matemática y lógica.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PERFILES, VERSION_PERFILES, crearRng, nuevaSemilla, curvaBezier,
  pasosFitts, crearCursor, moverRaton, clicHumano, teclearHumano,
  scrollInercial, muestrearPerfil, comportarse,
} from './comportamiento.mjs';
import { elegirPerfil, limitesPermitido, comboEnPausa, sistemaAgotado, tasaDecaimiento } from './selector.mjs';

function stubPage() {
  const llamadas = { move: [], down: 0, up: 0, press: [], wheel: [], fill: 0 };
  return {
    llamadas,
    mouse: {
      move: async (x, y) => { llamadas.move.push([x, y]); },
      down: async () => { llamadas.down += 1; },
      up: async () => { llamadas.up += 1; },
      wheel: async (dx, dy) => { llamadas.wheel.push([dx, dy]); },
    },
    keyboard: { press: async (k) => { llamadas.press.push(k); } },
    locator: () => ({
      boundingBox: async () => ({ x: 100, y: 100, width: 200, height: 40 }),
    }),
    evaluate: async () => null,
  };
}

const rngFijo = (v) => () => v; // rng determinista para el selector

test('RNG con semilla: reproducible', () => {
  const a = crearRng(42); const b = crearRng(42);
  for (let i = 0; i < 20; i++) assert.equal(a.next(), b.next());
  const c = crearRng(43);
  assert.notEqual(a.next(), c.next());
});

test('lognormal: la mediana muestral ronda la mediana pedida', () => {
  const rng = crearRng(7);
  const muestras = Array.from({ length: 2000 }, () => rng.lognormal(90, 0.45));
  muestras.sort((x, y) => x - y);
  const mediana = muestras[1000];
  assert.ok(mediana > 70 && mediana < 115, `mediana=${mediana}`);
  assert.ok(Math.max(...muestras) > 300, 'cola larga presente');
});

test('Bézier: extremos exactos y puntos de control de un solo lado', () => {
  const rng = crearRng(11);
  const p0 = { x: 0, y: 0 }; const p3 = { x: 600, y: 200 };
  const curva = curvaBezier(p0, p3, rng);
  const b0 = curva(0); const b1 = curva(1);
  assert.equal(b0.x, 0); assert.equal(b0.y, 0);
  assert.equal(b1.x, 600); assert.equal(b1.y, 200);
  // Todos los puntos intermedios quedan dentro de la caja ampliada.
  for (let i = 1; i < 20; i++) {
    const p = curva(i / 20);
    assert.ok(p.x > -300 && p.x < 900 && p.y > -300 && p.y < 500, `punto fuera: ${JSON.stringify(p)}`);
  }
});

test('Fitts: más distancia → más pasos, acotado [6,60]', () => {
  assert.ok(pasosFitts(50, 20, 1) < pasosFitts(800, 20, 1));
  assert.ok(pasosFitts(5000, 10, 1.5) <= 60);
  assert.ok(pasosFitts(10, 100, 1) >= 6);
});

test('moverRaton: llega al objetivo, con jitter y overshoot en D>500', async () => {
  const page = stubPage();
  const cursor = crearCursor({ width: 1366, height: 768 });
  cursor.x = 100; cursor.y = 100;
  const rng = crearRng(5);
  await moverRaton(page, cursor, 900, 600, PERFILES.normal.raton, rng);
  assert.ok(page.llamadas.move.length >= 6, `pasos=${page.llamadas.move.length}`);
  const ultimo = page.llamadas.move.at(-1);
  assert.ok(Math.abs(ultimo[0] - 900) < 5 && Math.abs(ultimo[1] - 600) < 5);
  // Overshoot: algún punto más allá del objetivo en la dirección de viaje.
  const masAlla = page.llamadas.move.some(([x, y]) => x > 900 || y > 600);
  assert.ok(masAlla, 'sin overshoot en distancia larga');
  assert.ok(cursor.eventos.mousemove >= 6);
});

test('teclearHumano: un keydown por carácter, sin fill ni portapapeles', async () => {
  const page = stubPage();
  const cursor = crearCursor({ width: 1366, height: 768 });
  const rng = crearRng(9);
  // Sin correcciones en esta semilla (prob 0.03; si las hay, keydown >= len).
  await teclearHumano(page, cursor, '#campo', 'hola mundo.', PERFILES.normal.tecleo, rng);
  assert.equal(page.llamadas.fill, 0);
  assert.ok(page.llamadas.press.length >= 11, `press=${page.llamadas.press.length}`);
  assert.ok(page.llamadas.press.includes('Space'), 'el espacio se teclea como Space');
  assert.ok(cursor.eventos.keydown >= 11);
});

test('scrollInercial: tramos de rueda con pausas', async () => {
  const page = stubPage();
  const cursor = crearCursor({ width: 1366, height: 768 });
  const rng = crearRng(3);
  await scrollInercial(page, cursor, PERFILES.normal.scroll, rng, { width: 1366, height: 768 });
  assert.ok(page.llamadas.wheel.length >= 2);
  assert.ok(cursor.eventos.wheel >= 2);
});

test('comportarse silencioso: solo dwell, 0 eventos', async () => {
  const page = stubPage();
  const t0 = Date.now();
  const r = await comportarse(page, 'silencioso', 1);
  assert.equal(r.eventos.mousemove, 0);
  assert.equal(r.eventos.wheel, 0);
  assert.ok(r.duracion_ms >= 2900, `duracion=${r.duracion_ms}`);
  assert.ok(Date.now() - t0 >= 2900);
});

test('comportarse normal: dwell + ratón + scroll', async () => {
  const page = stubPage();
  const r = await comportarse(page, 'normal', 123, { width: 1366, height: 768 });
  assert.ok(r.duracion_ms >= 2000 && r.duracion_ms < 20000, `duracion=${r.duracion_ms}`);
  assert.ok(r.eventos.mousemove + r.eventos.wheel > 0, JSON.stringify(r.eventos));
});

test('muestrearPerfil: misma semilla → mismo dwell', () => {
  assert.equal(muestrearPerfil('normal', 77).dwell_ms, muestrearPerfil('normal', 77).dwell_ms);
  assert.notEqual(muestrearPerfil('normal', 77).dwell_ms, muestrearPerfil('normal', 78).dwell_ms);
});

test('perfiles: 4 definidos, version 1, rangos coherentes', () => {
  assert.equal(VERSION_PERFILES, 1);
  assert.deepEqual(Object.keys(PERFILES).sort(), ['normal', 'rapido', 'silencioso', 'tortuga']);
  for (const [id, p] of Object.entries(PERFILES)) {
    if (id === 'silencioso') { assert.equal(p.raton, null); continue; }
    assert.ok(p.raton.pasos_factor > 0 && p.tecleo.media_ms > 0 && p.dwell_ms[0] < p.dwell_ms[1]);
  }
  assert.ok(nuevaSemilla() >= 0 && nuevaSemilla() < 2 ** 31);
});

// ---- Selector ----

const AHORA = new Date('2026-12-01T17:00:00Z').getTime();
const hace = (dias) => new Date(AHORA - dias * 24 * 60 * 60 * 1000).toISOString();
const fila = (perfil, dias, resultado) => ({ perfil_id: perfil, ts: hace(dias), resultado });

test('selector sin historial: menos_probado (explora)', () => {
  const r = elegirPerfil({ perfilesDisponibles: ['silencioso', 'tortuga', 'normal', 'rapido'], intentos: [], rng: rngFijo(0.5), ahora: AHORA });
  assert.ok(['silencioso', 'tortuga', 'normal', 'rapido'].includes(r.perfil_id));
  assert.ok(r.razon === 'menos_probado' || r.razon === 'exploracion');
  assert.ok(r.semilla !== null && r.semilla >= 0);
});

test('selector: 3 fallos seguidos pausan ese perfil, elige otro', () => {
  const intentos = [fila('normal', 0, 'humano'), fila('normal', 0, 'humano'), fila('normal', 0, 'humano')];
  assert.ok(comboEnPausa(intentos, AHORA));
  const r = elegirPerfil({ perfilesDisponibles: ['normal', 'tortuga'], intentos, rng: rngFijo(0.5), ahora: AHORA });
  assert.equal(r.perfil_id, 'tortuga');
});

test('selector: pausa caduca a los 7 días', () => {
  const intentos = [fila('normal', 8, 'humano'), fila('normal', 8, 'humano'), fila('normal', 8, 'humano')];
  assert.ok(!comboEnPausa(intentos, AHORA));
});

test('selector: todos pausados → null pausado', () => {
  const intentos = [
    fila('normal', 0, 'humano'), fila('normal', 0, 'humano'), fila('normal', 0, 'humano'),
    fila('tortuga', 0, 'humano'), fila('tortuga', 0, 'humano'), fila('tortuga', 0, 'humano'),
  ];
  const r = elegirPerfil({ perfilesDisponibles: ['normal', 'tortuga'], intentos, rng: rngFijo(0.5), ahora: AHORA });
  assert.equal(r.perfil_id, null);
  assert.equal(r.razon, 'pausado');
});

test('selector: 0 éxitos en 10 → agotado', () => {
  const intentos = Array.from({ length: 10 }, (_, i) => fila(i % 2 ? 'normal' : 'tortuga', 0, 'humano'));
  assert.ok(sistemaAgotado(intentos));
  const r = elegirPerfil({ perfilesDisponibles: ['normal', 'tortuga'], intentos, rng: rngFijo(0.5), ahora: AHORA });
  assert.equal(r.razon, 'agotado');
  assert.equal(r.perfil_id, null);
});

test('selector: explotación elige la mejor tasa con n≥3', () => {
  const intentos = [
    ...Array.from({ length: 5 }, () => fila('normal', 1, 'superado')),
    fila('normal', 1, 'humano'), fila('normal', 1, 'humano'),
    ...Array.from({ length: 5 }, () => fila('tortuga', 1, 'humano')),
  ];
  // rng 0.5 > ε (0.2): no explora → explota.
  const r = elegirPerfil({ perfilesDisponibles: ['normal', 'tortuga'], intentos, rng: rngFijo(0.5), ahora: AHORA });
  assert.equal(r.perfil_id, 'normal');
  assert.equal(r.razon, 'explotacion');
});

test('selector: ε explora aunque haya un mejor (rng < 0.2)', () => {
  const intentos = [
    ...Array.from({ length: 5 }, () => fila('normal', 1, 'superado')),
    fila('tortuga', 1, 'humano'),
  ];
  const r = elegirPerfil({ perfilesDisponibles: ['normal', 'tortuga'], intentos, rng: rngFijo(0.1), ahora: AHORA });
  assert.equal(r.perfil_id, 'tortuga'); // menos probado
  assert.equal(r.razon, 'exploracion');
});

test('selector: decaimiento — un éxito de hace 40 días pesa la mitad', () => {
  const viejo = [fila('normal', 40, 'superado'), fila('normal', 40, 'humano')];
  const reciente = [fila('normal', 1, 'superado'), fila('normal', 1, 'humano')];
  assert.equal(tasaDecaimiento(viejo, AHORA), 0.5); // (0.5*1)/(0.5+0.5)
  assert.equal(tasaDecaimiento(reciente, AHORA), 0.5); // (1*1)/(1+1)
  const mixto = [fila('normal', 40, 'superado'), fila('normal', 1, 'humano'), fila('normal', 1, 'humano')];
  assert.ok(Math.abs(tasaDecaimiento(mixto, AHORA) - 0.2) < 1e-9); // 0.5/(0.5+1+1)
});

test('límites: 2 hoy → limite_diario; <10 min → espera_10min; 11 min → ok', () => {
  const hoy = new Date(AHORA).toISOString();
  assert.equal(limitesPermitido({ intentosHoy: [{ ts: hoy }, { ts: hoy }], ultimoIntentoTs: hoy, ahora: AHORA }).motivo, 'limite_diario');
  const hace5 = new Date(AHORA - 5 * 60 * 1000).toISOString();
  assert.equal(limitesPermitido({ intentosHoy: [{ ts: hace5 }], ultimoIntentoTs: hace5, ahora: AHORA }).motivo, 'espera_10min');
  const hace11 = new Date(AHORA - 11 * 60 * 1000).toISOString();
  assert.equal(limitesPermitido({ intentosHoy: [{ ts: hace11 }], ultimoIntentoTs: hace11, ahora: AHORA }).permitido, true);
});

test('cloudflare solo silencioso: 3 fallos → pausado (sin otro perfil)', () => {
  const intentos = [fila('silencioso', 0, 'humano'), fila('silencioso', 0, 'humano'), fila('silencioso', 0, 'humano')];
  const r = elegirPerfil({ perfilesDisponibles: ['silencioso'], intentos, rng: rngFijo(0.5), ahora: AHORA });
  assert.equal(r.razon, 'pausado');
  assert.equal(r.perfil_id, null);
});
