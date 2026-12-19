import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker.js';
import program from '../../dados/chatgpt-no-dia-a-dia.json' with { type: 'json' };

const origin = 'https://guifav.dev';
const base = '/cursos/chatgpt-no-dia-a-dia';
const firebase = 'https://mindapps.firebaseapp.com';
const day = '/dia/week-1-day-0';
const lessons = program.weeks.flatMap(w => w.days.map(d => '/dia/' + d.id));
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

test('GET e HEAD tornam permanentes apenas as mudanças de endereço públicas', async t => {
  const { calls, get } = setup(t);
  const query = '?utm_source=a%2Bb&ref=um&ref=dois%20itens';
  for (const method of ['GET', 'HEAD']) {
    for (const suffix of ['', '/program', '/program/', ...lessons]) {
      for (const search of ['', query]) {
        const r = await get(base + suffix + search, site, {}, method);
        assert.equal(r.status, 301, suffix);
        const target = suffix.startsWith('/dia/') ? suffix + '/' : '/';
        assert.equal(r.headers.get('location'), origin + base + target + search);
        assert.equal(r.body, null);
      }
    }
  }
  assert.equal(calls.length, 0);
});

test('conta e painel mantêm os destinos temporários e o sandbox aceita HEAD', async t => {
  const { calls, get } = setup(t);
  for (const [suffix, target] of [['/dashboard/', '/conta/#cursos'], ['/admin', '/admin']]) {
    const r = await get(base + suffix, site);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), origin + target);
    assert.match(r.headers.get('cache-control'), /no-store/);
  }
  assert.equal(calls.length, 0);
  const path = base + '/sandbox/okrs-q3-time-ficticio.csv';
  const r = await get(path, site, {}, 'HEAD');
  assert.equal(calls[0].url, origin + path);
  assert.equal(calls[0].method, 'HEAD');
  assert.equal(r.headers.get('x-robots-tag'), null);
  assert.match(r.headers.get('cache-control'), /no-store/);
});

test('endereços privados antigos preservam a query e não viram mudança permanente', async t => {
  const { calls, get } = setup(t);
  for (const prefix of ['/academia-ia', '/cursos/academia-ia']) {
    for (const route of ['/confirmar', '/unsubscribe/', '/dashboard', '/admin/']) {
      const path = route + '?token=teste%2B1&x=2&x=3';
      const r = await get(prefix + path, site, {}, 'HEAD');
      assert.equal(r.status, 302, route);
      assert.equal(r.headers.get('location'), origin + base + path);
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(r.headers.get('cache-control'), 'private, no-store');
    }
  }
  assert.equal(calls.length, 0);
});

test('métodos de escrita não seguem redirects do curso, mesmo nos nomes antigos', async t => {
  const { calls, get } = setup(t);
  for (const prefix of [base, '/academia-ia', '/cursos/academia-ia']) {
    for (const suffix of ['', day, '/program', '/api/drip/session', '/api/drip/progress', '/confirmar']) {
      for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
        const r = await get(prefix + suffix, site, {}, method);
        assert.equal(r.status, 405);
        assert.equal(r.headers.get('allow'), 'GET, HEAD');
        assert.equal(r.headers.get('location'), null);
        assert.match(r.headers.get('cache-control'), /no-store/);
      }
    }
  }
  assert.equal(calls.length, 0);
});

test('o login preserva método, corpo, cookies e query sem cache', async t => {
  const { calls, get } = setup(t, () => new Response(null, {
    status: 302, headers: { location: firebase + '/__/auth/handler?ok=1#retorno', 'set-cookie': 'teste=2' },
  }));
  const path = '/__/auth/handler?state=a%2Fb&x=1&x=2';
  const r = await get(path, site, { cookie: 'teste=1' }, 'POST');
  assert.equal(calls[0].method, 'POST');
  assert.equal(await calls[0].text(), 'body');
  assert.equal(calls[0].url, firebase + path);
  assert.equal(calls[0].headers.get('cookie'), 'teste=1');
  assert.equal(r.headers.get('location'), origin + '/__/auth/handler?ok=1#retorno');
  assert.equal(r.headers.get('set-cookie'), 'teste=2');
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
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

test('a sessão descarta credenciais já no primeiro salto dos dois nomes antigos', async t => {
  const { calls, get } = setup(t);
  for (const prefix of ['/academia-ia', '/cursos/academia-ia', base]) {
    const r = await get(prefix + '/api/drip/session/?s=teste&next=' + encodeURIComponent(day) + '&token=teste');
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), origin + base + day + '/');
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(r.headers.get('cache-control'), 'private, no-store');
    assert.equal(r.headers.get('set-cookie'), null);
  }
  assert.equal(calls.length, 0);
});

