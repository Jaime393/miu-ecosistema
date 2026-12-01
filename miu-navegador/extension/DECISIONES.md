# Decisiones del motor-extensión (paso 0)

Fecha: 2026-12-01. Diseño: `~/workspace/reconstruccion/motor_extension_diseno_20261201.md` (§3.1, §3.4, §3.5, §5).

## 1. ID fijo con clave generada

- Par RSA 2048 generado con `openssl genrsa 2048`.
- **Clave privada:** `~/workspace/reconstruccion/extension-private-key.pem`
  (permisos 600, fuera del repo `miu-navegador/`, nunca se publica,
  nunca se imprime, nunca va en ningún informe).
- **Clave pública:** en DER, base64, en el campo `"key"` de `manifest.json`.
- **ID estable de la extensión:** `ocjmneddimjkponapmjpiakaiggpgoeh`
  (SHA-256 de la clave pública DER, primeros 16 bytes, hex mapeado
  0–9a–f → a–p, según la regla de Chrome para `key`).
- Consecuencia: el ID es el mismo en todas las máquinas y corridas; el
  faro se apaga con cero `web_accessible_resources` y sin
  `externally_connectable` (§5 del diseño).

## 2. Allowlist = la del motor (unión Worker + runner, SIN groq.com)

Unión sin duplicados (13 dominios):

`api.github.com`, `cloudflare.com`, `example.com`, `github.com`,
`gmail.com`, `google.com`, `huggingface.co`, `raw.githubusercontent.com`,
`supabase.com`, `vercel.app`, `wikipedia.org`, `workers.dev`, `zenodo.org`.

- `host_permissions` y `content_scripts.matches` llevan solo esos
  dominios, en los dos patrones `*://<dominio>/*` y
  `*://*.<dominio>/*` (el patrón con `*.` solo casa subdominios; sin el
  patrón del ápice, el dominio pelado — p. ej. `google.com` — quedaría
  fuera, y la allowlist del Worker sí lo admite).
- Sin `<all_urls>`, sin `groq.com`.

## 3. Infobar del depurador

- **Actions (vía A):** flag `--silent-debugger-extension-api` en el
  lanzamiento del runner (esconde el infobar; diseño §2.2, §4).
- **Dispositivo:** infobar visible. Es la señal honesta al usuario de
  que el agente actúa (como el overlay de Comet). No se oculta a
  espaldas del usuario. (Nota: el paso 8 / dispositivo queda fuera por
  principio según la orden del Jardinero 2026-12-01 ~14:38 -05; la
  política se registra igual para cuando aplique.)

## 4. Paso 6 — Endurecer (2026-12-01)

- Cero `web_accessible_resources`, sin `externally_connectable`, sin
  globales en `window` (la superficie es `globalThis.__miuExtension`
  porque el worker es `type: module`), permisos mínimos + `alarms`
  (solo para el sondeo B), overlay en shadow DOM cerrado, montado solo
  mientras actúa (en reposo, cero nodos en el DOM principal).
- El canal sintético es sin estado: el cursor vive en el service
  worker, no en `window.__miuSintetico` (eliminado); sin `new Function`
  ni `eval` en la página (la lectura es la acción tipada `leer`).
- La sonda de detección propia (`runner/sonda_deteccion.mjs`) corre en
  el mundo MAIN de la página y reporta qué ve el sitio (WAR, DOM,
  globales, `chrome.runtime`); el infobar y el service worker listado
  no son visibles desde la página y se documentan como tales.

## 5. Paso 7 — Mando vía B (2026-12-01)

- **Interruptor apagado por defecto** (`mandoB:false`); solo se enciende
  con configuración explícita (alarma `chrome.alarms` cada 1 min +
  sondeo inmediato al configurar).
- **Cola propia:** solo tareas con origen `extension-via-b*`; nunca el
  flujo multimotor ni tareas normales. El runner nunca las toma
  (guardia en `tomarTarea`) y el Worker por cron tampoco (solo toma
  pendientes; la prueba B se crea en `en_curso` con `intentos=0` como
  reserva, que solo el sondeo B acepta).
- **Sustrato de vía B: `github-actions`** (la nube). El sustrato de
  dispositivo está fuera por principio (orden del Jardinero
  2026-12-01); el paso 8 no se construye.
- **Credenciales:** el sondeo usa la clave anon + `NAVEGADOR_SECRET`
  (cabecera `X-MIU-Secret`) leídas de `relay_config` en vivo; la
  SECRET_KEY del runner nunca va a la extensión. La anon escribe en
  las cuatro tablas (verificado 2026-12-01 con sondas sin efecto neto).
- **Perfil en vía B:** el menos intentado en el historial de la
  extensión (rotación por conteo); semilla aleatoria por criptografía.
