// miu-turnstile-demo — pagina de prueba del navegador multi-motor
// Sirve una pagina HTML con dos widgets Turnstile REALES (sitekeys publicas
// de la cuenta jaimepvicente) en modo managed y non-interactive.
// NO es un sitio real ni de cuentas: es el banco de pruebas del ecosistema.
// La pagina NO resuelve nada a mano: solo observa. Los callbacks actualizan
// los divs #estado-managed y #estado-noninteractive:
//   pendiente -> exito | error | expirado | timeout
// El token del desafio NUNCA se escribe en la pagina: solo su longitud.
// El secret del widget no se guarda ni se usa aqui (no hace falta siteverify
// para observar si el widget pasa solo).

const SITEKEY_MANAGED = '0x4AAAAAAGbVt8S1MJ10Vl61';
const SITEKEY_NONINTERACTIVE = '0x4AAAAAAGbVua3IvqvwbdKC';

const HTML = `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<title>MIU — Demo Turnstile</title>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<style>body{font-family:sans-serif;max-width:640px;margin:40px auto;padding:0 16px} .estado{font-weight:bold}</style>
</head>
<body>
<h1>MIU — Demo Turnstile</h1>
<p>Banco de pruebas del navegador multi-motor del ecosistema MIU. Dos widgets
Turnstile reales (sitekeys propias, cuenta jaimepvicente). La pagina solo
observa: ningun humano resuelve nada aqui.</p>
<h2>Widget managed</h2>
<div class="cf-turnstile" data-sitekey="${SITEKEY_MANAGED}" data-callback="cbM" data-error-callback="errM" data-expired-callback="expM" data-timeout-callback="toM"></div>
<p>Estado managed: <span id="estado-managed" class="estado">pendiente</span> <span id="token-managed"></span></p>
<h2>Widget non-interactive</h2>
<div class="cf-turnstile" data-sitekey="${SITEKEY_NONINTERACTIVE}" data-callback="cbN" data-error-callback="errN" data-expired-callback="expN" data-timeout-callback="toN"></div>
<p>Estado non-interactive: <span id="estado-noninteractive" class="estado">pendiente</span> <span id="token-noninteractive"></span></p>
<script>
// Telemetría de conducta (escalón de patrones, v1.1): la página observa
// qué vio, no solo qué hicimos. Contadores pasivos de eventos + duración
// de la sesión antes del veredicto. No interfiere con los widgets.
// El runner/Worker la lee con window.__miuTelemetriaResumen() y la guarda
// en senales.eventos_*_observados del intento.
window.__miuTelemetria = { t0: Date.now(), mousemove: 0, keydown: 0, wheel: 0, click: 0, focus: 0, blur: 0, tVeredicto: null };
['mousemove','keydown','wheel','click','focus','blur'].forEach(function(ev){
  window.addEventListener(ev, function(){
    var t = window.__miuTelemetria; t[ev] += 1;
  }, { passive: true });
});
window.__miuTelemetriaResumen = function(){
  var t = window.__miuTelemetria;
  return { mousemove: t.mousemove, keydown: t.keydown, wheel: t.wheel, click: t.click,
    focus: t.focus, blur: t.blur, duracion_ms: Date.now() - t.t0,
    t_veredicto_ms: t.tVeredicto ? t.tVeredicto - t.t0 : null };
};
function setEstado(id, texto){ var el=document.getElementById(id); if(el) el.textContent=texto; }
function setTokenLen(id, t){ var s=document.getElementById(id); if(s) s.textContent='token_len='+(t?t.length:0); }
function marcarVeredicto(){ var t=window.__miuTelemetria; if(t && t.tVeredicto===null) t.tVeredicto=Date.now(); }
function cbM(t){ marcarVeredicto(); setEstado('estado-managed','exito'); setTokenLen('token-managed', t); }
function cbN(t){ marcarVeredicto(); setEstado('estado-noninteractive','exito'); setTokenLen('token-noninteractive', t); }
function errM(code){ marcarVeredicto(); setEstado('estado-managed','error:'+(code||'?')); }
function errN(code){ marcarVeredicto(); setEstado('estado-noninteractive','error:'+(code||'?')); }
function expM(){ marcarVeredicto(); setEstado('estado-managed','expirado'); }
function expN(){ marcarVeredicto(); setEstado('estado-noninteractive','expirado'); }
function toM(){ marcarVeredicto(); setEstado('estado-managed','timeout'); }
function toN(){ marcarVeredicto(); setEstado('estado-noninteractive','timeout'); }
</script>
</body>
</html>`;

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/salud') {
      return new Response(JSON.stringify({ ok: true, nodo: 'miu-turnstile-demo', version: '1.1-telemetria' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  },
};
