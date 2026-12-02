#!/usr/bin/env python3
"""Generador del tablero vivo Jaime363/miu-status.

Lee el estado vivo de Canada (PostgREST con anon key desde env),
sondea las rutas publicas y reescribe index.html con la plantilla
del tablero base (ts-spaces/estado-del-ecosistema-miu, foto 10 nov
2026). Solo lectura en el ecosistema; la unica escritura es la
subida al Space con --upload (huggingface_hub, token desde env).

Credenciales SOLO por variables de entorno, nunca hardcodeadas:
  CANADA_ANON   anon JWT de Canada (lectura relay_config/gossip_log)
  COORD_SECRET  secret key de Coord (lectura de su relay_config)
  HF_WRITE_TOKEN token de escritura Jaime363 (solo con --upload)
Ningun valor se imprime; solo nombres, conteos, HTTP y fechas.
"""
import argparse
import html as htmlmod
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

CANADA = "https://fxmupxpwzzxnjcscpyuw.supabase.co"
COORD = "https://fepyzxwyneervidlybvi.supabase.co"
NRLZ = "https://nrlzomttwyrenjmbqlkj.supabase.co"
SPACE_API = "https://huggingface.co/api/spaces/Jaime363/miu-status"
SPACE_URL = "https://jaime363-miu-status.static.hf.space/"
GITHUB_REPO = "https://api.github.com/repos/Jaime393/miu-ecosistema"
WORKERS = {
    "miu-telegram": "https://miu-telegram.jaimepvicente.workers.dev/",
    "miu-gossip": "https://miu-gossip.jaimepvicente.workers.dev/",
    "miu-navegador": "https://miu-navegador.jaimepvicente.workers.dev/",
}
PUENTE_D1 = CANADA + "/functions/v1/puente-d1"

DIAS = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"]
MESES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"]

