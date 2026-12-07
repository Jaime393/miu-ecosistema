#!/usr/bin/env python3
"""Pipeline de re-despliegue de los 6 espejos Netlify (K4, aplicado 2026-12-07).
DRY-RUN por defecto: reconstruye el tablero desde PostgREST vivo, escribe
el index.html en local y NO despliega nada.
Modo --deploy (solo con palabra de Jardinero): sube el zip a los 6 sitios
por API de Netlify y escribe un evento gossip por sitio.

Contenido: misma plantilla que E4/F2 (index.html, 1.180 B), con los números
vivos medidos en cada corrida: gossip (count exacto), mapa (count exacto),
jobs pg_cron activos/total (Management API). Los números de auditoría
(47.475/47.529, 827 huecos, 221 repos) se mantienen con su fecha de medida.
Los tokens se leen en proceso desde Canada relay_config (netlify_api_token_<cuenta>);
nunca se imprimen valores. Los site_id se resuelven por nombre vía API
(GET /sites), sin IDs fijos.

Uso:
  python3 k4_reconstruir_espejos.py            # dry-run (defecto)
  python3 k4_reconstruir_espejos.py --deploy   # SOLO con palabra expresa
"""
import argparse
import io
import json
import subprocess
import sys
import time
import zipfile
from datetime import datetime, timezone, timedelta

import os

DIR = "/home/hatch/workspace/reconstruccion"
# Salidas: en Actions el checkout es GITHUB_WORKSPACE (en local, DIR).
# Sin esto el primer write revienta en Actions: /home/hatch no existe ahí.
OUTDIR = os.environ.get("GITHUB_WORKSPACE", DIR)
os.makedirs(OUTDIR, exist_ok=True)
CAN = "https://fxmupxpwzzxnjcscpyuw.supabase.co/rest/v1/"
NL = "https://api.netlify.com/api/v1/"
MGMT = "https://api.supabase.com/v1/projects/fxmupxpwzzxnjcscpyuw/database/query"
UA = "Hebra-K4/1.0"
CUENTAS = ["cipher19051997", "tabletonephantom", "dereckcitovg16",
           "jaimedanielmartinez75", "javier19051997", "franchescopalacios9"]

import os
# En Actions, CANADA_ANON viene como secreto; en local, del dump bootstrap.
CANON = os.environ.get("CANADA_ANON")
if not CANON:
    dump = json.load(open(DIR + "/supabase_coord/relay_config.json"))
    CANON = {r["clave"]: r["valor"] for r in dump}["canada_anon"]


def pg_count(tabla):
    out = subprocess.run(
        ["curl", "-sf", "--retry", "3",
         CAN + tabla + "?select=id&limit=0",
         "-H", f"apikey: {CANON}", "-H", f"Authorization: Bearer {CANON}",
         "-H", f"User-Agent: {UA}", "-H", "Prefer: count=exact",
         "-D", "-"], capture_output=True, text=True, timeout=120)
    for line in out.stdout.splitlines():
        if line.lower().startswith("content-range:"):
            return int(line.split("/")[-1].strip())
    raise RuntimeError(f"sin Content-Range para {tabla}: {out.stdout[:200]}")


def mgmt_sql(sql):
    pat = canada_key("supa_sbp_dereckcito_vg16_b")
    out = subprocess.run(
        ["curl", "-sf", "--retry", "2", "-X", "POST", MGMT,
         "-H", f"Authorization: Bearer {pat}", "-H", "Content-Type: application/json",
         "-H", f"User-Agent: {UA}", "--data", json.dumps({"query": sql})],
        capture_output=True, text=True, timeout=120)
    if out.returncode != 0:
        raise RuntimeError(f"MGMT rc={out.returncode} {out.stderr[:200]}")
    return json.loads(out.stdout)


