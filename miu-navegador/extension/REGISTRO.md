# Registro del motor-extensión (paso 9) — sin migración DDL

Fecha: 2026-12-01. Proyecto Canada: `fxmupxpwzzxnjcscpyuw`.
Verificación: solo lectura por PostgREST con la clave anon de Canada,
leída en proceso de `~/workspace/reconstruccion/supabase_coord/relay_config.json`
(como `patron_login_consulta_20261201.py`), User-Agent `Muse/1.0`.
Ninguna escritura, ningún upsert, ninguna fila de prueba.

## Veredicto

**No hace falta migración DDL.** Los valores nuevos del motor-extensión
caben en el esquema vigente; las filas aparecen solas en la vista.

## Tabla de mapeo motor / submotor

| Escritura | `motor` | `submotor` | `sustrato` | Dónde va |
|---|---|---|---|---|
| `resultados_navegador` (vía A y vía B) | `github-actions` | `extension` | — (la tabla no tiene sustrato) | `datos.desafio = { motor: 'github-actions', submotor: 'extension', … }` |
| `intentos_desafio` (vía A y vía B) | `extension` | `chrome-extension` | vía A: `github-actions` | Fila por intento, con `perfil_id` + `semilla` + `senales` |
| `intentos_desafio` (vía B) | `extension` | `chrome-extension` | pendiente de definir (ver nota) | Idem |

Notas:

- `resultados_navegador.motor` tiene CHECK `('cloudflare',
  'github-actions', 'termux')` (DDL en `sql/tareas_navegador.sql`):
  por eso la extensión escribe sus resultados con
  `motor='github-actions'` y se distingue por
  `datos.desafio.submotor='extension'` — el mismo patrón que ya usan
  los sub-motores `chromium` / `firefox` / `chromium-headed` /
  `firefox-headed`. Cambiar el CHECK exigiría migración y no hace falta.
- `intentos_desafio.motor` es texto libre (sin CHECK en
  `sql/escalon_patrones.sql`; solo `resultado` tiene CHECK): admite
  `motor='extension'` tal cual.
- `resumen_patrones` es una vista que agrupa por
  `(sistema_desafio, motor, submotor, perfil_id)`: las filas nuevas
  (`extension` / `chrome-extension`) aparecen solas, sin tocar nada.
- `perfil_id` tiene FK a `perfiles_comportamiento`: los 4 perfiles
  existen (`silencioso`, `tortuga`, `normal`, `rapido`).
- `sesiones_navegador` tiene PK `(sitio, sustrato)` (migración
  `sql/escalon_patrones.sql`): el upsert sigue siendo
  `on_conflict=sitio,sustrato`, como ya hacen el Worker y el runner.
  En vía A el sustrato es `github-actions` (el runner hace el upsert);
  en vía B lo hace el service worker.
- **Sustrato en vía B — pendiente de definir:** el diseño decía "el
  sustrato del dispositivo, más adelante". Aclaración del Jardinero
  2026-12-01 ~14:38 -05: el local está prácticamente desconectado y es
  una dependencia que se debe ELIMINAR, no integrar; el motor en
  dispositivo y el paso 8 quedan fuera por principio. No se asume,
  pues, ningún sustrato de dispositivo: el valor para vía B se fija
  cuando se ordene construir la vía B, no aquí.

## Lecturas que lo prueban (Canada, 2026-12-01 ~14:40 -05)

- `perfiles_comportamiento` (HTTP 200): 4 filas —
  `silencioso`, `tortuga`, `normal`, `rapido`.
- `intentos_desafio` (HTTP 200, muestra de 19 filas): motores vivos
  `cloudflare` (7, submotor `chromium`) y `github-actions` (12:
  `chromium` 4, `firefox` 4, `chromium-headed` 2, `firefox-headed` 2).
  Filtro `motor=eq.extension` → HTTP 200, 0 filas (aún no hay intentos
  de extensión; el filtro se acepta, el valor no está vetado).
- `resultados_navegador` (HTTP 200, muestra de 20 filas): motores
  vivos `cloudflare` 18, `github-actions` 2 — coherente con el CHECK.
- `resumen_patrones` (HTTP 200): 11 filas, agrupadas por
  `(sistema_desafio, motor, submotor, perfil_id)`; p. ej.
  `turnstile_managed / cloudflare / chromium / silencioso` 7 intentos
  0 éxitos; `turnstile_managed / github-actions / chromium / rapido`
  1 intento 0 éxitos. La vista ya distingue motor y submotor.
- `sesiones_navegador` (HTTP 200, muestra de 10 filas): pares
  `(sitio, sustrato)` vivos, p. ej. `supabase.com / jaimepvicente`,
  `miu-turnstile-demo… / franchescopalacios9`,
  `miu-turnstile-demo… / dereckcito-vg16` — la PK compuesta está en uso.
- `information_schema` por PostgREST → HTTP 404 (`PGRST125`): el
  esquema de restricciones no está expuesto por la API; la existencia
  del CHECK en `resultados_navegador` y su ausencia en
  `intentos_desafio.motor` se confirman por el DDL del repo
  (`sql/tareas_navegador.sql`, `sql/escalon_patrones.sql`) junto con
  los valores vivos de arriba, no por una lectura de
  `information_schema`.

## Lo que NO se hizo

Ninguna escritura en Supabase (ni `sesiones_navegador`, ni
`intentos_desafio`, ni `resultados_navegador`), ninguna fila de prueba,
ninguna visita a groq.com ni a sitios reales de cuentas.