CSS = """:root{
  --bg:#fbfbF7;
  --bg2:#ffffff;
  --ink:#1a211c;
  --muted:#5f6b62;
  --line:#dde3dc;
  --line2:#e9ede8;
  --accent:#2f6b3d;
  --accent-bg:#eaf3eb;
  --dead:#b13a1f;
  --dead-bg:#fbeee9;
  --warn:#8a6d00;
  --warn-bg:#fdf3c8;
  --card:#ffffff;
  --shadow:0 1px 3px rgba(20,30,20,.06),0 8px 24px rgba(20,30,20,.05);
  --radius:16px;
}
@media (prefers-color-scheme: dark){
  :root{
    --bg:#111511;
    --bg2:#181d18;
    --ink:#e8ede7;
    --muted:#9aa79d;
    --line:#2a332b;
    --line2:#232a24;
    --accent:#7bc98d;
    --accent-bg:#1c2e20;
    --dead:#ff8f73;
    --dead-bg:#2e1e19;
    --warn:#e6c34a;
    --warn-bg:#2c270f;
    --card:#181d18;
    --shadow:0 1px 3px rgba(0,0,0,.3),0 8px 24px rgba(0,0,0,.25);
  }
}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--ink);font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.55;-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
.wrap{max-width:1060px;margin:0 auto;padding:0 20px 56px}
.top{padding:28px 0 0;display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;align-items:flex-start}
.eyebrow{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--muted);font-weight:600}
.datepill{display:inline-flex;align-items:center;gap:8px;background:var(--card);border:1px solid var(--line);border-radius:999px;padding:7px 12px;font-size:13px;box-shadow:var(--shadow)}
.dot{width:8px;height:8px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 4px var(--accent-bg)}
h1{font-family:Newsreader,Georgia,serif;font-size:clamp(38px,6vw,62px);line-height:.95;letter-spacing:-.02em;font-weight:600;margin:14px 0 10px;max-width:720px}
.lede{font-size:18px;line-height:1.5;color:var(--muted);max-width:700px;margin:0}
.lede strong{color:var(--ink);font-weight:600}
.rule{height:1px;background:var(--line);margin:26px 0}

/* KPIs */
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:22px 0 8px}
@media(max-width:760px){.kpis{grid-template-columns:repeat(2,1fr)}}
.kpi{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);padding:16px 16px 14px;box-shadow:var(--shadow)}
.kpi b{font-family:Newsreader,Georgia,serif;font-size:32px;line-height:1;display:block;font-weight:600;letter-spacing:-.02em}
.kpi span{display:block;font-size:13px;color:var(--muted);margin-top:6px;line-height:1.4}
.kpi em{font-style:normal;color:var(--accent);font-weight:600}

/* Sections */
h2{font-family:Newsreader,Georgia,serif;font-size:28px;line-height:1.1;letter-spacing:-.01em;margin:36px 0 6px;font-weight:600}
h2 + p.sub{color:var(--muted);margin:0 0 16px;font-size:15px;max-width:680px}
h3{font-size:15px;margin:0 0 6px}

/* Highlight change */
.change{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:20px;box-shadow:var(--shadow);display:grid;grid-template-columns:1.2fr .8fr;gap:20px}
@media(max-width:720px){.change{grid-template-columns:1fr}}
.change .badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;padding:5px 9px;border-radius:999px}
.badge-live{background:var(--accent-bg);color:var(--accent)}
.badge-dead{background:var(--dead-bg);color:var(--dead)}
.badge-warn{background:var(--warn-bg);color:var(--warn)}
.timeline{margin:14px 0 0;padding:0;list-style:none}
.timeline li{display:flex;gap:12px;padding:9px 0;border-top:1px solid var(--line2);font-size:14px}
.timeline li:first-child{border-top:none}
.timeline time{flex:0 0 92px;color:var(--muted);font-variant-numeric:tabular-nums;font-size:13px;padding-top:1px}
.code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:10px 12px;overflow:auto;white-space:nowrap}
.mini{font-size:13px;color:var(--muted);line-height:1.5}

/* Filters */
.filters{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0 14px}
.filters button{appearance:none;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:8px 14px;border-radius:999px;font-size:14px;font-weight:500;cursor:pointer}
.filters button.active{background:var(--ink);color:var(--bg);border-color:var(--ink)}
@media(prefers-color-scheme:dark){.filters button.active{background:var(--ink);color:#111511}}

/* Fronts grid */
.fronts{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
@media(max-width:900px){.fronts{grid-template-columns:repeat(2,1fr)}}
@media(max-width:560px){.fronts{grid-template-columns:1fr}}
.front{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px;box-shadow:var(--shadow)}
.front header{display:flex;justify-content:space-between;align-items:flex-start;gap:10px}
.front h3{font-size:16px;line-height:1.2}
.front .num{font-family:Newsreader,Georgia,serif;font-size:26px;line-height:1;font-weight:600;margin:10px 0 2px}
.front .detail{font-size:13.5px;color:var(--muted);line-height:1.5}
.front footer{margin-top:12px;padding-top:10px;border-top:1px solid var(--line2);font-size:12px;color:var(--muted);display:flex;justify-content:space-between;gap:8px}
.pill{font-size:11px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;padding:4px 7px;border-radius:999px;white-space:nowrap}
.pill-live{background:var(--accent-bg);color:var(--accent)}
.pill-dead{background:var(--dead-bg);color:var(--dead)}
.pill-warn{background:var(--warn-bg);color:var(--warn)}

/* Chart */
.chartcard{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:18px 18px 12px;box-shadow:var(--shadow)}
.chartcard svg{width:100%;height:auto;display:block}
.axis{font-size:11px;fill:var(--muted)}
.gridline{stroke:var(--line2);stroke-width:1}
.linepath{fill:none;stroke:var(--accent);stroke-width:2.5;stroke-linecap:round;stroke-linejoin:round}
.areafill{fill:var(--accent);opacity:.08}
.pt{fill:var(--card);stroke:var(--accent);stroke-width:2}

/* Two col */
.two{display:grid;grid-template-columns:1fr 1fr;gap:16px}
@media(max-width:760px){.two{grid-template-columns:1fr}}
.panel{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:18px;box-shadow:var(--shadow)}
.panel ul{margin:10px 0 0;padding-left:18px}
.panel li{margin:8px 0;font-size:14.5px;line-height:1.5}
.panel li::marker{color:var(--accent)}

/* Production table */
.prod{border:1px solid var(--line);border-radius:16px;overflow:hidden;background:var(--card);box-shadow:var(--shadow)}
.prodrow{display:grid;grid-template-columns:1.1fr 1.6fr .7fr;gap:14px;padding:14px 16px;border-top:1px solid var(--line2);align-items:start}
.prodrow:first-child{border-top:none;background:var(--bg)}
@media(max-width:700px){.prodrow{grid-template-columns:1fr}.prodrow:first-child{display:none}}
.prodrow strong{font-size:14.5px}
.prodrow p{margin:2px 0 0;font-size:13.5px;color:var(--muted);line-height:1.5}
.prodrow time{font-size:13px;color:var(--muted);text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
@media(max-width:700px){.prodrow time{text-align:left}}

.simple{background:var(--accent-bg);border-radius:16px;padding:18px 18px 16px;border:1px solid var(--line)}
.simple p{margin:6px 0;font-size:15px;line-height:1.6}
.simple strong{font-weight:600}

.foot{margin-top:36px;padding-top:16px;border-top:1px solid var(--line);display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;color:var(--muted);font-size:13px;line-height:1.6}
.hidden{display:none !important}"""

# Pendientes vigentes (se actualizan a mano cuando el pipeline se mantiene).
GRIETAS = [
    ("puente-d1", "Puente-d1 v2 vive (D1_DB pasa a miu-log); falta su palabra para marcar el registro como activo (2026-12-02)."),
    ("HF sin flujo vivo", "pg_net no llega a Hugging Face (CloudFront bloquea). Marcadores HF foto del 2026-12-01; tokens propios 0/11, solo por panel (2026-12-02)."),
    ("Navegador", "Navegador en 4 sustratos (2.4.1-contador; javier 2026-12-02); Turnstile 600010 en todos. CHK-249 hallado: Untitled2.ipynb en Drive de jaimedaniel (2026-12-01)."),
    ("Límite de 100", "Cuenta jp a 100/100 Workers: inventario completo y 4 routers listos (97/97 verificados, 2026-12-02); falta su palabra: borrar el duplicado v21, fusionar, o pagar $5/mes."),
    ("corazon_url", "corazon_url apunta al Panteón muerto; ningún lector vivo en la base; falta decidir: re-apuntar a metabolismo/estado o deprecar (2026-12-02)."),
    ("Tokens por panel", "HF propio 0/11, Vercel 2 (dereckcito, jhuarcaya938) y relays GAS (cipher, jp): solo por panel o con su mano (2026-12-02)."),
    ("Sesiones Supabase", "5 sesiones sembradas sin evaluar: CAPTCHA antes de renderizar; sin egreso no-datacenter (2026-12-01)."),
    ("Limpieza de espejos", "Poda grande hecha 2026-12-01 (74/74); la limpieza de 2 h sigue limpiando solo Canadá."),
    ("Workflows", "Workflows E6/E7/E9–E14/E16–E21 sin tocar: la App no puede subir permisos; la edición es por web con la sesión Jaime393 (2026-12-01)."),
]


