// Testes de artigos salvos da área logada /conta/ (issue #284, corte 3): migração 0024 e GET|PUT|DELETE /conta/salvos.
// Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handle, type Env } from '../src/index.ts';
import { FIREBASE_ISSUER, FIREBASE_PROJECT_ID, FIREBASE_TENANT_ID, JWKS_URL, resetJwksCache } from '../src/identidade.ts';
import { CONTA_BODY_MAX } from '../src/conta.ts';
import { contaId } from '../src/conta-esperada.ts';
import { SAVED_MAX_ITEMS, isValidSavedSlug, parseValidSavedAt } from '../src/salvos.ts';
import { d1, rows, capturaErros } from './d1.ts';

const NOW = Date.UTC(2026, 11, 10, 4, 0, 0);
const NOW_SEC = Math.floor(NOW / 1000);
const NOW_ISO = new Date(NOW).toISOString();
const FORGET_KEY = 'chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789';
const TOML = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf-8');
const tomlVar = (k: string) => TOML.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, 'm'))![1];
const enc = new TextEncoder();
const b64urlJson = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf-8').toString('base64url');

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
const JWK = { kty: pub.kty, n: pub.n, e: pub.e, alg: 'RS256', use: 'sig', kid: 'kid-salvos' };

async function token(over: Record<string, unknown> = {}, nowSec = NOW_SEC): Promise<string> {
  const payload = {
    iss: FIREBASE_ISSUER,
    aud: FIREBASE_PROJECT_ID,
    sub: 'UidSalvos1',
    iat: nowSec - 60,
    exp: nowSec + 3600,
    email: 'Leitor@Exemplo.com',
    email_verified: true,
    firebase: { tenant: FIREBASE_TENANT_ID, sign_in_provider: 'google.com' },
    ...over,
  };
  const input = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: JWK.kid })}.${b64urlJson(payload)}`;
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, enc.encode(input)));
  return `${input}.${Buffer.from(sig).toString('base64url')}`;
}

function setup(opts: { rlConta?: boolean; d1Falha?: RegExp; now?: () => number } = {}) {
  resetJwksCache();
  const base = d1(opts.d1Falha, 'D1_ERROR: falha para leitor@exemplo.com');
  const rl: string[] = [];
  let nowVal = NOW;
  const nowFn = opts.now ?? (() => nowVal);

  const fetchFn = async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === JWKS_URL) {
      return new Response(JSON.stringify({ keys: [JWK] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'max-age=3600' },
      });
    }
    return new Response('inesperado', { status: 500 });
  };

  const env: Env = {
    RESEND_API_KEY: 're_teste',
    TURNSTILE_SECRET: 'ts_teste',
    CONFIRM_SECRET: FORGET_KEY,
    FORGET_HMAC_KEY: FORGET_KEY,
    CONTACT_FORWARD_TO: 'destino@guifav.dev',
    FROM: tomlVar('FROM'),
    MATERIAL_FROM: tomlVar('MATERIAL_FROM'),
    REPLY_TO: tomlVar('REPLY_TO'),
    CONTA_FROM: tomlVar('CONTA_FROM'),
    SEGMENT_ID: 'seg-1',
    TOPIC_ID: 'topic-1',
    SITE_ORIGIN: tomlVar('SITE_ORIGIN'),
    BLOG_URL: tomlVar('BLOG_URL'),
    WORKER_URL: tomlVar('WORKER_URL'),
    TURNSTILE_HOSTNAME: tomlVar('TURNSTILE_HOSTNAME'),
    HEATING_REMETENTES_SITE: tomlVar('HEATING_REMETENTES_SITE'),
    HEATING_CURSOS: tomlVar('HEATING_CURSOS'),
    RL_EMAIL: { limit: async () => ({ success: true }) },
    RL_IP: { limit: async ({ key }) => (rl.push('ip:' + key), { success: true }) },
    RL_CURSO: { limit: async ({ key }) => (rl.push('curso:' + key), { success: true }) },
    RL_CONTA: { limit: async ({ key }) => (rl.push(key), { success: opts.rlConta ?? true }) },
    DB: base,
    GA4_MEASUREMENT_ID: tomlVar('GA4_MEASUREMENT_ID'),
  };

  const run = (req: Request) => handle(req, env, { fetch: fetchFn as typeof fetch, now: nowFn, waitUntil: () => {} });
  return {
    run,
    env,
    db: base.raw,
    rl,
    setNow: (ms: number) => { nowVal = ms; },
    salvos: () => rows(base.raw, 'saved_articles'),
  };
}

function req(
  path: string,
  o: {
    method?: string;
    origin?: string | null;
    tok?: string | null;
    body?: string | Uint8Array;
    contentType?: string | null;
    ip?: string;
  } = {},
): Request {
  const headers = new Headers();
  if (o.origin !== null) headers.set('origin', o.origin ?? 'https://guifav.dev');
  if (o.tok) headers.set('authorization', `Bearer ${o.tok}`);
  if (o.contentType !== null && o.body !== undefined) {
    headers.set('content-type', o.contentType ?? 'application/json');
  }
  if (o.ip !== undefined) headers.set('cf-connecting-ip', o.ip);
  const init: RequestInit = { method: o.method ?? 'GET', headers };
  if (o.body !== undefined) init.body = o.body;
  return new Request(`https://insights.guifav.dev${path}`, init);
}

