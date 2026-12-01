# miu-navegador — nodo navegador del ecosistema MIU

Herramienta de navegador para inteligencias artificiales: un nodo que lee una
cola de tareas en Supabase, las ejecuta en un navegador real (Chromium) y
devuelve los resultados a la misma base. Puente público y reutilizable.

Fecha: 2026-11-30. Estado: construido (Fases 0–1); Worker en despliegue (Fase 2).
Versión 2.0-multimotor (2026-12-01): reintento por motores ante desafíos.

## El problema que resuelve

El ecosistema MIU tiene los DATOS de inicio de sesión (cuentas, tokens,
patrones de cosecha) pero casi ningún nodo puede USARLOS, porque usar un login
exige un navegador y ningún nodo vivo tenía uno. Este nodo es ese escalón:
capacidad de navegador propia del ecosistema, sin depender del teléfono ni de
un servidor propio.

## Arquitectura (3 capas + puente público)

```
Capa 2 — Cola y resultados (Supabase Canada, fxmupxpwzzxnjcscpyuw)
   tareas_navegador      ← cualquier nodo escribe una tarea
   resultados_navegador  ← el nodo escribe el resultado
   sesiones_navegador    ← cookies/storage_state por sitio (persistencia)
        ↑            ↓
Capa 1 — Motor (dos motores, mismo esquema de tarea)
   (A) Worker miu-navegador en Cloudflare (Cron Trigger cada 10 min)
   (B) Workflow GitHub Actions + Playwright (cron cada 15 min o manual)
        ↑            ↓
Capa 0 — Navegador real
   (A) Chromium gestionado por Cloudflare Browser Run
   (B) Chromium en runner Ubuntu de GitHub Actions
```

Solo un motor activo a la vez por tarea: el que la toma primero la marca
`en_curso`; el otro la ve en curso y la salta.

## Versión 2.3 — escalón de patrones (2026-12-01)

Añade la **capa de comportamiento** y el **registro por plataforma**:

- **Comportamiento** (`runner/comportamiento.mjs`, matemática propia, sin
  dependencias): ratón con curvas Bézier cúbicas + ley de Fitts + overshoot
  y micro-jitter gaussiano; tecleo con delays lognormales, pausas de
  pensamiento y correcciones (nunca pegar ni `fill`); scroll inercial por
  tramos; dwell 2–5 s. 4 perfiles versionados: `silencioso` (control),
  `tortuga`, `normal`, `rapido`, cada uno sorteado con semilla por intento.
  No usa `ghost-cursor-playwright` (fuga `window.mousePos` en la página).
- **Registro** (Canada): `perfiles_comportamiento`, `intentos_desafio` y la
  vista `resumen_patrones` (`sql/escalon_patrones.sql`). Cada intento guarda
  (sistema, motor, submotor, sustrato, perfil, semilla, señales, resultado,
  código de error, duración, evidencia). Los 7 intentos multi-motor previos
  se volcaron con perfil `silencioso`.
- **Selector ε-greedy** (ε=0,20) en Worker (`worker/src/selector.ts`) y
  runner (`runner/selector.mjs`): explora el menos probado, explota el
  mejor con n≥3; 3 fallos seguidos → pausa 7 días; 0 éxitos en 10 →
  agotado; decaimiento 30 días. La pausa es por sustrato: un sustrato nuevo
  no hereda la pausa de otro.
- **Rotación de sustratos**: el Worker se despliega por cuenta CF (cada una
  con su propio egress); `sesiones_navegador` pasa a clave
  (sitio, sustrato); límites duros: máx 2 intentos por (tarea, sustrato,
  día), mín 10 min entre intentos. Sustratos vivos: jaimepvicente,
  dereckcito-vg16, franchescopalacios9 (ver `navegador_sustratos_cloudflare`
  en Canada). jaime.p.viccente quedó bloqueado: su cuenta ya tiene 100/100
  Workers del plan gratuito (error 10037); su variante está generada y
  lista para cuando se libere un hueco.
- **Demo con telemetría** (`demo-turnstile` v1.1): la página observa
  contadores de `mousemove`/`keydown`/`wheel`/`click` y la duración hasta
  el veredicto (`window.__miuTelemetriaResumen()`); el intento guarda lo
  que la página sí vio.
- **Robustez**: un rate limit del motor (Browser Rendering 429) deja la
  tarea `pendiente` para reintento, no `fallo` (hallazgo del B3).

