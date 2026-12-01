# miu-extension

La hebra dentro de la página: siente el DOM y el desafío, y (desde el
paso 3) actúa con eventos de confianza. Motor-extensión del ecosistema
MIU. Pasos 0–7 construidos: esqueleto + sentir + actuar + mando vía A +
sesiones + endurecer + mando vía B.

## Arquitectura

| Pieza | Archivo | Qué hace |
|---|---|---|
| Manifiesto | `manifest.json` | MV3. Permisos: `debugger`, `scripting`, `storage`, `cookies`, `tabs`, `webNavigation`, `alarms` (solo el sondeo B). `host_permissions`: solo la allowlist del motor (13 dominios, sin groq.com, sin `<all_urls>`). `key`: pública RSA 2048 → ID estable. Sin `externally_connectable`. Sin `web_accessible_resources`. |
| Service worker | `background.js` | El cerebro (module worker). Guarda la config en `chrome.storage.session`. Coordina puertos con los content scripts. Bucle de tareas. Expone `globalThis.__miuExtension = { configurar, ejecutarTarea, estado, sentir, sondearAhora, iniciarMandoB, pararMandoB }`. Con `mandoB:true` sondea él mismo `tareas_navegador` (paso 7, apagado por defecto). Devuelve `dwell_ms` y `eventos` del lote en el resultado de `ejecutarTarea` (paso 6). |
| Content script | `content.js` | Mundo ISOLATED, `document_idle`. Siente la página y responde `{ tipo: 'sentir' }` por el puerto. Overlay mínimo en shadow DOM, oculto por defecto. |
| Motor de entrada | `input.js` | **Real (paso 3, entregado en paralelo).** Capa de comportamiento trasladada a CDP por `chrome.debugger`: `ejecutarAccion(tabId, paso, perfilId, semilla)`, `ejecutarLote`, perfiles Bézier/Fitts. Lanza si el paso falla; `background.js` registra el fallo y detiene la tarea (`fallo-paso`). |
| Sesiones | `sesiones.js` | **Real (paso 5, entregado en paralelo).** Solo `chrome.cookies`: `presentar(storageState)`, `leerTarro(sitio)`, `sesionViva(sitio)` + conversores Playwright ↔ chrome.cookies. Sin Supabase: la lectura/escritura en `sesiones_navegador` es del llamador. |

No hay `bridge-main.js`: para sentir no hace falta. La telemetría de la
demo (`window.__miuTelemetriaResumen`, mundo MAIN) la lee el service
worker con `chrome.scripting.executeScript({ world: 'MAIN' })` — la
función viaja serializada desde `background.js` — y el content script
se la pide por el puerto (`pedir-telemetria`). La sonda inline
(`<script>` inyectado) se descartó: en local quedó verificada su
bloqueo por CSP, y en páginas reales con CSP estricta pasaría lo
mismo.

## Decisiones

Ver `DECISIONES.md`: ID fijo `ocjmneddimjkponapmjpiakaiggpgoeh`, allowlist
de 13 dominios sin groq.com, infobar con flag en Actions y visible en
el dispositivo.

## Contratos

- `configurar({ supabaseUrl, supabaseAnonKey, navegadorSecret, sustrato, mandoB })`
  — la config llega del runner por `sw.evaluate` en vía A; `mandoB`
  es `false` por defecto. Se guarda en `chrome.storage.session`.
- El content script responde `{ tipo: 'sentir' }` con
  `{ titulo, texto, desafio: { managed, noninteractive, iframes, presente }, sesionViva, sesionDetalle, telemetria, snapshot, url, ts }`
  por el puerto.
- `background.js` es module worker e importa `./input.js` y
  `./sesiones.js`.
- `ejecutarTarea(tarea, opts)`: vocabulario cerrado
  (`ir`, `sentir`, `clic`, `escribir`, `scroll`, `leer`, `esperar`,
  `parar`). Valida la url contra la allowlist. En el esqueleto solo
  `sentir`, `ir` y `parar` hacen algo; el resto pasa por `input.js`
  (hoy stub) y queda registrado como `stub-no-implementado`.
- `sesionViva` del sentir es una heurística v0.1 (galletas legibles +
  ausencia de muro de login visible); el paso 5 la sustituye por
  `chrome.cookies` + `sesiones_navegador`.

## Cómo cargarla

**A mano (Chrome/Chromium, modo desarrollador):**
`chrome://extensions` → modo desarrollador → "Cargar descomprimida" →
esta carpeta. El ID debe ser `ocjmneddimjkponapmjpiakaiggpgoeh`.

**En Playwright (vía A, el patrón del diseño §4):**

```js
import { chromium } from 'playwright';
const extPath = path.resolve('miu-navegador/extension');
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium',
  headless: true,
  args: [
    `--disable-extensions-except=${extPath}`,
    `--load-extension=${extPath}`,
    '--silent-debugger-extension-api',
    '--no-sandbox',
  ],
});
let [sw] = context.serviceWorkers();
if (!sw) sw = await context.waitForEvent('serviceworker');
// sw.url() === 'chrome-extension://ocjmneddimjkponapmjpiakaiggpgoeh/background.js'
await sw.evaluate(() => globalThis.__miuExtension.configurar({
  supabaseUrl, supabaseAnonKey, navegadorSecret, sustrato, mandoB: false,
}));
```

## Límites

- Actuar (paso 3) llegó en paralelo y ya está cableado:
  `ejecutarTarea` despacha clic/escribir/scroll por `ejecutarAccion`.
  La verificación de aceptación del paso 3 (telemetría con eventos de
  ratón > 0, pruebas del comportamiento) es del agente del paso 3, no
  de este informe; aquí solo se verificó el cableado (un clic real
  completa el paso, un selector inexistente deja `fallo-paso`).
- `leer` está en el vocabulario del worker pero no en el lote del
  paso 3 (`clic`, `escribir`, `scroll`, `esperar`, `mover`): un paso
  `leer` hoy cae en `fallo-paso`. El paso 3 o la fase 2 deben alinear
  ambos vocabularios (añadir `leer` al lote o quitarlo del worker).
- No resuelve CAPTCHAs: un desafío que exige humano sigue exigiendo
  humano (`necesita_humano`).
- No toca la red: en IPs de centro de datos el veredicto de Turnstile
  no cambia por tener la extensión dentro.
- No corre en Firefox ni en Cloudflare Browser Rendering (Motor A).
- Solo la demo propia o fixtures locales; nunca groq.com ni sitios
  reales de cuentas.
- La verificación contra la demo real se hace en la fase 2 vía
  Actions, no en local (la Chromium de la VM no tiene internet).
