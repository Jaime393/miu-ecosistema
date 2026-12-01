# miu-turnstile-demo — banco de pruebas Turnstile del ecosistema

Página demo propia del ecosistema MIU para medir si un motor de navegador
supera un desafío Turnstile real sin intervención humana.

- URL: https://miu-turnstile-demo.jaimepvicente.workers.dev
- Dos widgets Turnstile reales (sitekeys públicas de la cuenta
  jaimepvicente, creadas por API el 2026-12-01): uno `managed`, uno
  `non-interactive`.
- La página solo observa: los callbacks actualizan `#estado-managed` y
  `#estado-noninteractive` a `exito` / `error` / `expirado` / `timeout`.
  El token del desafío nunca se escribe en la página, solo su longitud.
- No es un sitio real ni de cuentas. No se resuelve nada a mano aquí.

## Por qué una demo propia

La demo oficial de Cloudflare (`demo.turnstile.workers.dev`) usa la sitekey
de pruebas (`1x00000000000000000000AA`) que devuelve un token ficticio sin
ningún desafío real: pasa siempre, incluso para bots. No mide nada. Esta
demo usa sitekeys reales en modo managed: Cloudflare decide por visitante
si pasa solo o pide interacción. Eso es lo que el multi-motor tiene que
medir.

## Despliegue

```bash
cd demo-turnstile
CLOUDFLARE_API_TOKEN=<token CF con Workers Scripts Write> \
CLOUDFLARE_ACCOUNT_ID=5ea7cd88010b382b154d2fcff00b9ab3 \
npx wrangler deploy
```

El secret del widget no se guarda en ningún lado: no hace falta
verificación server-side (`siteverify`) para observar si el widget pasa.