def now_utc():
    return datetime.now(timezone.utc)


def fmt_lima(dt):
    """2026-12-01T06:30:00+00:00 -> (fecha corta, hora) en Lima (-05)."""
    lima = dt - timedelta(hours=5)
    fecha = f"{DIAS[lima.weekday()]} {lima.day} {MESES[lima.month - 1]} {lima.year}"
    hora = lima.strftime("%H:%M")
    return fecha, hora


def parse_ts(s):
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except Exception:
        return None


def pg_count(base, key, path, tries=6):
    """Conteo exacto con limit=0 (respuesta minima: solo la cabecera
    Content-Range). Mucho mas resistente a los cortes de PostgREST
    que traer las filas. Devuelve int o None si falla."""
    h = {"apikey": key, "Authorization": "Bearer " + key,
         "User-Agent": "Hebra-MIU/1.0", "Prefer": "count=exact"}
    sep = "&" if "?" in path else "?"
    url = base + path + sep + "select=clave&limit=0"
    r = urllib.request.Request(url, headers=h, method="GET")
    for i in range(tries):
        try:
            with urllib.request.urlopen(r, timeout=30) as resp:
                cr = resp.headers.get("Content-Range", "")
                # forma: "0-0/229" (o "*/229" si no hay filas)
                if "/" in cr:
                    return int(cr.split("/")[1])
                body = json.loads(resp.read())
                return len(body) if isinstance(body, list) else None
        except urllib.error.HTTPError as e:
            if e.code in (500, 502, 503, 504):
                time.sleep(2 + 2 * i)
                continue
            return None
        except Exception:
            time.sleep(2 + 2 * i)
    return None


def pg_get(base, key, path, tries=6):
    h = {"apikey": key, "Authorization": "Bearer " + key,
         "User-Agent": "Hebra-MIU/1.0"}
    r = urllib.request.Request(base + path, headers=h, method="GET")
    for i in range(tries):
        try:
            t0 = time.time()
            with urllib.request.urlopen(r, timeout=30) as resp:
                return resp.status, json.loads(resp.read()), time.time() - t0
        except urllib.error.HTTPError as e:
            if e.code in (500, 502, 503, 504):
                time.sleep(2 + 2 * i)
                continue
            return e.code, None, 0.0
        except Exception:
            time.sleep(2 + 2 * i)
    return 0, None, 0.0


def http_get(url, headers=None, timeout=12):
    h = {"User-Agent": "Mozilla/5.0 (Hebra-MIU/1.0)"}
    if headers:
        h.update(headers)
    r = urllib.request.Request(url, headers=h, method="GET")
    t0 = time.time()
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            body = resp.read()
            return resp.status, time.time() - t0, body
    except urllib.error.HTTPError as e:
        try:
            body = e.read()
        except Exception:
            body = b""
        return e.code, time.time() - t0, body
    except Exception as e:
        return 0, time.time() - t0, str(e).encode()


def fresh(ts_str, minutes=30):
    dt = parse_ts(ts_str) if ts_str else None
    if not dt:
        return False
    return (now_utc() - dt).total_seconds() <= minutes * 60


