// Testes da área logada /conta/ (issue #284, corte 1): migração 0023, GET|PUT /conta/perfil e POST /conta/lgpd-remocao.
// Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handle, type Env } from '../src/index.ts';
import { FIREBASE_ISSUER, FIREBASE_PROJECT_ID, FIREBASE_TENANT_ID, JWKS_URL, resetJwksCache } from '../src/identidade.ts';
import { CONTA_BODY_MAX, LGPD_COOLDOWN_MS, LGPD_FETCH_TIMEOUT_MS, LGPD_LEASE_MS, PROFILE_TEXT_MAX, normalizeCompanyWebsite } from '../src/conta.ts';
import { contaId } from '../src/conta-esperada.ts';
import type { D1Like } from '../src/conversoes.ts';
import { lgpdPedidoHmac } from '../src/forget.ts';
import { d1, rows, capturaErros } from './d1.ts';

const NOW = Date.UTC(2026, 11, 10, 3, 0, 0);
const NOW_SEC = Math.floor(NOW / 1000);
const NOW_ISO = new Date(NOW).toISOString();
const FORGET_KEY = 'chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789';
const DESTINO = 'destino-lgpd@guifav.dev';
const TOML = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf-8');
const tomlVar = (k: string) => TOML.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, 'm'))![1];
const enc = new TextEncoder();
const b64urlJson = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf-8').toString('base64url');

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify']);
const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
const JWK = { kty: pub.kty, n: pub.n, e: pub.e, alg: 'RS256', use: 'sig', kid: 'kid-conta' };

async function token(over: Record<string, unknown> = {}, nowSec = NOW_SEC): Promise<string> {
  const payload = {
    iss: FIREBASE_ISSUER, aud: FIREBASE_PROJECT_ID, sub: 'UidConta123', iat: nowSec - 60, exp: nowSec + 3600,
    email: 'Leitor@Exemplo.com', email_verified: true, firebase: { tenant: FIREBASE_TENANT_ID, sign_in_provider: 'google.com' },
    ...over,
  };
  const input = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: JWK.kid })}.${b64urlJson(payload)}`;
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, enc.encode(input)));
  return `${input}.${Buffer.from(sig).toString('base64url')}`;
}

interface ResendCall {
  url: string;
  headers: Record<string, string>;
  rawBody: string;
  body: Record<string, unknown>;
  signal: AbortSignal | null;
}

function createResend24hMock(
  nowFn: () => number,
  onNewSend?: (call: ResendCall, idemKey: string) => Promise<Response>,
) {
  const inFlightByIdemKey = new Map<string, string>();
  const completedByIdemKey = new Map<string, { rawBody: string; expiresAt: number }>();
  let realSends = 0;

  const handler = async (call: ResendCall): Promise<Response> => {
    const idemKey = call.headers['Idempotency-Key'];
    assert.ok(idemKey, 'Idempotency-Key obrigatória');
    const now = nowFn();

    if (inFlightByIdemKey.has(idemKey)) {
      return new Response(
        JSON.stringify({
          statusCode: 409,
          name: 'concurrent_idempotent_requests',
          message: 'Another request with the same idempotency key is currently in progress.',
        }),
        { status: 409, headers: { 'content-type': 'application/json' } },
      );
    }

    const prev = completedByIdemKey.get(idemKey);
    if (prev && prev.expiresAt > now) {
      if (prev.rawBody !== call.rawBody) {
        return new Response(
          JSON.stringify({ statusCode: 409, name: 'invalid_idempotent_request', message: 'Payload mismatch.' }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ id: 'em_replayed' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (prev) completedByIdemKey.delete(idemKey);

    inFlightByIdemKey.set(idemKey, call.rawBody);
    try {
      const res = onNewSend
        ? await onNewSend(call, idemKey)
        : new Response(JSON.stringify({ id: `em_${realSends + 1}` }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
      if (res.ok) {
        realSends += 1;
        completedByIdemKey.set(idemKey, { rawBody: call.rawBody, expiresAt: nowFn() + LGPD_COOLDOWN_MS });
      }
      return res;
    } finally {
      inFlightByIdemKey.delete(idemKey);
    }
  };

  return {
    handler,
    get realSends() { return realSends; },
    markAcceptedServerSide: (idemKey: string, rawBody: string, atMs = nowFn()) => {
      realSends += 1;
      completedByIdemKey.set(idemKey, { rawBody, expiresAt: atMs + LGPD_COOLDOWN_MS });
    },
  };
}

function setup(opts: {
  rlConta?: boolean;
  forgetKey?: string;
  resendKey?: string;
  forwardTo?: string | undefined;
  contaFrom?: string;
  resendStatus?: number;
  resendThrows?: boolean;
  resendHandler?: (call: ResendCall) => Promise<Response>;
  d1Falha?: RegExp;
  d1FalhaFn?: (sql: string) => boolean;
  lgpdTimeoutMs?: number;
  now?: () => number;
} = {}) {
  resetJwksCache();
  const base = d1(opts.d1Falha, 'D1_ERROR: falha para leitor@exemplo.com');
  const dbBinding: D1Like = opts.d1FalhaFn
    ? {
        prepare: (sql: string) => {
          const wrap = (st: ReturnType<D1Like['prepare']>): ReturnType<D1Like['prepare']> => ({
            bind: (...args: unknown[]) => wrap(st.bind(...args)),
            run: async () => {
              if (opts.d1FalhaFn!(sql)) throw new Error('D1_ERROR: falha para leitor@exemplo.com');
              return st.run();
            },
            first: async <T>() => {
              if (opts.d1FalhaFn!(sql)) throw new Error('D1_ERROR: falha para leitor@exemplo.com');
              return st.first<T>();
            },
            all: async <T>() => {
              if (opts.d1FalhaFn!(sql)) throw new Error('D1_ERROR: falha para leitor@exemplo.com');
              return st.all<T>();
            },
          });
          return wrap(base.prepare(sql));
        },
      }
    : base;
  const rl: string[] = [];
  const resendCalls: ResendCall[] = [];
  let nowVal = NOW;
  const nowFn = opts.now ?? (() => nowVal);

  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === JWKS_URL) {
      return new Response(JSON.stringify({ keys: [JWK] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'max-age=3600' },
      });
    }
    if (url === 'https://api.resend.com/emails') {
      const rawBody = String(init?.body ?? '{}');
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      const rawHeaders = init?.headers ?? {};
      const headers: Record<string, string> = {};
      if (rawHeaders instanceof Headers) {
        rawHeaders.forEach((v, k) => { headers[k] = v; });
      } else if (!Array.isArray(rawHeaders)) {
        for (const [k, v] of Object.entries(rawHeaders)) headers[k] = String(v);
      }
      const call: ResendCall = { url, headers, rawBody, body: parsed, signal: init?.signal ?? null };
      resendCalls.push(call);
      if (opts.resendHandler) return opts.resendHandler(call);
      if (opts.resendThrows) throw new Error('falha de rede ao enviar para leitor@exemplo.com');
      const status = opts.resendStatus ?? 200;
      return new Response(JSON.stringify({ id: 'em_123' }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('inesperado', { status: 500 });
  };

  const env: Env = {
    RESEND_API_KEY: 'resendKey' in opts ? (opts.resendKey as string) : 're_teste',
    TURNSTILE_SECRET: 'ts_teste',
    CONFIRM_SECRET: FORGET_KEY,
    FORGET_HMAC_KEY: 'forgetKey' in opts ? (opts.forgetKey as string) : FORGET_KEY,
    CONTACT_FORWARD_TO: 'forwardTo' in opts ? opts.forwardTo : DESTINO,
    FROM: tomlVar('FROM'),
    MATERIAL_FROM: tomlVar('MATERIAL_FROM'),
    REPLY_TO: tomlVar('REPLY_TO'),
    CONTA_FROM: opts.contaFrom ?? tomlVar('CONTA_FROM'),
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
    DB: dbBinding,
    GA4_MEASUREMENT_ID: tomlVar('GA4_MEASUREMENT_ID'),
  };

  const run = (req: Request) =>
    handle(req, env, { fetch: fetchFn as typeof fetch, now: nowFn, waitUntil: () => {}, lgpdTimeoutMs: opts.lgpdTimeoutMs });
  return {
    run,
    env,
    db: base.raw,
    rl,
    resendCalls,
    getNow: () => nowFn(),
    setNow: (ms: number) => { nowVal = ms; },
    profiles: () => rows(base.raw, 'user_profiles'),
    lgpd: () => rows(base.raw, 'lgpd_pedidos'),
  };
}

function req(
  path: '/conta/perfil' | '/conta/lgpd-remocao',
  o: {
    method?: string;
    origin?: string | null;
    tok?: string | null;
    body?: string | Uint8Array;
    contentType?: string | null;
    ip?: string;
  } = {},
) {
  const headers: Record<string, string> = {};
  if (o.origin !== null) headers.origin = o.origin ?? 'https://guifav.dev';
  if (o.tok) headers.authorization = `Bearer ${o.tok}`;
  if (o.ip) headers['cf-connecting-ip'] = o.ip;
  if (o.contentType !== null && o.contentType !== undefined) {
    headers['content-type'] = o.contentType;
  } else if (o.contentType === undefined && (o.method === 'PUT' || o.method === 'POST') && o.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  return new Request(`https://insights.guifav.dev${path}`, { method: o.method ?? 'GET', headers, body: o.body });
}