test('migração 0024: CHECKs de email, slug, read e carimbos ISO UTC em saved_articles', () => {
  const s = setup();
  s.db
    .prepare('INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('ana@x.com', 'artigo-1', 0, NOW_ISO, NOW_ISO);

  // Email maiúsculo recusado.
  assert.throws(
    () =>
      s.db
        .prepare('INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('Ana@x.com', 'artigo-2', 0, NOW_ISO, NOW_ISO),
    /CHECK/,
  );
  // Slugs inválidos recusados.
  for (const badSlug of ['', '-inicio', 'Maiuscula', 'com_underline', 'com/barra', 'a'.repeat(181)]) {
    assert.throws(
      () =>
        s.db
          .prepare('INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, ?, ?, ?)')
          .run('ana@x.com', badSlug, 0, NOW_ISO, NOW_ISO),
      /CHECK/,
      `slug inválido aceito: ${badSlug}`,
    );
  }
  // read fora de 0/1 recusado.
  assert.throws(
    () =>
      s.db
        .prepare('INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('ana@x.com', 'artigo-3', 2, NOW_ISO, NOW_ISO),
    /CHECK/,
  );
  // Carimbo fora do formato ISO UTC 24 chars recusado.
  assert.throws(
    () =>
      s.db
        .prepare('INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('ana@x.com', 'artigo-4', 0, '2026-12-10T04:00:00Z', NOW_ISO),
    /CHECK/,
  );
});

test('isValidSavedSlug aceita slugs válidos e recusa entradas malformadas', () => {
  for (const ok of ['a', '0', 'agentes-de-ia', 'a--b', 'a-', 'x'.repeat(180)]) {
    assert.equal(isValidSavedSlug(ok), true, ok);
  }
  for (const bad of ['', '-a', 'A', 'a_b', 'a/b', 'a b', 'x'.repeat(181), null, 123]) {
    assert.equal(isValidSavedSlug(bad), false, String(bad));
  }
});

test('parseValidSavedAt aceita ISO UTC válido não futuro e recusa formatos, calendários inválidos e futuro', () => {
  assert.equal(parseValidSavedAt(NOW_ISO, NOW), NOW_ISO);
  assert.equal(parseValidSavedAt('2026-11-05T10:20:30.456Z', NOW), '2026-11-05T10:20:30.456Z');
  assert.equal(parseValidSavedAt('2024-02-29T23:59:59.999Z', NOW), '2024-02-29T23:59:59.999Z');
  assert.equal(parseValidSavedAt('0001-01-01T00:00:00.000Z', NOW), '0001-01-01T00:00:00.000Z');
  assert.equal(parseValidSavedAt('0099-12-31T23:59:59.999Z', NOW), '0099-12-31T23:59:59.999Z');
  assert.equal(parseValidSavedAt('0096-02-29T00:00:00.000Z', NOW), '0096-02-29T00:00:00.000Z');

  for (const bad of [
    new Date(NOW + 1).toISOString(),
    new Date(NOW + 86_400_000).toISOString(),
    '2026-12-10T04:00:00Z',
    '2026-12-10 04:00:00.000Z',
    '2026-12-10T04:00:00.000+00:00',
    ' 2026-12-10T04:00:00.000Z ',
    '2026-02-29T10:00:00.000Z',
    '2026-02-30T10:00:00.000Z',
    '2026-02-31T00:00:00.000Z',
    '2026-04-31T10:00:00.000Z',
    '2026-13-01T10:00:00.000Z',
    '2026-12-01T24:00:00.000Z',
    '2026-12-01T10:00:60.000Z',
    '0099-02-29T00:00:00.000Z',
    '0000-01-01T00:00:00.000Z',
    '0000-00-00T00:00:00.000Z',
    '',
    'ontem',
    null,
    1700000000000,
    true,
    {},
    [],
  ]) {
    assert.equal(parseValidSavedAt(bad, NOW), null, `saved_at inválido aceito: ${String(bad)}`);
  }
});

test('OPTIONS, origem, 405, 429 (RL_CONTA), 413 e 401 em /conta/salvos', async () => {
  const s = setup();
  const tok = await token();

  // Preflight OPTIONS inclui DELETE e restringe origem.
  const pre = await s.run(req('/conta/salvos', { method: 'OPTIONS' }));
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://guifav.dev');
  assert.equal(pre.headers.get('access-control-allow-methods'), 'GET, PUT, POST, PATCH, DELETE');
  assert.equal(pre.headers.get('cache-control'), 'no-store');

  const preBad = await s.run(req('/conta/salvos', { method: 'OPTIONS', origin: 'https://evil.example' }));
  assert.equal(preBad.status, 403);

  // Origem proibida ou ausente.
  assert.equal((await s.run(req('/conta/salvos', { origin: 'https://evil.example', tok }))).status, 403);
  assert.equal((await s.run(req('/conta/salvos', { origin: null, tok }))).status, 403);

  // Método não permitido -> 405 com Allow.
  const m405 = await s.run(req('/conta/salvos', { method: 'POST', tok, body: '{}' }));
  assert.equal(m405.status, 405);
  assert.equal(m405.headers.get('allow'), 'GET, PUT, DELETE, OPTIONS');

  // Corpo acima do teto -> 413 (PUT e DELETE).
  const big = JSON.stringify({ slug: 'a'.repeat(CONTA_BODY_MAX + 50) });
  const r413Put = await s.run(req('/conta/salvos', { method: 'PUT', tok, body: big }));
  assert.equal(r413Put.status, 413);
  const r413Del = await s.run(req('/conta/salvos', { method: 'DELETE', tok, body: big }));
  assert.equal(r413Del.status, 413);

  // Rate limit RL_CONTA -> 429.
  const sRl = setup({ rlConta: false });
  const r429 = await sRl.run(req('/conta/salvos', { tok, ip: '198.51.100.7' }));
  assert.equal(r429.status, 429);
  assert.deepEqual(sRl.rl, ['198.51.100.7']);

  // Sem Bearer ou com email não verificado -> 401.
  const errs = await capturaErros(async () => {
    const rNoTok = await s.run(req('/conta/salvos'));
    assert.equal(rNoTok.status, 401);
    const unverified = await token({ email_verified: false });
    const rUnv = await s.run(req('/conta/salvos', { tok: unverified }));
    assert.equal(rUnv.status, 401);
  });
  assert.ok(errs.every((e) => !e.includes('@')), 'logs de 401 não vazam email');
});

test('GET vazio e ordenado (saved_at DESC, slug ASC), PUT criar e atualizar read preservando saved_at', async () => {
  const s = setup();
  const tok = await token();

  // GET vazio.
  const r0 = await s.run(req('/conta/salvos', { tok }));
  assert.equal(r0.status, 200);
  assert.equal(r0.headers.get('cache-control'), 'no-store');
  assert.equal(r0.headers.get('access-control-allow-origin'), 'https://guifav.dev');
  assert.deepEqual(await r0.json(), { salvos: [], conta: await contaId('leitor@exemplo.com', FORGET_KEY) });

  // PUT criar 3 artigos (dois no mesmo timestamp para testar desempate por slug ASC).
  const t1 = NOW;
  s.setNow(t1);
  const p1 = await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'zeta-post' }) }));
  assert.equal(p1.status, 200);
  assert.deepEqual(await p1.json(), {
    ok: true,
    salvo: { slug: 'zeta-post', read: false, saved_at: new Date(t1).toISOString(), updated_at: new Date(t1).toISOString() },
  });

  const p2 = await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'alfa-post', read: true }) }));
  assert.equal(p2.status, 200);
  assert.deepEqual(await p2.json(), {
    ok: true,
    salvo: { slug: 'alfa-post', read: true, saved_at: new Date(t1).toISOString(), updated_at: new Date(t1).toISOString() },
  });

  const t2 = NOW + 60_000;
  s.setNow(t2);
  const p3 = await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'mais-recente' }) }));
  assert.equal(p3.status, 200);

  // GET devolve em saved_at DESC, slug ASC.
  const r1 = await s.run(req('/conta/salvos', { tok }));
  assert.equal(r1.status, 200);
  const list1 = (await r1.json()) as { salvos: Array<{ slug: string; read: boolean; saved_at: string; updated_at: string }> };
  assert.deepEqual(
    list1.salvos.map((x) => [x.slug, x.read]),
    [
      ['mais-recente', false],
      ['alfa-post', true],
      ['zeta-post', false],
    ],
  );

  // PUT atualizar read de zeta-post preserva saved_at (t1) e atualiza updated_at (t3).
  const t3 = NOW + 120_000;
  s.setNow(t3);
  const pUpd = await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'zeta-post', read: true }) }));
  assert.equal(pUpd.status, 200);
  assert.deepEqual(await pUpd.json(), {
    ok: true,
    salvo: { slug: 'zeta-post', read: true, saved_at: new Date(t1).toISOString(), updated_at: new Date(t3).toISOString() },
  });

  // PUT repetido sem `read` preserva read=true e saved_at=t1.
  const t4 = NOW + 180_000;
  s.setNow(t4);
  const pKeep = await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'zeta-post' }) }));
  assert.equal(pKeep.status, 200);
  assert.deepEqual(await pKeep.json(), {
    ok: true,
    salvo: { slug: 'zeta-post', read: true, saved_at: new Date(t1).toISOString(), updated_at: new Date(t4).toISOString() },
  });
});