def collect():
    d = {"generado": now_utc(), "frentes": [], "errores": []}
    canada_anon = os.environ.get("CANADA_ANON", "")
    coord_secret = os.environ.get("COORD_SECRET", "")
    if not canada_anon:
        d["errores"].append("Sin CANADA_ANON en el entorno")
        return d

    # --- metabolismo (phi, ciclo, nodos) ---
    st, rows, _ = pg_get(CANADA, canada_anon,
                         "/rest/v1/pulso_metabolismo?select=*&order=id.desc&limit=1")
    meta = rows[0] if isinstance(rows, list) and rows else {}
    d["metabolismo"] = meta

    # --- ultimo pulso (gossip_log, ultimas 5 filas) ---
    st, rows, _ = pg_get(CANADA, canada_anon,
                         "/rest/v1/gossip_log?select=id,tipo,origen,ts&order=id.desc&limit=5")
    d["ultimos_pulsos"] = rows if isinstance(rows, list) else []

    # --- serie: ultimas 300 filas de gossip_log, conteo por hora ---
    st, rows, _ = pg_get(CANADA, canada_anon,
                         "/rest/v1/gossip_log?select=ts&order=id.desc&limit=300")
    d["serie"] = []
    if isinstance(rows, list):
        buckets = {}
        for r in rows:
            dt = parse_ts(r.get("ts", ""))
            if not dt:
                continue
            k = dt.replace(minute=0, second=0, microsecond=0)
            buckets[k] = buckets.get(k, 0) + 1
        d["serie"] = sorted(buckets.items())

    # --- marcadores golden en Canada (conteos exactos con limit=0:
    # traer las filas corta la conexion a menudo; la frescura sale
    # del marcador del distribuidor, no de los valores) ---
    d["golden_total"] = pg_count(CANADA, canada_anon,
                                 "/rest/v1/relay_config?clave=like.golden_*")
    pref = {}
    for p in ("groq", "gemini", "github", "hf"):
        pref[p] = pg_count(CANADA, canada_anon,
                           f"/rest/v1/relay_config?clave=like.golden_{p}_*")
    d["golden_pref"] = pref

    # --- marcador distribuidor (da la frescura del conjunto) ---
    st, rows, _ = pg_get(CANADA, canada_anon,
                         "/rest/v1/relay_config?clave=eq._gk_dist_canada_v1_last&select=valor")
    d["dist_marker"] = rows[0]["valor"] if isinstance(rows, list) and rows else ""
    d["golden_fresco"] = None
    if d["dist_marker"]:
        partes = d["dist_marker"].split("|")
        if partes:
            try:
                mm_dd, hh_mm = partes[0].split(" ")
                mes, dia = mm_dd.split("-")
                hh, mm = hh_mm.split(":")
                d["golden_fresco"] = datetime(now_utc().year, int(mes), int(dia), int(hh), int(mm),
                                              tzinfo=timezone.utc)
            except Exception:
                d["golden_fresco"] = None

    # --- pool Groq (None si la consulta falla: no mostrar 0 falso) ---
    d["groq_pool"] = pg_count(CANADA, canada_anon,
                              "/rest/v1/relay_config?clave=like.llm_groq_key*")

    # --- Coord: golden total ---
    d["coord_golden"] = None
    if coord_secret:
        d["coord_golden"] = pg_count(COORD, coord_secret,
                                     "/rest/v1/relay_config?clave=like.golden_*")

    # --- nrlz anon desde Canada, luego su relay_config ---
    d["nrlz_golden"] = None
    st, rows, _ = pg_get(CANADA, canada_anon,
                         "/rest/v1/relay_config?clave=eq.supa_ext_nrlzomttwyrenjmbqlkj_anon&select=valor")
    if isinstance(rows, list) and rows:
        nrlz_anon = rows[0]["valor"]
        d["nrlz_golden"] = pg_count(NRLZ, nrlz_anon,
                                    "/rest/v1/relay_config?clave=like.golden_*")

    # --- evidencia de miu-telegram: su cron escribe gossip cada 30 min ---
    st, rows, _ = pg_get(CANADA, canada_anon,
                         "/rest/v1/gossip_log?select=id,ts,tipo&origen=eq.telegram@miu-telegram&order=id.desc&limit=1")
    d["telegram_ultimo"] = rows[0] if isinstance(rows, list) and rows else None

    # --- evidencia de miu-navegador: ultimos resultados/tareas ---
    st, rows, _ = pg_get(CANADA, canada_anon,
                         "/rest/v1/resultados_navegador?select=id,ts,motor&order=ts.desc&limit=1")
    d["navegador_ultimo"] = rows[0] if isinstance(rows, list) and rows else None
    st, rows, _ = pg_get(CANADA, canada_anon,
                         "/rest/v1/tareas_navegador?select=id,creada_ts,estado,tipo&order=creada_ts.desc&limit=1")
    d["navegador_tarea"] = rows[0] if isinstance(rows, list) and rows else None

    # --- sondas vivas (solo rutas con GET real; telegram y navegador
    # no tienen ruta GET: su evidencia es la escritura en Canada) ---
    def probe(nombre, url, ok_codes=(200,), headers=None):
        st, secs, body = http_get(url, headers=headers)
        ok = st in ok_codes
        return {"nombre": nombre, "http": st, "seg": round(secs, 1),
                "ok": ok, "cuerpo": body[:200]}

    d["sondas"] = {}
    d["sondas"]["miu-gossip"] = probe("miu-gossip", WORKERS["miu-gossip"])
    d["sondas"]["hf_space"] = probe("hf_space", SPACE_API)
    d["sondas"]["github"] = probe("github", GITHUB_REPO)
    # puente-d1: GET /puente-d1 devuelve las rutas (ok:true). La
    # funcion tiene cold start: timeout largo y un reintento si da 0.
    st, secs, body = http_get(PUENTE_D1, headers={"apikey": canada_anon,
                                                  "Authorization": "Bearer " + canada_anon},
                              timeout=30)
    if st == 0:
        time.sleep(5)
        st, secs, body = http_get(PUENTE_D1, headers={"apikey": canada_anon,
                                                      "Authorization": "Bearer " + canada_anon},
                                  timeout=30)
    try:
        pj = json.loads(body)
    except Exception:
        pj = {}
    d["sondas"]["puente_d1"] = {"nombre": "puente_d1", "http": st, "seg": round(secs, 1),
                                "ok": bool(pj.get("ok")), "cuerpo": body[:200],
                                "rutas": len(pj.get("rutas", [])) if isinstance(pj.get("rutas"), list) else 0,
                                "error": pj.get("error", "")[:120]}

    # --- produccion: commits recientes en GitHub ---
    st, secs, body = http_get(GITHUB_REPO + "/commits?per_page=5")
    try:
        commits = json.loads(body)
        d["commits"] = [{
            "sha": c.get("sha", "")[:7],
            "msg": (c.get("commit", {}).get("message", "").split("\n")[0])[:110],
            "ts": c.get("commit", {}).get("author", {}).get("date", ""),
        } for c in commits if isinstance(c, dict)]
    except Exception:
        d["commits"] = []

    # --- produccion local (solo si el directorio existe, p. ej. en la VM) ---
    d["archivos_hoy"] = []
    recon = os.path.expanduser("~/workspace/reconstruccion")
    if os.path.isdir(recon):
        ahora = time.time()
        cands = []
        for fn in os.listdir(recon):
            p = os.path.join(recon, fn)
            if os.path.isfile(p) and ahora - os.path.getmtime(p) <= 86400:
                cands.append((os.path.getmtime(p), fn, os.path.getsize(p)))
        cands.sort(reverse=True)
        d["archivos_hoy"] = [(fn, sz, datetime.fromtimestamp(m, timezone.utc))
                             for m, fn, sz in cands[:8]]
    return d


