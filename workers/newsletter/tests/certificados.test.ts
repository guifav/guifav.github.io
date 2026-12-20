// Testes de emissão, edição, despublicação e página pública de certificados (issue #305, entrega 1):
// migração 0027, GET|POST /conta/certificados, PATCH /conta/certificados/<codigo> e GET|HEAD /certificados/<codigo>.
// Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handle, type Env } from '../src/index.ts';
import { FIREBASE_ISSUER, FIREBASE_PROJECT_ID, FIREBASE_TENANT_ID, JWKS_URL, resetJwksCache } from '../src/identidade.ts';
import { CERT_CODIGO_RE, CERT_NOME_MAX, CURSOS_CERTIFICADO, formatarDataSaoPaulo, validarNomeCertificado } from '../src/certificados.ts';
import { CURSOS_PROGRESSO, cursoEsquecidoHmac } from '../src/curso-progresso.ts';
import { d1, rows } from './d1.ts';

const NOW = Date.UTC(2026, 11, 16, 18, 0, 0);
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
const JWK = { kty: pub.kty, n: pub.n, e: pub.e, alg: 'RS256', use: 'sig', kid: 'kid-cert' };

async function token(over: Record<string, unknown> = {}): Promise<string> {
  const payload = {
    iss: FIREBASE_ISSUER,
    aud: FIREBASE_PROJECT_ID,
    sub: 'UidCertSegredo123',
    iat: NOW_SEC - 60,
    exp: NOW_SEC + 3600,
    email: 'Aluna@Exemplo.com',
    email_verified: true,
    firebase: { tenant: FIREBASE_TENANT_ID, sign_in_provider: 'google.com' },
    ...over,
  };
  const input = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: JWK.kid })}.${b64urlJson(payload)}`;
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, enc.encode(input)));
  return `${input}.${Buffer.from(sig).toString('base64url')}`;
}

function setup(opts: { rlConta?: boolean; forgetKey?: string; nowFn?: () => number; linkedin?: boolean } = {}) {
  resetJwksCache();
  const base = d1();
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
    FORGET_HMAC_KEY: 'forgetKey' in opts ? (opts.forgetKey as string) : FORGET_KEY,
    FROM: tomlVar('FROM'),
    MATERIAL_FROM: tomlVar('MATERIAL_FROM'),
    REPLY_TO: tomlVar('REPLY_TO'),
    SEGMENT_ID: 'seg-1',
    TOPIC_ID: 'topic-1',
    SITE_ORIGIN: tomlVar('SITE_ORIGIN'),
    BLOG_URL: tomlVar('BLOG_URL'),
    WORKER_URL: tomlVar('WORKER_URL'),
    TURNSTILE_HOSTNAME: tomlVar('TURNSTILE_HOSTNAME'),
    RL_EMAIL: { limit: async () => ({ success: true }) },
    RL_IP: { limit: async () => ({ success: true }) },
    RL_CURSO: { limit: async () => ({ success: true }) },
    RL_CONTA: { limit: async () => ({ success: opts.rlConta ?? true }) },
    DB: base,
    GA4_MEASUREMENT_ID: tomlVar('GA4_MEASUREMENT_ID'),
    ...(opts.linkedin ? { LINKEDIN_CLIENT_ID: 'li_client', LINKEDIN_CLIENT_SECRET: 'li_secret' } : {}),
  };
  const run = (req: Request) =>
    handle(req, env, { fetch: fetchFn as typeof fetch, now: opts.nowFn ?? (() => NOW), waitUntil: () => {} });
  return { run, db: base.raw, env, certs: () => rows(base.raw, 'certificado') };
}

function seedAulas(
  db: ReturnType<typeof setup>['db'],
  email: string,
  aulas: number[],
  ultimaIso = '2026-12-16T01:30:00.000Z',
  uid = 'UidCertSegredo123',
  curso = 'sutskever-30',
) {
  const ins = db.prepare('INSERT INTO curso_progresso (curso, email, aula, uid, assistida_em) VALUES (?, ?, ?, ?, ?)');
  for (const aula of aulas) {
    const ts = aula === Math.max(...aulas) ? ultimaIso : '2026-12-10T12:00:00.000Z';
    ins.run(curso, email, aula, uid, ts);
  }
}

function apiReq(
  path: string,
  o: { method?: string; origin?: string | null; tok?: string | null; body?: string; ct?: string | null } = {},
) {
  const headers: Record<string, string> = {};
  if (o.origin !== null) headers.origin = o.origin ?? 'https://guifav.dev';
  if (o.tok) headers.authorization = `Bearer ${o.tok}`;
  if (o.body !== undefined && o.ct !== null) headers['content-type'] = o.ct ?? 'application/json';
  return new Request(`https://insights.guifav.dev${path}`, {
    method: o.method ?? 'GET',
    headers,
    body: o.body,
  });
}

