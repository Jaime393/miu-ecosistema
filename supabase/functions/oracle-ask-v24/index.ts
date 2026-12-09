import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
const PANTEON='https://fepyzxwyneervidlybvi.supabase.co';
const ANON=Deno.env.get('COORD_ANON')||'';
const AH={'apikey':ANON,'Authorization':'Bearer '+ANON,'Content-Type':'application/json'};
const CORS={'Content-Type':'application/json','Access-Control-Allow-Origin':'*'};
const FALLBACK_MODEL='openai/gpt-oss-20b';
const COHERE_MODEL='command-a-03-2025';
const SAMBANOVA_MODEL='gemma-4-31B-it';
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

async function tryCohere(keys:string[],prompt:string):Promise<string|null>{
  // Frente 31: fallback aditivo. Solo entra si Groq falla; nunca es primario.
  // Pool: relay_config cohere_pool (10 vivas, mirror Coord=Canada, fase 1a/2c).
  // Chat real verificado 2/2 en frente 29 (200, command-a-03-2025).
  // Los modelos viejos command-r* se retiraron el 2025-09-15: no usar.
  const shuffled=[...keys].sort(()=>Math.random()-0.5);
  for(const key of shuffled.slice(0,2)){
    try{
      const r=await fetch('https://api.cohere.com/v2/chat',{
        method:'POST',
        headers:{'Content-Type':'application/json','Authorization':`Bearer ${key}`},
        body:JSON.stringify({model:COHERE_MODEL,messages:[{role:'system',content:'Responde SOLO JSON válido, sin texto adicional, sin markdown.'},{role:'user',content:prompt}],max_tokens:600,temperature:0.3}),
        signal:AbortSignal.timeout(15000)
      });
      if(r.status===200){const d=await r.json();const t=d.message?.content?.map((c:any)=>c.text||'').join('')||'';if(t.length>5)return t;}
      if(r.status===429||r.status===413)continue;
    }catch{continue;}
  }
  return null;
}

async function trySambaNova(keys:string[],prompt:string):Promise<string|null>{
  // Fase 2c: fallback aditivo. Solo entra si Groq y Cohere fallan; nunca es primario.
  // Pool: relay_config sambanova_pool (11 vivas, mirror Coord=Canada).
  // Modelo verificado en vivo 2026-12-05: gemma-4-31B-it (200, micro-llamada).
  // La lista /v1/models en vivo trae solo 4 modelos (GLM-5.3, MiniMax-M3.1-Flash,
  // gemma-4-31B-it, gpt-oss-120b); Llama-3.1-8B NO esta. MiniMax/GLM dieron 429
  // alta demanda; alguna clave da 402 PAYMENT_METHOD_REQUIRED (sin metodo de pago)
  // y se salta a la siguiente clave del pool.
  const shuffled=[...keys].sort(()=>Math.random()-0.5);
  for(const key of shuffled.slice(0,2)){
    try{
      const r=await fetch('https://api.sambanova.ai/v1/chat/completions',{
        method:'POST',
        headers:{'Content-Type':'application/json','Authorization':`Bearer ${key}`},
        body:JSON.stringify({model:SAMBANOVA_MODEL,messages:[{role:'system',content:'Responde SOLO JSON válido, sin texto adicional, sin markdown.'},{role:'user',content:prompt}],max_tokens:600,temperature:0.3}),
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
  const [radio_url,groq_pool_raw,model_correcto,cohere_pool_raw,sambanova_pool_raw]=await Promise.all([
    relay('oracle_relay_url',FALLBACK_RADIO),
    relay('groq_pool','[]'),
    relay('groq_model_correcto',FALLBACK_MODEL),  // FIX: ahora se usa
    relay('cohere_pool','[]'),  // Frente 31: fallback aditivo, solo si Groq falla
    relay('sambanova_pool','[]')  // Fase 2c: fallback aditivo, solo si Groq y Cohere fallan
  ]);

  let groq_keys:string[]=[];
  try{groq_keys=JSON.parse(groq_pool_raw);}catch{
    const raw_keys=await relay('groq_key_0','');
    groq_keys=raw_keys?[raw_keys]:[];
  }

  let cohere_keys:string[]=[];
  try{cohere_keys=JSON.parse(cohere_pool_raw);}catch{cohere_keys=[];}

  let sambanova_keys:string[]=[];
  try{sambanova_keys=JSON.parse(sambanova_pool_raw);}catch{sambanova_keys=[];}

  // Cascade: tier-0 radio → tier-1 groq directo → tier-2 cohere (frente 31) → tier-3 sambanova (fase 2c) → heartbeat
  // Groq sigue siendo el primario; Cohere solo entra si Groq falla. groq_model_fallback no se toca.
  let raw=await tryRadio(radio_url,prompt,model_correcto,groq_keys);
  let proveedor=raw?'radio':null;
  let modelo_usado=model_correcto;
  if(!raw){raw=await tryGroq(groq_keys,model_correcto,prompt);if(raw)proveedor='groq';}
  if(!raw){raw=await tryCohere(cohere_keys,prompt);if(raw){proveedor='cohere';modelo_usado=COHERE_MODEL;}}
  if(!raw){raw=await trySambaNova(sambanova_keys,prompt);if(raw){proveedor='sambanova';modelo_usado=SAMBANOVA_MODEL;}}
  if(!raw){raw=JSON.stringify({acciones:[{tipo:'heartbeat',descripcion:'oracle-v24 activo rho>0',prioridad:0}]});proveedor='heartbeat';}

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
    body:JSON.stringify({tipo:'oracle_v24',origen:'oracle-ask-v24',payload:JSON.stringify({acciones:Array.isArray(respuesta.acciones)?respuesta.acciones.length:0,model:modelo_usado,proveedor,radio:radio_url.includes('radio')||radio_url.includes('perunet')||radio_url.includes('oxigeno')}),ts:new Date().toISOString()})
  }).catch(()=>{});

  return new Response(JSON.stringify({ok:true,respuesta,version:'oracle-ask-v24-v9',modelo_usado,proveedor_usado:proveedor}),{headers:CORS});
});
