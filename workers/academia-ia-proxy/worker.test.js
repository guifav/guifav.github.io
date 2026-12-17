import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import worker from './worker.js';

const origin = 'https://guifav.dev';
const base = '/cursos/chatgpt-no-dia-a-dia';
const app = 'https://academia-ia-486000748530.us-central1.run.app';
const firebase = 'https://mindapps.firebaseapp.com';
const day = '/dia/week-1-day-0';
const site = { CURSO_ORIGEM: 'site' };
const value = randomBytes(32).toString('hex');
const cookie = '__Secure-curso-previa=' + value;
const preview = { CURSO_ORIGEM: 'app', CURSO_PREVIA_SHA256: createHash('sha256').update(value).digest('hex') };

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

test('app por padrão, com ou sem chave e sem prévia válida', async t => {
  const { calls, get } = setup(t);
  for (const env of [{}, { CURSO_ORIGEM: 'app' }, { CURSO_ORIGEM: 'erro' }, preview]) {
    const before = calls.length;
    const r = await get(base + '?q=a', env, { cookie: 'outro=1; __Secure-curso-previa=invalido' });
    assert.equal(r.status, 200);
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1).url, app + base + '?q=a');
    assert.equal(calls.at(-1).headers.get('cookie'), 'outro=1');
    assert.equal(r.headers.get('X-Robots-Tag'), null);
  }
  for (const [env, header] of [
    [{}, cookie],
    [{ CURSO_ORIGEM: 'app' }, cookie],
    [{ ...preview, CURSO_ORIGEM: 'erro' }, cookie],
    [preview, cookie + '; ' + cookie],
  ]) {
    const before = calls.length;
    const r = await get(base, env, { cookie: header });
    assert.equal(r.status, 200);
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1).url, app + base);
    assert.equal(calls.at(-1).headers.get('cookie'), null);
  }
});

test('Cloud Run mantém POST, parâmetros, cookies do curso e Location público', async t => {
  const { calls, get } = setup(t, () => new Response(null, { status: 307, headers: {
    location: app + base + '/program?a=1#x', 'set-cookie': 'teste=1',
  } }));
  const path = base + '/api/drip/progress?x=1';
  const r = await get(path, {}, { cookie: 'teste=1', 'cf-ray': 'test' }, 'POST');
  assert.equal(calls[0].url, app + path);
  assert.equal(calls[0].method, 'POST');
  assert.equal(await calls[0].text(), 'body');
  assert.equal(calls[0].redirect, 'manual');
  assert.equal(calls[0].headers.get('cf-ray'), null);
  assert.equal(calls[0].headers.get('cookie'), 'teste=1');
  assert.equal(calls[0].headers.get('x-forwarded-host'), 'guifav.dev');
  assert.equal(r.status, 307);
  assert.equal(r.headers.get('location'), origin + base + '/program?a=1#x');
  assert.equal(r.headers.get('set-cookie'), 'teste=1');
});

test('Firebase independe da origem e do cookie, sem cache ou troca do provedor externo', async t => {
  const { calls, get } = setup(t, req => Response.redirect(req.url.includes('/auth/') ?
    firebase + '/__/auth/handler?a=1' : 'https://accounts.google.com/', 302));
  for (const env of [{}, site, preview]) {
    for (const path of ['/__/auth/handler?x=2', '/__/firebase/init.json']) {
      const r = await get(path, env, { cookie });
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

test('prévia só com cookie correto, sem cache compartilhado ou indexação', async t => {
  const { calls, get } = setup(t);
  const path = base + day + '/';
  const r = await get(path, preview, { cookie: 'outro=1; ' + cookie, authorization: 'teste' });
  assert.equal(calls[0].url, origin + path);
  assert.equal(calls[0].cache, 'no-store');
  assert.equal(calls[0].headers.get('cookie'), null);
  assert.equal(calls[0].headers.get('authorization'), null);
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
  assert.match(r.headers.get('x-robots-tag'), /noindex/);
  assert.equal((await get(base, preview, { cookie })).status, 302);
  const other = randomBytes(32).toString('hex');
  for (const headers of [{}, { cookie: cookie.replace(value, other) }]) {
    const before = calls.length;
    assert.equal((await get(path, preview, headers)).status, 200);
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1).url, app + path);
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
  const r = await get(path, site, { referer: origin + path, cookie });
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
  assert.match(config, /^CURSO_ORIGEM = "site"$/m);
  assert.match(config, /^workers_dev = false$/m);
  assert.match(config, /^preview_urls = false$/m);
  assert.deepEqual(Array.from(config.matchAll(/pattern = "([^"]+)"/g), m => m[1]).sort(), [
    'guifav.dev' + base + '*', 'guifav.dev/academia-ia*', 'guifav.dev/cursos/academia-ia*',
    'guifav.dev/__/auth/*', 'guifav.dev/__/firebase/*',
  ].sort());
});

test('a confirmação usa só o HTML sem rastreadores e não repassa a query', async t => {
  const { calls, get } = setup(t);
  const r = await get(base + '/confirmar/?teste=exemplo', preview, { cookie });
  assert.equal(calls[0].url, origin + base + '/confirmar/');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.match(r.headers.get('x-robots-tag'), /noindex/);
});