function publicReq(path: string, method = 'GET') {
  return new Request(`https://guifav.dev${path}`, { method });
}

test('migração 0027: CHECKs da tabela certificado e índice não único em (curso, email)', () => {
  const s = setup();
  const ins = s.db.prepare(
    'INSERT INTO certificado (codigo, curso, email, nome, concluido_em, emitido_em, publico) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  // Dois certificados do mesmo curso e email são aceitos (união de contas #304).
  ins.run('AbcDef1234567890AbcDe1', 'sutskever-30', 'aluna@exemplo.com', 'Maria Clara', NOW_ISO, NOW_ISO, 1);
  ins.run('AbcDef1234567890AbcDe2', 'sutskever-30', 'aluna@exemplo.com', 'Maria Clara', NOW_ISO, NOW_ISO, 0);
  assert.equal(s.certs().length, 2);

  for (const [motivo, vals] of [
    ['código curto', ['curto', 'sutskever-30', 'a@x.com', 'Maria', NOW_ISO, NOW_ISO, 1]],
    ['código com hífen', ['AbcDef1234567890AbcDe-', 'sutskever-30', 'a@x.com', 'Maria', NOW_ISO, NOW_ISO, 1]],
    ['curso inválido', ['AbcDef1234567890AbcDe3', 'Sutskever', 'a@x.com', 'Maria', NOW_ISO, NOW_ISO, 1]],
    ['email em maiúscula', ['AbcDef1234567890AbcDe4', 'sutskever-30', 'A@x.com', 'Maria', NOW_ISO, NOW_ISO, 1]],
    ['nome curto', ['AbcDef1234567890AbcDe5', 'sutskever-30', 'a@x.com', 'A', NOW_ISO, NOW_ISO, 1]],
    ['nome com espaço na ponta', ['AbcDef1234567890AbcDe6', 'sutskever-30', 'a@x.com', ' Maria ', NOW_ISO, NOW_ISO, 1]],
    ['nome > 120', ['AbcDef1234567890AbcDe7', 'sutskever-30', 'a@x.com', 'A'.repeat(121), NOW_ISO, NOW_ISO, 1]],
    ['concluido_em inválido', ['AbcDef1234567890AbcDe8', 'sutskever-30', 'a@x.com', 'Maria', '2026-12-16', NOW_ISO, 1]],
    ['publico = 2', ['AbcDef1234567890AbcDe9', 'sutskever-30', 'a@x.com', 'Maria', NOW_ISO, NOW_ISO, 2]],
  ] as const) {
    assert.throws(() => ins.run(...(vals as never[])), motivo);
  }
});

test('wrangler.toml documenta segredos do LinkedIn e rota pública guifav.dev/certificados/*', () => {
  assert.match(TOML, /^#\s+LINKEDIN_CLIENT_ID\b/m);
  assert.match(TOML, /^#\s+LINKEDIN_CLIENT_SECRET\b/m);
  assert.match(TOML, /pattern\s*=\s*"guifav\.dev\/certificados\/\*"/);
  assert.doesNotMatch(TOML, /LINKEDIN_CLIENT_SECRET\s*=/);
});

test('CORS, OPTIONS preflight com PATCH, 405, 401 e 403 nas rotas /conta/certificados*', async () => {
  const s = setup();
  const tok = await token();

  for (const path of ['/conta/certificados', '/conta/certificados/AbcDef1234567890AbcDe1']) {
    const pre = await s.run(apiReq(path, { method: 'OPTIONS' }));
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://guifav.dev');
    assert.equal(pre.headers.get('access-control-allow-methods'), 'GET, PUT, POST, PATCH, DELETE');
    assert.equal((await s.run(apiReq(path, { method: 'OPTIONS', origin: 'https://evil.example' }))).status, 403);
  }

  const m405List = await s.run(apiReq('/conta/certificados', { method: 'DELETE', tok }));
  assert.equal(m405List.status, 405);
  assert.equal(m405List.headers.get('allow'), 'GET, POST, OPTIONS');

  const m405Item = await s.run(apiReq('/conta/certificados/AbcDef1234567890AbcDe1', { method: 'GET', tok }));
  assert.equal(m405Item.status, 405);
  assert.equal(m405Item.headers.get('allow'), 'PATCH, OPTIONS');

  assert.equal((await s.run(apiReq('/conta/certificados', { method: 'GET' }))).status, 401);
  assert.equal((await s.run(apiReq('/conta/certificados', { method: 'GET', tok, origin: 'https://evil.example' }))).status, 403);
});

test('Obrigatório #1: 29 de 30 aulas não emite (409), 30 de 30 emite com data da última aula em São Paulo e apagar aula depois não cancela', async () => {
  const s = setup({ linkedin: true });
  const tok = await token();
  // Aulas 0..29 (29 aulas assistidas: falta a 30).
  seedAulas(s.db, 'aluna@exemplo.com', Array.from({ length: 30 }, (_, i) => i), '2026-12-16T01:30:00.000Z');

  const list29 = await (await s.run(apiReq('/conta/certificados', { method: 'GET', tok }))).json();
  assert.deepEqual(list29.certificados, []);
  assert.deepEqual(list29.elegiveis, []);
  assert.equal(list29.linkedin_publicacao_ativa, true);

  const res29 = await s.run(apiReq('/conta/certificados', {
    method: 'POST',
    tok,
    body: JSON.stringify({ curso: 'sutskever-30', nome: 'Maria Clara' }),
  }));
  assert.equal(res29.status, 409);
  assert.equal(s.certs().length, 0);

  // Completa a aula 30 (em 2026-12-16T02:10:00.000Z = 15/12/2026 23:10 em São Paulo).
  const ultima = '2026-12-16T02:10:00.000Z';
  s.db.prepare('INSERT INTO curso_progresso (curso, email, aula, uid, assistida_em) VALUES (?, ?, ?, ?, ?)')
    .run('sutskever-30', 'aluna@exemplo.com', 30, 'UidCertSegredo123', ultima);

  const res30 = await s.run(apiReq('/conta/certificados', {
    method: 'POST',
    tok,
    body: JSON.stringify({ curso: 'sutskever-30', nome: '  Maria Clara  ' }),
  }));
  assert.equal(res30.status, 201);
  const body30 = await res30.json();
  assert.match(body30.certificado.codigo, CERT_CODIGO_RE);
  assert.equal(body30.certificado.nome, 'Maria Clara');
  assert.equal(body30.certificado.concluido_em, ultima);
  assert.equal(body30.certificado.concluido_em_sp, '15 de dezembro de 2026');
  assert.equal(body30.certificado.concluido_ano_sp, 2026);
  assert.equal(body30.certificado.concluido_mes_sp, 12);
  assert.equal(body30.certificado.publico, true);
  assert.equal(body30.certificado.url, `https://guifav.dev/certificados/${body30.certificado.codigo}`);

  // Apagar aula de curso_progresso depois da emissão não cancela o certificado já emitido.
  s.db.prepare('DELETE FROM curso_progresso WHERE curso = ? AND email = ? AND aula = 30')
    .run('sutskever-30', 'aluna@exemplo.com');
  const pubAfter = await s.run(publicReq(`/certificados/${body30.certificado.codigo}`));
  assert.equal(pubAfter.status, 200);
});

test('Obrigatório #1 (curso_esquecido): se o curso foi removido, emissão responde 409', async () => {
  const s = setup();
  const tok = await token();
  seedAulas(s.db, 'aluna@exemplo.com', Array.from({ length: 31 }, (_, i) => i), '2026-12-15T18:00:00.000Z');
  const hmac = await cursoEsquecidoHmac('sutskever-30', 'aluna@exemplo.com', FORGET_KEY);
  s.db.prepare('INSERT INTO curso_esquecido (context, email_hmac, forgotten_at) VALUES (?, ?, ?)')
    .run('curso:sutskever-30', hmac, NOW_ISO);

  const res = await s.run(apiReq('/conta/certificados', {
    method: 'POST',
    tok,
    body: JSON.stringify({ curso: 'sutskever-30', nome: 'Maria Clara' }),
  }));
  assert.equal(res.status, 409);
  assert.equal(s.certs().length, 0);
});

test('Obrigatório #2: dois pedidos simultâneos devolvem o mesmo código e gravam apenas 1 linha', async () => {
  let now = NOW;
  const s = setup({ nowFn: () => now });
  const tok = await token();
  seedAulas(s.db, 'aluna@exemplo.com', Array.from({ length: 31 }, (_, i) => i), '2026-12-15T18:00:00.000Z');

  const [r1, r2] = await Promise.all([
    s.run(apiReq('/conta/certificados', { method: 'POST', tok, body: JSON.stringify({ curso: 'sutskever-30', nome: 'Maria Clara' }) })),
    s.run(apiReq('/conta/certificados', { method: 'POST', tok, body: JSON.stringify({ curso: 'sutskever-30', nome: 'Maria Clara' }) })),
  ]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 201]);
  const j1 = await r1.json();
  const j2 = await r2.json();
  assert.equal(j1.certificado.codigo, j2.certificado.codigo);
  assert.equal(s.certs().length, 1);

  now += 10_000;
  const r3 = await s.run(apiReq('/conta/certificados', {
    method: 'POST',
    tok,
    body: JSON.stringify({ curso: 'sutskever-30', nome: 'Outro Nome Ignorado' }),
  }));
  assert.equal(r3.status, 200);
  const j3 = await r3.json();
  assert.equal(j3.certificado.codigo, j1.certificado.codigo);
  assert.equal(j3.certificado.nome, 'Maria Clara');
});

test('Obrigatório #3: página pública sem email/uid, nome com HTML escapado, noindex, no-referrer, sem GA4/Clarity e og:image estática', async () => {
  const s = setup();
  const tok = await token();
  seedAulas(s.db, 'aluna@exemplo.com', Array.from({ length: 31 }, (_, i) => i), '2026-12-16T15:00:00.000Z');

  const nomeAdversarial = 'Maria <script>alert("xss")</script> & \'Clara\'';
  const emit = await s.run(apiReq('/conta/certificados', {
    method: 'POST',
    tok,
    body: JSON.stringify({ curso: 'sutskever-30', nome: nomeAdversarial }),
  }));
  assert.equal(emit.status, 201);
  const { certificado } = await emit.json();

  const res = await s.run(publicReq(`/certificados/${certificado.codigo}`));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const html = await res.text();
  assert.doesNotMatch(html, /aluna@exemplo\.com/i);
  assert.doesNotMatch(html, /UidCertSegredo123/);
  assert.doesNotMatch(html, /googletagmanager\.com|G-K7Y87QNCX8|clarity\.ms|zcs8f7r329/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /<meta name="robots" content="noindex, nofollow"\/>/);
  assert.match(html, /<meta name="referrer" content="no-referrer"\/>/);
  assert.match(html, /<meta property="og:image" content="https:\/\/guifav\.dev\/assets\/certificados\/sutskever-30-og\.png"\/>/);
  assert.ok(html.includes('Maria &lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;Clara&#39;'));
  assert.ok(html.includes(certificado.codigo));
  assert.ok(html.includes('16 de dezembro de 2026'));

  const headRes = await s.run(publicReq(`/certificados/${certificado.codigo}`, 'HEAD'));
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), '');
});

