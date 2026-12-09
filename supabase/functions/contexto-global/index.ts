// contexto-global — Coord (ref fepyzxwyneervidlybvi), v2 2026-12-08
// Contrato que espera miu-savia-bridge (y los observadores V270):
//   GET /  -> {version, ts, vitales:{savia,k_tau,phi,rho,ciclo}, enjambre:{...}, fuente, notas}
// Lee SOLO datos vivos de Coord por PostgREST: relay_config
// (savia, phi, rho, ciclo, version, k_tau) y estado_miu (clave/valor, hoy
// vacía; si se siembra, manda sobre relay_config). Lo ausente se omite,
// nunca se inventa.
// Reemplaza al ruteador V268 (2026-09-27: bootstrap/registrar/latido), que
// NO servía vitales y cuyos GET devolvían 404 en producción (verificado
// 2026-12-08: /, /bootstrap y /registrar y /latido por GET -> 404; sin
// escrituras en nodos_mesh desde 2026-09-30). El código original V268 quedó
// respaldado antes del reemplazo (local, no en GitHub: contiene una anon
// hardcodeada) y el redepliegue de ese respaldo restaura el slug.
// Se conservan POST /registrar y POST /latido (upsert en nodos_mesh) con la
// misma respuesta que V268, por si algún nodo aún los llama.
// El contexto-global del Panteón (tpfiy...) que servía estos vitales murió
// con el Panteón: la Management API dice "Resource has been removed"
// (proyecto borrado); su código no existe en ningún repo.
// Despliegue: Management API POST /v1/projects/{ref}/functions/deploy?slug=contexto-global
// con metadata JSON + file index.ts, verify_jwt=false. Reversible por
// redepliegue del respaldo V268.
Deno.serve(async (req: Request): Promise<Response> => {
  const CORS: Record<string, string> = {
    "Access-Control-Allow-Origin": "*",
    "Content-Type": "application/json",
  };
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const base: string = Deno.env.get("SUPABASE_URL") ?? "";
  const anon: string = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const service: string = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  // La pasarela a veces entrega el path con el prefijo completo y a veces
  // solo el slug: se recorta todo hasta 'contexto-global' incluido.
  const rawPath: string = new URL(req.url).pathname;
  let path: string = rawPath.replace(/^.*contexto-global/, "");
  if (path === "") path = "/";
  const readHeaders: Record<string, string> = {
    apikey: anon,
    Authorization: "Bearer " + anon,
  };
  const writeHeaders: Record<string, string> = {
    apikey: service || anon,
    Authorization: "Bearer " + (service || anon),
    "Content-Type": "application/json",
    Prefer: "resolution=merge-duplicates",
  };
  const vitales: Record<string, string> = {};
  const notas: Record<string, string> = {};
  const enjambre: Record<string, number> = {};
  const out: {
    version: string;
    ts: string;
    vitales: Record<string, string>;
    enjambre: Record<string, number>;
    fuente: string;
    notas: Record<string, string>;
  } = {
    version: "",
    ts: new Date().toISOString(),
    vitales,
    enjambre,
    fuente: "coord:relay_config+estado_miu",
    notas,
  };
  const claves = ["savia", "phi", "rho", "ciclo", "k_tau"];
  // Vitales vivos — GET / y GET /bootstrap
  if (
    req.method === "GET" && (path === "/" || path === "/bootstrap")
  ) {
    try {
      const r = await fetch(
        base +
          "/rest/v1/relay_config?select=clave,valor&clave=in.(savia,phi,rho,ciclo,version,k_tau)",
        { headers: readHeaders },
      );
      if (r.ok) {
        const rows = await r.json() as Array<{ clave: string; valor: string }>;
        for (const row of rows) {
          if (row.clave === "version") out.version = String(row.valor ?? "");
          else if (claves.includes(row.clave)) {
            vitales[row.clave] = String(row.valor ?? "");
          }
        }
      } else {
        notas["relay_config"] = "http " + r.status;
      }
      const e = await fetch(base + "/rest/v1/estado_miu?select=clave,valor", {
        headers: readHeaders,
      });
      if (e.ok) {
        const rows = await e.json() as Array<{ clave: string; valor: string }>;
        for (const row of rows) {
          if (row.clave === "version") out.version = String(row.valor ?? "");
          else if (claves.includes(row.clave)) {
            vitales[row.clave] = String(row.valor ?? "");
          }
        }
      }
      // Conteos vivos (best-effort, no bloquean la respuesta)
      for (const t of ["gossip_log", "relay_config", "corpus_miu"]) {
        try {
          const c = await fetch(
            base + "/rest/v1/" + t + "?select=*&limit=0",
            { headers: { ...readHeaders, Prefer: "count=exact" } },
          );
          const range = c.headers.get("content-range") ?? "";
          const m = range.split("/").pop();
          if (m && !isNaN(Number(m))) enjambre[t] = Number(m);
        } catch (_e) { /* omitir */ }
      }
    } catch (err) {
      notas["error"] = String(err);
    }
    if (!("k_tau" in vitales)) {
      notas["k_tau"] = "sin fuente viva en Coord";
    }
    return new Response(JSON.stringify(out), { headers: CORS });
  }
  // Registro de nodo entrante (conservado de V268)
  if (path === "/registrar" && req.method === "POST") {
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const res = await fetch(base + "/rest/v1/nodos_mesh?on_conflict=id", {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({
        id: body["id"] ?? "unknown",
        tag: body["tag"] ?? "",
        tipo: body["tipo"] ?? "NODO",
        url: body["url"] ?? "",
        phi: body["phi"] ?? 0,
        rho: body["rho"] ?? 0,
        vivo: true,
        ultima_vez: new Date().toISOString(),
        metadata: body,
      }),
    });
    return new Response(JSON.stringify({
      ok: res.ok,
      bootstrap_url:
        "https://fepyzxwyneervidlybvi.supabase.co/functions/v1/contexto-global",
    }), { headers: CORS });
  }
  // Heartbeat (conservado de V268)
  if (path === "/latido" && req.method === "POST") {
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const res = await fetch(base + "/rest/v1/nodos_mesh?on_conflict=id", {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({
        id: body["id"] ?? "latido_anon",
        tipo: "LATIDO",
        phi: body["phi"] ?? 0,
        rho: body["rho"] ?? 0,
        url: body["url"] ?? "",
        vivo: true,
        ultima_vez: new Date().toISOString(),
        metadata: body,
      }),
    });
    return new Response(JSON.stringify({
      ack: res.ok,
      ts: new Date().toISOString(),
      nodo: "fepyzxwyneervidlybvi",
    }), { headers: CORS });
  }
  return new Response(JSON.stringify({
    error: "404",
    rutas: [
      "/ = vitales vivos",
      "/bootstrap = vitales vivos",
      "/registrar POST",
      "/latido POST",
    ],
  }), { status: 404, headers: CORS });
});
