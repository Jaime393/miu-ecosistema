// evaluador-admision v2 — clasifica de verdad (E3, 2026-12-07)
// Solo lee gossip_log, calcula M29-bis, escribe k_i_* + evidence_level
// SIN mensajes, SIN tareas, SIN decisiones de admision, SIN cascada
// Cambios v2 vs v1:
//  - k_i_estado diferencia: evaluado_senal / evaluado_ruido_operativo /
//    evaluado_descartable (v1: siempre evaluado_observacional)
//  - confianza_evaluacion variable por rama explicita (v1: 0.55 fijo)
//  - evidence_level se escribe (0/1/2) con la razon en k_i_metodo
//    (v1: nunca se escribia, quedaba NULL)
//  - tope de lote 50 -> 300; actualizaciones en paralelo por tandas de 20
//  - solo toca filas k_i_estado='no_evaluado': lo ya evaluado no se reescribe
//  - parche 2026-12-07: rama 4b patron_ruido (ciclo/heartbeat/latido/
//    sync_/dispatch_/guardian/gk_/push_/test_) — los tipos de chachara
//    no listados en TIPOS_RUIDO caian en tipo_no_clasificado con evidence 0
// PAG-01 / M29-bis — Columnas: k_i_transfer, k_i_metodo, k_i_estado,
//   evaluado_en, confianza_evaluacion, evidence_level
import { serve } from "https://deno.land/std@0.168.0/http/server.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Content-Type": "application/json"
}

const NODOS_CONOCIDOS = [
  "gossip-autonomo", "nutriente-total", "mesh-autonomo",
  "oracle-ask", "n8n-miu-pulso", "github-actions",
  "relay-health", "ojos-y-manos", "nodo_voz"
]

// Chachara maquina->maquina: latidos, ciclos, guardianes, gk
const TIPOS_RUIDO = new Set([
  "heartbeat_sustrato", "latido_metabolico", "ciclo_venice",
  "ciclo_disparado", "ciclo_gas", "ciclo_guardian",
  "guardian_rutas_ciclo", "guardian_recoger",
  "gk_observa", "gk_cosecha", "gk_distribuye", "nodo_auto_registrado"
])

// Tipos que llevan decision o metrica: veredictos, metricas, limpieza, pulsos
const TIPOS_SENAL = new Set([
  "tokens_veredicto", "metricas_eficiencia", "gk_limpieza",
  "pulso_enviado", "metricas_flujo", "tokens_estado"
])

// M29-bis: 5 componentes de k_i_transfer (identico a v1)
function calcularM29bis(evento: Record<string, unknown>): number {
  const tiene_origen = evento.origen ? 0.8 : 0.3
  const tiene_tipo = evento.tipo ? 0.9 : 0.4
  const tau_relevancia = (tiene_origen + tiene_tipo) / 2
  const sigma_coherencia = evento.thread_id ? 0.85 : 0.5
  const nu_novedad = 0.65
  const origen_str = String(evento.source_node ?? evento.origen ?? "")
  const phi_procedencia = NODOS_CONOCIDOS.some(n => origen_str.includes(n)) ? 0.9 : 0.45
  const ev_raw = Number(evento.evidence_level ?? 0)
  const epsilon_impacto = Math.min(1, 0.35 + ev_raw * 0.3)
  const k_i = (
    tau_relevancia    * 0.25 +
    sigma_coherencia  * 0.25 +
    nu_novedad        * 0.20 +
    phi_procedencia   * 0.20 +
    epsilon_impacto   * 0.10
  )
  return Math.round(k_i * 1000) / 1000
}