test('migração 0023: user_profiles e lgpd_pedidos validam formatos e tamanhos nos CHECKs', () => {
  const s = setup();
  const insProf = (v: unknown[]) =>
    s.db.prepare('INSERT INTO user_profiles (email, name, role, company, company_website, updated_at, crm_name, crm_role, crm_company_id, crm_synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(...(v as never[]));
  insProf(['a@x.com', 'Ana', 'CTO', 'Horizonte', 'horizonte.com.br', NOW_ISO, 'Ana', 'CTO', 'cmp-123', NOW_ISO]);

  for (const [motivo, v] of [
    ['email com maiúscula', ['A@x.com', null, null, null, null, NOW_ISO, null, null, null, null]],
    ['name acima de 200', ['b@x.com', 'a'.repeat(201), null, null, null, NOW_ISO, null, null, null, null]],
    ['role acima de 200', ['b@x.com', null, 'a'.repeat(201), null, null, NOW_ISO, null, null, null, null]],
    ['company acima de 200', ['b@x.com', null, null, 'a'.repeat(201), null, NOW_ISO, null, null, null, null]],
    ['company_website acima de 255', ['b@x.com', null, null, null, 'a'.repeat(256), NOW_ISO, null, null, null, null]],
    ['updated_at sem milissegundos', ['b@x.com', null, null, null, null, '2026-12-10T03:00:00Z', null, null, null, null]],
    ['crm_company_id com caractere inválido', ['b@x.com', null, null, null, null, NOW_ISO, null, null, 'cmp/1', null]],
    ['crm_synced_at inválido', ['b@x.com', null, null, null, null, NOW_ISO, null, null, null, '2026-12-10']],
  ] as const) {
    assert.throws(() => insProf([...v]), /CHECK constraint failed/, motivo);
  }

  const insLgpd = (v: unknown[]) =>
    s.db.prepare('INSERT INTO lgpd_pedidos (email_hmac, pedido_em) VALUES (?, ?)').run(...(v as never[]));
  insLgpd(['a'.repeat(64), NOW_ISO]);
  for (const [motivo, v] of [
    ['hmac curto', ['a'.repeat(63), NOW_ISO]],
    ['hmac com maiúscula', ['A' + 'a'.repeat(63), NOW_ISO]],
    ['hmac com email em claro', ['leitor@exemplo.com', NOW_ISO]],
    ['pedido_em fora do padrão', ['b'.repeat(64), '2026-12-10T03:00:00Z']],
  ] as const) {
    assert.throws(() => insLgpd([...v]), /CHECK constraint failed/, motivo);
  }
});

test('wrangler.toml: RL_CONTA (2104, 60/60) e CONTA_FROM fora de HEATING_REMETENTES_SITE e HEATING_CURSOS', async () => {
  assert.match(TOML, /\[\[ratelimits\]\]\nname = "RL_CONTA"\nnamespace_id = "2104"\nsimple = \{ limit = 60, period = 60 \}/);
  assert.equal((TOML.match(/namespace_id = "2104"/g) ?? []).length, 1);

  const contaFrom = tomlVar('CONTA_FROM');
  const addrMatch = /<([^>]+)>/.exec(contaFrom);
  assert.ok(addrMatch, 'CONTA_FROM precisa conter endereço entre <>');
  const contaAddr = addrMatch[1].toLowerCase();
  assert.equal(contaAddr, 'conta@guifav.dev');

  const siteSenders = tomlVar('HEATING_REMETENTES_SITE').toLowerCase().split(',').map((x) => x.trim());
  assert.ok(!siteSenders.includes(contaAddr), 'CONTA_FROM não pode estar em HEATING_REMETENTES_SITE');

  const courseSenders = tomlVar('HEATING_CURSOS').toLowerCase().split(',').map((x) => `${x.trim()}@guifav.dev`);
  assert.ok(!courseSenders.includes(contaAddr), 'CONTA_FROM não pode coincidir com remetente de curso');

  // Vetor determinístico igual ao `conversoes_sync.lgpd_pedido_hmac('leitor@exemplo.com', FORGET_KEY)`.
  assert.equal(
    await lgpdPedidoHmac('Leitor@Exemplo.com', FORGET_KEY),
    '37d7b9fda2b039c8b44bdddef5ff37e5ca97159bcda7d669bebb944f393a0b1c',
  );
});

test('CORS, OPTIONS preflight, métodos inválidos (405 + Allow), RL_CONTA (429) e corpo > 4 KiB (413)', async () => {
  const s = setup();
  const tok = await token();

  for (const path of ['/conta/perfil', '/conta/lgpd-remocao'] as const) {
    const pre = await s.run(req(path, { method: 'OPTIONS' }));
    assert.equal(pre.status, 204, path);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://guifav.dev');
    assert.equal(pre.headers.get('access-control-allow-methods'), 'GET, PUT, POST, PATCH, DELETE');
    assert.equal(pre.headers.get('access-control-allow-headers'), 'authorization, content-type, x-conta-esperada');
    assert.equal(pre.headers.get('access-control-max-age'), '600');
    assert.equal(pre.headers.get('cache-control'), 'no-store');

    assert.equal((await s.run(req(path, { method: 'OPTIONS', origin: 'https://evil.example' }))).status, 403);
    assert.equal((await s.run(req(path, { method: 'OPTIONS', origin: null }))).status, 403);
  }

  // Origem inválida em GET/PUT/POST -> 403 sem CORS.
  const badOrigin = await s.run(req('/conta/perfil', { method: 'GET', tok, origin: 'https://evil.example' }));
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.headers.get('access-control-allow-origin'), null);
  assert.equal((await s.run(req('/conta/perfil', { method: 'GET', tok, origin: null }))).status, 403);
  assert.equal((await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok, origin: null }))).status, 403);

  // Métodos inválidos -> 405 com Allow.
  const postPerfil = await s.run(req('/conta/perfil', { method: 'POST', tok, body: '{}' }));
  assert.equal(postPerfil.status, 405);
  assert.equal(postPerfil.headers.get('allow'), 'GET, PUT, OPTIONS');

  const getLgpd = await s.run(req('/conta/lgpd-remocao', { method: 'GET', tok }));
  assert.equal(getLgpd.status, 405);
  assert.equal(getLgpd.headers.get('allow'), 'POST, OPTIONS');

  // Corpo acima de CONTA_BODY_MAX -> 413 em PUT e POST.
  const big = JSON.stringify({ name: 'a'.repeat(CONTA_BODY_MAX) });
  assert.equal((await s.run(req('/conta/perfil', { method: 'PUT', tok, body: big }))).status, 413);
  assert.equal((await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok, body: big }))).status, 413);

  // Rate limit próprio RL_CONTA (nunca RL_IP nem RL_CURSO).
  const lim = setup({ rlConta: false });
  const r429 = await lim.run(req('/conta/perfil', { method: 'GET', tok, ip: '203.0.113.42' }));
  assert.equal(r429.status, 429);
  assert.equal(r429.headers.get('cache-control'), 'no-store');
  assert.deepEqual(lim.rl, ['203.0.113.42']);
});