test('PUT e DELETE validam content-type, JSON, slug e read (400)', async () => {
  const s = setup();
  const tok = await token();

  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, contentType: 'text/plain', body: '{"slug":"ok"}' }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: '{quebrado' }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: '[]' }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: '-invalido' }) }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'Maiuscula' }) }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'ok', read: 'sim' }) }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'ok', read: 1 }) }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'ok', only_existing: 'true' }) }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'ok', only_existing: 1 }) }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'ok', only_existing: null }) }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'ok', saved_at: new Date(NOW + 1).toISOString() }) }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'ok', saved_at: '2026-02-30T10:00:00.000Z' }) }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'ok', saved_at: '2026-12-01T10:00:00Z' }) }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'ok', saved_at: null }) }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'ok', saved_at: 12345 }) }))).status, 400);
  assert.equal(s.salvos().length, 0, 'nenhuma validação 400 pode gravar no D1');

  // DELETE sem slug ou com slug inválido -> 400.
  assert.equal((await s.run(req('/conta/salvos', { method: 'DELETE', tok }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos?slug=', { method: 'DELETE', tok }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos?slug=../etc', { method: 'DELETE', tok }))).status, 400);
  assert.equal((await s.run(req('/conta/salvos', { method: 'DELETE', tok, body: JSON.stringify({ slug: 'INVALIDO' }) }))).status, 400);
});