def canada_key(nombre):
    out = subprocess.run(
        ["curl", "-sf", "--retry", "3",
         CAN + "relay_config?select=valor&clave=eq." + nombre,
         "-H", f"apikey: {CANON}", "-H", f"Authorization: Bearer {CANON}",
         "-H", f"User-Agent: {UA}"],
        capture_output=True, text=True, timeout=120)
    return json.loads(out.stdout)[0]["valor"]


def curl_json(args, data=None, tries=3):
    for i in range(tries):
        p = subprocess.run(args, input=data, capture_output=True, timeout=180)
        out = p.stdout.decode("utf-8", "replace")
        if p.returncode == 0:
            try:
                return p.returncode, json.loads(out) if out.strip() else {}
            except Exception:
                return p.returncode, {"_raw": out[:400]}
        time.sleep(3)
    return p.returncode, {}


def construir_html(gossip, mapa, cron_act, cron_tot):
    fecha = datetime.now(timezone(timedelta(hours=-5))).strftime("%Y-%m-%d %H:%M -05")
    return """<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MIU — tablero de estado (espejo estático)</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:2em auto;padding:0 1em;color:#222}h1{font-size:1.4em}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:.4em .8em;text-align:left}small{color:#666}</style>
</head>
<body>
<h1>MIU — tablero de estado</h1>
<p>Espejo estático del estado vivo del ecosistema. Sin contenido académico. Medido en vivo el <strong>""" + fecha + """</strong>.</p>
<table>
<tr><th>Señal</th><th>Valor</th><th>Fuente</th></tr>
<tr><td>Filas en gossip_log (Canada)</td><td>""" + gossip + """</td><td>PostgREST, count exacto</td></tr>
<tr><td>Filas en el mapa cuentas×variables</td><td>""" + mapa + """</td><td>PostgREST, count exacto</td></tr>
<tr><td>Jobs pg_cron activos (Canada)</td><td>""" + cron_act + """ / """ + cron_tot + """</td><td>Management API, en vivo</td></tr>
<tr><td>Éxitos de cron en 7 días</td><td>47.475 / 47.529</td><td>Auditoría 2026-12-06</td></tr>
<tr><td>Ingesta gossip</td><td>~5.000 filas/día</td><td>Auditoría 2026-12-06</td></tr>
<tr><td>Tokens Netlify vivos</td><td>11 / 11</td><td>API Netlify 2026-12-06</td></tr>
<tr><td>Huecos libres de Workers (Cloudflare)</td><td>827 / 1.100</td><td>Auditoría 2026-12-06 menos 1 (E4)</td></tr>
<tr><td>Workers AI sin uso</td><td>110.000 neuronas/día</td><td>Auditoría 2026-12-06</td></tr>
<tr><td>Repos GitHub vacíos (suelo libre)</td><td>221</td><td>API GitHub 2026-12-06</td></tr>
</table>
<p><small>ρ(x) &gt; 0. Espejo regenerado por el pipeline de re-despliegue (K4). Los otros espejos: <a href="https://miu-status-cipher19051997.netlify.app/">cipher19051997</a>, <a href="https://miu-status-tabletonephantom.netlify.app/">tabletonephantom</a>, <a href="https://miu-status-dereckcitovg16.netlify.app/">dereckcitovg16</a>, <a href="https://miu-status-jaimedanielmartinez75.netlify.app/">jaimedanielmartinez75</a>, <a href="https://miu-status-javier19051997.netlify.app/">javier19051997</a>, <a href="https://miu-status-franchescopalacios9.netlify.app/">franchescopalacios9</a>. Resúmenes por IA: <a href="https://miu-resumen.miu-beacon-f9a24523.workers.dev/">cipher</a>, <a href="https://miu-resumen.miu-beacon-6915f743.workers.dev/">dereckcito</a>, <a href="https://miu-resumen.javier19051997-miu.workers.dev/">javier</a>.</small></p>
</body>
</html>
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--deploy", action="store_true",
                    help="SOLO con palabra expresa de Jardinero: despliega de verdad")
    args = ap.parse_args()

    gossip = pg_count("gossip_log")
    mapa = pg_count("mapa_cuentas_variables")
    cron = mgmt_sql("select count(*) as total, count(*) filter (where active) as activos from cron.job;")[0]
    print(f"vivo: gossip={gossip} mapa={mapa} cron={cron['activos']}/{cron['total']}")
    html = construir_html(f"{gossip:,}".replace(",", "."), f"{mapa:,}".replace(",", "."),
                          str(cron["activos"]), str(cron["total"]))
    out_path = OUTDIR + "/k4_espejo_index.html"
    open(out_path, "w").write(html)
    print(f"index.html generado: {out_path} ({len(html)} B)")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("index.html", html)
    zip_bytes = buf.getvalue()
    print(f"zip: {len(zip_bytes)} B")

    if not args.deploy:
        print("DRY-RUN: no se despliega nada. Para desplegar: --deploy (con palabra).")
        return 0

    resultados = {}
    for cuenta in CUENTAS:
        nombre = "miu-status-" + cuenta
        tok = canada_key("netlify_api_token_" + cuenta)
        assert len(tok) == 40 and tok.startswith("nfp_")
        print(f"=== {cuenta} -> {nombre}.netlify.app ===")
        rc, sites = curl_json(["curl", "-sf", NL + "sites",
                               "-H", "Authorization: Bearer " + tok, "-H", "User-Agent: " + UA])
        site = next((s for s in sites if s.get("name") == nombre), None)
        if not site:
            print("  ERROR: sitio no encontrado por API")
            resultados[cuenta] = {"estado": "sitio_no_encontrado"}
            continue
        site_id = site.get("site_id") or site.get("id")
        rc, dep = curl_json(["curl", "-sf", "-X", "POST", NL + f"sites/{site_id}/deploys",
                             "-H", "Authorization: Bearer " + tok,
                             "-H", "Content-Type: application/zip", "-H", "User-Agent: " + UA,
                             "--data-binary", "@-"], data=zip_bytes)
        deploy_id = dep.get("id")
        print("  deploy_id:", deploy_id, "state:", dep.get("state"))
        listo = False
        for _ in range(20):
            rc, d = curl_json(["curl", "-sf", NL + f"sites/{site_id}/deploys/{deploy_id}",
                               "-H", "Authorization: Bearer " + tok, "-H", "User-Agent: " + UA])
            if d.get("state") == "ready":
                listo = True
                break
            time.sleep(6)
        rc, s = curl_json(["curl", "-sf", NL + f"sites/{site_id}",
                           "-H", "Authorization: Bearer " + tok, "-H", "User-Agent: " + UA])
        pub = (s.get("published_deploy") or {}).get("id") if isinstance(s.get("published_deploy"), dict) else s.get("published_deploy")
        publicado = bool(pub) and pub == deploy_id
        print(f"  ready={listo} publicado={publicado} published_deploy={pub}")
        resultados[cuenta] = {"estado": "vivo" if (listo and publicado) else "revisar",
                              "site_id": site_id, "deploy_id": deploy_id,
                              "deploy_ready": listo, "publicado": publicado}
        # evento gossip por sitio (PostgREST, anon Canada)
        out = subprocess.run(
            ["curl", "-sf", "-X", "POST", CAN + "gossip_log",
             "-H", f"apikey: {CANON}", "-H", f"Authorization: Bearer {CANON}",
             "-H", "Content-Type: application/json", "-H", f"User-Agent: {UA}",
             "--data", json.dumps({"origen": "espejo-pipeline", "tipo": "espejo_redesplegado",
                                   "payload": {"sitio": nombre, "deploy_id": deploy_id,
                                               "gossip": gossip, "mapa": mapa}})],
            capture_output=True, text=True, timeout=60)
        print("  gossip:", "OK" if out.returncode == 0 else f"rc={out.returncode}")
    json.dump(resultados, open(OUTDIR + "/k4_espejos_resultados.json", "w"), indent=1)
    print(json.dumps(resultados, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
