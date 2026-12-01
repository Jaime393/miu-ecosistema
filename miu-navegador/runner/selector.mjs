/**
 * miu-navegador — selector de perfiles por plataforma (escalón de patrones)
 *
 * Implementa el ciclo de aprendizaje del diseño (§3.2): cada intento se
 * registra en `intentos_desafio`; el selector lee el historial y elige el
 * perfil del próximo intento. Puro (sin E/S): recibe filas ya leídas y
 * decide. La misma lógica existe en TypeScript en worker/src/selector.ts;
 * ambas deben mantenerse idénticas (ver prueba en el informe).
 *
 * Reglas:
 *  - ε-greedy, ε = 0,20: con probabilidad ε se explora (perfil menos
 *    probado); si no, se explota el mejor con n ≥ 3 intentos.
 *  - 3 fallos consecutivos de un combo (sistema, motor, submotor, perfil,
 *    SUSTRATO) → pausa 7 días (el selector lo salta hasta que pasen).
 *    La pausa es POR SUSTRATO (§4.2 eje 4): un sustrato nuevo, sin
 *    fallos, no hereda la pausa de otro. Por eso `intentos` debe venir
 *    ya filtrado a (sistema, motor, submotor, sustrato).
 *  - Un (sistema, motor, sustrato) con 0 éxitos en ≥ 10 intentos (todos
 *    los perfiles) → agotado por ahora: el selector devuelve null y el
 *    motor no reintenta.
 *  - Decaimiento: los intentos de hace > 30 días pesan la mitad al calcular
 *    la tasa de éxito.
 *  - Anti-sobreajuste: un perfil no se declara "mejor" con menos de 3
 *    intentos; con n < 3 el selector prefiere el menos probado.
 *  - El motor cloudflare solo dispone del perfil `silencioso` (no simula
 *    conducta): el selector le devuelve silencioso, pero le aplican igual
 *    las reglas de pausa y agotamiento.
 *
 * Límites duros de sustrato (§4.2 eje 3):
 *  - máximo 2 intentos por (tarea, sustrato, día).
 *  - mínimo 10 min entre intentos de la misma tarea (cualquier sustrato).
 */

export const EPSILON = 0.2;
export const PAUSA_FALLOS_SEGUIDOS = 3;
export const PAUSA_DIAS = 7;
export const AGOTADO_INTENTOS = 10;
export const DECAIMIENTO_DIAS = 30;
export const MIN_N_MEJOR = 3;
export const MAX_INTENTOS_TAREA_SUSTRATO_DIA = 2;
export const MIN_MS_ENTRE_INTENTOS_TAREA = 10 * 60 * 1000;

const MS_DIA = 24 * 60 * 60 * 1000;

// Peso de un intento según su edad (decaimiento de 30 días).
export function pesoIntento(ts, ahora = Date.now()) {
  const edadMs = ahora - new Date(ts).getTime();
  return edadMs > DECAIMIENTO_DIAS * MS_DIA ? 0.5 : 1;
}

// ¿Está en pausa este combo? Últimos 3 intentos consecutivos fallidos y el
// último fallo hace menos de 7 días. `recientes` va en orden desc (más
// reciente primero) y solo contiene intentos de ese combo.
export function comboEnPausa(recientes, ahora = Date.now()) {
  if (!recientes || recientes.length < PAUSA_FALLOS_SEGUIDOS) return false;
  const ultimos3 = recientes.slice(0, PAUSA_FALLOS_SEGUIDOS);
  if (!ultimos3.every((r) => r.resultado !== 'superado')) return false;
  const ultimoFallo = new Date(ultimos3[0].ts).getTime();
  return ahora - ultimoFallo < PAUSA_DIAS * MS_DIA;
}

// ¿Está agotado este (sistema, motor)? ≥ 10 intentos en total, 0 éxitos.
export function sistemaAgotado(intentos) {
  if (!intentos || intentos.length < AGOTADO_INTENTOS) return false;
  return intentos.every((r) => r.resultado !== 'superado');
}

// Tasa de éxito con decaimiento para un perfil, a partir de sus intentos.
export function tasaDecaimiento(intentosPerfil, ahora = Date.now()) {
  let wTotal = 0;
  let wExito = 0;
  for (const r of intentosPerfil || []) {
    const w = pesoIntento(r.ts, ahora);
    wTotal += w;
    if (r.resultado === 'superado') wExito += w;
  }
  return wTotal > 0 ? wExito / wTotal : 0;
}