test('Obrigatório #4: código malformado, inexistente e despublicado têm exatamente a mesma resposta 404', async () => {
  const s = setup();
  const tok = await token();
  seedAulas(s.db, 'aluna@exemplo.com', Array.from({ length: 31 }, (_, i) => i), '2026-12-16T15:00:00.000Z');
  const { certificado } = await (
    await s.run(apiReq('/conta/certificados', {
      method: 'POST',
      tok,
      body: JSON.stringify({ curso: 'sutskever-30', nome: 'Maria Clara' }),
    }))
  ).json();

  const despub = await s.run(apiReq(`/conta/certificados/${certificado.codigo}`, {
    method: 'PATCH',
    tok,
    body: JSON.stringify({ publico: false }),
  }));
  assert.equal(despub.status, 200);

  const amostras = await Promise.all([
    s.run(publicReq('/certificados/')),
    s.run(publicReq('/certificados/curto')),
    s.run(publicReq('/certificados/com-barra/extra')),
    s.run(publicReq('/certificados/Inexistente12345678901')),
    s.run(publicReq(`/certificados/${certificado.codigo}`)),
  ]);

  const refBody = await amostras[0].text();
  const refHeaders = Object.fromEntries(amostras[0].headers.entries());
  for (const res of amostras) {
    assert.equal(res.status, 404);
    assert.deepEqual(Object.fromEntries(res.headers.entries()), refHeaders);
    if (res !== amostras[0]) {
      assert.equal(await res.text(), refBody);
    }
  }
  assert.doesNotMatch(refBody, /googletagmanager\.com|clarity\.ms/);
});

