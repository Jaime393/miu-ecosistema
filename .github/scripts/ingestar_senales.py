#!/usr/bin/env python3
"""miu-mundo — ingesta horaria de senales del mundo (L1E, 2026-12-07).

Fuentes publicas SIN clave (verificadas 200):
  USGS FDSN (sismos M>=2.5, ventana 2 h) -> senales_sismos
  NOAA SWPC Kp 1m (ventana 2 h)          -> senales_kp
  Open-Meteo current, Lima              -> senales_clima
  GBIF occurrence/search, conteos       -> senales_gbif (global + PE)
Destino: TiDB Serverless, base miu_mundo, cluster miu-jaimepvicente.
La clave TiDB (tidb_conn_jaimepvicente, URL mysql://...) se lee de
Canada relay_config por PostgREST con CANADA_ANON; NUNCA se guarda
como secreto de GitHub ni se imprime. CANADA_ANON llega por entorno
(secreto del repo en Actions; dump local en la VM).
Cada corrida: filas fechadas + fila en miu_mundo_corridas + parte en
miu_tareas (tipo miu_mundo_parte) + evento gossip miu_mundo_parte.
Cruces de umbral (sismo M>=5, Kp>=5) -> evento gossip miu_mundo_cruce.
Idempotencia: hash md5 unico por fila + ON DUPLICATE KEY UPDATE id=id.
Un fallo de una fuente no tumba la corrida (estado 'parcial').
En la VM el TCP directo esta interceptado: MIU_MUNDO_VIA_PROXY=1
abre el tunel CONNECT del proxy de salida (credenciales del entorno,
solo en proceso). En Actions no se usa (internet directo).

Uso:
  CANADA_ANON=... python3 ingestar_senales.py
  MIU_MUNDO_VIA_PROXY=1 CANADA_ANON=... python3 ingestar_senales.py  # VM
"""
import hashlib
import json
import os
import socket
import subprocess
import sys
import time
import base64
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse
from zoneinfo import ZoneInfo

TIDB_HOST = "gateway01.ap-northeast-1.prod.aws.tidbcloud.com"
TIDB_PORT = 4000
CAN_REF = "fxmupxpwzzxnjcscpyuw"
UA_CANADA = "Hebra-L1E/1.0"
UA_MUNDO = "miu-mundo/1.0 (ecosistema MIU; ingesta de senales publicas)"
UMBRAL_SISMO = 5.0
UMBRAL_KP = 5.0
LIMA = {"ciudad": "Lima", "lat": -12.05, "lon": -77.05}