/**
 * Elige el perfil del próximo intento.
 *
 * @param {Object} args
 * @param {string} args.motor - 'cloudflare' | 'github-actions' | ...
 * @param {string} args.submotor - 'chromium' | 'firefox' | ...
 * @param {string[]} args.perfilesDisponibles - p. ej. ['silencioso'] en
 *   cloudflare, ['silencioso','tortuga','normal','rapido'] en el runner.
 * @param {Array} args.intentos - filas de intentos_desafio de este
 *   (sistema, motor, submotor, sustrato), ordenadas por ts desc. Cada fila:
 *   {perfil_id, ts, resultado}.
 * @param {Function} args.rng - () => [0,1) para la exploración ε y empates.
 * @param {number} [args.ahora] - ms epoch (para pruebas).
 * @returns {{perfil_id: string|null, semilla: number|null, razon: string}}
 *   razon: 'explotacion' | 'exploracion' | 'menos_probado' | 'pausado' |
 *   'agotado' | 'sin_perfiles'.
 */
export function elegirPerfil({ motor, submotor, perfilesDisponibles, intentos, rng, ahora = Date.now() }) {
  void motor; void submotor; // el filtrado ya viene hecho en `intentos`
  if (!perfilesDisponibles || perfilesDisponibles.length === 0) {
    return { perfil_id: null, semilla: null, razon: 'sin_perfiles' };
  }
  if (sistemaAgotado(intentos)) {
    return { perfil_id: null, semilla: null, razon: 'agotado' };
  }
  const porPerfil = {};
  for (const p of perfilesDisponibles) porPerfil[p] = [];
  for (const r of intentos || []) {
    if (porPerfil[r.perfil_id]) porPerfil[r.perfil_id].push(r);
  }
  // Perfiles no pausados (los pausados se saltan; si todos lo están, null).
  const vivos = perfilesDisponibles.filter((p) => !comboEnPausa(porPerfil[p], ahora));
  if (vivos.length === 0) {
    return { perfil_id: null, semilla: null, razon: 'pausado' };
  }
  const menosProbado = (candidatos) => {
    let mejor = null;
    let mejorN = Infinity;
    for (const p of candidatos) {
      const n = porPerfil[p].length;
      if (n < mejorN || (n === mejorN && rng() < 0.5)) { mejor = p; mejorN = n; }
    }
    return mejor;
  };
  // Exploración ε: el menos probado.
  if (rng() < EPSILON) {
    return { perfil_id: menosProbado(vivos), semilla: semillaAleatoria(rng), razon: 'exploracion' };
  }
  // Explotación: mejor tasa con decaimiento entre los que tienen n ≥ 3.
  const conN = vivos.filter((p) => porPerfil[p].length >= MIN_N_MEJOR);
  if (conN.length > 0) {
    let mejor = null;
    let mejorTasa = -1;
    for (const p of conN) {
      const tasa = tasaDecaimiento(porPerfil[p], ahora);
      if (tasa > mejorTasa || (tasa === mejorTasa && rng() < 0.5)) { mejor = p; mejorTasa = tasa; }
    }
    return { perfil_id: mejor, semilla: semillaAleatoria(rng), razon: 'explotacion' };
  }
  // Nadie tiene n ≥ 3: el menos probado (anti-sobreajuste).
  return { perfil_id: menosProbado(vivos), semilla: semillaAleatoria(rng), razon: 'menos_probado' };
}

export function semillaAleatoria(rng) {
  return Math.floor(rng() * 2 ** 31);
}

/**
 * Límites duros de sustrato para una tarea.
 *
 * @param {Object} args
 * @param {Array} args.intentosHoy - intentos de (tarea, sustrato) de hoy,
 *   ordenados por ts desc: [{ts}].
 * @param {string|null} args.ultimoIntentoTs - ts del último intento de la
 *   tarea (cualquier sustrato), o null si no hay.
 * @param {number} [args.ahora] - ms epoch.
 * @returns {{permitido: boolean, motivo: string|null}}
 *   motivo: null | 'limite_diario' | 'espera_10min'.
 */
export function limitesPermitido({ intentosHoy, ultimoIntentoTs, ahora = Date.now() }) {
  if ((intentosHoy || []).length >= MAX_INTENTOS_TAREA_SUSTRATO_DIA) {
    return { permitido: false, motivo: 'limite_diario' };
  }
  if (ultimoIntentoTs) {
    const ultimo = new Date(ultimoIntentoTs).getTime();
    if (ahora - ultimo < MIN_MS_ENTRE_INTENTOS_TAREA) {
      return { permitido: false, motivo: 'espera_10min' };
    }
  }
  return { permitido: true, motivo: null };
}
