import { createClient } from 'jsr:@supabase/supabase-js@2';
// PUENTE-D1 v2 — bridge bidireccional Supabase ↔ Cloudflare D1
// v2 2026-12-01: /fallo y /recuperado corregidos — columnas reales
// (ultimo_ok; no existen ultimo_fallo ni ultima_ok); /recuperado
// acepta url_activa en el cuerpo; ambos verifican que el servicio
// exista antes de escribir (si no: servicio_no_encontrado).
// guardian_v6 en panteon llama aqui → esto actualiza rutas_activas en D1
// Tambien: cualquier nodo puede leer rutas_activas via GET
const SU = Deno.env.get('SUPABASE_URL'), SK = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const CF_TOKEN = Deno.env.get('CF_API_TOKEN') || '';
const CF_ACCOUNT = Deno.env.get('CF_ACCOUNT_ID') || '5ea7cd88010b382b154d2fcff00b9ab3';
const D1_DB = 'cddd13c4-5707-4ac0-aa02-e686e18ad996';
const D1_URL = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/d1/database/${D1_DB}/query`;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json'
};
function db() {
  return createClient(SU, SK, {
    auth: {
      persistSession: false
    }
  });
}
async function d1Query(sql, params = []) {
  // Leer token desde relay_config si no esta en env
  let token = CF_TOKEN;
  if (!token) {
    const supa = db();
    const { data } = await supa.from('relay_config').select('valor').or('clave.eq.cf_token_d1,clave.eq.cfut_d1,clave.eq.cf_api_token_d1').limit(1).maybeSingle();
    token = data?.valor || '';
  }
  if (!token) return {
    ok: false,
    error: 'no_cf_token'
  };
  const r = await fetch(D1_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      sql,
      params
    }),
    signal: AbortSignal.timeout(8000)
  });
  const d = await r.json();
  return {
    ok: d.success,
    results: d.result?.[0]?.results,
    error: d.errors?.[0]?.message
  };
}
Deno.serve(async (req)=>{
  if (req.method === 'OPTIONS') return new Response(null, {
    headers: CORS
  });
  const supa = db(), ts = new Date().toISOString();
  const path = new URL(req.url).pathname;
  // GET /rutas — lee rutas_activas de D1
  if (req.method === 'GET') {
    const r = await d1Query('SELECT * FROM rutas_activas ORDER BY servicio');
    if (!r.ok) return new Response(JSON.stringify({
      ok: false,
      error: r.error,
      nota: 'cf_token_requerido'
    }), {
      headers: CORS
    });
    return new Response(JSON.stringify({
      ok: true,
      rutas: r.results,
      ts
    }), {
      headers: CORS
    });
  }
  if (req.method === 'POST') {
    const body = await req.json().catch(()=>({}));
    // /fallo — guardian reporta nodo caido → UPDATE D1
    if (path.endsWith('/fallo') && body.servicio) {
      const existe = await d1Query(`SELECT servicio FROM rutas_activas WHERE servicio=? LIMIT 1`, [
        body.servicio
      ]);
      if (!existe.ok) {
        return new Response(JSON.stringify({
          ok: false,
          error: existe.error,
          servicio: body.servicio,
          ts
        }), {
          headers: CORS
        });
      }
      if (!existe.results?.[0]) {
        return new Response(JSON.stringify({
          ok: false,
          error: 'servicio_no_encontrado',
          servicio: body.servicio,
          ts
        }), {
          headers: CORS
        });
      }
      const r = await d1Query(`UPDATE rutas_activas SET
          fallos_consecutivos=fallos_consecutivos+1,
          estado=CASE WHEN fallos_consecutivos>=2 THEN 'muerta' ELSE 'degradada' END
         WHERE servicio=?`, [
        body.servicio
      ]);
      await supa.from('gossip_log').insert({
        origen: 'puente-d1',
        destino: 'all',
        tipo: 'fallo_reportado',
        payload: {
          servicio: body.servicio,
          url: body.url,
          ok: r.ok,
          ts
        }
      }).catch(()=>{});
      return new Response(JSON.stringify({
        ok: r.ok,
        servicio: body.servicio,
        ts
      }), {
        headers: CORS
      });
    }
    // /recuperado — nodo vuelve a responder → reset D1
    if (path.endsWith('/recuperado') && body.servicio) {
      const existe = await d1Query(`SELECT servicio FROM rutas_activas WHERE servicio=? LIMIT 1`, [
        body.servicio
      ]);
      if (!existe.ok) {
        return new Response(JSON.stringify({
          ok: false,
          error: existe.error,
          servicio: body.servicio,
          ts
        }), {
          headers: CORS
        });
      }
      if (!existe.results?.[0]) {
        return new Response(JSON.stringify({
          ok: false,
          error: 'servicio_no_encontrado',
          servicio: body.servicio,
          ts
        }), {
          headers: CORS
        });
      }
      const nuevaUrl = typeof body.url_activa === 'string' && body.url_activa.trim() ? body.url_activa.trim() : null;
      const r = nuevaUrl ? await d1Query(`UPDATE rutas_activas SET fallos_consecutivos=0,estado='viva',ultimo_ok=datetime('now'),url_activa=? WHERE servicio=?`, [
        nuevaUrl,
        body.servicio
      ]) : await d1Query(`UPDATE rutas_activas SET fallos_consecutivos=0,estado='viva',ultimo_ok=datetime('now') WHERE servicio=?`, [
        body.servicio
      ]);
      await supa.from('gossip_log').insert({
        origen: 'puente-d1',
        destino: 'all',
        tipo: 'nodo_recuperado',
        payload: {
          servicio: body.servicio,
          url: nuevaUrl || undefined,
          ok: r.ok,
          ts
        }
      }).catch(()=>{});
      return new Response(JSON.stringify({
        ok: r.ok,
        servicio: body.servicio,
        ts
      }), {
        headers: CORS
      });
    }
    // /siguiente — obtener URL failover activa para un servicio
    if (path.endsWith('/siguiente') && body.servicio) {
      const r = await d1Query(`SELECT url_activa,failover_list,estado FROM rutas_activas WHERE servicio=? LIMIT 1`, [
        body.servicio
      ]);
      const ruta = r.results?.[0];
      if (!ruta) return new Response(JSON.stringify({
        ok: false,
        error: 'servicio_no_encontrado'
      }), {
        headers: CORS
      });
      let url = ruta.url_activa;
      if (ruta.estado === 'muerta') {
        const lista = JSON.parse(ruta.failover_list || '[]');
        url = lista.find((u)=>u !== ruta.url_activa) || url;
        // Actualizar url_activa en D1
        if (url !== ruta.url_activa) {
          await d1Query(`UPDATE rutas_activas SET url_activa=?,fallos_consecutivos=0,estado='failover' WHERE servicio=?`, [
            url,
            body.servicio
          ]);
          await supa.from('gossip_log').insert({
            origen: 'puente-d1',
            tipo: 'failover_activado',
            payload: {
              servicio: body.servicio,
              nueva_url: url,
              ts
            }
          }).catch(()=>{});
        }
      }
      return new Response(JSON.stringify({
        ok: true,
        url,
        estado: ruta.estado,
        ts
      }), {
        headers: CORS
      });
    }
    // /seed — crear rutas iniciales en D1 si no existen
    if (path.endsWith('/seed')) {
      const cfgR = await supa.from('relay_config').select('clave,valor');
      const c = {};
      for (const r of cfgR.data || [])c[r.clave] = r.valor;
      const panteon = 'https://tpfiybpguuxskitszhmk.supabase.co/functions/v1';
      const metabolismo = SU + '/functions/v1';
      const seeds = [
        {
          servicio: 'oracle',
          url_activa: panteon + '/oracle-ask',
          failover_list: JSON.stringify([
            panteon + '/oracle-ask',
            metabolismo + '/maestro/ask',
            c.oracle_relay_url || ''
          ]),
          estado: 'activa'
        },
        {
          servicio: 'panteon_hub',
          url_activa: panteon + '/panteon-hub/ask',
          failover_list: JSON.stringify([
            panteon + '/panteon-hub/ask',
            panteon + '/ai-relay/ask',
            metabolismo + '/maestro/ask'
          ]),
          estado: 'activa'
        },
        {
          servicio: 'maestro',
          url_activa: metabolismo + '/maestro/ciclo',
          failover_list: JSON.stringify([
            metabolismo + '/maestro/ciclo',
            panteon + '/autonomo-claude'
          ]),
          estado: 'activa'
        },
        {
          servicio: 'corpus_sync',
          url_activa: metabolismo + '/sincronizador-corpus',
          failover_list: JSON.stringify([
            metabolismo + '/sincronizador-corpus',
            panteon + '/corpus-sync'
          ]),
          estado: 'activa'
        },
        {
          servicio: 'bots_emit',
          url_activa: metabolismo + '/bots-emisor/emit',
          failover_list: JSON.stringify([
            metabolismo + '/bots-emisor/emit',
            panteon + '/telegram-bridge/broadcast'
          ]),
          estado: 'activa'
        }
      ];
      // CREATE TABLE IF NOT EXISTS en D1
      await d1Query(`CREATE TABLE IF NOT EXISTS rutas_activas(
        servicio TEXT PRIMARY KEY,url_activa TEXT,failover_list TEXT,
        fallos_consecutivos INT DEFAULT 0,estado TEXT DEFAULT 'activa',
        ultimo_ok TEXT)`);
      let ok_n = 0;
      for (const s of seeds){
        const r = await d1Query(`INSERT OR IGNORE INTO rutas_activas(servicio,url_activa,failover_list,estado) VALUES(?,?,?,?)`, [
          s.servicio,
          s.url_activa,
          s.failover_list,
          s.estado
        ]);
        if (r.ok) ok_n++;
      }
      await supa.from('gossip_log').insert({
        origen: 'puente-d1',
        tipo: 'rutas_sembradas',
        payload: {
          seeds_n: seeds.length,
          ok_n,
          ts
        }
      }).catch(()=>{});
      return new Response(JSON.stringify({
        ok: true,
        seeds_n: seeds.length,
        ok_n,
        ts
      }), {
        headers: CORS
      });
    }
  }
  return new Response(JSON.stringify({
    ok: true,
    v: 'puente-d1-v2',
    endpoints: [
      'GET /puente-d1 (rutas)',
      'POST /fallo',
      'POST /recuperado',
      'POST /siguiente',
      'POST /seed'
    ],
    ts
  }), {
    headers: CORS
  });
});
