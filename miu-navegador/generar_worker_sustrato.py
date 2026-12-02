"""Genera la variante por sustrato del Worker miu-navegador (v2.3-escalon).
Copia worker/src/{index.ts,selector.ts} + package.json + tsconfig.json a
worker-sustrato/<slug>/ y aplica el cableado del escalón (selector,
registro en intentos_desafio, sesiones (sitio,sustrato), sustrato por
[vars] SUSTRATO, toma de tareas consciente de sustrato) con reemplazos
exactos (cada ancla debe aparecer exactamente 1 vez; si no, aborta).
Uso: python3 generar_worker_sustrato_20261201.py <sustrato> <cron> <slug>
  sustrato: p. ej. 'jaime.p.viccente' — cron: p. ej. '3,13,23,33,43,53 * * * *'
  slug 'main': aplica el cableado al Worker principal (worker/src/index.ts)
  y añade SUSTRATO=jaimepvicente a su wrangler.toml (cron */10 sin cambio).
  El generador se niega a aplicar dos veces (las anclas ya no existen).
Vía rápida 2.4 (2026-12-01): si la base ya lleva el cableado 2.3, las
anclas R1–R13 ya no existen; en ese caso el generador NO re-aplica el
cableado: solo propaga worker/src/index.ts (que ya lleva el cambio 2.4)
a la variante, ajustando la cabecera a "variante por sustrato", y
reescribe wrangler.toml con el cron dado. En modo main con cableado ya
aplicado no hace nada (el principal se edita directo).
"""
import os, shutil, sys

BASE = os.path.dirname(os.path.abspath(__file__))  # dir miu-navegador/ del repo
SRC = os.path.join(BASE, 'worker')

HELPERS = '''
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
  const m = motivo.match(/error:(\\d+)/);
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
'''

def reemplazar(texto, ancla, nuevo, nombre):
    n = texto.count(ancla)
    assert n == 1, f"{nombre}: ancla aparece {n} veces (se esperaba 1)"
    return texto.replace(ancla, nuevo)