test('auth: sem token, inválido, tenant errado, email não verificado ou expirado -> 401 em todas as rotas', async () => {
  const s = setup();
  const ruins: Array<string | null> = [
    null,
    'abc.def.ghi',
    await token({ firebase: { tenant: 'outro-tenant' } }),
    await token({ email_verified: false }),
    await token({ exp: NOW_SEC - 1 }),
    await token({ aud: 'outro-projeto' }),
  ];
  for (const t of ruins) {
    const logs = await capturaErros(async () => {
      assert.equal((await s.run(req('/conta/perfil', { method: 'GET', tok: t }))).status, 401);
      assert.equal((await s.run(req('/conta/perfil', { method: 'PUT', tok: t, body: JSON.stringify({ name: 'Ana' }) }))).status, 401);
      assert.equal((await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: t }))).status, 401);
    });
    assert.ok(logs.every((l) => l.startsWith('conta recusada: ') && !l.includes('@')), logs.join('|'));
  }
  assert.deepEqual(s.profiles(), []);
  assert.deepEqual(s.lgpd(), []);
  assert.equal(s.resendCalls.length, 0);
});

test('GET /conta/perfil vazio e preenchido, isolado por email do token', async () => {
  const s = setup();
  const tokA = await token({ email: 'Ana@Horizonte.com.br' });
  const tokB = await token({ sub: 'UidOutro', email: 'bruno@exemplo.com' });

  const rEmpty = await s.run(req('/conta/perfil', { method: 'GET', tok: tokA }));
  assert.equal(rEmpty.status, 200);
  assert.equal(rEmpty.headers.get('cache-control'), 'no-store');
  assert.equal(rEmpty.headers.get('access-control-allow-origin'), 'https://guifav.dev');
  assert.deepEqual(await rEmpty.json(), {
    email: 'ana@horizonte.com.br',
    conta: await contaId('ana@horizonte.com.br', FORGET_KEY),
    name: '',
    role: '',
    company: '',
    company_website: '',
    updated_at: null,
  });

  const put = await s.run(req('/conta/perfil', {
    method: 'PUT',
    tok: tokA,
    body: JSON.stringify({
      email: 'bruno@exemplo.com', // ignorado: email sempre vem do token
      name: '  Ana\tMendes \n ',
      role: 'Head de Dados',
      company: 'Construtora Horizonte',
      company_website: 'https://www.Horizonte.com.br/sobre?ref=1',
    }),
  }));
  assert.equal(put.status, 200);
  assert.deepEqual(await put.json(), {
    email: 'ana@horizonte.com.br',
    name: 'Ana Mendes',
    role: 'Head de Dados',
    company: 'Construtora Horizonte',
    company_website: 'horizonte.com.br',
    updated_at: NOW_ISO,
  });

  // Bruno continua vendo o próprio perfil vazio.
  const rB = await s.run(req('/conta/perfil', { method: 'GET', tok: tokB }));
  assert.equal(rB.status, 200);
  assert.deepEqual(await rB.json(), {
    email: 'bruno@exemplo.com',
    conta: await contaId('bruno@exemplo.com', FORGET_KEY),
    name: '',
    role: '',
    company: '',
    company_website: '',
    updated_at: null,
  });

  // Ana lê o que salvou.
  const rA = await s.run(req('/conta/perfil', { method: 'GET', tok: tokA }));
  assert.deepEqual(await rA.json(), {
    email: 'ana@horizonte.com.br',
    conta: await contaId('ana@horizonte.com.br', FORGET_KEY),
    name: 'Ana Mendes',
    role: 'Head de Dados',
    company: 'Construtora Horizonte',
    company_website: 'horizonte.com.br',
    updated_at: NOW_ISO,
  });
});

