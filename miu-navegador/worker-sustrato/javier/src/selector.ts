/**
 * miu-navegador — selector de perfiles por plataforma (escalón de patrones)
 *
 * Espejo en TypeScript de runner/selector.mjs. Misma lógica, mismos
 * umbrales; ambas deben mantenerse idénticas (ver informe de construcción).
 * Reglas: ε-greedy ε=0,20; 3 fallos seguidos → pausa 7 días; 0 éxitos en
 * ≥10 intentos → agotado; decaimiento 30 días (peso 0,5); n≥3 para declarar
 * un perfil "mejor". El motor cloudflare solo dispone de `silencioso`.
 * La pausa y el agotamiento son POR SUSTRATO (§4.2 eje 4): `intentos`
 * debe venir ya filtrado a (sistema, motor, submotor, sustrato); un
 * sustrato nuevo no hereda la pausa de otro.
 * Límites duros: máx 2 intentos por (tarea, sustrato, día); mín 10 min
 * entre intentos de la misma tarea.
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

export interface IntentoFila {
  perfil_id: string;
  ts: string;
  resultado: string;
}

export function pesoIntento(ts: string, ahora = Date.now()): number {
  const edadMs = ahora - new Date(ts).getTime();
  return edadMs > DECAIMIENTO_DIAS * MS_DIA ? 0.5 : 1;
}

export function comboEnPausa(recientes: IntentoFila[], ahora = Date.now()): boolean {
  if (!recientes || recientes.length < PAUSA_FALLOS_SEGUIDOS) return false;
  const ultimos3 = recientes.slice(0, PAUSA_FALLOS_SEGUIDOS);
  if (!ultimos3.every((r) => r.resultado !== 'superado')) return false;
  const ultimoFallo = new Date(ultimos3[0].ts).getTime();
  return ahora - ultimoFallo < PAUSA_DIAS * MS_DIA;
}

export function sistemaAgotado(intentos: IntentoFila[]): boolean {
  if (!intentos || intentos.length < AGOTADO_INTENTOS) return false;
  return intentos.every((r) => r.resultado !== 'superado');
}

export function tasaDecaimiento(intentosPerfil: IntentoFila[], ahora = Date.now()): number {
  let wTotal = 0;
  let wExito = 0;
  for (const r of intentosPerfil || []) {
    const w = pesoIntento(r.ts, ahora);
    wTotal += w;
    if (r.resultado === 'superado') wExito += w;
  }
  return wTotal > 0 ? wExito / wTotal : 0;
}

export interface Eleccion {
  perfil_id: string | null;
  semilla: number | null;
  razon: 'explotacion' | 'exploracion' | 'menos_probado' | 'pausado' | 'agotado' | 'sin_perfiles';
}

export function elegirPerfil(args: {
  perfilesDisponibles: string[];
  intentos: IntentoFila[];
  rng: () => number;
  ahora?: number;
}): Eleccion {
  const { perfilesDisponibles, intentos, rng, ahora = Date.now() } = args;
  if (!perfilesDisponibles || perfilesDisponibles.length === 0) {
    return { perfil_id: null, semilla: null, razon: 'sin_perfiles' };
  }
  if (sistemaAgotado(intentos)) {
    return { perfil_id: null, semilla: null, razon: 'agotado' };
  }
  const porPerfil: Record<string, IntentoFila[]> = {};
  for (const p of perfilesDisponibles) porPerfil[p] = [];
  for (const r of intentos || []) {
    if (porPerfil[r.perfil_id]) porPerfil[r.perfil_id].push(r);
  }
  const vivos = perfilesDisponibles.filter((p) => !comboEnPausa(porPerfil[p], ahora));
  if (vivos.length === 0) {
    return { perfil_id: null, semilla: null, razon: 'pausado' };
  }
  const menosProbado = (candidatos: string[]): string => {
    let mejor: string | null = null;
    let mejorN = Infinity;
    for (const p of candidatos) {
      const n = porPerfil[p].length;
      if (n < mejorN || (n === mejorN && rng() < 0.5)) { mejor = p; mejorN = n; }
    }
    return mejor as string;
  };
  const semillaAleatoria = () => Math.floor(rng() * 2 ** 31);
  if (rng() < EPSILON) {
    return { perfil_id: menosProbado(vivos), semilla: semillaAleatoria(), razon: 'exploracion' };
  }
  const conN = vivos.filter((p) => porPerfil[p].length >= MIN_N_MEJOR);
  if (conN.length > 0) {
    let mejor: string | null = null;
    let mejorTasa = -1;
    for (const p of conN) {
      const tasa = tasaDecaimiento(porPerfil[p], ahora);
      if (tasa > mejorTasa || (tasa === mejorTasa && rng() < 0.5)) { mejor = p; mejorTasa = tasa; }
    }
    return { perfil_id: mejor, semilla: semillaAleatoria(), razon: 'explotacion' };
  }
  return { perfil_id: menosProbado(vivos), semilla: semillaAleatoria(), razon: 'menos_probado' };
}

export function limitesPermitido(args: {
  intentosHoy: { ts: string }[];
  ultimoIntentoTs: string | null;
  ahora?: number;
}): { permitido: boolean; motivo: string | null } {
  const { intentosHoy, ultimoIntentoTs, ahora = Date.now() } = args;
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