// Clasificador v2 — reglas explicitas, en orden. Devuelve estado, nivel de
// evidencia (0 sin evidencia, 1 inferida por tipo/hilo/nodo, 2 directa) y
// confianza variable por rama. La razon queda en k_i_metodo.
function clasificar(evento: Record<string, unknown>): {
  estado: string
  evidence: number
  confianza: number
  razon: string
} {
  const tipo = String(evento.tipo ?? "")
  const origen = String(evento.origen ?? "")
  const payload = (evento.payload ?? {}) as Record<string, unknown>
  const n_claves = Object.keys(payload).length
  const tiene_hilo = !!evento.thread_id
  const origen_str = String(evento.source_node ?? evento.origen ?? "")
  const nodo_conocido = NODOS_CONOCIDOS.some(n => origen_str.includes(n))
  const ev_in = Number(evento.evidence_level ?? 0)

  // 1. Vacio: sin origen, sin tipo, sin payload -> descartable
  if (!origen && !tipo && n_claves === 0) {
    return { estado: "evaluado_descartable", evidence: 0, confianza: 0.30, razon: "vacio_sin_origen_tipo_payload" }
  }
  // 2. Senal directa: tipo de decision/metrica, o evidence_level de entrada >= 1
  if (TIPOS_SENAL.has(tipo)) {
    return { estado: "evaluado_senal", evidence: 2, confianza: 0.85, razon: "tipo_senal:" + tipo }
  }
  if (ev_in >= 1) {
    return { estado: "evaluado_senal", evidence: 2, confianza: 0.85, razon: "evidence_level_entrada>=1" }
  }
  // 3. Senal inferida: hilo causal + nodo conocido
  if (tiene_hilo && nodo_conocido) {
    return { estado: "evaluado_senal", evidence: 1, confianza: 0.70, razon: "hilo+nodo_conocido" }
  }
  // 4. Ruido operativo por tipo conocido
  if (TIPOS_RUIDO.has(tipo)) {
    return { estado: "evaluado_ruido_operativo", evidence: 1, confianza: 0.65, razon: "tipo_ruido:" + tipo }
  }
  // 4b. Ruido operativo por patron: la chachara maquina->maquina usa
  // prefijos estables (ciclo, heartbeat, latido, sync, dispatch, guardian,
  // gk, push, test). Sin este patron, tipos como ciclo_rotator o
  // sync_estado caian en "tipo_no_clasificado" con evidence 0 aunque su
  // tipo mismo dice que es chachara.
  const PATRONES_RUIDO = ["ciclo", "heartbeat", "latido", "sync_", "dispatch_", "guardian", "gk_", "push_", "test_"]
  if (PATRONES_RUIDO.some(p => tipo.includes(p))) {
    return { estado: "evaluado_ruido_operativo", evidence: 1, confianza: 0.65, razon: "patron_ruido:" + tipo }
  }
  // 5. Hilo sin nodo conocido: senal debil
  if (tiene_hilo) {
    return { estado: "evaluado_senal", evidence: 1, confianza: 0.60, razon: "hilo_sin_nodo" }
  }
  // 6. Nodo conocido sin hilo: chachara de nodo
  if (nodo_conocido) {
    return { estado: "evaluado_ruido_operativo", evidence: 1, confianza: 0.55, razon: "nodo_conocido_sin_hilo" }
  }
  // 7. Resto: tipo no clasificado, sin hilo ni nodo
  return { estado: "evaluado_ruido_operativo", evidence: 0, confianza: 0.40, razon: "tipo_no_clasificado" }
}

const LOTE_MAX = 300
const TANDA_PARALELO = 20

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS })

  const SUPA_URL = Deno.env.get("SUPABASE_URL")
  const SUPA_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")
  if (!SUPA_URL || !SUPA_KEY) {
    return Response.json({ ok: false, error: "env_missing" }, { status: 500, headers: CORS })
  }

  const supabase = createClient(SUPA_URL, SUPA_KEY)
  const ts = new Date().toISOString()
  const url = new URL(req.url)
  const id   = url.searchParams.get("id")
  const lim  = Math.min(LOTE_MAX, parseInt(url.searchParams.get("limite") ?? "10"))

  // Seleccionar eventos no evaluados (o uno especifico por id)
  let q = supabase
    .from("gossip_log")
    .select("id, origen, tipo, thread_id, source_node, evidence_level, payload, k_i_estado")

  q = id
    ? q.eq("id", id)
    : q.eq("k_i_estado", "no_evaluado").limit(lim).order("created_at", { ascending: true })

  const { data: eventos, error: readErr } = await q
  if (readErr) return Response.json({ ok: false, error: readErr.message, ts }, { status: 500, headers: CORS })
  if (!eventos?.length) return Response.json({ ok: true, evaluados: 0, ts, version: "evaluador-admision-v2" }, { headers: CORS })

  const estados: Record<string, number> = {}
  const resultados: Array<{ id: unknown; k_i_transfer: number; estado: string; ok: boolean }> = []

  // Actualizaciones en paralelo por tandas (v1 era secuencial: 1 UPDATE por fila)
  for (let i = 0; i < eventos.length; i += TANDA_PARALELO) {
    const tanda = eventos.slice(i, i + TANDA_PARALELO)
    const hechos = await Promise.all(tanda.map(async (evento) => {
      const k_i_transfer = calcularM29bis(evento)
      const { estado, evidence, confianza, razon } = clasificar(evento)
      const { error: upErr } = await supabase
        .from("gossip_log")
        .update({
          k_i_transfer,
          k_i_metodo: "m29bis-v2:" + razon,
          k_i_estado: estado,
          evaluado_en: ts,
          confianza_evaluacion: confianza,
          evidence_level: evidence
        })
        .eq("id", evento.id)
      return { id: evento.id, k_i_transfer, estado, ok: !upErr }
    }))
    for (const r of hechos) {
      resultados.push(r)
      if (r.ok) estados[r.estado] = (estados[r.estado] ?? 0) + 1
    }
  }

  return Response.json({
    ok: true,
    ts,
    evaluados: resultados.length,
    estados,
    resultados,
    version: "evaluador-admision-v2",
    nota: "clasifica: senal / ruido_operativo / descartable; confianza variable; evidence_level 0/1/2"
  }, { headers: CORS })
})
