import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker.js';

const origin = 'https://guifav.dev';
const base = '/cursos/chatgpt-no-dia-a-dia';
const firebase = 'https://mindapps.firebaseapp.com';
const day = '/dia/week-1-day-0';
const site = {};

function setup(t, reply = () => new Response('ok')) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init?.body ? { ...init, duplex: 'half' } : init);
    calls.push(request);
    return reply(request);
  });
  return {
    calls,
    get: (path, env = {}, headers = {}, method = 'GET') =>
      worker.fetch(new Request(origin + path, { headers, method, body: method === 'POST' ? 'body' : null }), env),
  };
}

test('Firebase independe de configurações antigas, sem cache ou troca do provedor externo', async t => {
  const { calls, get } = setup(t, req => Response.redirect(req.url.includes('/auth/') ?
    firebase + '/__/auth/handler?a=1' : 'https://accounts.google.com/', 302));
  for (const env of [site, { CURSO_ORIGEM: 'defasada' }]) {
    for (const path of ['/__/auth/handler?x=2', '/__/firebase/init.json']) {
      const r = await get(path, env);
      const req = calls.at(-1);
      assert.equal(req.url, firebase + path);
      assert.equal(req.headers.get('cookie'), null);
      assert.equal(req.redirect, 'manual');
      assert.equal(r.headers.get('location'), path.includes('/auth/') ?
        origin + '/__/auth/handler?a=1' : 'https://accounts.google.com/');
      assert.equal(r.headers.get('cache-control'), 'private, no-store');
    }
  }
});

test('301 dos dois nomes antigos e limites dos prefixos', async t => {
  const { calls, get } = setup(t);
  for (const prefix of ['/academia-ia', '/cursos/academia-ia']) {
    for (const suffix of ['', day + '?a=1']) {
      const r = await get(prefix + suffix, site);
      assert.equal(r.status, 301);
      assert.equal(r.headers.get('location'), origin + base + suffix);
    }
  }
  assert.equal(calls.length, 0);
  for (const path of ['/academia-ia-outro', base + '-outro']) {
    await get(path);
    assert.equal(calls.at(-1).url, origin + path);
  }
});

test('site canonicaliza páginas, mantém sandbox e não redireciona POST', async t => {
  const { calls, get } = setup(t);
  for (const [suffix, target] of [['', base + '/'], [day, base + day + '/'], ['/program', base + '/'],
    ['/dashboard/', '/conta/#cursos'], ['/admin', '/admin']]) {
    const r = await get(base + suffix, site);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), origin + target);
    assert.match(r.headers.get('cache-control'), /no-store/);
  }
  assert.equal((await get(base + '?utm_source=x', site)).headers.get('location'), origin + base + '/?utm_source=x');
  assert.equal((await get(base + '/api/drip/progress', site, {}, 'POST')).status, 405);
  assert.equal(calls.length, 0);
  const path = base + '/sandbox/okrs-q3-time-ficticio.csv';
  const r = await get(path, site, {}, 'HEAD');
  assert.equal(calls[0].url, origin + path);
  assert.equal(calls[0].method, 'HEAD');
  assert.equal(r.headers.get('x-robots-tag'), null);
});

test('links enviados aceitam apenas destinos do curso e não abrem sessão', async t => {
  const { calls, get } = setup(t);
  for (const next of [day, base + day + '/', 'https://example.org', '//example.org', '/admin',
    base + '/dashboard', base + '-outro', day + '/../../fora', '/dia/%2e%2e', '/dia/a%2fb', '/dia/a\\b']) {
    const r = await get(base + '/api/drip/session?s=teste&next=' + encodeURIComponent(next), site);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), origin + base + ([day, base + day + '/'].includes(next) ? day : '') + '/');
    assert.equal(r.headers.get('set-cookie'), null);
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  }
  assert.equal(calls.length, 0);
});

test('descadastro não envia dados ao Pages, nem aceita 404 com rastreadores', async t => {
  const { calls, get } = setup(t, req => new Response('html', { status: req.method === 'HEAD' ? 404 : 200 }));
  const path = base + '/unsubscribe?email=teste&token=exemplo';
  const r = await get(path, site, { referer: origin + path, cookie: 'teste=1' });
  assert.equal(calls[0].url, origin + base + '/unsubscribe/');
  assert.equal(calls[0].headers.get('referer'), null);
  assert.equal(calls[0].headers.get('cookie'), null);
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.match(r.headers.get('x-robots-tag'), /noindex/);
  assert.match(r.headers.get('cache-control'), /no-store/);
  const unavailable = await get(path, site, {}, 'HEAD');
  assert.equal(unavailable.status, 503);
  assert.equal(await unavailable.text(), '');
});

test('configuração de produção serve o site e mantém as cinco rotas', async () => {
  const { readFile } = await import('node:fs/promises');
  const config = await readFile(new URL('./wrangler.toml', import.meta.url), 'utf8');
  assert.doesNotMatch(config, /CURSO_ORIGEM|CURSO_PREVIA/);
  assert.match(config, /^workers_dev = false$/m);
  assert.match(config, /^preview_urls = false$/m);
  assert.deepEqual(Array.from(config.matchAll(/pattern = "([^"]+)"/g), m => m[1]).sort(), [
    'guifav.dev' + base + '*', 'guifav.dev/academia-ia*', 'guifav.dev/cursos/academia-ia*',
    'guifav.dev/__/auth/*', 'guifav.dev/__/firebase/*',
  ].sort());
});

test('a confirmação usa só o HTML sem rastreadores e não repassa a query', async t => {
  const { calls, get } = setup(t);
  const r = await get(base + '/confirmar/?teste=exemplo', site);
  assert.equal(calls[0].url, origin + base + '/confirmar/');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.match(r.headers.get('x-robots-tag'), /noindex/);
});