test('teto de 500 artigos: 501o novo devolve 409, mas atualizar read de item existente segue 200', async () => {
  const s = setup();
  const tok = await token();

  // Semeia exatamente 500 artigos salvos para leitor@exemplo.com.
  const ins = s.db.prepare('INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, 0, ?, ?)');
  for (let i = 0; i < SAVED_MAX_ITEMS; i++) {
    ins.run('leitor@exemplo.com', `artigo-${String(i).padStart(3, '0')}`, NOW_ISO, NOW_ISO);
  }
  assert.equal(s.salvos().length, SAVED_MAX_ITEMS);

  // 501o artigo novo -> 409 e contagem permanece 500.
  const r409 = await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'artigo-novo-501' }) }));
  assert.equal(r409.status, 409);
  const body409 = (await r409.json()) as { ok: boolean; erro: string };
  assert.equal(body409.ok, false);
  assert.match(body409.erro, /500/);
  assert.equal(s.salvos().length, SAVED_MAX_ITEMS);

  // Atualizar read de um dos 500 já salvos -> 200 preservando saved_at!
  const later = NOW + 30_000;
  s.setNow(later);
  const rUpd = await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'artigo-000', read: true }) }));
  assert.equal(rUpd.status, 200);
  assert.deepEqual(await rUpd.json(), {
    ok: true,
    salvo: { slug: 'artigo-000', read: true, saved_at: NOW_ISO, updated_at: new Date(later).toISOString() },
  });

  // Remover 1 libera vaga para salvar o novo artigo!
  const rDel = await s.run(req('/conta/salvos?slug=artigo-000', { method: 'DELETE', tok }));
  assert.equal(rDel.status, 200);
  const r501Ok = await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'artigo-novo-501' }) }));
  assert.equal(r501Ok.status, 200);
  assert.equal(s.salvos().length, SAVED_MAX_ITEMS);
});

