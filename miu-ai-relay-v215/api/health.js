const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Content-Type': 'application/json'
};
export default function handler(req, res) {
  Object.entries(CORS).forEach(([k,v]) => res.setHeader(k,v));
  res.status(200).json({
    ok: true,
    version: 'MIU-AI-RELAY-V215',
    groq_key_set: !!process.env.GROQ_API_KEY,
    ts: new Date().toISOString()
  });
}
