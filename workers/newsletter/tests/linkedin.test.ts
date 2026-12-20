// Testes do login com LinkedIn no Worker (issue #304, PR 1A): GET /linkedin/autorizar e POST /linkedin/entrar.
// Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle, type Deps, type Env } from '../src/index.ts';
import {
  LINKEDIN_AUTH_URL,
  LINKEDIN_CODE_MAX,
  LINKEDIN_TOKEN_URL,
} from '../src/linkedin.ts';
import { d1, capturaErros } from './d1.ts';

const NOW = Date.UTC(2026, 11, 16, 20, 30, 0);
const CLIENT_ID = '78testclientid12';
const CLIENT_SECRET = 'WPL_AP1.segredoTesteSuperSecreto123';
const SITE_ORIGIN = 'https://guifav.dev';
const VALID_STATE = 'estado_valido-1234567890ABCDEF';

const b64urlJson = (obj: unknown) => Buffer.from(JSON.stringify(obj), 'utf-8').toString('base64url');

function makeIdToken(payload: Record<string, unknown>, header: Record<string, unknown> = { alg: 'RS256', typ: 'JWT', kid: 'k1' }): string {
  return `${b64urlJson(header)}.${b64urlJson(payload)}.assinatura_falsa`;
}

function makeEnv(over: Partial<Env> = {}, rlAllow = true): Env {
  return {
    RESEND_API_KEY: 're_test',
    TURNSTILE_SECRET: 'ts_test',
    CONFIRM_SECRET: 'confirm-secret-com-32-caracteres-ou-mais-000',
    FORGET_HMAC_KEY: 'forget-hmac-key-com-32-caracteres-ou-mais-00',
    FROM: 'Guilherme Favaron | Expert Insights <insights@guifav.dev>',
    MATERIAL_FROM: 'Guilherme Favaron <insights@guifav.dev>',
    REPLY_TO: 'contact@guifav.dev',
    SEGMENT_ID: 'seg-1',
    TOPIC_ID: 'top-1',
    SITE_ORIGIN,
    BLOG_URL: `${SITE_ORIGIN}/blog`,
    WORKER_URL: 'https://insights.guifav.dev',
    TURNSTILE_HOSTNAME: 'guifav.dev',
    GA4_MEASUREMENT_ID: 'G-K7Y87QNCX8',
    RL_EMAIL: { limit: async () => ({ success: true }) },
    RL_IP: { limit: async () => ({ success: true }) },
    RL_CURSO: { limit: async () => ({ success: true }) },
    RL_CONTA: { limit: async () => ({ success: rlAllow }) },
    DB: d1(),
    LINKEDIN_CLIENT_ID: CLIENT_ID,
    LINKEDIN_CLIENT_SECRET: CLIENT_SECRET,
    ...over,
  };
}

function makeDeps(fetchFn?: Deps['fetch'], over: Partial<Deps> = {}): Deps {
  return {
    fetch: fetchFn ?? (async () => new Response('{}', { status: 500 })),
    now: () => NOW,
    waitUntil: () => {},
    ...over,
  };
}