test('DELETE por query string e por corpo JSON é idempotente; isolamento estrito por email do token', async () => {
  const s = setup();
  const tokA = await token({ sub: 'UidA', email: 'ana@exemplo.com' });
  const tokB = await token({ sub: 'UidB', email: 'bruno@exemplo.com' });

  // Ana tenta passar email de Bruno no corpo: ignorado, vale só o token dela.
  const putA = await s.run(
    req('/conta/salvos', { method: 'PUT', tok: tokA, body: JSON.stringify({ slug: 'post-ana', email: 'bruno@exemplo.com' }) }),
  );
  assert.equal(putA.status, 200);
  assert.equal(s.salvos()[0].email, 'ana@exemplo.com');

  await s.run(req('/conta/salvos', { method: 'PUT', tok: tokB, body: JSON.stringify({ slug: 'post-bruno' }) }));

  // Bruno só vê o dele e não consegue apagar o de Ana.
  const getB = (await (await s.run(req('/conta/salvos', { tok: tokB }))).json()) as { salvos: Array<{ slug: string }> };
  assert.deepEqual(getB.salvos.map((x) => x.slug), ['post-bruno']);

  const delCross = await s.run(req('/conta/salvos?slug=post-ana', { method: 'DELETE', tok: tokB }));
  assert.equal(delCross.status, 200);
  const getA = (await (await s.run(req('/conta/salvos', { tok: tokA }))).json()) as { salvos: Array<{ slug: string }> };
  assert.deepEqual(getA.salvos.map((x) => x.slug), ['post-ana']);

  // Ana remove via query string (e repetir é idempotente).
  assert.deepEqual(await (await s.run(req('/conta/salvos?slug=post-ana', { method: 'DELETE', tok: tokA }))).json(), {
    ok: true,
    slug: 'post-ana',
  });
  assert.deepEqual(await (await s.run(req('/conta/salvos?slug=post-ana', { method: 'DELETE', tok: tokA }))).json(), {
    ok: true,
    slug: 'post-ana',
  });

  // Bruno remove via JSON { slug }.
  const delJson = await s.run(req('/conta/salvos', { method: 'DELETE', tok: tokB, body: JSON.stringify({ slug: 'post-bruno' }) }));
  assert.equal(delJson.status, 200);
  assert.deepEqual(s.salvos(), []);
});

test('falha do D1 em GET, PUT e DELETE devolve 500 e sanitiza email nos logs', async () => {
  const s = setup({ d1Falha: /saved_articles/ });
  const tok = await token();

  const errs = await capturaErros(async () => {
    assert.equal((await s.run(req('/conta/salvos', { tok }))).status, 500);
    assert.equal((await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'post-1' }) }))).status, 500);
    assert.equal((await s.run(req('/conta/salvos?slug=post-1', { method: 'DELETE', tok }))).status, 500);
  });
  assert.equal(errs.length, 3);
  for (const line of errs) {
    assert.ok(!line.includes('leitor@exemplo.com'), `vazou email: ${line}`);
    assert.ok(line.includes('<email>'), `sanitização esperada: ${line}`);
  }
});