test('PUT /conta/perfil preserva colunas crm_* no upsert e limpa campos vazios', async () => {
  const s = setup();
  const tok = await token();
  const crmAt = '2026-12-09T12:00:00.000Z';
  s.db.prepare(
    `INSERT INTO user_profiles (email, name, role, company, company_website, updated_at, crm_name, crm_role, crm_company_id, crm_synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('leitor@exemplo.com', 'Antigo', 'Dev', 'Velha', 'velha.com', crmAt, 'Antigo', 'Dev', 'cmp-abc-1', crmAt);

  const res = await s.run(req('/conta/perfil', {
    method: 'PUT',
    tok,
    body: JSON.stringify({ name: 'Novo Nome', role: '   ', company: 'Nova', company_website: '' }),
  }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    email: 'leitor@exemplo.com',
    name: 'Novo Nome',
    role: '',
    company: 'Nova',
    company_website: '',
    updated_at: NOW_ISO,
  });

  const saved = s.profiles();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, 'Novo Nome');
  assert.equal(saved[0].role, null);
  assert.equal(saved[0].company_website, null);
  // Snapshot CRM preservado intacto!
  assert.equal(saved[0].crm_name, 'Antigo');
  assert.equal(saved[0].crm_role, 'Dev');
  assert.equal(saved[0].crm_company_id, 'cmp-abc-1');
  assert.equal(saved[0].crm_synced_at, crmAt);
});

test('PUT /conta/perfil: validação de content-type, UTF-8, JSON, tipos, limites e company_website', async () => {
  const s = setup();
  const tok = await token();

  // Content-type errado, UTF-8 inválido, JSON inválido, array/primitivo.
  assert.equal((await s.run(req('/conta/perfil', { method: 'PUT', tok, contentType: 'text/plain', body: '{}' }))).status, 400);
  assert.equal((await s.run(req('/conta/perfil', { method: 'PUT', tok, contentType: 'application/json', body: new Uint8Array([0xff, 0xfe]) }))).status, 400);
  assert.equal((await s.run(req('/conta/perfil', { method: 'PUT', tok, body: '{quebrado' }))).status, 400);
  assert.equal((await s.run(req('/conta/perfil', { method: 'PUT', tok, body: '[]' }))).status, 400);

  // Campos não string ou acima do limite.
  for (const body of [
    { name: 123 },
    { role: null },
    { company: ['x'] },
    { company_website: true },
    { name: 'a'.repeat(PROFILE_TEXT_MAX + 1) },
    { role: 'b'.repeat(PROFILE_TEXT_MAX + 1) },
    { company: 'c'.repeat(PROFILE_TEXT_MAX + 1) },
  ]) {
    const r = await s.run(req('/conta/perfil', { method: 'PUT', tok, body: JSON.stringify(body) }));
    assert.equal(r.status, 400, JSON.stringify(body));
  }

  // Sites válidos.
  for (const [entrada, esperado] of [
    ['', null],
    ['   ', null],
    ['horizonte.com.br', 'horizonte.com.br'],
    ['https://Horizonte.com.br', 'horizonte.com.br'],
    ['http://www.horizonte.com.br/contato?a=1#b', 'horizonte.com.br'],
    ['sub.empresa-ai.io', 'sub.empresa-ai.io'],
    ['www.com', 'www.com'],
  ] as const) {
    assert.deepEqual(normalizeCompanyWebsite(entrada), { ok: true, value: esperado }, entrada);
  }

  // Sites inválidos ou perigosos -> 400 com mensagem clara em PT-BR.
  for (const ruim of [
    'localhost',
    'http://localhost',
    'sub.localhost',
    'servico.local',
    'api.internal',
    '127.0.0.1',
    'http://192.168.1.10',
    'http://10.0.0.1/painel',
    'http://[::1]',
    'http://2130706433',
    'http://0x7f000001',
    'javascript:alert(1)',
    'data:text/html,<script>1</script>',
    'ftp://empresa.com',
    'http:empresa.com',
    '//empresa.com',
    'https://user:pass@empresa.com',
    'https://empresa.com:8080',
    'https://empresa.com\\evil',
    'empresa com espaco.com',
    'empresa.com\nfoo',
    'semponto',
    'empresa.123',
    'a'.repeat(256) + '.com',
  ]) {
    assert.deepEqual(normalizeCompanyWebsite(ruim), { ok: false }, ruim);
    const r = await s.run(req('/conta/perfil', { method: 'PUT', tok, body: JSON.stringify({ company_website: ruim }) }));
    assert.equal(r.status, 400, ruim);
    const j = (await r.json()) as { ok: boolean; erro: string };
    assert.equal(j.ok, false);
    assert.match(j.erro, /site público válido/i);
  }

  assert.deepEqual(s.profiles(), []);
});

test('POST /conta/lgpd-remocao: envia alerta via Resend com chave estável de 24 h, grava trava sem email em claro, bloqueia < 24 h e libera >= 24 h', async () => {
  let clock = NOW;
  const mock = createResend24hMock(() => clock);
  const s = setup({ now: () => clock, resendHandler: mock.handler });
  const tok = await token();

  // Pré-popula perfil para provar que o Worker NÃO apaga dados.
  await s.run(req('/conta/perfil', { method: 'PUT', tok, body: JSON.stringify({ name: 'Ana Mendes' }) }));

  const r1 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('cache-control'), 'no-store');
  const j1 = (await r1.json()) as { ok: boolean; mensagem: string };
  assert.equal(j1.ok, true);
  assert.match(j1.mensagem, /15 dias/);

  // Resend recebeu o alerta com remetente próprio, Idempotency-Key estável por titular (TTL 24 h), destino CONTACT_FORWARD_TO e payload estável sem data variável.
  assert.equal(s.resendCalls.length, 1);
  assert.equal(mock.realSends, 1);
  const expectedHmac = await lgpdPedidoHmac('leitor@exemplo.com', FORGET_KEY);
  const expectedKey = `lgpd-${expectedHmac.slice(0, 32)}`;
  assert.equal(s.resendCalls[0].headers['Idempotency-Key'], expectedKey);
  const sent = s.resendCalls[0].body;
  assert.equal(sent.from, tomlVar('CONTA_FROM'));
  assert.deepEqual(sent.to, [DESTINO]);
  assert.match(String(sent.text), /leitor@exemplo\.com/);
  assert.match(String(sent.text), /--forget --apply/);
  for (const body of [sent.text, sent.html]) {
    assert.match(String(body), /--forget-curso sutskever-30 --apply/);
    assert.match(String(body), /--forget-curso chatgpt-no-dia-a-dia --apply/);
  }
  assert.doesNotMatch(String(sent.text), /Data do pedido \(UTC\)/);
  assert.match(String(sent.html), /leitor@exemplo\.com/);
  assert.doesNotMatch(String(sent.html), /Data do pedido \(UTC\)/);

  // Perfil continua intacto (exclusão é só pelo --forget).
  assert.equal(s.profiles().length, 1);

  // lgpd_pedidos guarda apenas HMAC + data, nunca email em claro.
  assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: NOW_ISO }]);
  assert.ok(!JSON.stringify(s.lgpd()).includes('@'));

  // Fronteira exata de 24 h: 1 ms antes (LGPD_COOLDOWN_MS - 1) -> 429 sem chamar Resend.
  const tMinus1 = NOW + LGPD_COOLDOWN_MS - 1;
  clock = tMinus1;
  const tokMinus1 = await token({}, Math.floor(tMinus1 / 1000));
  const r2 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: tokMinus1 }));
  assert.equal(r2.status, 429);
  const j2 = (await r2.json()) as { ok: boolean; erro: string };
  assert.equal(j2.ok, false);
  assert.match(j2.erro, /24 horas/);
  assert.equal(s.resendCalls.length, 1, 'não pode chamar Resend sob trava de 24 h');
  assert.equal(mock.realSends, 1);

  // Exatamente 24 h depois (LGPD_COOLDOWN_MS) -> TTL de 24 h do Resend expira, permite novo envio real sem 409 e atualiza pedido_em.
  const t24 = NOW + LGPD_COOLDOWN_MS;
  clock = t24;
  const tok24h = await token({}, Math.floor(t24 / 1000));
  const r3 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: tok24h }));
  assert.equal(r3.status, 200);
  assert.equal(s.resendCalls.length, 2);
  assert.equal(mock.realSends, 2, 'após 24 h o TTL do Resend expira e permite novo envio real');
  assert.equal(s.resendCalls[1].headers['Idempotency-Key'], expectedKey);
  assert.equal(s.resendCalls[1].rawBody, s.resendCalls[0].rawBody);
  assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: new Date(t24).toISOString() }]);
});

test('POST /conta/lgpd-remocao: concorrência no mesmo dia UTC (< 60 s) e na virada do dia UTC (23:59:59 -> 00:00:01) barra no lease curto e faz 1 envio', async () => {
  const expectedHmac = await lgpdPedidoHmac('leitor@exemplo.com', FORGET_KEY);

  // 1) Mesmo dia UTC (< 60 s): p1 adquire lease de 60 s (nunca 24 h), p2 recebe 429 no D1 sem chamar Resend, p1 promove para 24 h após 2xx.
  {
    let releaseResend!: () => void;
    const resendGate = new Promise<void>((resolve) => { releaseResend = resolve; });
    let resendStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => { resendStarted = resolve; });

    const s = setup({
      resendHandler: async () => {
        resendStarted();
        await resendGate;
        return new Response(JSON.stringify({ id: 'em_conc_same_day' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const tok = await token();
    const expectedLeaseIso = new Date(NOW - LGPD_COOLDOWN_MS + LGPD_LEASE_MS).toISOString();

    const p1 = s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    await startedPromise;
    // Enquanto o Resend está em voo, lgpd_pedidos contém apenas o lease curto de 60 s, não NOW_ISO (24 h).
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: expectedLeaseIso }]);
    assert.notEqual(expectedLeaseIso, NOW_ISO);

    s.setNow(NOW + 5_000);
    const r2 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    assert.equal(r2.status, 429);
    assert.equal(s.resendCalls.length, 1);

    releaseResend();
    const r1 = await p1;
    assert.equal(r1.status, 200);
    assert.deepEqual([r1.status, r2.status], [200, 429]);
    assert.equal(s.resendCalls.length, 1);
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: new Date(NOW + 5_000).toISOString() }]);
  }

  // 2) Virada do dia UTC (23:59:59.000Z e 00:00:01.000Z): lease de p1 (00:00:59.000Z) barra p2 no dia seguinte sem chamar Resend.
  {
    const tBeforeMidnight = Date.UTC(2026, 11, 10, 23, 59, 59);
    const tAfterMidnight = Date.UTC(2026, 11, 11, 0, 0, 1);
    const afterIso = new Date(tAfterMidnight).toISOString();
    const expectedLeaseIso = '2026-12-10T00:00:59.000Z';
    assert.equal(new Date(tBeforeMidnight - LGPD_COOLDOWN_MS + LGPD_LEASE_MS).toISOString(), expectedLeaseIso);

    let releaseResend!: () => void;
    const resendGate = new Promise<void>((resolve) => { releaseResend = resolve; });
    let resendStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => { resendStarted = resolve; });

    const s = setup({
      resendHandler: async () => {
        resendStarted();
        await resendGate;
        return new Response(JSON.stringify({ id: 'em_conc_midnight' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    s.setNow(tBeforeMidnight);
    const tokMid = await token({}, Math.floor(tBeforeMidnight / 1000));

    const p1 = s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: tokMid }));
    await startedPromise;
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: expectedLeaseIso }]);

    s.setNow(tAfterMidnight);
    const r2 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: tokMid }));
    assert.equal(r2.status, 429);
    assert.equal(s.resendCalls.length, 1, 'pedido na virada do dia UTC não pode chamar Resend');

    releaseResend();
    const r1 = await p1;
    assert.equal(r1.status, 200);
    assert.equal(s.resendCalls.length, 1);
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: afterIso }]);
  }
});

test('POST /conta/lgpd-remocao: latência positiva do Resend (+2 s) grava carimbo pós-2xx e evita replay silencioso na fronteira das 24 h', async () => {
  let clock = NOW;
  const expectedHmac = await lgpdPedidoHmac('leitor@exemplo.com', FORGET_KEY);
  const mock = createResend24hMock(() => clock, async () => {
    clock += 2_000;
    return new Response(JSON.stringify({ id: `em_lat_${mock.realSends + 1}` }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const s = setup({ now: () => clock, resendHandler: mock.handler });
  const tok1 = await token({}, Math.floor(NOW / 1000));

  // Pedido 1 inicia em NOW e o Resend conclui em NOW + 2 s: trava gravada deve ser NOW + 2 s (nunca NOW).
  const r1 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: tok1 }));
  assert.equal(r1.status, 200);
  assert.equal(mock.realSends, 1);
  assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: new Date(NOW + 2_000).toISOString() }]);

  // Em NOW + 24 h (quando a chave de 24 h do Resend ainda tem 2 s de vida): D1 continua bloqueando com 429 sem chamar Resend.
  const tOldBoundary = NOW + LGPD_COOLDOWN_MS;
  clock = tOldBoundary;
  const tokOldBoundary = await token({}, Math.floor(tOldBoundary / 1000));
  const r2 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: tokOldBoundary }));
  assert.equal(r2.status, 429, 'não pode liberar antes do vencimento da chave de 24 h no Resend');
  assert.equal(s.resendCalls.length, 1);
  assert.equal(mock.realSends, 1);

  // 1 ms antes do vencimento pós-2xx (NOW + 2 s + 24 h - 1 ms): ainda 429 sem chamar Resend.
  const tMinus1 = NOW + 2_000 + LGPD_COOLDOWN_MS - 1;
  clock = tMinus1;
  const tokMinus1 = await token({}, Math.floor(tMinus1 / 1000));
  const r3 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: tokMinus1 }));
  assert.equal(r3.status, 429);
  assert.equal(s.resendCalls.length, 1);

  // Em NOW + 2 s + 24 h: D1 libera, TTL de 24 h do Resend já venceu e o Resend faz o 2o envio real.
  const tNewBoundary = NOW + 2_000 + LGPD_COOLDOWN_MS;
  clock = tNewBoundary;
  const tokNewBoundary = await token({}, Math.floor(tNewBoundary / 1000));
  const r4 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: tokNewBoundary }));
  assert.equal(r4.status, 200);
  assert.equal(s.resendCalls.length, 2);
  assert.equal(mock.realSends, 2, 'após t_resposta + 24 h o segundo pedido gera novo envio real');
  assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: new Date(tNewBoundary + 2_000).toISOString() }]);
});

test('POST /conta/lgpd-remocao: 409 concurrent_idempotent_requests (mesmo dia e 23:59:00 -> 00:00:01 UTC) responde 429 mantendo lease curto; outros 409 liberam lease e respondem 502', async () => {
  const expectedHmac = await lgpdPedidoHmac('leitor@exemplo.com', FORGET_KEY);
  const expectedKey = `lgpd-${expectedHmac.slice(0, 32)}`;

  // 1) Mesmo dia UTC (> 60 s) e virada do dia UTC (23:59:00 -> 00:00:01, > 60 s) com o primeiro Resend ainda em voo:
  //    a segunda chamada envia a mesma Idempotency-Key e payload idêntico, recebe 409 concurrent_idempotent_requests e responde 429.
  for (const [label, tFirst, tSecond] of [
    ['mesmo-dia', NOW, NOW + LGPD_LEASE_MS + 1_000],
    ['virada-utc-23:59:00-00:00:01', Date.UTC(2026, 11, 10, 23, 59, 0), Date.UTC(2026, 11, 11, 0, 0, 1)],
  ] as const) {
    let clock = tFirst;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve; });
    const mock = createResend24hMock(() => clock, async () => {
      firstStarted();
      await firstGate;
      return new Response(JSON.stringify({ id: `em_first_${label}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const s = setup({ now: () => clock, resendHandler: mock.handler });
    const tok = await token({}, Math.floor(tFirst / 1000));

    const p1 = s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    await firstStartedPromise;

    // 61 s depois (após expirar o lease de 60 s no relógio simulado): p2 chama o Resend com a MESMA chave e payload idêntico.
    const leaseSecondIso = new Date(tSecond - LGPD_COOLDOWN_MS + LGPD_LEASE_MS).toISOString();
    clock = tSecond;
    const logs = await capturaErros(async () => {
      const r2 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
      assert.equal(r2.status, 429, `${label}: 409 concurrent_idempotent_requests deve responder 429, nunca 200 nem 502`);
      assert.deepEqual(await r2.json(), {
        ok: false,
        erro: 'Você já enviou um pedido de remoção nas últimas 24 horas. Aguarde antes de enviar outro.',
      });
    });
    assert.deepEqual(logs, [], label);
    assert.equal(s.resendCalls.length, 2, label);
    assert.equal(s.resendCalls[0].headers['Idempotency-Key'], expectedKey, label);
    assert.equal(s.resendCalls[1].headers['Idempotency-Key'], expectedKey, label);
    assert.equal(s.resendCalls[1].rawBody, s.resendCalls[0].rawBody, label);
    // Não promoveu para 24 h: mantém apenas o lease curto de 60 s enquanto p1 está em andamento.
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: leaseSecondIso }], label);

    // Enquanto p2 mantém o lease curto, um terceiro pedido (+30 s) é barrado no D1 sem martelar o Resend.
    clock = tSecond + 30_000;
    const r3 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    assert.equal(r3.status, 429, label);
    assert.equal(s.resendCalls.length, 2, label);

    // Quando p1 conclui com 200, promove monotonicamente lgpd_pedidos para o instante pós-2xx (tSecond + 30 s) com 1 único envio real.
    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.status, 200, label);
    assert.equal(mock.realSends, 1, label);
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: new Date(tSecond + 30_000).toISOString() }], label);
  }

  // 2) Outros 409 do Resend (invalid_idempotent_request, texto não JSON, array ou corpo acima do limite) liberam o lease e respondem 502.
  const tok = await token();
  for (const [label, body, ct] of [
    ['invalid_idempotent_request', JSON.stringify({ statusCode: 409, name: 'invalid_idempotent_request', message: 'Payload mismatch.' }), 'application/json'],
    ['texto-nao-json', 'conflict plain text', 'text/plain'],
    ['json-array', '["concurrent_idempotent_requests"]', 'application/json'],
    ['corpo-grande', 'x'.repeat(CONTA_BODY_MAX + 32), 'text/plain'],
  ] as const) {
    const s = setup({
      resendHandler: async () => new Response(body, { status: 409, headers: { 'content-type': ct } }),
    });
    const logs = await capturaErros(async () => {
      const r = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
      assert.equal(r.status, 502, label);
    });
    assert.deepEqual(s.lgpd(), [], `lease deve ser liberado em 409 ${label}`);
    assert.deepEqual(logs, ['conta/lgpd-remocao envio falhou: HTTP 409'], label);
  }
});

