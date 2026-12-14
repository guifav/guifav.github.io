// Testes da área logada /conta/ (issue #284, corte 1): migração 0023, GET|PUT /conta/perfil e POST /conta/lgpd-remocao.
// Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handle, type Env } from '../src/index.ts';
import { FIREBASE_ISSUER, FIREBASE_PROJECT_ID, FIREBASE_TENANT_ID, JWKS_URL, resetJwksCache } from '../src/identidade.ts';
import { CONTA_BODY_MAX, LGPD_COOLDOWN_MS, LGPD_LEASE_MS, PROFILE_TEXT_MAX, normalizeCompanyWebsite } from '../src/conta.ts';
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
  now?: () => number;
} = {}) {
  resetJwksCache();
  const base = d1(opts.d1Falha, 'D1_ERROR: falha para leitor@exemplo.com');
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
      const call: ResendCall = { url, headers, rawBody, body: parsed };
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
    DB: base,
    GA4_MEASUREMENT_ID: tomlVar('GA4_MEASUREMENT_ID'),
  };

  const run = (req: Request) => handle(req, env, { fetch: fetchFn as typeof fetch, now: nowFn, waitUntil: () => {} });
  return {
    run,
    env,
    db: base.raw,
    rl,
    resendCalls,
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
    assert.equal(pre.headers.get('access-control-allow-methods'), 'GET, PUT, POST, DELETE');
    assert.equal(pre.headers.get('access-control-allow-headers'), 'authorization, content-type');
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

test('POST /conta/lgpd-remocao: envia alerta via Resend, grava trava 24 h sem email em claro, bloqueia repetição < 24 h e libera >= 24 h', async () => {
  const s = setup();
  const tok = await token();

  // Pré-popula perfil para provar que o Worker NÃO apaga dados.
  await s.run(req('/conta/perfil', { method: 'PUT', tok, body: JSON.stringify({ name: 'Ana Mendes' }) }));

  const r1 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('cache-control'), 'no-store');
  const j1 = (await r1.json()) as { ok: boolean; mensagem: string };
  assert.equal(j1.ok, true);
  assert.match(j1.mensagem, /15 dias/);

  // Resend recebeu o alerta com remetente próprio, Idempotency-Key por dia UTC, destino CONTACT_FORWARD_TO e instruções operacionais.
  assert.equal(s.resendCalls.length, 1);
  const expectedHmac = await lgpdPedidoHmac('leitor@exemplo.com', FORGET_KEY);
  assert.equal(s.resendCalls[0].headers['Idempotency-Key'], `lgpd-${expectedHmac.slice(0, 32)}-${NOW_ISO.slice(0, 10)}`);
  const sent = s.resendCalls[0].body;
  assert.equal(sent.from, tomlVar('CONTA_FROM'));
  assert.deepEqual(sent.to, [DESTINO]);
  assert.match(String(sent.text), /leitor@exemplo\.com/);
  assert.match(String(sent.text), /--forget --apply/);
  assert.match(String(sent.text), /--forget-curso/);
  assert.match(String(sent.text), new RegExp(`Data do pedido \\(UTC\\): ${NOW_ISO.slice(0, 10)}`));
  assert.match(String(sent.html), /leitor@exemplo\.com/);

  // Perfil continua intacto (exclusão é só pelo --forget).
  assert.equal(s.profiles().length, 1);

  // lgpd_pedidos guarda apenas HMAC + data, nunca email em claro.
  assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: NOW_ISO }]);
  assert.ok(!JSON.stringify(s.lgpd()).includes('@'));

  // Fronteira exata de 24 h: 1 ms antes (LGPD_COOLDOWN_MS - 1) -> 429 sem chamar Resend.
  const tMinus1 = NOW + LGPD_COOLDOWN_MS - 1;
  s.setNow(tMinus1);
  const tokMinus1 = await token({}, Math.floor(tMinus1 / 1000));
  const r2 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: tokMinus1 }));
  assert.equal(r2.status, 429);
  const j2 = (await r2.json()) as { ok: boolean; erro: string };
  assert.equal(j2.ok, false);
  assert.match(j2.erro, /24 horas/);
  assert.equal(s.resendCalls.length, 1, 'não pode chamar Resend sob trava de 24 h');

  // Exatamente 24 h depois (LGPD_COOLDOWN_MS) -> permite novo pedido, atualiza pedido_em e usa nova Idempotency-Key.
  const t24 = NOW + LGPD_COOLDOWN_MS;
  s.setNow(t24);
  const tok24h = await token({}, Math.floor(t24 / 1000));
  const r3 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: tok24h }));
  assert.equal(r3.status, 200);
  assert.equal(s.resendCalls.length, 2);
  assert.equal(s.resendCalls[1].headers['Idempotency-Key'], `lgpd-${expectedHmac.slice(0, 32)}-${new Date(t24).toISOString().slice(0, 10)}`);
  assert.notEqual(s.resendCalls[1].headers['Idempotency-Key'], s.resendCalls[0].headers['Idempotency-Key']);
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
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: NOW_ISO }]);
  }

  // 2) Virada do dia UTC (23:59:59.000Z e 00:00:01.000Z): lease de p1 (00:00:59.000Z) barra p2 no dia seguinte sem chamar Resend.
  {
    const tBeforeMidnight = Date.UTC(2026, 11, 10, 23, 59, 59);
    const tAfterMidnight = Date.UTC(2026, 11, 11, 0, 0, 1);
    const beforeIso = new Date(tBeforeMidnight).toISOString();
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
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: beforeIso }]);
  }
});

