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
