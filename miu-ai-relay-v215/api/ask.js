// MIU AI Relay V215 — endpoint /api/ask
// Cascada: Groq (gpt-oss-20b) → Groq (qwen3-32b) → Groq (gpt-oss-120b)
// CORS abierto — cualquier nodo puede llamar sin auth
// v215.1 (2026-12-01): se quitan los llama muertos (404 en Groq desde
// su retirada) y se acepta cualquier texto no vacío — el filtro
// length>5 rechazaba respuestas válidas cortas ("OK") y eso, sumado
// a los dos fallbacks muertos, producía el 503 todos_modelos_fallaron.

const GROQ_KEY = process.env.GROQ_API_KEY;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json'
};

// Modelos verificados vivos en Groq 2026-12-01 (GET /openai/v1/models).
// gpt-oss-20b es de razonamiento: exige max_tokens >= 512 y puede
// tardar en razonar; timeout por intento 20 s.
const MODELOS = [
  'openai/gpt-oss-20b',
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-120b'
];
const TIMEOUT_MS = 20000;
const MAX_TOKENS_DEF = 1024;

export default async function handler(req, res) {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    Object.entries(CORS).forEach(([k,v]) => res.setHeader(k,v));
    return res.status(200).end();
  }

  Object.entries(CORS).forEach(([k,v]) => res.setHeader(k,v));

  if (req.method === 'GET') {
    return res.status(200).json({
      ok: true,
      version: 'MIU-AI-RELAY-V215',
      endpoints: ['POST /api/ask {prompt, system?, model?}'],
      modelos: MODELOS.map(m => 'groq/' + m),
      ts: new Date().toISOString()
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'method_not_allowed' });
  }

  const body = req.body || {};
  const prompt = body.prompt ?? body.pregunta ?? body.message ?? body.q;
  if (!prompt) return res.status(400).json({ error: 'falta prompt|pregunta|message|q' });

  const system = body.system ?? 'Eres FranBot, asistente del ecosistema MIU. ρ(x)>0. Responde en español, breve y concreto.';
  const max_tokens = Math.max(parseInt(body.max_tokens) || MAX_TOKENS_DEF, 512);

  if (!GROQ_KEY) {
    return res.status(503).json({ error: 'GROQ_API_KEY_no_configurada', hint: 'set in Vercel env vars' });
  }

  const intentos = [];
  for (const model of MODELOS) {
    try {
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${GROQ_KEY}`
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: prompt }
          ],
          max_tokens,
          temperature: 0.4
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS)
      });

      if (r.ok) {
        const d = await r.json();
        const text = d?.choices?.[0]?.message?.content;
        // Cualquier texto no vacío es una respuesta válida: "OK" (2
        // caracteres) también. El filtro anterior (length>5) lo
        // descartaba y provocaba el 503.
        if (text && text.trim().length > 0) {
          return res.status(200).json({
            ok: true,
            text,
            model,
            proveedor: 'groq',
            tokens: d?.usage?.total_tokens ?? 0,
            ts: new Date().toISOString()
          });
        }
        intentos.push({ model, status: r.status, detalle: 'contenido_vacio' });
      } else {
        intentos.push({ model, status: r.status, detalle: 'http_no_ok' });
      }
    } catch (e) {
      intentos.push({ model, status: 'fetch_error', detalle: String(e && e.name || e).slice(0, 60) });
    }
  }

  return res.status(503).json({
    ok: false,
    error: 'todos_modelos_fallaron',
    modelos_intentados: MODELOS,
    intentos,
    ts: new Date().toISOString()
  });
}
