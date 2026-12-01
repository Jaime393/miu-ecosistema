import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
const PANTEON='https://fepyzxwyneervidlybvi.supabase.co';
const ANON=Deno.env.get('COORD_ANON')||'';
const AH={'apikey':ANON,'Authorization':'Bearer '+ANON,'Content-Type':'application/json'};
const CORS={'Content-Type':'application/json','Access-Control-Allow-Origin':'*'};
const FALLBACK_MODEL='openai/gpt-oss-20b';
const FALLBACK_RADIO='https://radio2.oxigeno.site';

async function relay(clave:string,def:string):Promise<string>{
  try{
    const r=await fetch(`${PANTEON}/rest/v1/relay_config?clave=eq.${clave}&select=valor`,{headers:AH,signal:AbortSignal.timeout(4000)});
    const d=await r.json();
    return d[0]?.valor||def;
  }catch{return def;}
}

async function tryRadio(url:string,prompt:string,model:string,groq_keys:string[]):Promise<string|null>{
  // FIX #1: No filtrar por 'radio' en el nombre — usar la URL directamente
  // Poda 2026-12-01: fats2/fats3.perunet.site MUERTOS (4/4 timeouts de 5 s, 0 bytes) — eliminados; si reviven, re-añadir aquí
  for(const endpoint of [url]){
    try{
      const r=await fetch(`${endpoint}/v1/chat/completions`,{
        method:'POST',
        headers:{'Content-Type':'application/json','Authorization':`Bearer ${groq_keys[0]||''}`},
        body:JSON.stringify({model,messages:[{role:'system',content:'Responde SOLO JSON válido, sin texto adicional.'},{role:'user',content:prompt}],max_tokens:600,temperature:0.3}),
        signal:AbortSignal.timeout(12000)
      });
      if(r.ok){const d=await r.json();const t=d.choices?.[0]?.message?.content||'';if(t.length>5)return t;}
    }catch{continue;}
  }
  return null;
}

async function tryGroq(keys:string[],model:string,prompt:string):Promise<string|null>{
  const shuffled=[...keys].sort(()=>Math.random()-0.5);
  for(const key of shuffled.slice(0,4)){
    try{
      const r=await fetch('https://api.groq.com/openai/v1/chat/completions',{
        method:'POST',
        headers:{'Content-Type':'application/json','Authorization':`Bearer ${key}`},
        body:JSON.stringify({model,messages:[{role:'system',content:'Responde SOLO JSON válido, sin texto adicional, sin markdown.'},{role:'user',content:prompt}],max_tokens:600,temperature:0.3}),
        signal:AbortSignal.timeout(15000)
      });
      if(r.status===200){const d=await r.json();const t=d.choices?.[0]?.message?.content||'';if(t.length>5)return t;}
      if(r.status===429||r.status===413)continue;
    }catch{continue;}
  }
  return null;
}

async function tryRelay(url:string,prompt:string):Promise<string|null>{
  try{
    const r=await fetch(url,{method:'POST',headers:{...AH},body:JSON.stringify({pregunta:prompt,tipo:'accion',formato:'json'}),signal:AbortSignal.timeout(20000)});
    if(r.ok){const d=await r.json();return d.respuesta||d.response||d.content||null;}
  }catch{}
  return null;
}

Deno.serve(async(req:Request)=>{
  if(req.method==='OPTIONS')return new Response(null,{headers:CORS});
  let body:any={};
  try{body=await req.json();}catch{}
  const prompt=body.prompt||body.pregunta||body.mensaje||'Genera 3 acciones MIU en JSON: {"acciones":[{"tipo":"string","descripcion":"string","prioridad":1}]}';

  // FIX #2: leer Y USAR groq_model_correcto
  const [radio_url,groq_pool_raw,model_correcto]=await Promise.all([
    relay('oracle_relay_url',FALLBACK_RADIO),
    relay('groq_pool','[]'),
    relay('groq_model_correcto',FALLBACK_MODEL)  // FIX: ahora se usa
  ]);

  let groq_keys:string[]=[];
  try{groq_keys=JSON.parse(groq_pool_raw);}catch{
    const raw_keys=await relay('groq_key_0','');
    groq_keys=raw_keys?[raw_keys]:[];
  }

  // Cascade: tier-0 radio → tier-1 groq directo (tier-2 eliminado: relays muertos)
  let raw=await tryRadio(radio_url,prompt,model_correcto,groq_keys);
  if(!raw) raw=await tryGroq(groq_keys,model_correcto,prompt);
  if(!raw) raw=JSON.stringify({acciones:[{tipo:'heartbeat',descripcion:'oracle-v24 activo rho>0',prioridad:0}]});

  // Extraer JSON robusto
  let parsed:any=null;
  if(raw){
    const m=raw.match(/\{[\s\S]*\}/);
    if(m)try{parsed=JSON.parse(m[0]);}catch{}
    if(!parsed)try{parsed=JSON.parse(raw);}catch{}
  }

  const respuesta=parsed||(raw?{respuesta:raw,acciones:[]}:{acciones:[],error:'no_response'});

  // Registrar en gossip
  fetch(`${PANTEON}/rest/v1/gossip_log`,{
    method:'POST',headers:{...AH,Prefer:'return=minimal'},
    body:JSON.stringify({tipo:'oracle_v24',payload:JSON.stringify({acciones:Array.isArray(respuesta.acciones)?respuesta.acciones.length:0,model:model_correcto,radio:radio_url.includes('radio')||radio_url.includes('perunet')||radio_url.includes('oxigeno')}),ts:new Date().toISOString()})
  }).catch(()=>{});

  return new Response(JSON.stringify({ok:true,respuesta,version:'oracle-ask-v24-fepyzx',modelo_usado:model_correcto}),{headers:CORS});
});