test('POST /conta/lgpd-remocao: 23:59:00 -> 00:00:01 UTC (> 60 s) após falha na promoção pós-2xx faz replay sem duplicar envio e auto-cura a trava de 24 h', async () => {
  const t1 = Date.UTC(2026, 11, 10, 23, 59, 0);
  const t2 = Date.UTC(2026, 11, 11, 0, 0, 1);
  const t3 = Date.UTC(2026, 11, 11, 0, 0, 5);
  let clock = t1;
  let failPromote = true;

  const expectedHmac = await lgpdPedidoHmac('leitor@exemplo.com', FORGET_KEY);
  const expectedKey = `lgpd-${expectedHmac.slice(0, 32)}`;
  const mock = createResend24hMock(() => clock);
  const s = setup({
    now: () => clock,
    resendHandler: mock.handler,
    d1FalhaFn: (sql) => failPromote && /WHERE lgpd_pedidos\.pedido_em < excluded\.pedido_em/.test(sql),
  });
  const tok = await token({}, Math.floor(t1 / 1000));

  // p1 às 23:59:00.000Z: Resend responde 200 (1 envio real), promoção no D1 falha -> loga sem PII e responde 200.
  const logs = await capturaErros(async () => {
    const r1 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    assert.equal(r1.status, 200);
    assert.deepEqual(await r1.json(), {
      ok: true,
      mensagem: 'Pedido recebido. Você receberá a confirmação por email em até 15 dias.',
    });
  });
  assert.equal(mock.realSends, 1);
  assert.equal(s.resendCalls.length, 1);
  assert.ok(logs.some((l) => l.startsWith('conta/lgpd-remocao trava não gravada:')), logs.join('|'));
  assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')), logs.join('|'));
  assert.deepEqual(s.lgpd(), [{
    email_hmac: expectedHmac,
    pedido_em: new Date(t1 - LGPD_COOLDOWN_MS + LGPD_LEASE_MS).toISOString(),
  }]);

  // p2 às 00:00:01.000Z do dia seguinte (> 60 s, lease expirado): mesma Idempotency-Key e payload -> Resend faz replay 200 sem novo envio; D1 auto-cura para 24 h.
  failPromote = false;
  clock = t2;
  const r2 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
  assert.equal(r2.status, 200);
  assert.equal(s.resendCalls.length, 2);
  assert.equal(s.resendCalls[0].headers['Idempotency-Key'], expectedKey);
  assert.equal(s.resendCalls[1].headers['Idempotency-Key'], expectedKey);
  assert.equal(s.resendCalls[1].rawBody, s.resendCalls[0].rawBody);
  assert.equal(mock.realSends, 1, 'replay dentro do TTL de 24 h na virada UTC não pode disparar segundo email');
  assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: new Date(t2).toISOString() }]);

  // p3 às 00:00:05.000Z: trava de 24 h já auto-curada -> 429 sem chamar Resend.
  clock = t3;
  const r3 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
  assert.equal(r3.status, 429);
  assert.equal(s.resendCalls.length, 2);
  assert.equal(mock.realSends, 1);
});