Honestidad: la capa no pasa Turnstile en los motores actuales (600010 es
IP/huella); su valor es medir cuánto pesa la conducta por plataforma y
dejar el nodo listo para cuando el entorno cambie. Informe:
`~/workspace/reconstruccion/escalon_patrones_construccion_20261201.md`.

## Versión 2.2 — sub-motores headed con xvfb (B3, 2026-12-01)

Añade **B3 — GitHub Actions + Playwright headed bajo xvfb**: los
sub-motores `chromium-headed` y `firefox-headed` lanzan el navegador en
modo CON VENTANA. Los corredores ubuntu-latest no tienen pantalla: el
propio runner levanta Xvfb en :99 si no hay DISPLAY; si no hay Xvfb, el
sub-motor registra `no_disponible` (`sin_display_xvfb`) y la corrida sigue.
El workflow NO cambia (sin `xvfb-run` en el YAML). Hipótesis: headed
cambia la huella headless→headed; si Turnstile sigue dando 600010, la
señal dominante es la IP, no el modo de ventana. Informe de la prueba:
`~/workspace/reconstruccion/navegador_xvfb_20261201.md`.

## Versión 2.0 — navegador multi-motor (2026-12-01)

Una tarea con origen `multimotor*` (por ahora solo pruebas de desafío) no se
resuelve con un solo motor: se reintenta por los motores en orden y cada
intento registra en `datos.desafio` si el desafío se superó solo (managed,
sin puzzle) o pidió humano. Un motor que ya probó una tarea no la repite
(se consulta `resultados_navegador` antes de tomarla). Si ningún motor la
supera, la tarea pasa a `necesita_humano` con el veredicto de cada motor.

Motores (gratuitos, del propio ecosistema):
- **A — Cloudflare Worker + Browser Rendering**: Chromium gestionado por
  Cloudflare, red de Cloudflare, sin sigilo (navegador tal cual).
- **B1 — GitHub Actions + Playwright Chromium con sigilo**: runner
  ubuntu-latest, `playwright-extra` + plugin stealth, agente de usuario
  real, ventana 1366x768, zona America/Lima.
- **B2 — GitHub Actions + Playwright Firefox con sigilo**: mismo runner,
  otro motor de navegador, otra huella. Si Firefox no está instalado, el
  runner intenta instalarlo una vez; si no arranca, registra
  `no_disponible` y sigue.