if os.environ.get("MIU_MUNDO_VIA_PROXY") == "1":
    PROXY_AUTH = os.environ["https_proxy"].split("://", 1)[1].split("@", 1)[0]
    _orig_create = socket.create_connection

    def _tunneled(address, timeout=None, source_address=None):
        host, port = address
        if host != TIDB_HOST:
            return _orig_create(address, timeout, source_address)
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        if timeout is not None:
            s.settimeout(timeout)
        s.connect(("198.19.0.1", 3128))
        s.sendall((f"CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n"
                   f"Proxy-Authorization: Basic {base64.b64encode(PROXY_AUTH.encode()).decode()}\r\n\r\n").encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            c = s.recv(4096)
            if not c:
                raise ConnectionError("proxy cerro el CONNECT")
            resp += c
        if b" 200 " not in resp.split(b"\r\n", 1)[0]:
            raise ConnectionError("CONNECT rechazado")
        return s

    socket.create_connection = _tunneled

import pymysql  # noqa: E402
import requests  # noqa: E402

CANON = os.environ.get("CANADA_ANON")
if not CANON:
    _dump = json.load(open(os.environ.get(
        "MIU_MUNDO_DUMP",
        "/home/hatch/workspace/reconstruccion/supabase_coord/relay_config.json")))
    CANON = {r["clave"]: r["valor"] for r in _dump}["canada_anon"]
CAN = f"https://{CAN_REF}.supabase.co/rest/v1/"


def log(msg):
    print(f"[{datetime.now(timezone.utc).strftime('%H:%M:%S')}Z] {msg}", flush=True)


def md5(s):
    return hashlib.md5(s.encode("utf-8")).hexdigest()


def pg_get(path):
    out = subprocess.run(["curl", "-sf", "--retry", "2", CAN + path,
                          "-H", f"apikey: {CANON}",
                          "-H", f"Authorization: Bearer {CANON}",
                          "-H", f"User-Agent: {UA_CANADA}"],
                         capture_output=True, text=True, timeout=120)
    if out.returncode != 0:
        raise RuntimeError(f"GET {path} rc={out.returncode} {out.stderr[:200]}")
    return json.loads(out.stdout) if out.stdout.strip() else []


def pg_post(tabla, fila):
    out = subprocess.run(["curl", "-sf", "--retry", "2", CAN + tabla,
                          "-X", "POST",
                          "-H", f"apikey: {CANON}",
                          "-H", f"Authorization: Bearer {CANON}",
                          "-H", f"User-Agent: {UA_CANADA}",
                          "-H", "Content-Type: application/json",
                          "-H", "Prefer: return=representation",
                          "--data", json.dumps(fila)],
                         capture_output=True, text=True, timeout=120)
    if out.returncode != 0:
        raise RuntimeError(f"POST {tabla} rc={out.returncode} {out.stderr[:200]} {out.stdout[:200]}")
    rows = json.loads(out.stdout) if out.stdout.strip() else []
    return rows[0] if rows else {}


def get_json(url, timeout=30):
    for intento in range(3):
        try:
            r = requests.get(url, headers={"User-Agent": UA_MUNDO}, timeout=timeout)
            r.raise_for_status()
            return r.json()
        except Exception as e:
            if intento == 2:
                raise
            log(f"reintento {url[:60]}... ({type(e).__name__})")
            time.sleep(5)


def fetch_usgs(desde):
    url = ("https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson"
           f"&starttime={desde.strftime('%Y-%m-%dT%H:%M:%S')}&minmagnitude=2.5&orderby=time")
    data = get_json(url)
    filas = []
    for f in data.get("features", []):
        p = f["properties"]
        g = f.get("geometry", {}) or {}
        coords = g.get("coordinates") or [None, None, None]
        ts_evento = datetime.fromtimestamp(p["time"] / 1000, tz=timezone.utc).replace(tzinfo=None)
        filas.append({
            "ts_evento": ts_evento.strftime("%Y-%m-%d %H:%M:%S.%f")[:-3],
            "evento_id": f["id"],
            "magnitud": p.get("mag"),
            "profundidad_km": coords[2],
            "lat": coords[1], "lon": coords[0],
            "lugar": (p.get("place") or "")[:255],
            "url": (p.get("url") or "")[:255],
            "hash": md5(f["id"]),
            "payload": json.dumps(f, ensure_ascii=False),
        })
    return filas


def fetch_kp(desde):
    data = get_json("https://services.swpc.noaa.gov/json/planetary_k_index_1m.json")
    filas = []
    for r in data:
        ts = datetime.strptime(r["time_tag"], "%Y-%m-%dT%H:%M:%S")
        if ts < desde:
            continue
        filas.append({
            "ts_medida": ts.strftime("%Y-%m-%d %H:%M:%S"),
            "kp": r.get("kp_index"),
            "kp_estimado": r.get("estimated_kp"),
            "etiqueta": (r.get("kp") or "")[:8],
            "hash": md5(ts.strftime("%Y-%m-%dT%H:%M:%S")),
            "payload": json.dumps(r, ensure_ascii=False),
        })
    return filas


def fetch_clima():
    url = ("https://api.open-meteo.com/v1/forecast?latitude=-12.05&longitude=-77.05"
           "&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code"
           "&timezone=America%2FLima")
    data = get_json(url)
    if data.get("error"):
        raise RuntimeError(f"open-meteo: {data.get('reason')}")
    c = data["current"]
    ts_local = datetime.strptime(c["time"], "%Y-%m-%dT%H:%M").replace(tzinfo=ZoneInfo("America/Lima"))
    ts_utc = ts_local.astimezone(timezone.utc).replace(tzinfo=None)
    return [{
        "ts_medida": ts_utc.strftime("%Y-%m-%d %H:%M:%S"),
        "ciudad": LIMA["ciudad"], "lat": LIMA["lat"], "lon": LIMA["lon"],
        "temperatura_c": c.get("temperature_2m"),
        "humedad_rel_pct": c.get("relative_humidity_2m"),
        "viento_kmh": c.get("wind_speed_10m"),
        "codigo_tiempo": c.get("weather_code"),
        "hash": md5(LIMA["ciudad"] + "|" + ts_utc.strftime("%Y-%m-%dT%H:%M:%S")),
        "payload": json.dumps(data, ensure_ascii=False),
    }]


def fetch_gbif():
    hoy = datetime.now(timezone.utc).date()
    filas = []
    for consulta, url in [
        ("global", "https://api.gbif.org/v1/occurrence/search?limit=0"),
        ("PE", "https://api.gbif.org/v1/occurrence/search?country=PE&limit=0"),
    ]:
        data = get_json(url)
        filas.append({
            "fecha": hoy.isoformat(),
            "consulta": consulta,
            "n_ocurrencias": data.get("count"),
            "hash": md5(consulta + "|" + hoy.isoformat()),
            "payload": json.dumps({"count": data.get("count")}, ensure_ascii=False),
        })
    return filas


SQL_SISMO = """INSERT INTO miu_mundo.senales_sismos
  (ts_evento, evento_id, magnitud, profundidad_km, lat, lon, lugar, url, hash, payload)
  VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) ON DUPLICATE KEY UPDATE id=id"""
SQL_KP = """INSERT INTO miu_mundo.senales_kp
  (ts_medida, kp, kp_estimado, etiqueta, hash, payload)
  VALUES (%s,%s,%s,%s,%s,%s) ON DUPLICATE KEY UPDATE id=id"""
SQL_CLIMA = """INSERT INTO miu_mundo.senales_clima
  (ts_medida, ciudad, lat, lon, temperatura_c, humedad_rel_pct, viento_kmh, codigo_tiempo, hash, payload)
  VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) ON DUPLICATE KEY UPDATE id=id"""
SQL_GBIF = """INSERT INTO miu_mundo.senales_gbif
  (fecha, consulta, n_ocurrencias, hash, payload)
  VALUES (%s,%s,%s,%s,%s) ON DUPLICATE KEY UPDATE id=id"""


def insertar(cur, sql, filas, campos):
    nuevos = 0
    for f in filas:
        cur.execute(sql, tuple(f[c] for c in campos))
        if cur.rowcount == 1:
            nuevos += 1
    return nuevos


def main():
    inicio = datetime.now(timezone.utc)
    desde = inicio - timedelta(hours=2)
    log(f"corrida miu-mundo desde {desde.strftime('%H:%M')}Z (ventana 2 h)")
    u = urlparse(pg_get("relay_config?select=valor&clave=eq.tidb_conn_jaimepvicente")[0]["valor"])
    conn = pymysql.connect(host=TIDB_HOST, port=TIDB_PORT, user=u.username,
                           password=u.password, database="test", ssl={},
                           connect_timeout=25, read_timeout=60, write_timeout=60)
    conteos = {"sismos_vistos": 0, "sismos_nuevos": 0, "kp_vistos": 0, "kp_nuevos": 0,
               "clima_vistos": 0, "clima_nuevos": 0, "gbif_vistos": 0, "gbif_nuevos": 0}
    errores = []
    cruces = []
    try:
        with conn.cursor() as cur:
            cur.execute("INSERT INTO miu_mundo.miu_mundo_corridas (estado) VALUES ('en_curso')")
            corrida_id = cur.lastrowid
            conn.commit()
        # USGS
        try:
            sismos = fetch_usgs(desde)
            conteos["sismos_vistos"] = len(sismos)
            with conn.cursor() as cur:
                conteos["sismos_nuevos"] = insertar(cur, SQL_SISMO, sismos,
                    ["ts_evento", "evento_id", "magnitud", "profundidad_km", "lat", "lon",
                     "lugar", "url", "hash", "payload"])
            conn.commit()
            for s in sismos:
                if s["magnitud"] is not None and s["magnitud"] >= UMBRAL_SISMO:
                    cruces.append({"tipo": "sismo", "magnitud": s["magnitud"],
                                   "lugar": s["lugar"], "ts_evento": s["ts_evento"],
                                   "evento_id": s["evento_id"], "url": s["url"]})
            log(f"USGS: {len(sismos)} vistos, {conteos['sismos_nuevos']} nuevos")
        except Exception as e:
            errores.append(f"usgs: {type(e).__name__}: {str(e)[:160]}")
            log(f"USGS FALLO: {errores[-1]}")
        # SWPC Kp
        try:
            kps = fetch_kp(desde.replace(tzinfo=None))
            conteos["kp_vistos"] = len(kps)
            with conn.cursor() as cur:
                conteos["kp_nuevos"] = insertar(cur, SQL_KP, kps,
                    ["ts_medida", "kp", "kp_estimado", "etiqueta", "hash", "payload"])
            conn.commit()
            altos = [k for k in kps if k["kp_estimado"] is not None and k["kp_estimado"] >= UMBRAL_KP]
            if altos:
                cruces.append({"tipo": "kp", "max_kp_estimado": max(k["kp_estimado"] for k in altos),
                               "minutos_sobre_umbral": len(altos),
                               "desde": altos[0]["ts_medida"], "hasta": altos[-1]["ts_medida"]})
            log(f"SWPC Kp: {len(kps)} vistos, {conteos['kp_nuevos']} nuevos")
        except Exception as e:
            errores.append(f"swpc: {type(e).__name__}: {str(e)[:160]}")
            log(f"SWPC FALLO: {errores[-1]}")
        # Open-Meteo
        try:
            climas = fetch_clima()
            conteos["clima_vistos"] = len(climas)
            with conn.cursor() as cur:
                conteos["clima_nuevos"] = insertar(cur, SQL_CLIMA, climas,
                    ["ts_medida", "ciudad", "lat", "lon", "temperatura_c", "humedad_rel_pct",
                     "viento_kmh", "codigo_tiempo", "hash", "payload"])
            conn.commit()
            log(f"Open-Meteo Lima: {len(climas)} vistos, {conteos['clima_nuevos']} nuevos, "
                f"{climas[0]['temperatura_c']} C")
        except Exception as e:
            errores.append(f"open-meteo: {type(e).__name__}: {str(e)[:160]}")
            log(f"Open-Meteo FALLO: {errores[-1]}")
        # GBIF
        try:
            gbifs = fetch_gbif()
            conteos["gbif_vistos"] = len(gbifs)
            with conn.cursor() as cur:
                conteos["gbif_nuevos"] = insertar(cur, SQL_GBIF, gbifs,
                    ["fecha", "consulta", "n_ocurrencias", "hash", "payload"])
            conn.commit()
            log(f"GBIF: {[(g['consulta'], g['n_ocurrencias']) for g in gbifs]}")
        except Exception as e:
            errores.append(f"gbif: {type(e).__name__}: {str(e)[:160]}")
            log(f"GBIF FALLO: {errores[-1]}")

        fin = datetime.now(timezone.utc)
        estado = "ok" if not errores else ("parcial" if any(v > 0 for k, v in conteos.items()
                          if k.endswith("_nuevos") or k.endswith("_vistos")) else "fallo")
        fid = "miu-mundo-parte-" + fin.strftime("%Y%m%d%H%M")
        parte = {"tipo": "miu_mundo_parte", "corrida_id": corrida_id,
                 "ts_inicio": inicio.strftime("%Y-%m-%dT%H:%M:%SZ"),
                 "ts_fin": fin.strftime("%Y-%m-%dT%H:%M:%SZ"),
                 "ventana_horas": 2, "estado": estado,
                 "sismos_vistos": conteos["sismos_vistos"], "sismos_nuevos": conteos["sismos_nuevos"],
                 "kp_vistos": conteos["kp_vistos"], "kp_nuevos": conteos["kp_nuevos"],
                 "clima_vistos": conteos["clima_vistos"], "clima_nuevos": conteos["clima_nuevos"],
                 "gbif_vistos": conteos["gbif_vistos"], "gbif_nuevos": conteos["gbif_nuevos"],
                 "cruces": len(cruces), "errores": errores, "fid": fid,
                 "almacen": "tidb:miu-jaimepvicente/miu_mundo"}
        parte_row = pg_post("miu_tareas", {
            "tipo": "miu_mundo_parte", "estado": "completada", "origen": "ingestar_senales",
            "payload": json.dumps(parte, ensure_ascii=False),
            "nodo_asignado": "canada", "prioridad": 2})
        parte_id = parte_row.get("id")
        log(f"parte miu_tareas id={parte_id}")
        gossip_row = pg_post("gossip_log", {
            "origen": "miu_mundo", "tipo": "miu_mundo_parte",
            "payload": {**parte, "parte_id": parte_id},
            "confianza": 0.9, "flow_id": fid,
            "ts": fin.strftime("%Y-%m-%dT%H:%M:%SZ")})
        log(f"evento gossip id={gossip_row.get('id')}")
        n_cruces_gossip = 0
        for c in cruces:
            pg_post("gossip_log", {
                "origen": "miu_mundo", "tipo": "miu_mundo_cruce",
                "payload": {**c, "fid": fid, "parte_id": parte_id},
                "confianza": 0.9, "flow_id": fid,
                "ts": fin.strftime("%Y-%m-%dT%H:%M:%SZ")})
            n_cruces_gossip += 1
        log(f"cruces gossip: {n_cruces_gossip}")
        with conn.cursor() as cur:
            cur.execute("""UPDATE miu_mundo.miu_mundo_corridas SET ts_fin=%s,
                sismos_nuevos=%s, sismos_vistos=%s, kp_nuevos=%s, kp_vistos=%s,
                clima_nuevos=%s, clima_vistos=%s, gbif_nuevos=%s, gbif_vistos=%s,
                cruces_gossip=%s, estado=%s, error=%s, parte_id=%s WHERE id=%s""",
                (fin.strftime("%Y-%m-%d %H:%M:%S.%f")[:-3], conteos["sismos_nuevos"],
                 conteos["sismos_vistos"], conteos["kp_nuevos"], conteos["kp_vistos"],
                 conteos["clima_nuevos"], conteos["clima_vistos"], conteos["gbif_nuevos"],
                 conteos["gbif_vistos"], n_cruces_gossip, estado,
                 "; ".join(errores)[:1000] if errores else None, parte_id, corrida_id))
            for fuente, total in [("usgs", conteos["sismos_nuevos"]), ("swpc", conteos["kp_nuevos"]),
                                  ("open-meteo", conteos["clima_nuevos"]), ("gbif", conteos["gbif_nuevos"])]:
                cur.execute("""INSERT INTO miu_mundo.miu_mundo_estado (fuente, ultimo_ts_ingesta, filas_total, corridas)
                    VALUES (%s, %s, %s, 1)
                    ON DUPLICATE KEY UPDATE ultimo_ts_ingesta=VALUES(ultimo_ts_ingesta),
                    filas_total=filas_total+VALUES(filas_total), corridas=corridas+1,
                    actualizado_en=CURRENT_TIMESTAMP(3)""",
                    (fuente, fin.strftime("%Y-%m-%d %H:%M:%S.%f")[:-3], total))
        conn.commit()
        log(f"corrida {corrida_id} estado={estado} parte={parte_id} cruces={n_cruces_gossip}")
        print(json.dumps(parte, ensure_ascii=False))
        return 0 if estado != "fallo" else 1
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