test('POST /conta/lgpd-remocao: timeout de envio estritamente menor que o lease (AbortSignal, liberação, retry na virada UTC e clamp)', async (t) => {
  assert.equal(LGPD_FETCH_TIMEOUT_MS, 30_000);
  assert.ok(LGPD_FETCH_TIMEOUT_MS < LGPD_LEASE_MS);
  const expectedHmac = await lgpdPedidoHmac('leitor@exemplo.com', FORGET_KEY);
  const expectedKey = `lgpd-${expectedHmac.slice(0, 32)}`;

  // 1) Resend travado estoura lgpdTimeoutMs (< LGPD_LEASE_MS): dispara AbortSignal, libera lease, responde 502;
  //    retry imediato na virada UTC usa mesma chave/payload e conclui com 1 único envio real.
  {
    const tBefore = Date.UTC(2026, 11, 10, 23, 59, 50);
    const tAfter = Date.UTC(2026, 11, 11, 0, 0, 1);
    let clock = tBefore;
    let attempt = 0;
    let aborted = false;
    const mock = createResend24hMock(() => clock, async (call, idemKey) => {
      attempt += 1;
      if (attempt === 1) {
        assert.ok(call.signal, 'fetch do Resend deve receber AbortSignal');
        return new Promise<Response>((_, reject) => {
          call.signal!.addEventListener('abort', () => {
            aborted = true;
            // Simula envio aceito no servidor do Resend antes da resposta chegar, para provar deduplicação na virada UTC.
            mock.markAcceptedServerSide(idemKey, call.rawBody, clock);
            reject(new Error('aborted for leitor@exemplo.com'));
          }, { once: true });
        });
      }
      return new Response(JSON.stringify({ id: 'em_unexpected' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const s = setup({ now: () => clock, resendHandler: mock.handler, lgpdTimeoutMs: 25 });
    const tok = await token({}, Math.floor(tBefore / 1000));

    const logs = await capturaErros(async () => {
      const rFail = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
      assert.equal(rFail.status, 502);
    });
    assert.equal(aborted, true, 'timeout deve acionar AbortController.abort()');
    assert.deepEqual(s.lgpd(), [], 'timeout deve liberar o lease condicionalmente');
    assert.ok(logs.some((l) => l === 'conta/lgpd-remocao envio falhou: tempo esgotado (25 ms)'), logs.join('|'));
    assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')), logs.join('|'));

    // Retentativa imediata já no dia UTC seguinte: mesma chave e payload -> replay 200 com realSends === 1.
    clock = tAfter;
    const rOk = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    assert.equal(rOk.status, 200);
    assert.equal(s.resendCalls.length, 2);
    assert.equal(s.resendCalls[0].headers['Idempotency-Key'], expectedKey);
    assert.equal(s.resendCalls[1].headers['Idempotency-Key'], expectedKey);
    assert.equal(s.resendCalls[1].rawBody, s.resendCalls[0].rawBody);
    assert.equal(mock.realSends, 1, 'retry após timeout na virada UTC não duplica envio');
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: new Date(tAfter).toISOString() }]);
  }

  // 2) lgpdTimeoutMs acima de LGPD_LEASE_MS é limitado internamente a LGPD_LEASE_MS - 1 (relógio falso).
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    let signalRef: AbortSignal | null = null;
    const s = setup({
      lgpdTimeoutMs: LGPD_LEASE_MS + 30_000,
      resendHandler: async (call) => {
        signalRef = call.signal;
        started();
        return new Promise<Response>(() => {});
      },
    });
    const tok = await token();

    let res: Response | undefined;
    const logs = await capturaErros(async () => {
      const p = s.run(req('/conta/lgpd-remocao', { method: 'POST', tok })).then((r) => { res = r; });
      await startedPromise;
      await Promise.resolve();
      t.mock.timers.tick(LGPD_LEASE_MS - 2);
      await Promise.resolve();
      assert.equal(res, undefined, 'não deve estourar antes de LGPD_LEASE_MS - 1');
      assert.equal(signalRef?.aborted, false);
      t.mock.timers.tick(1);
      await p;
    });
    assert.equal(res?.status, 502);
    assert.equal(signalRef?.aborted, true);
    assert.deepEqual(s.lgpd(), []);
    assert.deepEqual(logs, [`conta/lgpd-remocao envio falhou: tempo esgotado (${LGPD_LEASE_MS - 1} ms)`]);
  } finally {
    t.mock.timers.reset();
  }
});

test('POST /conta/lgpd-remocao: falha do Resend (500 ou erro de rede) libera lease, retry imediato funciona com mesma Idempotency-Key e falha dupla no DELETE expira em 60 s (nunca 24 h)', async () => {
  const tok = await token();
  const expectedHmac = await lgpdPedidoHmac('leitor@exemplo.com', FORGET_KEY);
  const expectedKey = `lgpd-${expectedHmac.slice(0, 32)}`;

  for (const mode of ['http500', 'network'] as const) {
    let clock = NOW;
    let attempt = 0;
    const mock = createResend24hMock(() => clock, async (call, idemKey) => {
      attempt += 1;
      if (attempt === 1) {
        if (mode === 'network') {
          // Simula envio aceito no servidor do Resend seguido de queda da resposta antes de chegar ao Worker.
          mock.markAcceptedServerSide(idemKey, call.rawBody, clock);
          throw new Error('falha de rede ao enviar para leitor@exemplo.com');
        }
        return new Response('erro', { status: 500 });
      }
      return new Response(JSON.stringify({ id: `em_retry_${attempt}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const s = setup({ now: () => clock, resendHandler: mock.handler });
    const logs = await capturaErros(async () => {
      const rFail = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
      assert.equal(rFail.status, 502);
    });
    assert.deepEqual(s.lgpd(), [], 'falha no Resend deve liberar o lease em lgpd_pedidos');
    assert.ok(logs.some((l) => l.startsWith('conta/lgpd-remocao envio falhou:')), logs.join('|'));
    assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')), logs.join('|'));

    // Retentativa imediata (+5 s): funciona, reutiliza a MESMA Idempotency-Key e o MESMO corpo JSON byte a byte.
    const tRetry = NOW + 5_000;
    clock = tRetry;
    const rOk = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    assert.equal(rOk.status, 200, `retry após ${mode} não pode receber 409 do Resend`);
    assert.equal(s.resendCalls.length, 2);
    assert.equal(mock.realSends, 1, `retry após ${mode} deve produzir exatamente 1 envio real`);
    assert.equal(s.resendCalls[0].headers['Idempotency-Key'], expectedKey);
    assert.equal(s.resendCalls[1].headers['Idempotency-Key'], expectedKey);
    assert.equal(
      s.resendCalls[1].rawBody,
      s.resendCalls[0].rawBody,
      'payload JSON do retry deve ser idêntico byte a byte para o Resend aceitar a mesma Idempotency-Key',
    );
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: new Date(tRetry).toISOString() }]);

    // Nova tentativa após LGPD_COOLDOWN_MS (24 h depois): TTL de 24 h do Resend expira e permite 2o envio real com mesma chave estável.
    const tNextDay = tRetry + LGPD_COOLDOWN_MS;
    clock = tNextDay;
    const tokNextDay = await token({}, Math.floor(tNextDay / 1000));
    const rNext = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: tokNextDay }));
    assert.equal(rNext.status, 200);
    assert.equal(s.resendCalls.length, 3);
    assert.equal(mock.realSends, 2);
    assert.equal(s.resendCalls[2].headers['Idempotency-Key'], expectedKey);
    assert.equal(s.resendCalls[2].rawBody, s.resendCalls[1].rawBody);
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: new Date(tNextDay).toISOString() }]);
  }

  // Falha do Resend em renovação após 24 h libera o lease e permite retry imediato.
  const oldIso = new Date(NOW - LGPD_COOLDOWN_MS - 1000).toISOString();
  let failNext = true;
  const sRenew = setup({
    resendHandler: async () => (
      failNext
        ? new Response('erro', { status: 500 })
        : new Response(JSON.stringify({ id: 'em_renew' }), { status: 200, headers: { 'content-type': 'application/json' } })
    ),
  });
  sRenew.db.prepare('INSERT INTO lgpd_pedidos (email_hmac, pedido_em) VALUES (?, ?)').run(expectedHmac, oldIso);
  await capturaErros(async () => {
    const rFail = await sRenew.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    assert.equal(rFail.status, 502);
  });
  assert.deepEqual(sRenew.lgpd(), []);
  failNext = false;
  const rRenewOk = await sRenew.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
  assert.equal(rRenewOk.status, 200);
  assert.deepEqual(sRenew.lgpd(), [{ email_hmac: expectedHmac, pedido_em: NOW_ISO }]);

  // Falha dupla (Resend 500 + D1 DELETE falhando): mantém apenas o lease curto de 60 s (nunca 24 h); +30 s -> 429; +60 s -> 200.
  let doubleAttempt = 0;
  const sDouble = setup({
    d1Falha: /DELETE FROM lgpd_pedidos/,
    resendHandler: async () => {
      doubleAttempt += 1;
      if (doubleAttempt === 1) return new Response('erro', { status: 500 });
      return new Response(JSON.stringify({ id: 'em_after_lease' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const leaseIso = new Date(NOW - LGPD_COOLDOWN_MS + LGPD_LEASE_MS).toISOString();
  const doubleLogs = await capturaErros(async () => {
    const rFail = await sDouble.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    assert.equal(rFail.status, 502);
  });
  assert.ok(doubleLogs.some((l) => l === 'conta/lgpd-remocao envio falhou: HTTP 500'), doubleLogs.join('|'));
  assert.ok(doubleLogs.some((l) => l.startsWith('conta/lgpd-remocao liberação do lease falhou:')), doubleLogs.join('|'));
  assert.ok(doubleLogs.every((l) => !l.includes('leitor@exemplo.com')), doubleLogs.join('|'));
  assert.deepEqual(sDouble.lgpd(), [{ email_hmac: expectedHmac, pedido_em: leaseIso }]);

  // Em +30 s e em +59.999 s o lease curto ainda bloqueia (429) sem chamar Resend.
  sDouble.setNow(NOW + 30_000);
  assert.equal((await sDouble.run(req('/conta/lgpd-remocao', { method: 'POST', tok }))).status, 429);
  sDouble.setNow(NOW + LGPD_LEASE_MS - 1);
  assert.equal((await sDouble.run(req('/conta/lgpd-remocao', { method: 'POST', tok }))).status, 429);
  assert.equal(sDouble.resendCalls.length, 1);

  // Em exatamente +60 s (LGPD_LEASE_MS), o lease expira sozinho e o retry funciona com 200 e promove para 24 h.
  const tAfterLease = NOW + LGPD_LEASE_MS;
  sDouble.setNow(tAfterLease);
  const rAfterLease = await sDouble.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
  assert.equal(rAfterLease.status, 200);
  assert.equal(sDouble.resendCalls.length, 2);
  assert.equal(sDouble.resendCalls[1].headers['Idempotency-Key'], sDouble.resendCalls[0].headers['Idempotency-Key']);
  assert.equal(sDouble.resendCalls[1].rawBody, sDouble.resendCalls[0].rawBody);
  assert.deepEqual(sDouble.lgpd(), [{ email_hmac: expectedHmac, pedido_em: new Date(tAfterLease).toISOString() }]);
});

test('POST /conta/lgpd-remocao: falta de configuração (CONTACT_FORWARD_TO, FORGET_HMAC_KEY ou RESEND_API_KEY) responde 500 sem chamar Resend', async () => {
  const tok = await token();
  for (const opts of [
    { forwardTo: undefined },
    { forwardTo: 'nao-e-email' },
    { forgetKey: 'curta' },
    { resendKey: '' },
  ]) {
    const s = setup(opts);
    const logs = await capturaErros(async () => {
      const r = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
      assert.equal(r.status, 500);
    });
    assert.equal(s.resendCalls.length, 0);
    assert.deepEqual(s.lgpd(), []);
    assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')));
  }
});

test('falhas de D1 em /conta/perfil e /conta/lgpd-remocao nunca vazam email nos logs', async () => {
  const tok = await token();

  const sRead = setup({ d1Falha: /SELECT .* user_profiles/ });
  let logs = await capturaErros(async () => {
    assert.equal((await sRead.run(req('/conta/perfil', { method: 'GET', tok }))).status, 500);
  });
  assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')), logs.join('|'));

  const sWrite = setup({ d1Falha: /INSERT INTO user_profiles/ });
  logs = await capturaErros(async () => {
    assert.equal((await sWrite.run(req('/conta/perfil', { method: 'PUT', tok, body: JSON.stringify({ name: 'Ana' }) }))).status, 500);
  });
  assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')), logs.join('|'));

  // Falha no acquire do lease pré-envio no D1: responde 500 sem chamar o Resend e sem vazar email no log.
  const sLgpdLease = setup({ d1Falha: /WHERE lgpd_pedidos\.pedido_em <= \?/ });
  logs = await capturaErros(async () => {
    const r = await sLgpdLease.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    assert.equal(r.status, 500);
  });
  assert.equal(sLgpdLease.resendCalls.length, 0, 'não chama Resend se o acquire do lease no D1 falhou');
  assert.deepEqual(sLgpdLease.lgpd(), []);
  assert.ok(logs.some((l) => l.startsWith('conta/lgpd-remocao lease falhou:')), logs.join('|'));
  assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')), logs.join('|'));

  // Falha na promoção pós-2xx no D1: alerta já foi enviado, então loga sem PII, responde 200 e mantém o lease curto.
  const expectedHmac = await lgpdPedidoHmac('leitor@exemplo.com', FORGET_KEY);
  const expectedLeaseIso = new Date(NOW - LGPD_COOLDOWN_MS + LGPD_LEASE_MS).toISOString();
  const sLgpdPromote = setup({ d1Falha: /WHERE lgpd_pedidos\.pedido_em < excluded\.pedido_em/ });
  logs = await capturaErros(async () => {
    const r = await sLgpdPromote.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), {
      ok: true,
      mensagem: 'Pedido recebido. Você receberá a confirmação por email em até 15 dias.',
    });
  });
  assert.equal(sLgpdPromote.resendCalls.length, 1);
  assert.deepEqual(sLgpdPromote.lgpd(), [{ email_hmac: expectedHmac, pedido_em: expectedLeaseIso }]);
  assert.ok(logs.some((l) => l.startsWith('conta/lgpd-remocao trava não gravada:')), logs.join('|'));
  assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')), logs.join('|'));

  // Lease curto ainda protege contra duplicata imediata (< 60 s) mesmo se a promoção pós-2xx falhou.
  sLgpdPromote.setNow(NOW + 5_000);
  const rImmediate = await sLgpdPromote.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
  assert.equal(rImmediate.status, 429);
  assert.equal(sLgpdPromote.resendCalls.length, 1);
});

test('webhook de heating ignora eventos do remetente CONTA_FROM (conta@guifav.dev)', async () => {
  const secretRaw = Buffer.from('segredo-svix-teste-conta-32bytes!');
  const svixSecret = `whsec_${secretRaw.toString('base64')}`;
  const s = setup();
  s.env.RESEND_HEATING_WEBHOOK_SECRET = svixSecret;

  const payload = JSON.stringify({
    type: 'email.delivered',
    created_at: NOW_ISO,
    data: {
      email_id: 'em_lgpd_1',
      from: tomlVar('CONTA_FROM'),
      to: [DESTINO],
    },
  });
  const svixId = 'msg_conta_test_1';
  const svixTs = String(NOW_SEC);
  const key = await crypto.subtle.importKey('raw', secretRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${svixId}.${svixTs}.${payload}`)));
  const svixSig = `v1,${Buffer.from(sigBytes).toString('base64')}`;

  const r = await s.run(new Request('https://insights.guifav.dev/resend/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'svix-id': svixId,
      'svix-timestamp': svixTs,
      'svix-signature': svixSig,
    },
    body: payload,
  }));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'remetente_desconhecido' });
  assert.deepEqual(rows(s.db, 'engagement_events'), []);
});