Banco de pruebas propio: `demo-turnstile/` (Worker
https://miu-turnstile-demo.jaimepvicente.workers.dev) sirve una página con
dos widgets Turnstile reales (sitekeys propias, managed y non-interactive).
La demo oficial de Cloudflare usa la sitekey de pruebas y no desafía a
nadie: no mide nada. La nuestra sí.

Reglas que NO cambian en v2: groq.com NO está en la allowlist (no se
agrega); CAPTCHA → `necesita_humano` en tareas normales; en tareas
multi-motor solo se OBSERVA el desafío (nunca clic en el widget, nunca
resolución). El cambio de allowlist/regla para sitios reales se propone
en `~/workspace/reconstruccion/navegador_multimotor_20261201.md`, con sus
riesgos, para decidirlo después.

## Esquema de tarea

`sql/tareas_navegador.sql` crea las 3 tablas en Canada (aditivo: no toca
nada existente).

**tareas_navegador**: `id`, `creada_ts`, `origen`, `tipo`
(lectura | login | formulario | cosecha | captura), `url`, `pasos` (jsonb),
`sitio`, `estado` (pendiente | en_curso | hecho | fallo | necesita_humano),
`intentos`, `resultado_id`.

**pasos** (jsonb, lista de acciones):
- `{"accion":"ir","url":"..."}` — navegar
- `{"accion":"clic","selector":"..."}` — clic
- `{"accion":"escribir","selector":"...","texto":"..."}` — escribir en un campo
- `{"accion":"esperar","selector":"...","ms":5000}` — esperar selector o ms
- `{"accion":"extraer","selector":"...","campo":"titulo","atributo":"text"}` — extraer

Si `pasos` está vacío, la tarea es una lectura: devuelve título, primer `h1`
y un fragmento del texto de la página.

**resultados_navegador**: `id`, `tarea_id`, `ts`, `motor`
(cloudflare | github-actions | termux), `resumen`, `datos` (jsonb),
`captura_url`, `error`.

**sesiones_navegador**: `sitio` (pk), `storage_state` (jsonb: cookies),
`actualizada_ts`, `valida_hasta`.

## Reglas duras (no negociables)

1. **Nunca credenciales en el repo.** Ni en el código, ni en el workflow, ni
   en el README, ni en los logs. La clave secreta de Supabase llega como
   secreto del Worker / secreto de GitHub Actions. Las credenciales se leen de
   `relay_config` en tiempo de ejecución.
2. **Nunca credenciales en gossip ni en `datos`.** Los resultados que viajan
   por gossip son resúmenes, no secretos.
3. **Sesiones, no contraseñas.** El nodo guarda cookies de sesión, no
   contraseñas. Si una sesión muere, la tarea vuelve a `pendiente`.
4. **Endpoint autenticado.** POST /tarea exige cabecera `X-MIU-Secret`.
5. **Allowlist de dominios.** Solo: supabase.com, cloudflare.com, github.com,
   huggingface.co, google.com, gmail.com, zenodo.org, wikipedia.org,
   example.com, raw.githubusercontent.com, api.github.com.
6. **CAPTCHA → necesita_humano.** No se resuelve con servicios externos.
7. **Aditivo.** El nodo SUMA capacidades; no poda, no reescribe estados, no
   marca tokens como muertos.

## Contenido del repo

- `sql/tareas_navegador.sql` — esquema de las 3 tablas.
- `worker/` — Worker Cloudflare (TypeScript, @cloudflare/puppeteer).
  - `src/index.ts` — Cron Trigger + endpoint POST /tarea + GET /salud.
    v2.0-multimotor: detección de desafíos y reintento por motores.
  - `wrangler.toml` — nombre, cron cada 10 min, binding BROWSER, var SUPABASE_URL.
  - `package.json` — dependencias.
- `runner/` — runner de GitHub Actions (Node + Playwright).
  - `run.mjs` — mismo esquema de tarea que el Worker. v2.0-multimotor:
    sigilo (playwright-extra + stealth), sub-motores chromium y firefox.
  - `package.json` — dependencias (playwright, playwright-extra,
    puppeteer-extra-plugin-stealth).
- `demo-turnstile/` — banco de pruebas Turnstile propio (Worker aparte).
  - `src/index.ts` — sirve la página demo con dos widgets reales.
  - `wrangler.toml`, `package.json`, `README.md`.
- `.github/workflows/navegador.yml` — workflow (cron 15 min + workflow_dispatch).
  En el repo miu-ecosistema va en `.github/workflows/navegador.yml` (raíz).

## Despliegue

### Worker (vía A)

1. `cd worker && npm install`
2. Secretos (una sola vez, nunca en el repo):
   `npx wrangler secret put SUPABASE_SECRET_KEY`
   `npx wrangler secret put NAVEGADOR_SECRET`
3. `npx wrangler deploy`
4. Verificar: `GET https://miu-navegador.<subdominio>.workers.dev/salud`

Necesita un token de Cloudflare con permiso de escritura (o un login por
navegador una sola vez). Después el nodo vive solo.

### GitHub Actions (vía B)

Secretos (GitHub → Settings → Secrets and variables → Actions):
- `MIU_SUPABASE_URL` — https://fxmupxpwzzxnjcscpyuw.supabase.co
- `MIU_SUPABASE_SECRET_KEY` — clave secreta de Canada

Disparo manual: Actions → miu-navegador → Run workflow (opcional `tarea_id`).

## Registro en la malla (aditivo)

Cuando el nodo existe:
- Fila en `nodo_capacidades` (Canada): url del Worker, capacidad `navegador`.
- Fila en `gossip_log`: tipo `nodo_auto_registrado`, origen `navegador@cloudflare`.
- Entradas en `relay_config`: `navegador_worker_url`, `navegador_repo`.

## Límites honestos

- Cloudflare Browser Run Free: 10 min/día de navegador. Paid ($5/mes): 10 h/mes.
- Sin perfiles persistentes nativos: las cookies se guardan en
  `sesiones_navegador` y se reinyectan.
- Sin manejo de TOTP/2FA: la primera vez por sitio puede pedir humano.
- Se identifica como tráfico bot; algunos sitios pedirán CAPTCHA → la tarea
  pasa a `necesita_humano`.
- El repo es público: el CÓDIGO es visible. Los secretos no van en el repo.

## Diseño completo

Ver `~/workspace/reconstruccion/nodo_navegador_diseno.md` (investigación y
diseño, 2026-11-30) y `ESTADO_CONSTRUCCION.md` (estado de la construcción).