test('Obrigatório #5 (PATCH): outro usuário recebe 404; dono edita nome, despublica e republica; validação de nome', async () => {
  const s = setup();
  const tokDono = await token({ email: 'aluna@exemplo.com' });
  const tokOutro = await token({ email: 'outra@exemplo.com', sub: 'UidOutra' });
  seedAulas(s.db, 'aluna@exemplo.com', Array.from({ length: 31 }, (_, i) => i), '2026-12-16T15:00:00.000Z');

  const { certificado } = await (
    await s.run(apiReq('/conta/certificados', {
      method: 'POST',
      tok: tokDono,
      body: JSON.stringify({ curso: 'sutskever-30', nome: 'Maria Clara' }),
    }))
  ).json();

  const patchOutro = await s.run(apiReq(`/conta/certificados/${certificado.codigo}`, {
    method: 'PATCH',
    tok: tokOutro,
    body: JSON.stringify({ nome: 'Hack', publico: false }),
  }));
  assert.equal(patchOutro.status, 404);
  assert.equal(s.certs()[0].nome, 'Maria Clara');
  assert.equal(s.certs()[0].publico, 1);

  // Nomes inválidos: controle, muito curto, muito longo.
  assert.equal(validarNomeCertificado('Maria\nClara').ok, false);
  assert.equal(validarNomeCertificado('A').ok, false);
  assert.equal(validarNomeCertificado('A'.repeat(CERT_NOME_MAX + 1)).ok, false);
  const badNome = await s.run(apiReq('/conta/certificados', {
    method: 'POST',
    tok: tokDono,
    body: JSON.stringify({ curso: 'sutskever-30', nome: 'A'.repeat(CERT_NOME_MAX + 1) }),
  }));
  assert.equal(badNome.status, 400);

  const patchDono = await s.run(apiReq(`/conta/certificados/${certificado.codigo}`, {
    method: 'PATCH',
    tok: tokDono,
    body: JSON.stringify({ nome: 'Maria Clara Oliveira', publico: false }),
  }));
  assert.equal(patchDono.status, 200);
  const bodyPatch = await patchDono.json();
  assert.equal(bodyPatch.certificado.nome, 'Maria Clara Oliveira');
  assert.equal(bodyPatch.certificado.publico, false);
  assert.equal((await s.run(publicReq(`/certificados/${certificado.codigo}`))).status, 404);

  const repub = await s.run(apiReq(`/conta/certificados/${certificado.codigo}`, {
    method: 'PATCH',
    tok: tokDono,
    body: JSON.stringify({ publico: true }),
  }));
  assert.equal(repub.status, 200);
  const pubRes = await s.run(publicReq(`/certificados/${certificado.codigo}`));
  assert.equal(pubRes.status, 200);
  assert.ok((await pubRes.text()).includes('Maria Clara Oliveira'));
});