test('Cenário 7 (#304): erro em resolverConta em /conta/perfil responde 500 sem gravar e sem vazar email', async () => {
  const s = setup({ d1Falha: /FROM conta_email/ });
  const tok = await token();
  const logs = await capturaErros(async () => {
    const rGet = await s.run(req('/conta/perfil', { method: 'GET', tok }));
    assert.equal(rGet.status, 500);
    const rPut = await s.run(req('/conta/perfil', {
      method: 'PUT',
      tok,
      body: JSON.stringify({ name: 'Ana', role: 'Dev', company: 'Acme', company_website: '' }),
    }));
    assert.equal(rPut.status, 500);
  });
  assert.equal(rows(s.db, 'user_profiles').length, 0);
  assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')));
});

test('Cenário 9 (#304): POST /conta/lgpd-remocao lista todos os emails da conta e traz --forget-curso antes de --forget', async () => {
  const s = setup();
  s.db.prepare('INSERT INTO conta_email (email, principal, confirmado_em) VALUES (?, ?, ?)').run(
    'adicional@exemplo.com',
    'leitor@exemplo.com',
    NOW_ISO,
  );
  // Logando pelo email adicional deve resolver para o principal, gravar trava pelo HMAC do principal e listar ambos!
  const tokAdd = await token({ email: 'adicional@exemplo.com' });
  const r = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: tokAdd }));
  assert.equal(r.status, 200);
  assert.equal(s.resendCalls.length, 1);
  const sent = s.resendCalls[0].body;
  for (const body of [String(sent.text), String(sent.html)]) {
    assert.ok(body.includes('leitor@exemplo.com'), body);
    assert.ok(body.includes('adicional@exemplo.com'), body);
    const idxCurso = body.indexOf('--forget-curso');
    const idxForget = body.indexOf('--forget --apply');
    assert.ok(idxCurso !== -1 && idxForget !== -1 && idxCurso < idxForget, body);
  }
  const expectedHmac = await lgpdPedidoHmac('leitor@exemplo.com', FORGET_KEY);
  assert.equal(s.lgpd()[0]?.email_hmac, expectedHmac);
});