test('GET /linkedin/autorizar: 302 com parâmetros exatos, sem nonce, e cabeçalhos no-store e no-referrer', async () => {
  const env = makeEnv();
  const req = new Request(`https://insights.guifav.dev/linkedin/autorizar?finalidade=entrar&state=${VALID_STATE}`, {
    method: 'GET',
    headers: { 'cf-connecting-ip': '203.0.113.1' },
  });
  const res = await handle(req, env, makeDeps());
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');

  const loc = new URL(res.headers.get('location') ?? '');
  assert.equal(`${loc.origin}${loc.pathname}`, LINKEDIN_AUTH_URL);
  assert.equal(loc.searchParams.get('response_type'), 'code');
  assert.equal(loc.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(loc.searchParams.get('redirect_uri'), 'https://guifav.dev/conta/linkedin/');
  assert.equal(loc.searchParams.get('state'), VALID_STATE);
  assert.equal(loc.searchParams.get('scope'), 'openid profile email');
  assert.equal(loc.searchParams.get('nonce'), null);
  assert.deepEqual([...loc.searchParams.keys()].sort(), ['client_id', 'redirect_uri', 'response_type', 'scope', 'state']);
});

test('GET /linkedin/autorizar: 400 para state ruim ou finalidade desconhecida/ausente, 503 sem segredo, 405 e 429', async () => {
  const env = makeEnv();
  const deps = makeDeps();

  for (const qs of [
    '',
    `finalidade=&state=${VALID_STATE}`,
    `finalidade=publicar&state=${VALID_STATE}`,
    `finalidade=entrar&state=curto`,
    `finalidade=entrar&state=${'a'.repeat(129)}`,
    `finalidade=entrar&state=estado.invalido.com.ponto`,
  ]) {
    const r = await handle(new Request(`https://insights.guifav.dev/linkedin/autorizar?${qs}`), env, deps);
    assert.equal(r.status, 400, `esperado 400 para ?${qs}`);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }

  for (const badEnv of [
    makeEnv({ LINKEDIN_CLIENT_ID: undefined }),
    makeEnv({ LINKEDIN_CLIENT_SECRET: '' }),
    makeEnv({ LINKEDIN_CLIENT_ID: '   ' }),
  ]) {
    const r = await handle(
      new Request(`https://insights.guifav.dev/linkedin/autorizar?finalidade=entrar&state=${VALID_STATE}`),
      badEnv,
      deps,
    );
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }

  const r405 = await handle(
    new Request(`https://insights.guifav.dev/linkedin/autorizar?finalidade=entrar&state=${VALID_STATE}`, { method: 'POST' }),
    env,
    deps,
  );
  assert.equal(r405.status, 405);
  assert.equal(r405.headers.get('allow'), 'GET');

  const r429 = await handle(
    new Request(`https://insights.guifav.dev/linkedin/autorizar?finalidade=entrar&state=${VALID_STATE}`),
    makeEnv({}, false),
    deps,
  );
  assert.equal(r429.status, 429);
});

test('POST /linkedin/entrar: envia client_id e client_secret no corpo sem Authorization e aceita email_verified boolean ou string', async () => {
  const env = makeEnv();
  for (const verifiedVal of [true, 'true'] as const) {
    const seen: Array<{ url: string; headers: Headers; body: string }> = [];
    const idToken = makeIdToken({
      iss: 'https://www.linkedin.com/oauth',
      aud: CLIENT_ID,
      sub: 'sub-linkedin-1',
      email: 'Pessoa@Exemplo.com',
      email_verified: verifiedVal,
    });
    const deps = makeDeps(async (input, init) => {
      seen.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ''),
      });
      return new Response(
        JSON.stringify({ access_token: 'aq-access-token-descartado', id_token: idToken }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const res = await handle(
      new Request('https://insights.guifav.dev/linkedin/entrar', {
        method: 'POST',
        headers: { Origin: SITE_ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'AQ-codigo-teste-123' }),
      }),
      env,
      deps,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), SITE_ORIGIN);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { ok: true, id_token: idToken });

    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, LINKEDIN_TOKEN_URL);
    assert.equal(seen[0].headers.get('authorization'), null);
    assert.equal(seen[0].headers.get('content-type'), 'application/x-www-form-urlencoded');
    const form = new URLSearchParams(seen[0].body);
    assert.equal(form.get('grant_type'), 'authorization_code');
    assert.equal(form.get('code'), 'AQ-codigo-teste-123');
    assert.equal(form.get('redirect_uri'), 'https://guifav.dev/conta/linkedin/');
    assert.equal(form.get('client_id'), CLIENT_ID);
    assert.equal(form.get('client_secret'), CLIENT_SECRET);
  }
});