test('Obrigatório #10: unir duas contas com certificado do mesmo curso mantém ambos os endereços no ar', async () => {
  const s = setup();
  const tok = await token({ email: 'principal@exemplo.com' });
  s.db.prepare('INSERT INTO certificado (codigo, curso, email, nome, concluido_em, emitido_em, publico) VALUES (?, ?, ?, ?, ?, ?, 1)')
    .run('CertAntigo000000000001', 'sutskever-30', 'principal@exemplo.com', 'Maria A', '2026-12-01T15:00:00.000Z', '2026-12-02T10:00:00.000Z');
  s.db.prepare('INSERT INTO certificado (codigo, curso, email, nome, concluido_em, emitido_em, publico) VALUES (?, ?, ?, ?, ?, ?, 1)')
    .run('CertUnido0000000000002', 'sutskever-30', 'principal@exemplo.com', 'Maria B', '2026-12-05T15:00:00.000Z', '2026-12-06T10:00:00.000Z');

  assert.equal((await s.run(publicReq('/certificados/CertAntigo000000000001'))).status, 200);
  assert.equal((await s.run(publicReq('/certificados/CertUnido0000000000002'))).status, 200);

  const lista = await (await s.run(apiReq('/conta/certificados', { method: 'GET', tok }))).json();
  assert.deepEqual(lista.certificados.map((c: { codigo: string }) => c.codigo), [
    'CertAntigo000000000001',
    'CertUnido0000000000002',
  ]);

  seedAulas(s.db, 'principal@exemplo.com', Array.from({ length: 31 }, (_, i) => i), '2026-12-16T15:00:00.000Z');
  const rep = await s.run(apiReq('/conta/certificados', {
    method: 'POST',
    tok,
    body: JSON.stringify({ curso: 'sutskever-30', nome: 'Maria C' }),
  }));
  assert.equal(rep.status, 200);
  assert.equal((await rep.json()).certificado.codigo, 'CertAntigo000000000001');
});