test('PUT com saved_at opcional: aplica data original no INSERT (Desfazer), ordena cronologicamente e ignora no UPDATE', async () => {
  const s = setup();
  const tok = await token();
  const oldSavedAt = '2026-11-15T08:30:00.000Z';
  const midSavedAt = '2026-12-01T12:00:00.000Z';

  // Salva um artigo hoje (NOW) e depois restaura dois artigos mais antigos com seus saved_at originais.
  const rToday = await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'post-hoje' }) }));
  assert.equal(rToday.status, 200);

  const rOld = await s.run(
    req('/conta/salvos', {
      method: 'PUT',
      tok,
      body: JSON.stringify({ slug: 'post-antigo', read: true, saved_at: oldSavedAt }),
    }),
  );
  assert.equal(rOld.status, 200);
  assert.deepEqual(await rOld.json(), {
    ok: true,
    salvo: { slug: 'post-antigo', read: true, saved_at: oldSavedAt, updated_at: NOW_ISO },
  });

  const rMid = await s.run(
    req('/conta/salvos', {
      method: 'PUT',
      tok,
      body: JSON.stringify({ slug: 'post-meio', read: false, saved_at: midSavedAt }),
    }),
  );
  assert.equal(rMid.status, 200);

  // GET /conta/salvos devolve ordenado por saved_at DESC (post-hoje, post-meio, post-antigo).
  const listRes = await s.run(req('/conta/salvos', { tok }));
  assert.equal(listRes.status, 200);
  const list = (await listRes.json()) as { salvos: Array<{ slug: string; saved_at: string }> };
  assert.deepEqual(
    list.salvos.map((x) => [x.slug, x.saved_at]),
    [
      ['post-hoje', NOW_ISO],
      ['post-meio', midSavedAt],
      ['post-antigo', oldSavedAt],
    ],
  );

  // UPDATE em linha existente com outro saved_at válido: ignora saved_at do corpo e preserva o valor original no banco.
  const later = NOW + 60_000;
  s.setNow(later);
  const rUpd = await s.run(
    req('/conta/salvos', {
      method: 'PUT',
      tok,
      body: JSON.stringify({ slug: 'post-antigo', read: false, saved_at: '2026-12-09T00:00:00.000Z' }),
    }),
  );
  assert.equal(rUpd.status, 200);
  assert.deepEqual(await rUpd.json(), {
    ok: true,
    salvo: { slug: 'post-antigo', read: false, saved_at: oldSavedAt, updated_at: new Date(later).toISOString() },
  });

  // UPDATE em linha existente com saved_at futuro ou malformado ainda falha fechado com 400 sem alterar a linha.
  const rBadFuture = await s.run(
    req('/conta/salvos', {
      method: 'PUT',
      tok,
      body: JSON.stringify({ slug: 'post-antigo', read: true, saved_at: new Date(later + 1).toISOString() }),
    }),
  );
  assert.equal(rBadFuture.status, 400);
  const rowAfterBad = s.salvos().find((r) => r.slug === 'post-antigo');
  assert.equal(rowAfterBad?.read, 0, 'linha existente permanece intacta quando saved_at falha na validação');
  assert.equal(rowAfterBad?.saved_at, oldSavedAt);
});

