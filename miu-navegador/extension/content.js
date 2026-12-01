// miu-extension — content.js (mundo ISOLATED, document_idle)
// Siente la página: título, texto, snapshot estructurado del DOM,
// detección de desafío (Turnstile managed / non-interactive por los
// divs de estado de la demo + iframes) y comprobación de sesión viva.
// Responde a { tipo: 'sentir' } por el puerto de larga duración.
//
// Reglas duras (diseño §5):
// - Sin globals en window: todo vive dentro de esta IIFE.
// - Sin IDs ni clases con nombre propio en el DOM visible: el overlay
//   vive en shadow DOM, oculto por defecto; su host es un div sin
//   id ni clase. El HTML/CSS del overlay viaja como cadenas inline.
// - Sin web_accessible_resources: nada que sondear desde la página.
// - No actúa: sin clics, sin tecleo (eso es el paso 3).
//
// Telemetría: el mundo ISOLATED no ve los globals de la página
// (window.__miuTelemetriaResumen vive en el mundo MAIN). La lectura
// MAIN la hace el service worker con chrome.scripting.executeScript
// ({ world: 'MAIN' }); el content script se la pide por el puerto
// (pedirTelemetria). Sin bridge-main.js y sin sonda inline: el
// <script> inyectado lo bloquea la CSP en este Chromium y en
// cualquier página con CSP estricta, así que no se usa.