test('POST /linkedin/entrar: 422 sem email, email inválido ou email_verified ausente/false/"false"; 502 com aud errado', async () => {
  const env = makeEnv();
  const cases422: Array<Record<string, unknown>> = [
    { aud: CLIENT_ID, sub: 's1', email_verified: true },
    { aud: CLIENT_ID, sub: 's1', email: 'nao-eh-email', email_verified: true },
    { aud: CLIENT_ID, sub: 's1', email: 'a@b.com' },
    { aud: CLIENT_ID, sub: 's1', email: 'a@b.com', email_verified: false },
    { aud: CLIENT_ID, sub: 's1', email: 'a@b.com', email_verified: 'false' },
    { aud: CLIENT_ID, sub: 's1', email: 'a@b.com', email_verified: 1 },
  ];

  for (const payload of cases422) {
    const idToken = makeIdToken(payload);
    const deps = makeDeps(async () =>
      new Response(JSON.stringify({ id_token: idToken }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const res = await handle(
      new Request('https://insights.guifav.dev/linkedin/entrar', {
        method: 'POST',
        headers: { Origin: SITE_ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'abc' }),
      }),
      env,
      deps,
    );
    assert.equal(res.status, 422);
    assert.deepEqual(await res.json(), { ok: false, codigo: 'email_nao_verificado' });
  }

  for (const badAud of ['outro-client-id', [CLIENT_ID], undefined]) {
    const idToken = makeIdToken({ aud: badAud, sub: 's1', email: 'a@b.com', email_verified: true });
    const deps = makeDeps(async () =>
      new Response(JSON.stringify({ id_token: idToken }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const res = await handle(
      new Request('https://insights.guifav.dev/linkedin/entrar', {
        method: 'POST',
        headers: { Origin: SITE_ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'abc' }),
      }),
      env,
      deps,
    );
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { ok: false, codigo: 'linkedin' });
  }
});

test('POST /linkedin/entrar: valida método, CORS, origem, rate limit, segredos, corpo e limites do code', async () => {
  const env = makeEnv();
  const deps = makeDeps();

  const optOk = await handle(
    new Request('https://insights.guifav.dev/linkedin/entrar', { method: 'OPTIONS', headers: { Origin: SITE_ORIGIN } }),
    env,
    deps,
  );
  assert.equal(optOk.status, 204);
  assert.equal(optOk.headers.get('access-control-allow-methods'), 'POST');
  assert.equal(optOk.headers.get('access-control-allow-headers'), 'content-type');

  const optBad = await handle(
    new Request('https://insights.guifav.dev/linkedin/entrar', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }),
    env,
    deps,
  );
  assert.equal(optBad.status, 403);

  assert.equal((await handle(new Request('https://insights.guifav.dev/linkedin/entrar', { method: 'GET' }), env, deps)).status, 405);
  assert.equal(
    (await handle(
      new Request('https://insights.guifav.dev/linkedin/entrar', { method: 'POST', headers: { Origin: 'https://evil.example' } }),
      env,
      deps,
    )).status,
    403,
  );
  assert.equal(
    (await handle(
      new Request('https://insights.guifav.dev/linkedin/entrar', { method: 'POST', headers: { Origin: SITE_ORIGIN } }),
      makeEnv({}, false),
      deps,
    )).status,
    429,
  );

  const r503 = await handle(
    new Request('https://insights.guifav.dev/linkedin/entrar', {
      method: 'POST',
      headers: { Origin: SITE_ORIGIN },
      body: JSON.stringify({ code: 'abc' }),
    }),
    makeEnv({ LINKEDIN_CLIENT_SECRET: undefined }),
    deps,
  );
  assert.equal(r503.status, 503);
  assert.deepEqual(await r503.json(), { ok: false, codigo: 'indisponivel' });

  const r413 = await handle(
    new Request('https://insights.guifav.dev/linkedin/entrar', {
      method: 'POST',
      headers: { Origin: SITE_ORIGIN },
      body: JSON.stringify({ code: 'x'.repeat(5000) }),
    }),
    env,
    deps,
  );
  assert.equal(r413.status, 413);

  for (const badBody of ['{json quebrado', '[]', '{}', '{"code":""}', '{"code":"   "}', `{"code":"${'x'.repeat(LINKEDIN_CODE_MAX + 1)}"}`, `{"code":"${' '.repeat(LINKEDIN_CODE_MAX)}a"}`, '{"code":"ab\\ncd"}']) {
    const r400 = await handle(
      new Request('https://insights.guifav.dev/linkedin/entrar', {
        method: 'POST',
        headers: { Origin: SITE_ORIGIN },
        body: badBody,
      }),
      env,
      deps,
    );
    assert.equal(r400.status, 400, `esperado 400 para ${badBody.slice(0, 40)}`);
    assert.deepEqual(await r400.json(), { ok: false, codigo: 'code_invalido' });
  }
});

test('POST /linkedin/entrar: erro ou timeout do LinkedIn responde 502 sem vazar code, segredo nem email no log ou na resposta', async () => {
  const env = makeEnv();
  const code = 'AQ_SEGREDO_CODE_UNICO_987';
  const email = 'privado-nao-vazar@exemplo.com';

  // Caso 1: LinkedIn retorna 400 ecoando code, secret e email
  let bodyTxt = '';
  const logs1 = await capturaErros(async () => {
    const res = await handle(
      new Request('https://insights.guifav.dev/linkedin/entrar', {
        method: 'POST',
        headers: { Origin: SITE_ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      }),
      env,
      makeDeps(async () =>
        new Response(
          JSON.stringify({
            error: 'invalid_grant',
            error_description: `bad code=${code} secret=${CLIENT_SECRET} email=${email}`,
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    assert.equal(res.status, 502);
    bodyTxt = await res.text();
    assert.deepEqual(JSON.parse(bodyTxt), { ok: false, codigo: 'linkedin' });
  });
  for (const sensivel of [code, CLIENT_SECRET, email]) {
    assert.equal(bodyTxt.includes(sensivel), false, `resposta vazou ${sensivel}`);
    assert.equal(logs1.join('\n').includes(sensivel), false, `log vazou ${sensivel}`);
  }
  assert.ok(logs1.some((l) => l.includes('status=400') && l.includes('codigo=linkedin')));

  // Caso 2: timeout/exceção que cita segredos na mensagem
  let bodyTxt2 = '';
  const logs2 = await capturaErros(async () => {
    const res = await handle(
      new Request('https://insights.guifav.dev/linkedin/entrar', {
        method: 'POST',
        headers: { Origin: SITE_ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      }),
      env,
      makeDeps(
        () => new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error(`boom ${code} ${CLIENT_SECRET} ${email}`)), 5);
        }),
        { linkedinTimeoutMs: 30 },
      ),
    );
    assert.equal(res.status, 502);
    bodyTxt2 = await res.text();
    assert.deepEqual(JSON.parse(bodyTxt2), { ok: false, codigo: 'linkedin' });
  });
  for (const sensivel of [code, CLIENT_SECRET, email]) {
    assert.equal(bodyTxt2.includes(sensivel), false);
    assert.equal(logs2.join('\n').includes(sensivel), false);
  }

  // Caso 3: timeout durante leitura do corpo da resposta do LinkedIn (res.json())
  const res3 = await handle(
    new Request('https://insights.guifav.dev/linkedin/entrar', {
      method: 'POST',
      headers: { Origin: SITE_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    }),
    env,
    makeDeps(
      async () => ({
        ok: true,
        status: 200,
        json: () => new Promise(() => {}),
      }) as unknown as Response,
      { linkedinTimeoutMs: 25 },
    ),
  );
  assert.equal(res3.status, 502);
  assert.deepEqual(await res3.json(), { ok: false, codigo: 'linkedin' });

  // Caso 4: upstream de fetch que nunca responde é abortado no prazo (AbortSignal) e responde 502
  let aborted = false;
  const startedAt = Date.now();
  const res4 = await handle(
    new Request('https://insights.guifav.dev/linkedin/entrar', {
      method: 'POST',
      headers: { Origin: SITE_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    }),
    env,
    makeDeps(
      (_input, init) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
        });
        return new Promise(() => {});
      },
      { linkedinTimeoutMs: 25 },
    ),
  );
  assert.equal(res4.status, 502);
  assert.deepEqual(await res4.json(), { ok: false, codigo: 'linkedin' });
  assert.equal(aborted, true, 'AbortController precisa abortar o fetch pendente ao vencer o prazo');
  assert.ok(Date.now() - startedAt < 500, 'timeout do fetch deve responder dentro do prazo curto');
});