test('POST /conta/lgpd-remocao: 409 concurrent_idempotent_requests do Resend responde 429 mantendo lease curto; outros 409 liberam lease e respondem 502', async () => {
  const expectedHmac = await lgpdPedidoHmac('leitor@exemplo.com', FORGET_KEY);

  // 1) Contrato fiel do Resend: primeira chamada em voo (> 60 s), segunda após expirar lease recebe 409 concurrent_idempotent_requests -> 429.
  {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve; });
    const inFlightByIdemKey = new Map<string, string>();
    const completedByIdemKey = new Map<string, string>();

    const s = setup({
      resendHandler: async (call) => {
        const idemKey = call.headers['Idempotency-Key'];
        assert.ok(idemKey, 'Idempotency-Key obrigatória');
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
        if (completedByIdemKey.has(idemKey)) {
          if (completedByIdemKey.get(idemKey) !== call.rawBody) {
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
        inFlightByIdemKey.set(idemKey, call.rawBody);
        firstStarted();
        await firstGate;
        inFlightByIdemKey.delete(idemKey);
        completedByIdemKey.set(idemKey, call.rawBody);
        return new Response(JSON.stringify({ id: 'em_first' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const tok = await token();

    const p1 = s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    await firstStartedPromise;

    // 61 s depois (após expirar o lease de 60 s, mesmo dia UTC): p2 adquire novo lease e chama o Resend com mesma chave e payload idêntico.
    const tSecond = NOW + LGPD_LEASE_MS + 1_000;
    const leaseSecondIso = new Date(tSecond - LGPD_COOLDOWN_MS + LGPD_LEASE_MS).toISOString();
    s.setNow(tSecond);
    const logs = await capturaErros(async () => {
      const r2 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
      assert.equal(r2.status, 429, '409 concurrent_idempotent_requests deve responder 429, nunca 502');
      assert.deepEqual(await r2.json(), {
        ok: false,
        erro: 'Você já enviou um pedido de remoção nas últimas 24 horas. Aguarde antes de enviar outro.',
      });
    });
    assert.deepEqual(logs, []);
    assert.equal(s.resendCalls.length, 2);
    assert.equal(s.resendCalls[1].headers['Idempotency-Key'], s.resendCalls[0].headers['Idempotency-Key']);
    assert.equal(s.resendCalls[1].rawBody, s.resendCalls[0].rawBody);
    // Não promoveu para 24 h: mantém apenas o lease curto de 60 s enquanto p1 está em andamento.
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: leaseSecondIso }]);

    // Enquanto p2 mantém o lease curto, um terceiro pedido (+30 s) é barrado no D1 sem martelar o Resend.
    s.setNow(tSecond + 30_000);
    const r3 = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    assert.equal(r3.status, 429);
    assert.equal(s.resendCalls.length, 2);

    // Quando p1 conclui com 200, promove monotonicamente lgpd_pedidos para a trava real de 24 h (NOW_ISO).
    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.status, 200);
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: NOW_ISO }]);
  }

  // 2) Outros 409 do Resend (invalid_idempotent_request, texto não JSON ou corpo acima do limite) liberam o lease e respondem 502.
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

test('POST /conta/lgpd-remocao: falha do Resend (500 ou erro de rede) libera lease, retry imediato funciona com mesma Idempotency-Key e falha dupla no DELETE expira em 60 s (nunca 24 h)', async () => {
  const tok = await token();
  const expectedHmac = await lgpdPedidoHmac('leitor@exemplo.com', FORGET_KEY);

  for (const mode of ['http500', 'network'] as const) {
    let attempt = 0;
    // Mock fiel da idempotência do Resend: controla em voo e concluídos; replay com payload byte a byte idêntico devolve 200.
    const inFlightByIdemKey = new Map<string, string>();
    const completedByIdemKey = new Map<string, string>();
    const s = setup({
      resendHandler: async (call) => {
        attempt += 1;
        const idemKey = call.headers['Idempotency-Key'];
        assert.ok(idemKey, 'Idempotency-Key obrigatória');
        if (inFlightByIdemKey.has(idemKey)) {
          return new Response(
            JSON.stringify({ statusCode: 409, name: 'concurrent_idempotent_requests' }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          );
        }
        if (completedByIdemKey.has(idemKey)) {
          if (completedByIdemKey.get(idemKey) !== call.rawBody) {
            return new Response(JSON.stringify({ statusCode: 409, name: 'invalid_idempotent_request' }), {
              status: 409,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ id: 'em_replayed' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (attempt === 1) {
          if (mode === 'network') {
            // Simula envio aceito no servidor do Resend seguido de queda da resposta antes de chegar ao Worker.
            completedByIdemKey.set(idemKey, call.rawBody);
            throw new Error('falha de rede ao enviar para leitor@exemplo.com');
          }
          return new Response('erro', { status: 500 });
        }
        completedByIdemKey.set(idemKey, call.rawBody);
        return new Response(JSON.stringify({ id: `em_retry_${attempt}` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const logs = await capturaErros(async () => {
      const rFail = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
      assert.equal(rFail.status, 502);
    });
    assert.deepEqual(s.lgpd(), [], 'falha no Resend deve liberar o lease em lgpd_pedidos');
    assert.ok(logs.some((l) => l.startsWith('conta/lgpd-remocao envio falhou:')), logs.join('|'));
    assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')), logs.join('|'));

    // Retentativa imediata (+5 s no mesmo dia UTC): funciona, reutiliza a MESMA Idempotency-Key e o MESMO corpo JSON byte a byte.
    const tRetry = NOW + 5_000;
    s.setNow(tRetry);
    const rOk = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok }));
    assert.equal(rOk.status, 200, `retry após ${mode} não pode receber 409 do Resend`);
    assert.equal(s.resendCalls.length, 2);
    assert.equal(
      s.resendCalls[1].headers['Idempotency-Key'],
      s.resendCalls[0].headers['Idempotency-Key'],
      'retry após erro de rede/500 no mesmo dia UTC deve reutilizar a mesma Idempotency-Key',
    );
    assert.equal(
      s.resendCalls[1].rawBody,
      s.resendCalls[0].rawBody,
      'payload JSON do retry deve ser idêntico byte a byte para o Resend aceitar a mesma Idempotency-Key',
    );
    assert.deepEqual(s.lgpd(), [{ email_hmac: expectedHmac, pedido_em: new Date(tRetry).toISOString() }]);

    // Nova tentativa após LGPD_COOLDOWN_MS (24 h depois): dia UTC avança, envia Idempotency-Key diferente e atualiza pedido_em.
    const tNextDay = tRetry + LGPD_COOLDOWN_MS;
    s.setNow(tNextDay);
    const tokNextDay = await token({}, Math.floor(tNextDay / 1000));
    const rNext = await s.run(req('/conta/lgpd-remocao', { method: 'POST', tok: tokNextDay }));
    assert.equal(rNext.status, 200);
    assert.equal(s.resendCalls.length, 3);
    assert.notEqual(
      s.resendCalls[2].headers['Idempotency-Key'],
      s.resendCalls[1].headers['Idempotency-Key'],
      'após 24 h a Idempotency-Key deve mudar',
    );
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
