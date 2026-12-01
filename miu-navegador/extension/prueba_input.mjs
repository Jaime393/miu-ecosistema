/**
 * Pruebas de input.js (motor de entrada, paso 3) SIN navegador real.
 * Stub de `canal` (mover/pulsar/soltar/tecla/rueda/caja) que registra
 * llamadas + stub de `chrome` (debugger/storage.session/scripting)
 * para ejecutarLote/anexar/desanexar.
 * Uso: node --test extension/prueba_input.mjs
 * No toca la demo ni ningún sitio: pura matemática y lógica + el
 * despacho CDP registrado por el stub.
 * Listón: 21/21 (las 11 de comportamiento de prueba_comportamiento.mjs
 * que pertenecen a este módulo + 10 nuevas del transporte CDP).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PERFILES, VERSION_PERFILES, crearRng, nuevaSemilla, curvaBezier,
  pasosFitts, crearCursor, moverRaton, clicHumano, teclearHumano,
  scrollInercial, muestrearPerfil, comportarse, ejecutarLote,
  ejecutarAccion, anexar, desanexar, describirTecla, paginaSintetica,
} from './input.js';

function stubCanal() {
  const llamadas = { move: [], down: 0, up: 0, press: [], wheel: [], fill: 0 };
  return {
    llamadas,
    mover: async (x, y) => { llamadas.move.push([x, y]); },
    pulsar: async () => { llamadas.down += 1; },
    soltar: async () => { llamadas.up += 1; },
    tecla: async (k) => { llamadas.press.push(k); },
    rueda: async (dx, dy) => { llamadas.wheel.push([dx, dy]); },
    caja: async () => ({ x: 100, y: 100, width: 200, height: 40 }),
    viewport: async () => ({ width: 1366, height: 768 }),
    evaluar: async () => null,
    leer: async () => 'texto de prueba',
  };
}

function stubChrome({ fallaAttach = false } = {}) {
  const comandos = [];
  const sessionStore = {};
  let attachs = 0;
  let detach = 0;
  let scriptingLlamadas = 0;
  return {
    comandos, sessionStore,
    attachs: () => attachs,
    detach: () => detach,
    scriptingLlamadas: () => scriptingLlamadas,
    debugger: {
      attach: async () => {
        if (fallaAttach) throw new Error('Another debugger is already attached to the tab with id: 99');
        attachs += 1;
      },
      detach: async () => { detach += 1; },
      sendCommand: async (target, metodo, params) => {
        comandos.push([metodo, params]);
        if (metodo === 'Runtime.evaluate') {
          const expr = params.expression || '';
          if (expr.includes('getBoundingClientRect')) return { result: { value: { x: 100, y: 100, width: 200, height: 40 } } };
          if (expr.includes('innerWidth')) return { result: { value: { width: 1366, height: 768 } } };
          if (expr.includes('innerText')) return { result: { value: 'texto de prueba' } };
          return { result: { value: null } };
        }
        return {};
      },
    },
    storage: {
      session: {
        get: async (k) => ({ [k]: sessionStore[k] }),
        set: async (obj) => { Object.assign(sessionStore, obj); },
      },
    },
    scripting: {
      executeScript: async ({ args }) => {
        scriptingLlamadas += 1;
        // La acción tipada 'leer' devuelve texto; el resto, true.
        if (args?.[0]?.tipo === 'leer') return [{ result: 'texto sintetico' }];
        return [{ result: true }];
      },
    },
  };
}

globalThis.chrome = stubChrome();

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

test('gauss: media muestral ~0, varianza ~1', () => {
  const rng = crearRng(21);
  const muestras = Array.from({ length: 2000 }, () => rng.gauss());
  const media = muestras.reduce((s, v) => s + v, 0) / muestras.length;
  const varianza = muestras.reduce((s, v) => s + (v - media) ** 2, 0) / muestras.length;
  assert.ok(Math.abs(media) < 0.1, `media=${media}`);
  assert.ok(varianza > 0.8 && varianza < 1.25, `varianza=${varianza}`);
});

test('Bézier: extremos exactos y puntos de control de un solo lado', () => {
  const rng = crearRng(11);
  const p0 = { x: 0, y: 0 }; const p3 = { x: 600, y: 200 };
  const curva = curvaBezier(p0, p3, rng);
  const b0 = curva(0); const b1 = curva(1);
  assert.equal(b0.x, 0); assert.equal(b0.y, 0);
  assert.equal(b1.x, 600); assert.equal(b1.y, 200);
  for (let i = 1; i < 20; i++) {
    const p = curva(i / 20);
    assert.ok(p.x > -300 && p.x < 900 && p.y > -300 && p.y < 500, `punto fuera: ${JSON.stringify(p)}`);
  }
});

test('Bézier: misma semilla → misma curva', () => {
  const c1 = curvaBezier({ x: 0, y: 0 }, { x: 600, y: 200 }, crearRng(11));
  const c2 = curvaBezier({ x: 0, y: 0 }, { x: 600, y: 200 }, crearRng(11));
  for (const t of [0.1, 0.25, 0.5, 0.75, 0.9]) {
    assert.deepEqual(c1(t), c2(t));
  }
});

test('Fitts: más distancia → más pasos, acotado [6,60]', () => {
  assert.ok(pasosFitts(50, 20, 1) < pasosFitts(800, 20, 1));
  assert.ok(pasosFitts(5000, 10, 1.5) <= 60);
  assert.ok(pasosFitts(10, 100, 1) >= 6);
});

test('moverRaton: llega al objetivo, con jitter y overshoot en D>500', async () => {
  const canal = stubCanal();
  const cursor = crearCursor({ width: 1366, height: 768 });
  cursor.x = 100; cursor.y = 100;
  const rng = crearRng(5);
  await moverRaton(canal, cursor, 900, 600, PERFILES.normal.raton, rng);
  assert.ok(canal.llamadas.move.length >= 6, `pasos=${canal.llamadas.move.length}`);
  const ultimo = canal.llamadas.move.at(-1);
  assert.ok(Math.abs(ultimo[0] - 900) < 5 && Math.abs(ultimo[1] - 600) < 5);
  const masAlla = canal.llamadas.move.some(([x, y]) => x > 900 || y > 600);
  assert.ok(masAlla, 'sin overshoot en distancia larga');
  assert.ok(cursor.eventos.mousemove >= 6);
});

test('clicHumano: punto dentro del elemento con padding 30%, down/up una vez', async () => {
  const canal = stubCanal();
  const cursor = crearCursor({ width: 1366, height: 768 });
  cursor.x = 683; cursor.y = 384;
  await clicHumano(canal, cursor, '#boton', PERFILES.normal.raton, crearRng(4));
  assert.equal(canal.llamadas.down, 1);
  assert.equal(canal.llamadas.up, 1);
  assert.equal(cursor.eventos.click, 1);
  // El punto de clic (último move antes del down) cae dentro de la caja
  // con padding del 30%: x en [130,270], y en [112,128].
  const ultimo = canal.llamadas.move.at(-1);
  assert.ok(ultimo[0] >= 130 && ultimo[0] <= 270, `x=${ultimo[0]}`);
  assert.ok(ultimo[1] >= 112 && ultimo[1] <= 128, `y=${ultimo[1]}`);
  assert.ok(!(ultimo[0] === 200 && ultimo[1] === 120), 'clic en el centro exacto');
});

test('teclearHumano: un keydown por carácter, sin fill ni portapapeles', async () => {
  const canal = stubCanal();
  const cursor = crearCursor({ width: 1366, height: 768 });
  const rng = crearRng(9);
  await teclearHumano(canal, cursor, '#campo', 'hola mundo.', PERFILES.normal.tecleo, rng);
  assert.equal(canal.llamadas.fill, 0);
  assert.ok(canal.llamadas.press.length >= 11, `press=${canal.llamadas.press.length}`);
  assert.ok(canal.llamadas.press.includes('Space'), 'el espacio se teclea como Space');
  assert.ok(cursor.eventos.keydown >= 11);
});

test('describirTecla: letras, espacio y backspace con code CDP', () => {
  assert.deepEqual(describirTecla('a'), { key: 'a', code: 'KeyA', text: 'a', keyCode: 65 });
  assert.deepEqual(describirTecla('Space'), { key: ' ', code: 'Space', text: ' ', keyCode: 32 });
  assert.deepEqual(describirTecla('Backspace'), { key: 'Backspace', code: 'Backspace', keyCode: 8 });
  assert.deepEqual(describirTecla('5'), { key: '5', code: 'Digit5', text: '5', keyCode: 53 });
});

test('scrollInercial: tramos de rueda con pausas', async () => {
  const canal = stubCanal();
  const cursor = crearCursor({ width: 1366, height: 768 });
  const rng = crearRng(3);
  await scrollInercial(canal, cursor, PERFILES.normal.scroll, rng, { width: 1366, height: 768 });
  assert.ok(canal.llamadas.wheel.length >= 2);
  assert.ok(cursor.eventos.wheel >= 2);
});

test('comportarse silencioso: solo dwell, 0 eventos', async () => {
  const canal = stubCanal();
  const t0 = Date.now();
  const r = await comportarse(canal, 'silencioso', 1);
  assert.equal(r.eventos.mousemove, 0);
  assert.equal(r.eventos.wheel, 0);
  assert.ok(r.duracion_ms >= 2900, `duracion=${r.duracion_ms}`);
  assert.ok(Date.now() - t0 >= 2900);
});

test('comportarse normal: dwell + ratón + scroll', async () => {
  const canal = stubCanal();
  const r = await comportarse(canal, 'normal', 123, { width: 1366, height: 768 });
  assert.ok(r.duracion_ms >= 2000 && r.duracion_ms < 20000, `duracion=${r.duracion_ms}`);
  assert.ok(r.eventos.mousemove + r.eventos.wheel > 0, JSON.stringify(r.eventos));
});

test('muestrearPerfil: misma semilla → mismo dwell', () => {
  assert.equal(muestrearPerfil('normal', 77).dwell_ms, muestrearPerfil('normal', 77).dwell_ms);
  assert.notEqual(muestrearPerfil('normal', 77).dwell_ms, muestrearPerfil('normal', 78).dwell_ms);
});

test('muestrearPerfil silencioso: dwell 3000 fijo, sin ratón ni tecleo', () => {
  const p = muestrearPerfil('silencioso', 99);
  assert.equal(p.dwell_ms, 3000);
  assert.equal(p.raton, null);
  assert.equal(p.tecleo, null);
  assert.equal(p.scroll, null);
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

test('crearCursor: centro del viewport, contadores a cero', () => {
  const c = crearCursor({ width: 1366, height: 768 });
  assert.equal(c.x, 683);
  assert.equal(c.y, 384);
  assert.deepEqual(c.eventos, { mousemove: 0, keydown: 0, wheel: 0, click: 0 });
});

test('anexar/desanexar: attach, registro en storage.session y detach', async () => {
  const chromeStub = stubChrome();
  globalThis.chrome = chromeStub;
  await anexar(41);
  assert.equal(chromeStub.attachs(), 1);
  assert.deepEqual(chromeStub.sessionStore.miu_pestanas_depurador, [41]);
  assert.ok(chromeStub.comandos.some(([m, p]) => m === 'Emulation.setFocusEmulationEnabled' && p.enabled === true));
  await desanexar(41);
  assert.equal(chromeStub.detach(), 1);
  assert.deepEqual(chromeStub.sessionStore.miu_pestanas_depurador, []);
});

test('ejecutarLote: mover+clic por CDP, modo debugger, eventos y detach', async () => {
  const chromeStub = stubChrome();
  globalThis.chrome = chromeStub;
  const antes = chromeStub.comandos.length;
  const r = await ejecutarLote(42, [{ accion: 'mover', x: 500, y: 300 }, { accion: 'clic', selector: '#boton' }], 'rapido', 1234);
  assert.equal(r.modo, 'debugger');
  assert.ok(r.dwell_ms >= 1500 && r.dwell_ms <= 3000, `dwell=${r.dwell_ms}`);
  assert.ok(r.duracion_ms >= r.dwell_ms, `duracion=${r.duracion_ms}`);
  assert.ok(r.eventos.mousemove >= 6, JSON.stringify(r.eventos));
  assert.equal(r.eventos.click, 1);
  const nuevos = chromeStub.comandos.slice(antes);
  const tipos = nuevos.map(([m, p]) => `${m}:${p.type ?? ''}`);
  assert.ok(tipos.includes('Input.dispatchMouseEvent:mouseMoved'), tipos.join(','));
  assert.ok(tipos.some((t) => t === 'Input.dispatchMouseEvent:mousePressed'), tipos.join(','));
  const pressed = nuevos.find(([m, p]) => p.type === 'mousePressed');
  assert.equal(pressed[1].button, 'left');
  assert.equal(pressed[1].clickCount, 1);
  assert.equal(chromeStub.detach(), 1, 'el depurador se desanexa al terminar el lote');
  assert.deepEqual(chromeStub.sessionStore.miu_pestanas_depurador, []);
});

test('ejecutarLote silencioso: solo dwell, 0 eventos', async () => {
  const chromeStub = stubChrome();
  globalThis.chrome = chromeStub;
  const r = await ejecutarLote(43, [], 'silencioso', 7);
  assert.equal(r.modo, 'debugger');
  assert.equal(r.dwell_ms, 3000);
  assert.deepEqual(r.eventos, { mousemove: 0, keydown: 0, wheel: 0, click: 0 });
  assert.ok(r.duracion_ms >= 2900);
});

test('ejecutarLote con DevTools abierto: cae a sintético y lo reporta', async () => {
  const chromeStub = stubChrome({ fallaAttach: true });
  globalThis.chrome = chromeStub;
  const r = await ejecutarLote(99, [{ accion: 'mover', x: 500, y: 300 }], 'rapido', 55);
  assert.equal(r.modo, 'sintetico');
  assert.ok(r.eventos.mousemove >= 6, JSON.stringify(r.eventos));
  assert.ok(chromeStub.scriptingLlamadas() > 0, 'el fallback usa chrome.scripting');
  assert.equal(chromeStub.attachs(), 0);
});

test('ejecutarLote leer: lee texto sin actuar, sin ratón ni teclas', async () => {
  const chromeStub = stubChrome();
  globalThis.chrome = chromeStub;
  const r = await ejecutarLote(44, [{ accion: 'leer', selector: '#titulo' }], 'normal', 77);
  assert.equal(r.modo, 'debugger');
  assert.deepEqual(r.eventos, { mousemove: 0, keydown: 0, wheel: 0, click: 0 });
  assert.equal(r.lecturas.length, 1);
  assert.equal(r.lecturas[0].selector, '#titulo');
  assert.equal(r.lecturas[0].texto, 'texto de prueba');
});

test('ejecutarAccion: perfil y semilla llegan al lote (dwell determinista)', async () => {
  const chromeStub = stubChrome();
  globalThis.chrome = chromeStub;
  const r = await ejecutarAccion(45, { accion: 'esperar', ms: 10 }, 'tortuga', 12345);
  assert.equal(r.ok, true);
  assert.equal(r.estado, 'completado');
  assert.equal(r.dwell_ms, muestrearPerfil('tortuga', 12345).dwell_ms);
  const r2 = await ejecutarAccion(46, { accion: 'esperar', ms: 10 }, 'tortuga', 54321);
  assert.notEqual(r2.dwell_ms, r.dwell_ms, 'otra semilla → otro dwell sorteado');
});

test('paginaSintetica (paso 6): sin estado en window, leer tipado, sin evaluar', () => {
  const eventos = [];
  const el = {
    dispatchEvent: (ev) => { eventos.push(ev.type); return true; },
    getBoundingClientRect: () => ({ x: 10, y: 20, width: 100, height: 30 }),
    scrollIntoView: () => {},
    innerText: 'texto visible',
    textContent: 'texto visible',
    tagName: 'DIV',
  };
  globalThis.window = { innerWidth: 1366, innerHeight: 768 };
  globalThis.document = {
    elementFromPoint: () => el,
    querySelector: (sel) => (sel === '#nada' ? null : el),
    activeElement: null,
    body: el,
  };
  // Node no tiene las clases de eventos del navegador.
  class EventoFalso { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } }
  globalThis.MouseEvent = EventoFalso;
  globalThis.WheelEvent = EventoFalso;
  globalThis.KeyboardEvent = EventoFalso;
  try {
    assert.equal(paginaSintetica({ tipo: 'mover', x: 100, y: 50 }), true);
    assert.ok(eventos.includes('mousemove'));
    assert.equal(paginaSintetica({ tipo: 'pulsar', x: 100, y: 50 }), true);
    assert.ok(eventos.includes('mousedown'));
    assert.equal(paginaSintetica({ tipo: 'soltar', x: 100, y: 50 }), true);
    assert.ok(eventos.includes('mouseup') && eventos.includes('click'));
    assert.equal(paginaSintetica({ tipo: 'rueda', dx: 0, dy: 120, x: 100, y: 50 }), true);
    assert.ok(eventos.includes('wheel'));
    assert.equal(paginaSintetica({ tipo: 'leer', selector: '#titulo' }), 'texto visible');
    assert.equal(paginaSintetica({ tipo: 'leer', selector: null }), 'texto visible');
    assert.equal(paginaSintetica({ tipo: 'leer', selector: '#nada' }), null);
    assert.equal(paginaSintetica({ tipo: 'evaluar', expression: '1+1' }), null, 'el evaluar generico ya no existe');
    assert.equal(globalThis.window.__miuSintetico, undefined, 'sin global en window');
  } finally {
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.MouseEvent;
    delete globalThis.WheelEvent;
    delete globalThis.KeyboardEvent;
  }
});

test('ejecutarLote sintetico con leer: usa la accion tipada, sin evaluar', async () => {
  const chromeStub = stubChrome({ fallaAttach: true });
  globalThis.chrome = chromeStub;
  const r = await ejecutarLote(98, [{ accion: 'leer', selector: '#titulo' }], 'rapido', 55);
  assert.equal(r.modo, 'sintetico');
  assert.equal(r.lecturas.length, 1);
  assert.equal(r.lecturas[0].texto, 'texto sintetico');
  assert.deepEqual(r.eventos, { mousemove: 0, keydown: 0, wheel: 0, click: 0 });
});