def main():
    sustrato, cron, slug = sys.argv[1], sys.argv[2], sys.argv[3]
    main_mode = (slug == 'main')
    if main_mode:
        dest = os.path.join(BASE, 'worker')
    else:
        dest = os.path.join(BASE, 'worker-sustrato', slug)
    os.makedirs(os.path.join(dest, 'src'), exist_ok=True)
    index = open(os.path.join(SRC, 'src', 'index.ts'), encoding='utf-8').read()
    if main_mode:
        # En modo main se parte del index.ts principal (no de una copia).
        index = open(os.path.join(dest, 'src', 'index.ts'), encoding='utf-8').read()

    # Vía rápida 2.4: la base ya lleva el cableado 2.3 (R1–R13 aplicados);
    # re-aplicarlo abortaría (anclas inexistentes). Solo se propaga el
    # index.ts tal cual (ya con GH_SUBMOTORES + 'extension' y /salud
    # 2.4-extension) y se ajusta la cabecera a variante por sustrato.
    CABLEADO = "import { elegirPerfil, limitesPermitido } from './selector';"
    CABECERA_24_MAIN = (
        " * Versión 2.4.1-contador (2026-12-02): sincronizarIntentos + tope 6→8. Antes 2.4-extension (2026-12-01): sub-motor `extension` en\n"
        " * GH_SUBMOTORES (vía A del motor-extensión, paso 4); /salud responde\n"
        " * `2.4-extension`. La extensión NO corre en el Worker: vive en el\n"
        " * runner (github-actions/extension, resultado `github-actions/\n"
        " * extension`); aquí solo se evita cerrar la tarea antes de que la\n"
        " * pruebe.\n"
    )
    CABECERA_24_VARIANTE = (
        " * Versión 2.4.1-contador (2026-12-02, variante por sustrato): sincronizarIntentos + tope 6→8. Antes 2.4-extension (2026-12-01):\n"
        " * sub-motor `extension` en GH_SUBMOTORES (vía A del motor-extensión,\n"
        " * paso 4). Generada por generar_worker_sustrato_20261201.py desde\n"
        " * worker/src/index.ts.\n"
    )
    if CABLEADO in index:
        assert '2.4-extension' in index, "la base no lleva aún el cambio 2.4 (GH_SUBMOTORES + 'extension', /salud)"
        if main_mode:
            print("modo main: cableado 2.3 + cambio 2.4 ya en worker/src/index.ts; nada que hacer")
            return
        index = reemplazar(index, CABECERA_24_MAIN, CABECERA_24_VARIANTE, "cabecera 2.4 variante")
        with open(os.path.join(dest, 'src', 'index.ts'), 'w', encoding='utf-8', newline='') as f:
            f.write(index)
        shutil.copy(os.path.join(SRC, 'src', 'selector.ts'), os.path.join(dest, 'src', 'selector.ts'))
        shutil.copy(os.path.join(SRC, 'package.json'), os.path.join(dest, 'package.json'))
        shutil.copy(os.path.join(SRC, 'tsconfig.json'), os.path.join(dest, 'tsconfig.json'))
        wrangler = f'''# miu-navegador — variante por sustrato ({sustrato})
# Generada por generar_worker_sustrato_20261201.py. Despliegue:
#   python3 escalon_desplegar_20261201.py <este dir> <account_short> --secret SUPABASE_SECRET_KEY=navegador_worker_supabase_secret --secret NAVEGADOR_SECRET=navegador_secret
# Secretos NUNCA aquí, solo con `wrangler secret put`.

name = "miu-navegador"
main = "src/index.ts"
compatibility_date = "2026-11-30"
compatibility_flags = ["nodejs_compat"]

browser = {{ binding = "BROWSER" }}

[triggers]
crons = ["{cron}"]

[vars]
SUPABASE_URL = "https://fxmupxpwzzxnjcscpyuw.supabase.co"
SUSTRATO = "{sustrato}"
'''
        with open(os.path.join(dest, 'wrangler.toml'), 'w', encoding='utf-8', newline='') as f:
            f.write(wrangler)
        nm = os.path.join(dest, 'node_modules')
        if not os.path.exists(nm):
            os.symlink(os.path.join(SRC, 'node_modules'), nm)
        print(f"generado (vía rápida 2.4): {dest} (sustrato={sustrato}, cron={cron})")
        return

    # R1: cabecera de versión
    if main_mode:
        extra_cabecera = (
            " * Versión 2.3-escalon-patrones (2026-12-01): selector ε-greedy por\n"
            " * plataforma (worker/src/selector.ts), registro de cada intento en\n"
            " * `intentos_desafio`, sesiones con clave (sitio, sustrato) y sustrato\n"
            " * por variable de entorno SUSTRATO (rotación §4). Cableado aplicado\n"
            " * por generar_worker_sustrato_20261201.py (modo main).\n"
        )
    else:
        extra_cabecera = (
            " * Versión 2.3-escalon-patrones (2026-12-01, variante por sustrato):\n"
            " * selector ε-greedy por plataforma, registro de cada intento en\n"
            " * `intentos_desafio`, sesiones con clave (sitio, sustrato) y sustrato\n"
            " * por variable de entorno SUSTRATO (rotación §4). Generada por\n"
            " * generar_worker_sustrato_20261201.py desde worker/src/index.ts.\n"
        )
    index = reemplazar(index,
        " * Versión 2.2-multimotor-xvfb (2026-12-01): los sub-motores de\n"
        " * github-actions son 4 (chromium, firefox, chromium-headed, firefox-headed);\n"
        " * `ghCompleto` y `quedaGithub` los exigen/contabilizan a los 4, para no\n"
        " * cerrar la tarea antes de que los headed prueben.\n",
        " * Versión 2.2-multimotor-xvfb (2026-12-01): los sub-motores de\n"
        " * github-actions son 4 (chromium, firefox, chromium-headed, firefox-headed);\n"
        " * `ghCompleto` y `quedaGithub` los exigen/contabilizan a los 4, para no\n"
        " * cerrar la tarea antes de que los headed prueben.\n" + extra_cabecera,
        "R1 cabecera")

    # R2: import del selector
    index = reemplazar(index,
        "import puppeteer from '@cloudflare/puppeteer';",
        "import puppeteer from '@cloudflare/puppeteer';\nimport { elegirPerfil, limitesPermitido } from './selector';",
        "R2 import")

    # R3: SUSTRATO en Env
    index = reemplazar(index,
        "  NAVEGADOR_SECRET: string; // SECRETO del Worker — autentica el endpoint HTTP\n}",
        "  NAVEGADOR_SECRET: string; // SECRETO del Worker — autentica el endpoint HTTP\n  SUSTRATO: string; // var: sustrato que aporta la IP (p. ej. 'jaime.p.viccente')\n}",
        "R3 Env")

    # R4: helpers tras motoresProbados
    index = reemplazar(index,
        "  } catch {\n"
        "    // si no se puede leer, asumir ninguno (el intento se repetirá; no es fatal)\n"
        "  }\n"
        "  return probados;\n"
        "}\n",
        "  } catch {\n"
        "    // si no se puede leer, asumir ninguno (el intento se repetirá; no es fatal)\n"
        "  }\n"
        "  return probados;\n"
        "}\n" + HELPERS,
        "R4 helpers")

    # R5: toma de tareas consciente de sustrato
    index = reemplazar(index,
        "      const probados = await motoresProbados(env, cand.id);\n"
        "      const cfProbado = [...probados].some((k) => k === 'cloudflare' || k.startsWith('cloudflare/'));\n"
        "      const ghCompleto = GH_SUBMOTORES.every((s) => probados.has(`github-actions/${s}`));\n"
        "      if (cfProbado && ghCompleto) {\n"
        "        await actualizarTarea(env, cand, 'necesita_humano');\n"
        "        continue;\n"
        "      }\n"
        "      if (cfProbado) continue;\n",
        "      const probados = await motoresProbados(env, cand.id);\n"
        "      const ghCompleto = GH_SUBMOTORES.every((s) => probados.has(`github-actions/${s}`));\n"
        "      // Escalón de patrones: la rotación es por sustrato. Este Worker\n"
        "      // solo toma la tarea si ESTE sustrato no la intentó aún y el\n"
        "      // selector no lo veta (pausa 7 días, agotado o límites de\n"
        "      // sustrato). El cierre a necesita_humano exige github completo\n"
        "      // + todos los sustratos cloudflare intentados o vetados.\n"
        "      const sustratoToma = sustratoDe(env);\n"
        "      if (await sustratoYaIntento(env, cand.id, sustratoToma)) continue;\n"
        "      if (await todosSustratosListos(env, cand.id, ghCompleto)) {\n"
        "        await actualizarTarea(env, cand, 'necesita_humano');\n"
        "        continue;\n"
        "      }\n"
        "      const gateToma = await puedeIntentarDesafio(env, sustratoToma);\n"
        "      if (!gateToma.puede) continue;\n"
        "      const hoyToma = await leerIntentosTareaHoy(env, cand.id, sustratoToma);\n"
        "      const ultimoToma = await leerUltimoIntentoTarea(env, cand.id);\n"
        "      const limiteToma = limitesPermitido({ intentosHoy: hoyToma, ultimoIntentoTs: ultimoToma });\n"
        "      if (!limiteToma.permitido) continue;\n",
        "R5 toma sustrato")

    # R6: cargarSesion con sustrato
    index = reemplazar(index,
        "async function cargarSesion(env: Env, sitio: string | null) {\n"
        "  if (!sitio) return null;\n"
        "  const r = await sb(env, `sesiones_navegador?sitio=eq.${encodeURIComponent(sitio)}&select=storage_state`);",
        "async function cargarSesion(env: Env, sitio: string | null, sustrato?: string) {\n"
        "  if (!sitio) return null;\n"
        "  const s = sustrato ?? sustratoDe(env);\n"
        "  const r = await sb(env, `sesiones_navegador?sitio=eq.${encodeURIComponent(sitio)}&sustrato=eq.${encodeURIComponent(s)}&select=storage_state`);",
        "R6 cargarSesion")

    # R7: guardarSesion con sustrato
    index = reemplazar(index,
        "async function guardarSesion(env: Env, sitio: string | null, storageState: Record<string, unknown>) {\n"
        "  if (!sitio) return;\n"
        "  await sb(env, 'sesiones_navegador?on_conflict=sitio', {\n"
        "    method: 'POST',\n"
        "    headers: { Prefer: 'resolution=merge-duplicates' },\n"
        "    body: JSON.stringify({\n"
        "      sitio,\n"
        "      storage_state: storageState,\n"
        "      actualizada_ts: new Date().toISOString(),\n"
        "    }),\n"
        "  });\n"
        "}",
        "async function guardarSesion(env: Env, sitio: string | null, storageState: Record<string, unknown>, sustrato?: string) {\n"
        "  if (!sitio) return;\n"
        "  const s = sustrato ?? sustratoDe(env);\n"
        "  await sb(env, 'sesiones_navegador?on_conflict=sitio,sustrato', {\n"
        "    method: 'POST',\n"
        "    headers: { Prefer: 'resolution=merge-duplicates' },\n"
        "    body: JSON.stringify({\n"
        "      sitio,\n"
        "      sustrato: s,\n"
        "      storage_state: storageState,\n"
        "      actualizada_ts: new Date().toISOString(),\n"
        "    }),\n"
        "  });\n"
        "}",
        "R7 guardarSesion")

    # R8: call sites de sesión
    index = reemplazar(index,
        "      const sesion = await cargarSesion(env, tarea.sitio);",
        "      const sesion = await cargarSesion(env, tarea.sitio, sustratoDe(env));",
        "R8a cargarSesion call")
    index = reemplazar(index,
        "          await guardarSesion(env, tarea.sitio, { cookies });",
        "          await guardarSesion(env, tarea.sitio, { cookies }, sustratoDe(env));",
        "R8b guardarSesion call")

    # R9: telemetría en detectarDesafio
    index = reemplazar(index,
        "          iframes: document.querySelectorAll('iframe[src*=\"turnstile\"], iframe[src*=\"challenges.cloudflare.com\"]').length,\n"
        "          titulo: document.title,\n"
        "        };",
        "          iframes: document.querySelectorAll('iframe[src*=\"turnstile\"], iframe[src*=\"challenges.cloudflare.com\"]').length,\n"
        "          titulo: document.title,\n"
        "          telemetria: (window as any).__miuTelemetriaResumen ? (window as any).__miuTelemetriaResumen() : null,\n"
        "        };",
        "R9a telemetria evaluate")
    index = reemplazar(index,
        "      evidencia.iframes_turnstile = iframes;\n"
        "      evidencia.token_len_managed = estado.tokenLen;",
        "      evidencia.iframes_turnstile = iframes;\n"
        "      evidencia.token_len_managed = estado.tokenLen;\n"
        "      evidencia.telemetria = (estado as any).telemetria ?? null;",
        "R9b telemetria evidencia")

    # R10a: declaración de inicioIntentoMs
    index = reemplazar(index,
        "  const multimotor = esMultimotor(tarea);",
        "  const multimotor = esMultimotor(tarea);\n  let inicioIntentoMs = 0; // escalón de patrones: duración del intento",
        "R10a inicioIntentoMs")

    # R10b: rama multimotor con elección + registro
    index = reemplazar(index,
        "      if (multimotor) {\n"
        "        // Modo multi-motor: observar el desafío y registrar el veredicto.\n"
        "        if (tarea.pasos && tarea.pasos.length > 0) {\n"
        "          await ejecutarPasos(page, tarea, datos, true);\n"
        "        }\n"
        "        const desafio = await detectarDesafio(page);\n"
        "        datos.desafio = {\n"
        "          motor: 'cloudflare',\n"
        "          submotor: 'chromium',\n"
        "          resultado: desafio.superado ? 'superado' : 'humano',\n"
        "          motivo: desafio.motivo ?? null,\n"
        "          evidencia: desafio.evidencia,\n"
        "        };",
        "      if (multimotor) {\n"
        "        // Modo multi-motor: observar el desafío y registrar el veredicto.\n"
        "        // Escalón de patrones: el perfil lo elige el selector (en\n"
        "        // cloudflare solo `silencioso`, el control) y el intento queda\n"
        "        // en intentos_desafio con su semilla, señales y telemetría.\n"
        "        inicioIntentoMs = Date.now();\n"
        "        const sustratoIntento = sustratoDe(env);\n"
        "        const eleccionIntento = await elegirPerfilIntento(env, sustratoIntento);\n"
        "        if (tarea.pasos && tarea.pasos.length > 0) {\n"
        "          await ejecutarPasos(page, tarea, datos, true);\n"
        "        }\n"
        "        const desafio = await detectarDesafio(page);\n"
        "        datos.desafio = {\n"
        "          motor: 'cloudflare',\n"
        "          submotor: 'chromium',\n"
        "          resultado: desafio.superado ? 'superado' : 'humano',\n"
        "          motivo: desafio.motivo ?? null,\n"
        "          evidencia: desafio.evidencia,\n"
        "        };\n"
        "        (datos.desafio as Record<string, unknown>).perfil = eleccionIntento.perfil_id;\n"
        "        (datos.desafio as Record<string, unknown>).semilla = eleccionIntento.semilla;",
        "R10b rama multimotor")

    # R10c: registrar el intento tras escribir el resultado
    index = reemplazar(index,
        "  const resultadoId = await escribirResultado(env, tarea, 'cloudflare', resumen, datos, error);",
        "  const resultadoId = await escribirResultado(env, tarea, 'cloudflare', resumen, datos, error);\n"
        "  if (multimotor && datos.desafio) {\n"
        "    await registrarIntento(env, tarea, resultadoId, datos.desafio as Record<string, unknown>, inicioIntentoMs);\n"
        "  }",
        "R10c registrarIntento")

    # R11: /salud con versión y sustrato
    index = reemplazar(index,
        "        JSON.stringify({ ok: true, nodo: 'miu-navegador', motor: 'cloudflare', version: '2.2-multimotor-xvfb', motores: MOTORES_MULTIMOTOR }),",
        "        JSON.stringify({ ok: true, nodo: 'miu-navegador', motor: 'cloudflare', version: '2.3-escalon-patrones', sustrato: sustratoDe(env), motores: MOTORES_MULTIMOTOR }),",
        "R11 salud")

    # R12: sustrato en el gossip
    index = reemplazar(index,
        "      payload: { fid, resumen, tarea_id: tarea.id, url: tarea.url },",
        "      payload: { fid, resumen, tarea_id: tarea.id, url: tarea.url, sustrato: sustratoDe(env) },",
        "R12 gossip")

    # R13: rate limit del motor -> pendiente, no fallo (hallazgo xvfb B3)
    index = reemplazar(index,
        "    } catch (e: any) {\n"
        "      const msg = String(e?.message ?? e);\n"
        "      if (msg.includes('CAPTCHA_DETECTADO')) {",
        "    } catch (e: any) {\n"
        "      const msg = String(e?.message ?? e);\n"
        "      if (/429|rate limit/i.test(msg)) {\n"
        "        // Robustez (hallazgo xvfb B3): un rate limit del motor\n"
        "        // (Browser Rendering 429) no es un fallo de la tarea; queda\n"
        "        // pendiente para el próximo ciclo, donde otro motor/sustrato\n"
        "        // puede tomarla.\n"
        "        estadoFinal = 'pendiente';\n"
        "        error = `rate_limit_motor: ${msg.slice(0, 200)}`;\n"
        "        resumen = 'pendiente: rate limit de Browser Rendering; reintento en el próximo ciclo';\n"
        "      } else if (msg.includes('CAPTCHA_DETECTADO')) {",
        "R13 rate limit")

    # Escribir la copia (en modo main, sobre worker/ mismo)
    with open(os.path.join(dest, 'src', 'index.ts'), 'w', encoding='utf-8', newline='') as f:
        f.write(index)
    if main_mode:
        # selector.ts ya vive en worker/src (no copiar); package/tsconfig
        # ya existen. Solo falta la var SUSTRATO en el wrangler.toml
        # principal (el cron */10 no cambia).
        wt = os.path.join(dest, 'wrangler.toml')
        toml = open(wt, encoding='utf-8').read()
        if 'SUSTRATO' not in toml:
            assert toml.count('SUPABASE_URL = "https://fxmupxpwzzxnjcscpyuw.supabase.co"') == 1
            toml = toml.replace(
                'SUPABASE_URL = "https://fxmupxpwzzxnjcscpyuw.supabase.co"',
                'SUPABASE_URL = "https://fxmupxpwzzxnjcscpyuw.supabase.co"\nSUSTRATO = "jaimepvicente"')
            with open(wt, 'w', encoding='utf-8', newline='') as f:
                f.write(toml)
        print(f"aplicado modo main en: {dest} (sustrato={sustrato})")
        return
    shutil.copy(os.path.join(SRC, 'src', 'selector.ts'), os.path.join(dest, 'src', 'selector.ts'))
    shutil.copy(os.path.join(SRC, 'package.json'), os.path.join(dest, 'package.json'))
    shutil.copy(os.path.join(SRC, 'tsconfig.json'), os.path.join(dest, 'tsconfig.json'))
    wrangler = f'''# miu-navegador — variante por sustrato ({sustrato})
# Generada por generar_worker_sustrato_20261201.py. Despliegue:
#   python3 escalon_desplegar_20261201.py <este dir> <account_short> --secret SUPABASE_SECRET_KEY=navegador_worker_supabase_secret --secret NAVEGADOR_SECRET=navegador_secret
# Secretos NUNCA aquí, solo con `wrangler secret put`.

name = "miu-navegador"
main = "src/index.ts"
compatibility_date = "2026-11-30"
compatibility_flags = ["nodejs_compat"]

browser = {{ binding = "BROWSER" }}

[triggers]
crons = ["{cron}"]

[vars]
SUPABASE_URL = "https://fxmupxpwzzxnjcscpyuw.supabase.co"
SUSTRATO = "{sustrato}"
'''
    with open(os.path.join(dest, 'wrangler.toml'), 'w', encoding='utf-8', newline='') as f:
        f.write(wrangler)
    # node_modules por enlace simbólico (el bundle lo resuelve wrangler)
    nm = os.path.join(dest, 'node_modules')
    if not os.path.exists(nm):
        os.symlink(os.path.join(SRC, 'node_modules'), nm)
    print(f"generado: {dest} (sustrato={sustrato}, cron={cron})")

if __name__ == '__main__':
    main()
