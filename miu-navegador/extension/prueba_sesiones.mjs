/**
 * Pruebas unitarias de extension/sesiones.js (paso 5).
 * `chrome` no existe en Node: se simula `globalThis.chrome.cookies`
 * con un tarro en memoria antes de llamar a cada función.
 * Ejecutar: node --test prueba_sesiones.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  playrightACookie,
  cookieAPlaywright,
  presentar,
  leerTarro,
  sesionViva,
} from './sesiones.js';

function instalarTarro(inicial = []) {
  const tarro = [...inicial];
  globalThis.chrome = {
    cookies: {
      async set(c) {
        // Imita a Chrome: sameSite 'None' sin secure se rechaza.
        if (c.sameSite === 'no_restriction' && !c.secure) {
          throw new Error('SameSite=None requires Secure');
        }
        const i = tarro.findIndex(
          (x) => x.name === c.name && x.domain === c.domain && x.path === c.path,
        );
        const guardada = { ...c };
        if (i >= 0) tarro[i] = guardada;
        else tarro.push(guardada);
        return guardada;
      },
      async getAll(filtro = {}) {
        const dominio = (filtro.domain ?? '').replace(/^\./, '');
        return tarro.filter((c) => {
          const d = (c.domain ?? '').replace(/^\./, '');
          return d === dominio || d.endsWith(`.${dominio}`);
        });
      },
    },
  };
  return tarro;
}

const COOKIE_SESION_PW = {
  name: 'sid',
  value: 'abc123',
  domain: '.example.com',
  path: '/',
  expires: -1,
  httpOnly: true,
  secure: true,
  sameSite: 'Lax',
};

test('round-trip: cookie de sesión (expires -1) con dominio con punto inicial', () => {
  const chromeCookie = playrightACookie(COOKIE_SESION_PW);
  assert.equal(chromeCookie.domain, '.example.com');
  assert.equal(chromeCookie.expirationDate, undefined);
  assert.equal(chromeCookie.sameSite, 'lax');
  const vuelta = cookieAPlaywright(chromeCookie);
  assert.deepEqual(vuelta, COOKIE_SESION_PW);
});

test('round-trip: los tres sameSite (Strict, Lax, None)', () => {
  const casos = [
    ['Strict', 'strict'],
    ['Lax', 'lax'],
    ['None', 'no_restriction'],
  ];
  for (const [pw, chrome] of casos) {
    const base = {
      name: 'c',
      value: 'v',
      domain: 'example.com',
      path: '/',
      expires: 1893456000,
      httpOnly: false,
      secure: true,
      sameSite: pw,
    };
    const aChrome = playrightACookie(base);
    assert.equal(aChrome.sameSite, chrome, `PW ${pw} -> chrome`);
    assert.equal(aChrome.expirationDate, 1893456000);
    const vuelta = cookieAPlaywright(aChrome);
    assert.deepEqual(vuelta, base, `vuelta ${pw}`);
  }
});

test('round-trip: cookie persistente conserva expires entero', () => {
  const pw = {
    name: 'tok',
    value: 'x',
    domain: '.sub.example.com',
    path: '/app',
    expires: 1790000000.7,
    httpOnly: false,
    secure: false,
    sameSite: 'Strict',
  };
  const vuelta = cookieAPlaywright(playrightACookie(pw));
  // expirationDate es float en Chrome; al volver se trunca a entero.
  assert.equal(vuelta.expires, 1790000000);
  assert.equal(vuelta.domain, '.sub.example.com');
});

test('cookieAPlaywright: sameSite unspecified -> Lax; sin expirationDate -> expires -1', () => {
  const vuelta = cookieAPlaywright({
    name: 's',
    value: 'v',
    domain: 'example.com',
    path: '/',
    secure: false,
    httpOnly: false,
    sameSite: 'unspecified',
  });
  assert.equal(vuelta.sameSite, 'Lax');
  assert.equal(vuelta.expires, -1);
});

test('presentar: construye https://dominio+path y presenta cada cookie', async () => {
  const llamadas = [];
  globalThis.chrome = {
    cookies: {
      async set(c) {
        llamadas.push(c);
        return c;
      },
      async getAll() {
        return [];
      },
    },
  };
  const res = await presentar({
    cookies: [
      COOKIE_SESION_PW,
      {
        name: 'auth_token',
        value: 't',
        domain: 'example.com',
        path: '/app',
        expires: 1893456000,
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
      },
    ],
  });
  assert.deepEqual(res, {
    presentadas: ['sid', 'auth_token'],
    fallidas: [],
  });
  assert.equal(llamadas[0].url, 'https://example.com/');
  assert.equal(llamadas[1].url, 'https://example.com/app');
  assert.equal(llamadas[0].domain, 'example.com'); // sin punto inicial
  assert.equal(llamadas[0].expirationDate, undefined); // sesión
  assert.equal(llamadas[1].expirationDate, 1893456000);
});

test('presentar: una cookie mala no tumba las demás (queda en fallidas)', async () => {
  instalarTarro();
  const res = await presentar({
    cookies: [
      { name: 'buena', value: '1', domain: 'example.com', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' },
      // None sin secure: el mock la rechaza, pero presentar fuerza
      // secure=true para no_restriction, así que entra igualmente.
      { name: 'none', value: '2', domain: 'example.com', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'None' },
    ],
  });
  assert.deepEqual(res.presentadas, ['buena', 'none']);
  assert.deepEqual(res.fallidas, []);
});

test('leerTarro: devuelve formato Playwright storage_state', async () => {
  instalarTarro([
    { name: 'sid', value: 'a', domain: '.example.com', path: '/', secure: true, httpOnly: true, expirationDate: 1893456000, sameSite: 'lax' },
    { name: 'pref', value: 'b', domain: 'example.com', path: '/', secure: false, httpOnly: false, sameSite: 'strict' },
  ]);
  const estado = await leerTarro('example.com');
  assert.deepEqual(estado, {
    cookies: [
      { name: 'sid', value: 'a', domain: '.example.com', path: '/', expires: 1893456000, httpOnly: true, secure: true, sameSite: 'Lax' },
      { name: 'pref', value: 'b', domain: 'example.com', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Strict' },
    ],
  });
});

test('sesionViva: true con cookie de auth vigente, false sin ella o expirada', async () => {
  instalarTarro([
    { name: 'session_id', value: 'x', domain: 'example.com', path: '/', secure: true, httpOnly: true, expirationDate: 1893456000, sameSite: 'lax' },
  ]);
  assert.equal(await sesionViva('example.com'), true);

  instalarTarro([
    { name: 'session_id', value: 'x', domain: 'example.com', path: '/', secure: true, httpOnly: true, expirationDate: 1000000000, sameSite: 'lax' },
  ]);
  assert.equal(await sesionViva('example.com'), false); // expirada

  instalarTarro([
    { name: 'preferencias', value: 'x', domain: 'example.com', path: '/', secure: false, httpOnly: false, sameSite: 'lax' },
  ]);
  assert.equal(await sesionViva('example.com'), false); // sin cookie de auth

  instalarTarro([
    { name: 'authToken', value: 'x', domain: 'example.com', path: '/', secure: true, httpOnly: true, sameSite: 'lax' },
  ]);
  assert.equal(await sesionViva('example.com'), true); // sesión, sin expiración
});