(() => {
  'use strict';

  const PUERTO_NOMBRE = 'miu-sensor';
  const TEXTO_MAX = 4000;
  const SRC_MAX = 200;

  // ---- Overlay mínimo (shadow DOM, oculto por defecto) ----

  const host = document.createElement('div');
  host.style.display = 'none';
  const sombra = host.attachShadow({ mode: 'closed' });
  sombra.innerHTML =
    '<style>' +
    ':host{display:block}' +
    'div{font:13px sans-serif;color:#222;background:#f2f2f2;border:1px solid #999;' +
    'border-radius:6px;padding:8px 10px;position:fixed;right:12px;bottom:12px;' +
    'z-index:2147483647;max-width:320px;box-shadow:0 2px 8px rgba(0,0,0,.25)}' +
    'span{display:block;margin-bottom:6px}' +
    'button{font:13px sans-serif;padding:4px 10px;cursor:pointer}' +
    '</style>' +
    '<div><span></span><button type="button">Parar</button></div>';
  const etiqueta = sombra.querySelector('span');
  const boton = sombra.querySelector('button');
  boton.addEventListener('click', () => {
    if (puerto) puerto.postMessage({ tipo: 'solicitud-parar' });
    ocultarOverlay();
  });

  function mostrarOverlay(texto) {
    etiqueta.textContent = texto || 'trabajando…';
    montarOverlay();
    host.style.display = 'block';
  }

  function ocultarOverlay() {
    host.style.display = 'none';
    // El host sale del DOM al ocultar: en reposo la extensión no deja
    // ningún nodo en el árbol principal (paso 6: antes se montaba al
    // cargar, oculto pero presente y enumerable como hijo del body).
    if (host.isConnected) host.remove();
  }

  function montarOverlay() {
    const padre = document.body || document.documentElement;
    if (padre && !host.isConnected) padre.appendChild(host);
  }
  // Sin montaje al cargar: el overlay solo existe mientras actúa (y hoy
  // el worker nunca lo muestra: en reposo, cero nodos en el DOM).

  // ---- Lecturas de la página ----

  function textoDe(id) {
    const el = document.getElementById(id);
    return el ? (el.textContent || '').trim() || null : null;
  }

  async function pedirTelemetria() {
    // La telemetría vive en el mundo MAIN. El content script (ISOLATED)
    // no la ve, y la sonda inline (<script> inyectado) está BLOQUEADA
    // por CSP — verificado en local 2026-12-01: en este Chromium la
    // inyección inline da error de CSP, y en páginas reales con CSP
    // estricta (sin 'unsafe-inline') pasaría lo mismo. Por eso la
    // lectura MAIN la hace el service worker con
    // chrome.scripting.executeScript({ world: 'MAIN' }) y el content
    // script se la pide por el puerto (sin bridge-main.js: la función
    // viaja serializada desde background.js).
    if (!puerto) return null;
    const id = `t${++secuenciaTelemetria}-${Date.now()}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        telemetriaPendiente.delete(id);
        resolve(null);
      }, 3000);
      telemetriaPendiente.set(id, { resolve, timer });
      try {
        puerto.postMessage({ tipo: 'pedir-telemetria', id });
      } catch {
        clearTimeout(timer);
        telemetriaPendiente.delete(id);
        resolve(null);
      }
    });
  }

  function detectarDesafio() {
    const managed = textoDe('estado-managed');
    const noninteractive = textoDe('estado-noninteractive');
    const iframes = [];
    document.querySelectorAll('iframe').forEach((f) => {
      const src = f.getAttribute('src') || '';
      if (/turnstile|challenges\.cloudflare\.com|captcha|recaptcha|hcaptcha/i.test(src)) {
        iframes.push(src.slice(0, SRC_MAX));
      }
    });
    // Longitud del token del widget managed (null si no hay token):
    // el mando B la usa como evidencia, igual que el runner.
    const tokenInput = document.querySelector('input[name="cf-turnstile-response"]');
    const token_len_managed = tokenInput ? tokenInput.value.length : null;
    const presente = iframes.length > 0 || managed !== null || noninteractive !== null;
    return { managed, noninteractive, iframes, token_len_managed, presente };
  }

  function comprobarSesion() {
    // Heurística v0.1 (paso 2): hay galletas legibles para este origen
    // y no hay un muro de login visible. El paso 5 la sustituye por
    // chrome.cookies + sesiones_navegador; esta lectura no decide
    // ninguna sesión, solo informa.
    const cookiesPresentes = document.cookie.length > 0;
    const texto = (document.body?.innerText || '').slice(0, TEXTO_MAX);
    const muroLogin = /inicia sesi.n|sign in|log in|create your account/i.test(texto);
    return {
      viva: cookiesPresentes && !muroLogin,
      detalle: { cookiesPresentes, muroLogin },
    };
  }

  function snapshot() {
    const inputs = [];
    document.querySelectorAll('input, textarea, select').forEach((el) => {
      if (inputs.length >= 20) return;
      inputs.push({
        etiqueta: el.tagName.toLowerCase(),
        tipo: el.getAttribute('type') || null,
        nombre: el.getAttribute('name') || null,
      });
    });
    return {
      h1: document.querySelector('h1')?.innerText?.trim()?.slice(0, 200) ?? null,
      enlaces: document.querySelectorAll('a').length,
      formularios: document.querySelectorAll('form').length,
      botones: document.querySelectorAll('button').length,
      inputs,
      iframesTotal: document.querySelectorAll('iframe').length,
    };
  }

  async function sentir() {
    const sesion = comprobarSesion();
    return {
      titulo: document.title,
      texto: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, TEXTO_MAX),
      desafio: detectarDesafio(),
      sesionViva: sesion.viva,
      sesionDetalle: sesion.detalle,
      telemetria: await pedirTelemetria(),
      snapshot: snapshot(),
      url: location.href,
      ts: Date.now(),
    };
  }

  // ---- Puerto con el service worker ----

  let puerto = null;
  let reintentos = 0;
  let secuenciaTelemetria = 0;
  const telemetriaPendiente = new Map(); // id -> { resolve, timer }

  function conectar() {
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.id) return;
      puerto = chrome.runtime.connect({ name: PUERTO_NOMBRE });
      puerto.onMessage.addListener((msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.tipo === 'telemetria-respuesta' && telemetriaPendiente.has(msg.id)) {
          const p = telemetriaPendiente.get(msg.id);
          clearTimeout(p.timer);
          telemetriaPendiente.delete(msg.id);
          p.resolve(msg.telemetria ?? null);
        } else if (msg.tipo === 'sentir') {
          sentir().then(
            (informe) => puerto.postMessage({ tipo: 'sentir-respuesta', id: msg.id, informe }),
            (e) => puerto.postMessage({ tipo: 'sentir-respuesta', id: msg.id, informe: { error: String((e && e.message) || e) } }),
          );
        } else if (msg.tipo === 'overlay') {
          if (msg.visible) mostrarOverlay(msg.texto);
          else ocultarOverlay();
        }
      });
      puerto.onDisconnect.addListener(() => {
        puerto = null;
        // El worker es efímero; si muere, reintentar con pausa.
        if (reintentos < 5 && document.visibilityState !== 'hidden') {
          reintentos += 1;
          setTimeout(conectar, 2000);
        }
      });
      puerto.postMessage({ tipo: 'listo', url: location.href });
    } catch {
      puerto = null;
    }
  }

  conectar();
})();