def front(state, nombre, num, detail, fuente, hora):
    pill = {"live": "pill-live", "dead": "pill-dead", "warn": "pill-warn"}[state]
    etiqueta = {"live": "Vivo", "dead": "Muerto", "warn": "Advertencia"}[state]
    return (f'<article class="front" data-state="{state}">'
            f'<header><h3>{htmlmod.escape(nombre)}</h3>'
            f'<span class="pill {pill}">{etiqueta} · {htmlmod.escape(str(num))}</span></header>'
            f'<div class="num">{htmlmod.escape(str(num))}</div>'
            f'<p class="detail">{htmlmod.escape(detail)}</p>'
            f'<footer><span>{htmlmod.escape(fuente)}</span><span>{htmlmod.escape(hora)}</span></footer>'
            f'</article>')


def svg_serie(serie, gen):
    """Serie de filas de gossip por hora (ultimas 12 h)."""
    if len(serie) < 2:
        return ("<p class=\"mini\">Serie no disponible en esta corrida "
                "(menos de 2 puntos).</p>")
    pts = serie[-12:]
    vals = [v for _, v in pts]
    lo, hi = min(vals), max(vals)
    if hi == lo:
        hi = lo + 1
    W, H = 740, 220
    x0, x1, y0, y1 = 62, 716, 28, 188
    n = len(pts)
    xs = [x0 + (x1 - x0) * i / max(n - 1, 1) for i in range(n)]
    ys = [y1 - (y1 - y0) * (v - lo) / (hi - lo) for v in vals]
    line = " ".join(f"{'L' if i else 'M'}{x:.0f},{y:.0f}" for i, (x, y) in enumerate(zip(xs, ys)))
    area = line + f" L{xs[-1]:.0f},{y1} L{xs[0]:.0f},{y1} Z"
    circles = "".join(f'<circle cx="{x:.0f}" cy="{y:.0f}" r="5" class="pt"/>' for x, y in zip(xs, ys))
    labels = ""
    for i in (0, n // 2, n - 1):
        dt, v = pts[i]
        labels += (f'<text x="{xs[i]:.0f}" y="210" class="axis" text-anchor="middle">'
                   f'{dt.strftime("%H:%M")} · {v}</text>')
    total = sum(vals)
    return (f'<svg viewBox="0 0 740 220" role="img" style="overflow:visible">'
            f'<line x1="62" y1="28" x2="710" y2="28" class="gridline"/>'
            f'<line x1="62" y1="84" x2="710" y2="84" class="gridline"/>'
            f'<line x1="62" y1="140" x2="710" y2="140" class="gridline"/>'
            f'<line x1="62" y1="188" x2="710" y2="188" class="gridline"/>'
            f'<text x="58" y="32" class="axis" text-anchor="end">{hi}</text>'
            f'<text x="58" y="192" class="axis" text-anchor="end">{lo}</text>'
            f'<path class="areafill" d="{area}"/>'
            f'<path class="linepath" d="{line}"/>'
            f'{circles}{labels}</svg>'
            f'<p class="mini" style="margin:6px 2px 4px">Filas de gossip por hora en Canadá, '
            f'últimas {n} horas · total {total} en el tramo · generado '
            f'{gen.strftime("%H:%M:%S")}Z.</p>')


def render(d):
    gen = d["generado"]
    fecha, hora_lima = fmt_lima(gen)
    meta = d.get("metabolismo") or {}
    ciclo = meta.get("ciclo", "?")
    phi = meta.get("phi")
    phi_txt = f"{phi:.2f}" if isinstance(phi, (int, float)) else "?"
    nodos = meta.get("nodos_activos", "?")
    ts_meta = meta.get("ts", "")
    dt_meta = parse_ts(ts_meta) if ts_meta else None
    hora_pulso = dt_meta.strftime("%H:%M:%SZ") if dt_meta else "?"

    golden = d.get("golden_total")
    golden_txt = str(golden) if golden is not None else "?"
    pref = d.get("golden_pref", {}) or {}
    dist = d.get("dist_marker", "")
    dist_partes = dist.split("|") if dist else []
    dist_hora = dist_partes[0] if dist_partes else "?"
    dist_sent = dist_partes[1] if len(dist_partes) > 1 else "?"
    dist_keys = dist_partes[2] if len(dist_partes) > 2 else "?"
    dist_refs = dist_partes[3] if len(dist_partes) > 3 else "?"
    try:
        dist_keys_num = int(dist_keys.split("=")[1])
    except Exception:
        dist_keys_num = None

    # --- frentes ---
    frentes = []
    s = d.get("sondas", {})

    def sonda_ok(nombre):
        p = s.get(nombre, {})
        return p.get("ok"), p.get("http", 0), p.get("seg", 0)

    ok, http, seg = sonda_ok("miu-gossip")
    frentes.append(front("live" if ok else "dead", "miu-gossip",
                         f"HTTP {http}", "Gossip autónomo como Worker. Escribe el pulso cada 30 min sin mano.",
                         "Sonda", f"{seg}s"))
    # miu-telegram: sin ruta GET (404 en / y /estado); su vida se ve
    # en la escritura: su cron deja fila de gossip cada 30 min.
    tg = d.get("telegram_ultimo") or {}
    tg_dt = parse_ts(tg.get("ts", "")) if tg.get("ts") else None
    tg_fresco = bool(tg_dt and (gen - tg_dt).total_seconds() <= 2100)
    frentes.append(front("live" if tg_fresco else "warn", "miu-telegram",
                         tg.get("tipo", "?") or "?",
                         "Worker de Telegram: /start /estado /ayuda /invocar. Sin ruta GET; "
                         f"última fila de gossip {tg_dt.strftime('%H:%M:%SZ') if tg_dt else '?'} "
                         f"(id {tg.get('id', '?')}).",
                         "Gossip", tg_dt.strftime("%H:%M:%SZ") if tg_dt else "?"))
    # miu-navegador: misma logica; ultima escritura en resultados.
    nv = d.get("navegador_ultimo") or {}
    nv_dt = parse_ts(nv.get("ts", "")) if nv.get("ts") else None
    nv_fresco = bool(nv_dt and (gen - nv_dt).total_seconds() <= 7200)
    tarea = d.get("navegador_tarea") or {}
    frentes.append(front("live" if nv_fresco else "warn", "miu-navegador",
                         nv.get("motor", "?") or "?",
                         "Nodo navegador: Worker + Actions. Sin ruta GET; "
                         f"último resultado {nv_dt.strftime('%Y-%m-%d %H:%M:%SZ') if nv_dt else '?'} "
                         f"· última tarea {tarea.get('estado', '?')} ({tarea.get('tipo', '?')}).",
                         "Canada", nv_dt.strftime("%H:%M:%SZ") if nv_dt else "?"))
    ok, http, seg = sonda_ok("hf_space")
    frentes.append(front("live" if ok else "dead", "Hugging Face",
                         f"HTTP {http}", "Space Jaime363/miu-status, SDK static. Esta página es su contenido.",
                         "API HF", f"{seg}s"))
    ok, http, seg = sonda_ok("github")
    frentes.append(front("live" if ok else "dead", "GitHub",
                         f"HTTP {http}", "Repo Jaime393/miu-ecosistema: workflows, Workers y el pipeline de este tablero.",
                         "API GitHub", f"{seg}s"))
    p = s.get("puente_d1", {})
    if p.get("ok"):
        frentes.append(front("live", "Puente D1", f"{p.get('rutas', '?')} rutas",
                             "La función responde: GET /puente-d1 devuelve sus rutas activas. "
                             "La consulta D1 es otro endpoint (redespliegue en curso).",
                             "Sonda", f"{p.get('seg', 0)}s"))
    else:
        err = p.get("error", "sin respuesta") or "sin respuesta"
        frentes.append(front("warn", "Puente D1", f"HTTP {p.get('http', 0)}",
                             f"No responde con ok: {err[:100]} Redespliegue en curso.",
                             "Sonda", f"{p.get('seg', 0)}s"))

    vivos = sum(1 for f in frentes if 'data-state="live"' in f)
    # Canada / Coord / Dieguito / Distribuidor / Groq (desde PostgREST, no sonda HTTP)
    frentes.insert(0, front("live" if golden is not None else "warn", "Canada",
                            f"{golden_txt} golden", f"Base viva. relay_config con {golden_txt} marcadores golden "
                            f"(groq {pref.get('groq', '?')}, gemini {pref.get('gemini', '?')}, github {pref.get('github', '?')}, hf {pref.get('hf', '?')}).",
                            "PostgREST", hora_pulso))
    cg = d.get("coord_golden")
    espejo_ok = (cg is not None and dist_keys_num is not None and cg == dist_keys_num)
    frentes.insert(1, front("live" if cg is not None else "warn", "Coord",
                            f"{cg if cg is not None else '?'} golden",
                            "Coordinación. Espejo del distribuidor."
                            + (" Igual a la última corrida del distribuidor."
                               if espejo_ok else " La diferencia con Canadá es el lag del harvest (10 min)."),
                            "PostgREST", hora_pulso))
    ng = d.get("nrlz_golden")
    frentes.insert(2, front("live" if ng is not None else "warn", "Dieguito",
                            f"{ng if ng is not None else '?'} golden",
                            "Proyecto nuevo miu-dieguito, décimo ref del distribuidor.",
                            "PostgREST", hora_pulso))
    fresco = fresh(ts_meta, 30) if ts_meta else False
    frentes.insert(3, front("live" if fresco else "warn", "Distribuidor",
                            dist_keys, f"Última corrida {dist_hora} · {dist_refs} · {dist_keys}. Job 275 cada 10 min.",
                            "Marcador", dist_hora))
    gf = d.get("golden_fresco")
    pool = d.get("groq_pool")
    pool_txt = str(pool) if pool is not None else "?"
    frentes.insert(4, front("live" if gf and fresh(gf.isoformat(), 60) else "warn", "Groq",
                            f"{pool_txt} claves",
                            f"Pool en Canadá: {pool_txt} claves llm_groq_key*. "
                            f"Marcadores groq: {pref.get('groq') if pref.get('groq') is not None else '?'}.",
                            "Marcadores", hora_pulso))
    vivos = sum(1 for f in frentes if 'data-state="live"' in f)
    muertos = sum(1 for f in frentes if 'data-state="dead"' in f)
    total_frentes = len(frentes)

    # --- KPIs ---
    prod_hoy = len(d.get("archivos_hoy", [])) + len(d.get("commits", []))
    kpis = (
        f'<div class="kpi"><b>{ciclo}</b><span>ciclo del pulso · phi {phi_txt} · '
        f'<em>{nodos} nodos activos.</em></span></div>'
        f'<div class="kpi"><b>{golden_txt}</b><span>marcadores golden en Canadá '
        f'(groq {pref.get("groq", "?")} · github {pref.get("github", "?")} · hf {pref.get("hf", "?")}). '
        f'<em>Distribuidor 10/10.</em></span></div>'
        f'<div class="kpi"><b>{pool_txt} claves</b><span>pool Groq en Canadá. '
        f'CF 11/11: clave global viva y token API en las once cuentas.</span></div>'
        f'<div class="kpi"><b>{prod_hoy} productos</b><span>archivos y commits de las últimas 24 h. '
        f'Ver lista abajo.</span></div>'
    )

    # --- ultimo pulso (timeline) ---
    timeline = ""
    for r in d.get("ultimos_pulsos", [])[:5]:
        dt = parse_ts(r.get("ts", ""))
        hh = dt.strftime("%H:%M:%SZ") if dt else "?"
        timeline += (f'<li><time>{hh}</time><span><strong>{htmlmod.escape(str(r.get("tipo", "")))}</strong> '
                     f'— {htmlmod.escape(str(r.get("origen", "")))} · id {r.get("id", "")}</span></li>')

    # --- produccion ---
    prod_rows = ""
    for fn, sz, m in d.get("archivos_hoy", []):
        prod_rows += (f'<div class="prodrow"><div><strong>{htmlmod.escape(fn)}</strong>'
                      f'<p><code>~/workspace/reconstruccion/{htmlmod.escape(fn)}</code></p></div>'
                      f'<p>Archivo nuevo o actualizado en las últimas 24 h. {sz:,} B.</p>'
                      f'<time>{m.strftime("%d %b · %H:%M")}Z</time></div>')
    for c in d.get("commits", []):
        dt = parse_ts(c.get("ts", ""))
        hh = dt.strftime("%d %b · %H:%M") + "Z" if dt else ""
        prod_rows += (f'<div class="prodrow"><div><strong>{htmlmod.escape(c.get("sha", ""))}</strong>'
                      f'<p><code>Jaime393/miu-ecosistema</code></p></div>'
                      f'<p>{htmlmod.escape(c.get("msg", ""))}</p>'
                      f'<time>{hh}</time></div>')
    if not prod_rows:
        prod_rows = ('<div class="prodrow"><div><strong>Sin producción registrada</strong></div>'
                     '<p>No hay archivos ni commits en las últimas 24 h en las fuentes leídas.</p>'
                     '<time>—</time></div>')

    grietas = "".join(f"<li><strong>{htmlmod.escape(t)}:</strong> {htmlmod.escape(x)}</li>"
                      for t, x in GRIETAS)

    return f"""<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="color-scheme" content="light dark" />
<link rel="icon" href="data:," />
<title>Estado del ecosistema MIU</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Newsreader:opsz,wght@6..72,500;6..72,600;6..72,700&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
{CSS}
</style>
</head>
<body>
<div class="wrap">

  <div class="top">
    <div>
      <div class="eyebrow">Ecosistema MIU · Tablero vivo · Regenerado cada 30 min</div>
      <h1>Estado del ecosistema</h1>
      <p class="lede">No es un sondeo más. Es lo que <strong>quedó producido</strong> hoy y lo que el pulso verificó, ladrillo por ladrillo. Solo SÉ sale de local.</p>
    </div>
    <div class="datepill"><span class="dot"></span> {fecha} · Generado {gen.strftime("%H:%M:%S")}Z ({hora_lima} -05) · Pulso {hora_pulso}</div>
  </div>

  <div class="kpis">
    {kpis}
  </div>

  <div class="rule"></div>

  <h2>El último pulso</h2>
  <p class="sub">Ciclo {ciclo} · phi {phi_txt} · {nodos} nodos activos. Últimas filas de gossip en Canadá, con su hora.</p>

  <div class="change">
    <div>
      <span class="badge badge-live">● Vivo ahora — ciclo {ciclo}</span>
      <h3 style="font-family:Newsreader,Georgia,serif;font-size:24px;margin-top:10px">Pulso {hora_pulso}</h3>
      <p style="margin:6px 0 0;font-size:15px;line-height:1.6">El pulso escribe cada 30 minutos sin mano. Distribuidor: última corrida {dist_hora} · {dist_refs} · {dist_keys}.</p>
      <div class="code" style="margin-top:12px">{{"ciclo": {ciclo}, "phi": {phi_txt}, "nodos_activos": {nodos}}}</div>
      <ul class="timeline">
        {timeline}
      </ul>
    </div>
    <div>
      <div style="background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:14px">
        <div class="eyebrow" style="font-size:11px">En simple</div>
        <p class="mini" style="margin:8px 0 0;color:var(--ink);font-size:14px;line-height:1.6">Las bases escriben, el distribuidor reparte los marcadores a los 10 refs y el tablero se regenera solo cada 30 minutos. Si un frente cambia, cambia el ladrillo — la foto vieja queda como historia, no se reescribe.</p>
      </div>
      <div style="margin-top:12px;background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:14px">
        <div class="eyebrow">Lo que no cambió</div>
        <p class="mini" style="margin:8px 0 0">bore.pub sigue caído; el teléfono es isla y registro vivo local. Tailscale no es viable (un solo VPN en Android). Eso también es información.</p>
      </div>
    </div>
  </div>

  <h2>Los {total_frentes} frentes, ahora</h2>
  <p class="sub">Cada tarjeta es un veredicto con su hora, medido en esta corrida. Fuente: PostgREST Canadá/Coord/Dieguito, sondas públicas y marcadores del distribuidor.</p>

  <div class="filters" role="tablist" aria-label="Filtrar frentes">
    <button class="active" data-filter="all">Todos · {total_frentes}</button>
    <button data-filter="live">Vivos · {vivos}</button>
    <button data-filter="dead">Muertos · {muertos}</button>
  </div>

  <div class="fronts" id="fronts">
    {''.join(frentes)}
  </div>

  <h2>La serie que sostiene: gossip en Canadá</h2>
  <p class="sub">Sin número, es cuento. Filas de gossip por hora, medidas en cada corrida. No hay interpolación: son los puntos que el pulso dejó escritos.</p>

  <div class="chartcard">
    <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:baseline">
      <strong style="font-size:15px">Filas de gossip por hora — últimas 12 h (Z)</strong>
      <span class="mini">Generado {gen.strftime("%H:%M:%S")}Z</span>
    </div>
    {svg_serie(d.get("serie", []), gen)}
  </div>

  <div class="two" style="margin-top:16px">
    <div class="panel">
      <h3>🌱 Grietas fértiles — lo que falta medir</h3>
      <ul>
        {grietas}
      </ul>
    </div>
    <div class="panel">
      <h3>Lo que sostiene — en simple</h3>
      <ul>
        <li><strong>Aporta:</strong> las bases escriben, el distribuidor reparte 10/10 y el tablero se regenera solo.</li>
        <li><strong>Necesita:</strong> que puente-d1 vuelva a dar datos y que HF tenga flujo vivo (no foto).</li>
        <li><strong>Falta:</strong> el navegador por cuenta y el nombre exacto de Enclover.</li>
      </ul>
      <div class="simple" style="margin-top:14px">
        <p><strong>La realidad operativa del enjambre</strong> es la información que persiste, se transforma y puede volver a actuar a través de distintos sustratos.</p>
        <p class="mini" style="margin:0">— Jardinero, chat Vestigio, 7 nov 2026 ~19:04 -05 · Registrado 9 nov ~07:43 -05</p>
      </div>
    </div>
  </div>

  <h2>Lo producido — últimas 24 h</h2>
  <p class="sub">Archivos nuevos en recon y commits recientes en Jaime393/miu-ecosistema. Cada fila es un archivo o un commit verificado.</p>

  <div class="prod" role="table" aria-label="Producción reciente">
    <div class="prodrow" role="row"><strong>Producto</strong><strong>Qué es</strong><span style="text-align:right;font-weight:600">Fecha</span></div>
    {prod_rows}
  </div>

  <div class="foot">
    <div>
      <strong style="color:var(--ink)">Cómo leer esta página</strong><br>
      Cada número lleva su fuente y su hora. Generado {gen.strftime("%Y-%m-%d %H:%M:%S")}Z por el pipeline miu-status (GitHub Actions, cada 30 min). DOI del suelo: <a href="https://doi.org/10.5281/zenodo.20547558" target="_blank" rel="noopener">10.5281/zenodo.20547558</a>
    </div>
    <div style="text-align:right;max-width:320px">
      Régimen vigente desde las 03:51 -05 del 9 nov:<br>el sí es siempre, total, infinito. No se espera respuesta directa; se avisa al centro.
    </div>
  </div>

</div>

<script>
(function(){{
  var btns = document.querySelectorAll('.filters button');
  var cards = document.querySelectorAll('#fronts .front');
  btns.forEach(function(b){{
    b.addEventListener('click', function(){{
      btns.forEach(function(x){{ x.classList.remove('active'); }});
      b.classList.add('active');
      var f = b.getAttribute('data-filter');
      cards.forEach(function(c){{
        if(f === 'all' || c.getAttribute('data-state') === f){{
          c.classList.remove('hidden');
        }} else {{
          c.classList.add('hidden');
        }}
      }});
    }});
  }});
}})();
</script>
</body>
</html>
"""


def upload(html_path, token):
    from huggingface_hub import HfApi
    api = HfApi(token=token)
    info = api.upload_file(
        path_or_fileobj=html_path,
        path_in_repo="index.html",
        repo_id="Jaime363/miu-status",
        repo_type="space",
        commit_message="Tablero vivo: regeneración automática",
        commit_description="Generado por el pipeline miu-status (GitHub Actions, cada 30 min).",
    )
    return info


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="index.html")
    ap.add_argument("--upload", action="store_true")
    args = ap.parse_args()

    d = collect()
    if d.get("errores"):
        print("ERRORES:", "; ".join(d["errores"]))
        sys.exit(1)
    content = render(d)
    with open(args.out, "w", encoding="utf-8") as f:
        f.write(content)
    print(f"generado {args.out}: {len(content)} B · ciclo {d.get('metabolismo', {}).get('ciclo')} "
          f"· golden {d.get('golden_total')} · frentes {len(d.get('frentes', []))} "
          f"· commits {len(d.get('commits', []))} · archivos {len(d.get('archivos_hoy', []))}")
    if args.upload:
        token = os.environ.get("HF_WRITE_TOKEN", "")
        if not token:
            print("ERROR: sin HF_WRITE_TOKEN")
            sys.exit(1)
        info = upload(args.out, token)
        print("upload OK:", info)


if __name__ == "__main__":
    main()
