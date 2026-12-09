#!/usr/bin/env python3
"""termux_heartbeat — publica estado real de Termux a Coord gossip_log.

CORREGIDO 2026-12-09 (fase 3, decision 11):
- Sin source_node / evidence_level (no existen en gossip_log de Coord -> POST 400).
- contexto-global apunta a Coord (antes al Panteon/colmena borrado).
- El POST comprueba su HTTP y deja constancia local si falla.
"""
import json, re, subprocess
from datetime import datetime, timezone
from pathlib import Path

HOME = Path("/data/data/com.termux/files/home")
SD = Path("/storage/25A9-180D")
NUT = HOME / "miu/state"
ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZlcHl6eHd5bmVlcnZpZGx5YnZpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODk4NDc1NTQsImV4cCI6MjEwNTQyMzU1NH0.S6meOse3Xfq2d9k5nO4fjL3tseQOzvPNAsubGa0gl6k"
BASE = "https://fepyzxwyneervidlybvi.supabase.co/rest/v1/gossip_log"

def code(url, t=6):
    try:
        r = subprocess.run(["curl","-s","-o","/dev/null","-w","%{http_code}",
            "--max-time",str(t), url], capture_output=True, text=True, timeout=t+3)
        return int(r.stdout.strip() or 0)
    except: return 0

def main():
    pool = json.loads((NUT/"pool_credenciales.json").read_text()) if (NUT/"pool_credenciales.json").exists() else {}
    servicios = pool.get("servicios", {})

    tunnel = ""
    for f in [HOME/"miu-ecosistema/.state/tunnel_stable.txt", HOME/"miu-ecosistema/.state/tunnel_url.txt"]:
        if f.exists(): tunnel = f.read_text().strip(); break
    tunnel_ok = code(f"{tunnel}/health") if tunnel else 0

    # Buscar módulos en las 2 rutas posibles
    modulos = 0
    for d in [
        SD/"biblioteca_miu/todo/miu-ecosistema/modulos/flex",
        SD/"miu-brain-backup/miu-ecosistema/modulos/flex",
        HOME/"miu-ecosistema/modulos/flex",
    ]:
        if d.exists(): modulos += len(list(d.glob("*.py")))

    tg = SD/".miu-base/tg_bots_vivos.json"
    bots = len(set(re.findall(r"\d{9,12}:[A-Za-z0-9_-]{35,}", tg.read_text(errors="ignore")))) if tg.exists() else 0

    mesh_code = code("https://script.google.com/macros/s/AKfycbywWkuw8Dx_tuS6wIufgbmHi00lLgQ5TIFBQOp7U--6EDzlWSz693P_ulPuflVKorI/exec?token=MIU_5F8A6A80DFFE1701&action=ping", t=10)

    estado = {
        "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "local_ok": True,
        "tunnel": tunnel,
        "tunnel_ok": tunnel_ok == 200,
        "bots_count": bots,
        "modulos": modulos,
        "pool_servicios": len(servicios),
        "pool_con_vivos": sum(1 for s in servicios.values() if s.get("vivos",0) > 0),
        "pool_failover": pool.get("resumen", {}).get("servicios_con_failover", 0),
        "mesh_http": mesh_code,
        "mesh_ok": mesh_code in (200, 302),
        "phi": None,
        "phi_fuente": "sin_medidor_local",
    }
    # Leer estado real del enjambre (contexto-global es el único con datos medidos)
    try:
        r = subprocess.run([
            "curl","-s","--max-time","8",
            "https://fepyzxwyneervidlybvi.supabase.co/functions/v1/contexto-global",
            "-H", f"Authorization: Bearer {ANON}",
            "-H", f"apikey: {ANON}",
        ], capture_output=True, text=True, timeout=12)
        red = json.loads(r.stdout)
        (NUT / "contexto_red.json").write_text(json.dumps(red, indent=2))
        vitales = red.get("vitales", {})
        estado["phi_enjambre"] = vitales.get("phi")
        estado["rho_enjambre"] = vitales.get("rho")
        estado["savia_enjambre"] = vitales.get("savia")
        estado["ciclo_enjambre"] = vitales.get("ciclo")
        estado["avisos_red"] = [
            red.get("make",{}).get("nota"),
            red.get("cloudflare",{}).get("nota"),
            red.get("llm",{}).get("nota"),
        ]
    except Exception:
        pass

    payload = {
        "origen": "termux-v270",
        "destino": "enjambre",
        "tipo": "termux_heartbeat",
        "payload": estado,
    }
    # POST con comprobacion del HTTP (antes: sin check, el 400 por columnas
    # inexistentes pasaba en silencio ~15,5 h). El fallo queda en local.
    try:
        r = subprocess.run([
            "curl","-s","-w","\\n%{http_code}","-X","POST", BASE,
            "-H", f"apikey: {ANON}",
            "-H", f"Authorization: Bearer {ANON}",
            "-H", "Content-Type: application/json",
            "-d", json.dumps(payload),
        ], capture_output=True, text=True, timeout=35)
        cuerpo, _, http = r.stdout.rpartition("\\n")
        http = int(http.strip() or 0)
        print(f"termux_heartbeat POST {BASE} -> HTTP {http}")
        if http < 200 or http >= 300:
            (NUT / "termux_heartbeat_ultimo_fallo.json").write_text(json.dumps({
                "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "http": http, "respuesta": cuerpo[:500],
            }, indent=2))
            print(f"termux_heartbeat FALLO HTTP {http} (ver termux_heartbeat_ultimo_fallo.json)")
    except Exception as e:
        print(f"termux_heartbeat POST excepcion: {e}")

if __name__ == "__main__":
    main()