test('404 orienta a volta ao curso, inclusive dia impossível e 404 do Pages', async t => {
  const { get } = setup(t, () => new Response('<script>origem</script>', { status: 404 }));
  for (const path of ['/sumiu', '/dia/week-4-day-31/', '/dia/week-2-day-7', '/dia/week-1-day-00/',
    '/dia/week-99-day-99/', day + '/', '/sandbox/perdido.csv']) {
    for (const method of ['GET', 'HEAD']) {
      const r = await get(base + path + '?email=exemplo', site, {}, method);
      assert.equal(r.status, 404, path);
      assert.match(r.headers.get('content-type'), /^text\/html; charset=utf-8/i);
      assert.match(r.headers.get('cache-control'), /no-store/);
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
      if (method === 'HEAD') assert.equal(r.body, null);
      else {
        const body = await r.text();
        assert.ok(body.includes('href="' + base + '/"'));
        assert.match(body, /ChatGPT no dia a dia/);
        assert.doesNotMatch(body, /exemplo|<script/i);
      }
    }
  }
});

test('só os 32 endereços de leitura sem parâmetros admitem cache público e exigem revalidação', async t => {
  const { calls, get } = setup(t);
  for (const suffix of ['', ...lessons]) {
    for (const method of ['GET', 'HEAD']) {
      const path = base + suffix + '/';
      const r = await get(path, site, {}, method);
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
      assert.equal(calls.at(-1).url, origin + path);
      assert.equal(calls.at(-1).method, method);
      if (method === 'HEAD') assert.equal(r.body, null);
    }
  }
  for (const path of ['/dia/week-2-day-0/', '/dia/week-5-day-31/', '/dia/week-1-day-01/']) {
    assert.equal((await get(base + path)).status, 404);
  }
});

test('a publicação muda o ETag e invalida a cópia anterior na próxima leitura', async t => {
  let revision = 'v1';
  const { calls, get } = setup(t, req => {
    const etag = '"' + revision + '"';
    const same = req.headers.get('if-none-match') === etag;
    return new Response(same ? null : revision, { status: same ? 304 : 200, headers: { etag } });
  });
  const path = base + day + '/';
  const first = await get(path);
  const conditional = { 'if-none-match': first.headers.get('etag') };
  const same = await get(path, site, conditional);
  assert.equal(same.status, 304);
  assert.equal(same.body, null);
  assert.equal(same.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
  revision = 'v2';
  const updated = await get(path, site, conditional);
  assert.equal(updated.status, 200);
  assert.equal(updated.headers.get('etag'), '"v2"');
  assert.equal(await updated.text(), 'v2');
  assert.ok(calls.every(req => req.cache === 'no-store'));
});

test('HEAD revalida por data sem repassar dados de navegação', async t => {
  const { calls, get } = setup(t, () => new Response(null, { status: 304 }));
  const date = 'Sat, 19 Dec 2026 12:00:00 GMT';
  const r = await get(base + '/', site, { 'if-modified-since': date, referer: origin + '/conta/' }, 'HEAD');
  assert.equal(calls[0].headers.get('if-modified-since'), date);
  assert.equal(calls[0].headers.get('referer'), null);
  assert.equal(r.status, 304);
  assert.equal(r.body, null);
});

test('query, login e telas privadas não compartilham cache nem validadores com o Pages', async t => {
  const { calls, get } = setup(t);
  for (const [path, headers] of [['/?token=exemplo', {}], [day + '/?s=x', {}], ['/?utm_source=x', {}],
    ['/confirmar/', {}], ['/unsubscribe/', {}], ['/', { cookie: 'teste=1' }], [day + '/', { authorization: 'teste' }],
    ['/', { 'cache-control': 'no-store' }]]) {
    const r = await get(base + path, site, { ...headers, 'if-none-match': '"antigo"' });
    assert.equal(r.headers.get('cache-control'), 'private, no-store');
    const req = calls.at(-1);
    assert.equal(new URL(req.url).search, '');
    for (const field of ['if-none-match', 'cookie', 'authorization']) assert.equal(req.headers.get(field), null);
  }
});

test('a política pública nunca sobrepõe uma restrição da origem', async t => {
  let headers;
  let status = 200;
  const { get } = setup(t, () => new Response('ok', { headers, status }));
  for (headers of [{ 'cache-control': 'max-age=30, Private' }, { 'cache-control': 'no-store' },
    { 'cache-control': 'no-cache' }, { 'set-cookie': 'teste=1' }, { vary: 'Accept-Encoding, Cookie' },
    { vary: '*' }, { vary: 'Authorization' }, { vary: 'X-User' }, { pragma: 'no-cache' },
    { 'cdn-cache-control': 'private' }, { 'cloudflare-cdn-cache-control': 'no-store' }]) {
    const r = await get(base + '/');
    assert.equal(r.headers.get('cache-control'), 'private, no-store');
  }
  headers = { 'cdn-cache-control': 'public, max-age=3600' };
  for (status of [302, 403, 503]) {
    const r = await get(base + '/');
    assert.equal(r.status, status);
    assert.equal(r.headers.get('cache-control'), 'private, no-store');
    assert.equal(r.headers.get('cdn-cache-control'), null);
  }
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
