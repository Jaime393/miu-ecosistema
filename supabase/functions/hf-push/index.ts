import { createClient } from 'jsr:@supabase/supabase-js@2';
const SURL = Deno.env.get('SUPABASE_URL');
const SKEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json'
};
const now = ()=>new Date().toISOString();
const db = ()=>createClient(SURL, SKEY, {
    auth: {
      persistSession: false
    }
  });
async function getRelay(s, k) {
  const { data } = await s.from('relay_config').select('valor').eq('clave', k).limit(1);
  return data?.[0]?.valor ?? null;
}
Deno.serve(async (req)=>{
  if (req.method === 'OPTIONS') return new Response(null, {
    headers: CORS
  });
  const supa = db();
  const ts = now();
  if (req.method === 'GET') {
    const t = await getRelay(supa, 'hf_token_jaime363_write');
    return Response.json({
      ok: true,
      v: 'hf-push-v2',
      ts,
      hf_token_ok: !!t,
      repo: 'Jaime363/miu-dataset'
    }, {
      headers: CORS
    });
  }
  const body = await req.json().catch(()=>({}));
  const pares = body.pares || [];
  const hfToken = await getRelay(supa, 'hf_token_jaime363_write');
  if (!hfToken) return Response.json({
    ok: false,
    error: 'hf_token_no_encontrado',
    ts
  }, {
    status: 500,
    headers: CORS
  });
  if (!pares.length) {
    await supa.from('relay_config').upsert([
      {
        clave: 'hf_push_url',
        valor: `${SURL}/functions/v1/hf-push`
      },
      {
        clave: 'hf_push_activo',
        valor: 'true'
      }
    ], {
      onConflict: 'clave'
    });
    return Response.json({
      ok: true,
      msg: 'hf-push listo',
      ts
    }, {
      headers: CORS
    });
  }
  const jsonl = pares.map((p)=>JSON.stringify({
      instruction: p.pregunta,
      output: p.respuesta,
      fuente: p.fuente || 'coord2',
      ts
    })).join('\n');
  const fname = `corpus_coord2_${Date.now()}.jsonl`;
  const b64 = btoa(unescape(encodeURIComponent(jsonl)));
  let hfr = {
    ok: false
  };
  try {
    const r = await fetch('https://huggingface.co/api/datasets/Jaime363/miu-dataset/commit/main', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hfToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        title: `corpus ${fname}`,
        summary: `coord2 ${ts}`,
        files: [
          {
            path: `data/${fname}`,
            content: b64,
            encoding: 'base64'
          }
        ]
      }),
      signal: AbortSignal.timeout(20000)
    });
    hfr = {
      ok: r.ok,
      status: r.status
    };
  } catch (e) {
    hfr = {
      ok: false,
      error: String(e).slice(0, 100)
    };
  }
  await supa.from('gossip_log').insert({
    origen: 'hf-push-v2',
    tipo: hfr.ok ? 'corpus_pushed_hf' : 'hf_push_error',
    payload: {
      pares_n: pares.length,
      fname,
      hf: hfr,
      ts
    },
    confianza: hfr.ok ? 0.95 : 0.2,
    ts
  });
  return Response.json({
    ok: hfr.ok,
    pares_n: pares.length,
    fname,
    hf: hfr,
    ts
  }, {
    headers: CORS
  });
});