test('PUT com only_existing: true atualiza existente (200) e responde 404 sem inserir quando artigo foi removido', async () => {
  const s = setup();
  const tokA = await token({ sub: 'UidA', email: 'ana@exemplo.com' });
  const tokB = await token({ sub: 'UidB', email: 'bruno@exemplo.com' });

  // 1) Conta vazia (abaixo do teto de 500): only_existing: true devolve 404 e insere 0 linhas.
  const r404Empty = await s.run(
    req('/conta/salvos', {
      method: 'PUT',
      tok: tokA,
      body: JSON.stringify({ slug: 'post-removido', read: true, only_existing: true }),
    }),
  );
  assert.equal(r404Empty.status, 404);
  assert.deepEqual(await r404Empty.json(), { ok: false, erro: 'Artigo não encontrado nos salvos.' });
  assert.equal(s.salvos().length, 0);

  // 2) Salva artigo para Ana, depois atualiza read com only_existing: true -> 200 preservando saved_at.
  const t1 = NOW;
  s.setNow(t1);
  await s.run(req('/conta/salvos', { method: 'PUT', tok: tokA, body: JSON.stringify({ slug: 'post-ana' }) }));

  const t2 = NOW + 30_000;
  s.setNow(t2);
  const r200 = await s.run(
    req('/conta/salvos', {
      method: 'PUT',
      tok: tokA,
      body: JSON.stringify({ slug: 'post-ana', read: true, only_existing: true }),
    }),
  );
  assert.equal(r200.status, 200);
  assert.deepEqual(await r200.json(), {
    ok: true,
    salvo: { slug: 'post-ana', read: true, saved_at: new Date(t1).toISOString(), updated_at: new Date(t2).toISOString() },
  });

  // Bruno tenta only_existing: true no slug de Ana -> 404 e não altera Ana nem cria linha para Bruno.
  const rCross = await s.run(
    req('/conta/salvos', {
      method: 'PUT',
      tok: tokB,
      body: JSON.stringify({ slug: 'post-ana', read: false, only_existing: true }),
    }),
  );
  assert.equal(rCross.status, 404);
  assert.equal(s.salvos().length, 1);
  assert.equal(s.salvos()[0].read, 1);

  // Ana remove o artigo em outra aba (DELETE) e tenta marcar como não lido com only_existing: true -> 404, 0 linhas no D1.
  await s.run(req('/conta/salvos?slug=post-ana', { method: 'DELETE', tok: tokA }));
  const rAfterDel = await s.run(
    req('/conta/salvos', {
      method: 'PUT',
      tok: tokA,
      body: JSON.stringify({ slug: 'post-ana', read: false, only_existing: true }),
    }),
  );
  assert.equal(rAfterDel.status, 404);
  assert.equal(s.salvos().length, 0);

  // 3) No teto de 500 itens: only_existing: true em slug ausente responde 404 (não 409) e mantém 500 linhas.
  const ins = s.db.prepare('INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, 0, ?, ?)');
  for (let i = 0; i < SAVED_MAX_ITEMS; i++) {
    ins.run('ana@exemplo.com', `item-${String(i).padStart(3, '0')}`, NOW_ISO, NOW_ISO);
  }
  const r404Full = await s.run(
    req('/conta/salvos', {
      method: 'PUT',
      tok: tokA,
      body: JSON.stringify({ slug: 'item-ausente', read: true, only_existing: true }),
    }),
  );
  assert.equal(r404Full.status, 404);
  assert.equal(s.salvos().length, SAVED_MAX_ITEMS);

  // 4) only_existing: true com saved_at inválido falha fechado com 400 sem modificar item existente.
  const r400Invalid = await s.run(
    req('/conta/salvos', {
      method: 'PUT',
      tok: tokA,
      body: JSON.stringify({ slug: 'item-000', read: true, only_existing: true, saved_at: 'invalido' }),
    }),
  );
  assert.equal(r400Invalid.status, 400);
  assert.equal(s.salvos().find((r) => r.slug === 'item-000')?.read, 0);

  // 5) only_existing: false explícito preserva comportamento de inserção normal.
  const rInsFalse = await s.run(
    req('/conta/salvos', {
      method: 'PUT',
      tok: tokB,
      body: JSON.stringify({ slug: 'post-bruno', read: false, only_existing: false }),
    }),
  );
  assert.equal(rInsFalse.status, 200);
});

test('Cenário 7 (#304): erro em resolverConta em /conta/salvos responde 500 sem gravar', async () => {
  const s = setup({ d1Falha: /FROM conta_email/ });
  const tok = await token();
  const logs = await capturaErros(async () => {
    assert.equal((await s.run(req('/conta/salvos', { method: 'GET', tok }))).status, 500);
    assert.equal(
      (await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'novo-artigo' }) }))).status,
      500,
    );
  });
  assert.equal(s.salvos().length, 0);
  assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')));
});

test('Cenário 13 (#304): GET /conta/salvos lista até 2000 artigos unidos mantendo teto de 500 no PUT para artigo novo', async () => {
  const s = setup();
  const ins = s.db.prepare('INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, 0, ?, ?)');
  for (let i = 0; i < 650; i++) {
    ins.run('leitor@exemplo.com', `unido-${String(i).padStart(4, '0')}`, NOW_ISO, NOW_ISO);
  }
  const tok = await token();
  const rGet = await s.run(req('/conta/salvos', { method: 'GET', tok }));
  assert.equal(rGet.status, 200);
  const body = (await rGet.json()) as { salvos: Array<{ slug: string }> };
  assert.equal(body.salvos.length, 650);

  const rPut = await s.run(req('/conta/salvos', { method: 'PUT', tok, body: JSON.stringify({ slug: 'artigo-extra' }) }));
  assert.equal(rPut.status, 409);
});