test('ChatGPT no dia a dia: 30 de 31 aulas não emite; 31 de 31 emite, publica a página com a imagem do curso e não mistura com o Sutskever 30', async () => {
  const s = setup();
  const email = 'aluna@exemplo.com';
  const tok = await token({ email });
  const emitir = () => s.run(apiReq('/conta/certificados', {
    method: 'POST', tok, body: JSON.stringify({ curso: 'chatgpt-no-dia-a-dia', nome: 'Maria Clara' }),
  }));
  // O Dia 30 é a aula 31. Trinta aulas bastam para o Sutskever 30 e não para este curso.
  seedAulas(s.db, email, Array.from({ length: 31 }, (_, i) => i), '2026-12-18T15:00:00.000Z', 'UidA', 'chatgpt-no-dia-a-dia');
  assert.equal((await emitir()).status, 409);
  let lista = await (await s.run(apiReq('/conta/certificados', { tok }))).json();
  assert.deepEqual(lista.elegiveis, []);

  seedAulas(s.db, email, [31], '2026-12-19T01:00:00.000Z', 'UidA', 'chatgpt-no-dia-a-dia');
  lista = await (await s.run(apiReq('/conta/certificados', { tok }))).json();
  assert.deepEqual(lista.elegiveis.map((e: { curso: string }) => e.curso), ['chatgpt-no-dia-a-dia']);
  const res = await emitir();
  assert.equal(res.status, 201);
  const { certificado } = await res.json();
  assert.equal(certificado.curso_titulo, 'ChatGPT no dia a dia');
  assert.equal(certificado.total_aulas, 31);
  assert.equal(certificado.concluido_em_sp, '18 de dezembro de 2026');
  assert.equal(certificado.curso_url, 'https://guifav.dev/cursos/chatgpt-no-dia-a-dia/');

  const html = await (await s.run(publicReq(`/certificados/${certificado.codigo}`))).text();
  assert.match(html, /concluiu o curso <strong>ChatGPT no dia a dia<\/strong> com 100% das 31 aulas/);
  assert.match(html, /https:\/\/guifav\.dev\/assets\/certificados\/chatgpt-no-dia-a-dia-og\.png/);
  assert.doesNotMatch(html, /Sutskever|aluna@exemplo/);
});

test('todo curso do catálogo tem o total de aulas do progresso e a imagem de prévia 1200x630 no repositório', () => {
  for (const meta of Object.values(CURSOS_CERTIFICADO)) {
    assert.equal(meta.aulas, CURSOS_PROGRESSO[meta.slug]);
    const png = readFileSync(new URL(`../../..${meta.ogImage}`, import.meta.url));
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630], meta.ogImage);
  }
});

test('formatarDataSaoPaulo respeita o fuso America/Sao_Paulo na virada de dia UTC', () => {
  const sp = formatarDataSaoPaulo('2026-12-16T01:00:00.000Z');
  assert.deepEqual(sp, { texto: '15 de dezembro de 2026', ano: 2026, mes: 12, dia: 15 });
});
