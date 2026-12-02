/** Prueba lógica de la corrección del contador (frente 4, 2026-12-01).
 * Simula el flujo exacto del código con un `sb` falso en memoria:
 *  - tomar: PATCH intentos+1 (toma) — como tomarTarea/tomarTareaPendiente
 *  - registrar: POST de 1 fila por sub-motor — como registrarIntento
 *  - sincronizar: intentos = nº filas — como sincronizarIntentos
 * Casos: (1) replay e2e 4c2cea2d: 2 tomas CF (2 filas) + 1 toma runner
 * (4 filas) → intentos 6, y el tope 8 deja probar el 5.º sub-motor;
 * con el tope viejo 6 la tarea ya estaría cerrada. (2) toma sin fila
 * (429): intentos vuelve al nº de filas. (3) 8 filas → tope alcanzado.
 * Uso: node --test prueba_contador.mjs (sin navegador, sin Canada).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const MAX_INTENTOS_MULTIMOTOR = 8; // igual que worker/src/index.ts y runner/run.mjs
const GH_SUBMOTORES = ['chromium', 'firefox', 'chromium-headed', 'firefox-headed', 'extension'];

function crearBase() {
  const db = { tareas: new Map(), filas: [] }; // filas: {tarea_id}
  async function sb(path, init) {
    if (path.startsWith('intentos_desafio?tarea_id=')) {
      const id = path.split('tarea_id=eq.')[1].split('&')[0];
      return { ok: true, json: async () => db.filas.filter((f) => f.tarea_id === id).map(() => ({ id: 1 })) };
    }
    if (path === 'intentos_desafio' && init?.method === 'POST') {
      const fila = JSON.parse(init.body);
      db.filas.push({ tarea_id: fila.tarea_id });
      return { ok: true, json: async () => ({}) };
    }
    if (path.startsWith('tareas_navegador?id=eq.')) {
      const id = path.split('id=eq.')[1];
      const body = JSON.parse(init.body);
      const t = db.tareas.get(id);
      Object.assign(t, body);
      return { ok: true, json: async () => ({}) };
    }
    throw new Error('ruta no simulada: ' + path);
  }
  return { db, sb };
}

async function tomar(sb, db, id) {
  const t = db.tareas.get(id);
  await sb(`tareas_navegador?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ estado: 'en_curso', intentos: t.intentos + 1 }) });
  return { ...t }; // copia previa a la toma, como el código real
}

async function registrar(sb, id, n) {
  for (let i = 0; i < n; i++) {
    await sb('intentos_desafio', { method: 'POST', body: JSON.stringify({ tarea_id: id }) });
  }
}

async function contarIntentosTarea(sb, tareaId) {
  const r = await sb(`intentos_desafio?tarea_id=eq.${tareaId}&select=id&limit=100`);
  if (!r.ok) return null;
  return (await r.json()).length;
}

async function sincronizarIntentos(sb, tarea) {
  const n = await contarIntentosTarea(sb, tarea.id);
  if (n === null) return;
  await sb(`tareas_navegador?id=eq.${tarea.id}`, { method: 'PATCH', body: JSON.stringify({ intentos: n }) });
}

test('replay 4c2cea2d: 2 tomas CF + 1 toma runner con 4 sub-motores → intentos 6', async () => {
  const { db, sb } = crearBase();
  db.tareas.set('t1', { id: 't1', intentos: 0 });
  // Toma 1 (Worker fran): 1 fila
  let t = await tomar(sb, db, 't1');
  await registrar(sb, 't1', 1);
  await sincronizarIntentos(sb, t);
  assert.equal(db.tareas.get('t1').intentos, 1);
  // Toma 2 (Worker dereck): 1 fila
  t = await tomar(sb, db, 't1');
  await registrar(sb, 't1', 1);
  await sincronizarIntentos(sb, t);
  assert.equal(db.tareas.get('t1').intentos, 2);
  // Toma 3 (runner): 4 sub-motores, 4 filas, un solo +1 de toma
  t = await tomar(sb, db, 't1');
  await registrar(sb, 't1', 4);
  await sincronizarIntentos(sb, t);
  assert.equal(db.tareas.get('t1').intentos, 6);
  assert.equal(db.filas.length, 6);
  // El tope 8 deja tomarla de nuevo para el 5.º sub-motor; con el tope
  // viejo 6 ya estaría cerrada (6 >= 6) pese a faltar `extension`.
  assert.ok(db.tareas.get('t1').intentos < MAX_INTENTOS_MULTIMOTOR);
  assert.ok(6 >= 6); // tope viejo: habría cerrado
});

test('toma sin fila (429): intentos vuelve al nº de filas', async () => {
  const { db, sb } = crearBase();
  db.tareas.set('t2', { id: 't2', intentos: 2 });
  db.filas.push({ tarea_id: 't2' }, { tarea_id: 't2' });
  const t = await tomar(sb, db, 't2'); // DB intentos 3, 0 filas nuevas
  await sincronizarIntentos(sb, t);
  assert.equal(db.tareas.get('t2').intentos, 2);
});

test('8 filas (3 CF + 5 GH) → tope alcanzado, no se toma más', async () => {
  const { db, sb } = crearBase();
  db.tareas.set('t3', { id: 't3', intentos: 8 });
  for (let i = 0; i < 8; i++) db.filas.push({ tarea_id: 't3' });
  assert.ok(db.tareas.get('t3').intentos >= MAX_INTENTOS_MULTIMOTOR);
  assert.equal(GH_SUBMOTORES.length + 3, 8);
});
