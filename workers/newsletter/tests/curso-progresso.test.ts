// Testes da inscrição e das aulas assistidas dos cursos do site (issue #221, parte 2): migração 0018 e /curso/progresso.
// Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import worker, { handle, type Env } from '../src/index.ts';
import { rodadaCurso } from '../src/curso-envio.ts';
import { entradaCurso } from '../src/curso-links.ts';
import { parseOrigem } from '../src/origem.ts';
import { FIREBASE_ISSUER, FIREBASE_PROJECT_ID, FIREBASE_TENANT_ID, JWKS_URL, resetJwksCache } from '../src/identidade.ts';
import { CURSOS_PROGRESSO, CURSO_BODY_MAX, cursoEsquecidoHmac } from '../src/curso-progresso.ts';
import { contaId } from '../src/conta-esperada.ts';
import { heatingOptoutHmac } from '../src/forget.ts';
import { d1, rows, capturaErros } from './d1.ts';

const NOW = Date.UTC(2026, 10, 29, 18, 0, 0);
const NOW_SEC = Math.floor(NOW / 1000);
const NOW_ISO = new Date(NOW).toISOString();
const FORGET_KEY = 'chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789';
const TOML = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf-8');
const tomlVar = (k: string) => TOML.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, 'm'))![1];
const enc = new TextEncoder();
const b64urlJson = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf-8').toString('base64url');

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify']);
const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
const JWK = { kty: pub.kty, n: pub.n, e: pub.e, alg: 'RS256', use: 'sig', kid: 'kid-curso' };

async function token(over: Record<string, unknown> = {}): Promise<string> {
  const payload = {
    iss: FIREBASE_ISSUER, aud: FIREBASE_PROJECT_ID, sub: 'UidCurso123', iat: NOW_SEC - 60, exp: NOW_SEC + 3600,
    email: 'Leitor@Exemplo.com', email_verified: true, firebase: { tenant: FIREBASE_TENANT_ID, sign_in_provider: 'google.com' },
    ...over,
  };
  const input = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: JWK.kid })}.${b64urlJson(payload)}`;
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, enc.encode(input)));
  return `${input}.${Buffer.from(sig).toString('base64url')}`;
}

function setup(opts: { rlIp?: boolean; forgetKey?: string; d1Falha?: RegExp; antesDoLote?: (raw: any) => void } = {}) {
  resetJwksCache();
  const base = d1(opts.d1Falha, 'D1_ERROR: falha para leitor@exemplo.com');
  // `antesDoLote`: roda depois das leituras e imediatamente antes do lote que grava.
  const db = !opts.antesDoLote ? base : { ...base, batch: async (stmts: Parameters<NonNullable<typeof base.batch>>[0]) => {
    opts.antesDoLote!(base.raw);
    return base.batch!(stmts);
  } };
  const rl: string[] = [];
  const emails: unknown[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === 'https://api.resend.com/emails') {
      emails.push(JSON.parse(String(init?.body)));
      return new Response('{}');
    }
    const url = String(input instanceof Request ? input.url : input);
    if (url === JWKS_URL) {
      return new Response(JSON.stringify({ keys: [JWK] }), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'max-age=3600' } });
    }
    return new Response('inesperado', { status: 500 });
  };
  const env: Env = {
    RESEND_API_KEY: 're_teste', TURNSTILE_SECRET: 'ts_teste', CONFIRM_SECRET: FORGET_KEY,
    FORGET_HMAC_KEY: 'forgetKey' in opts ? (opts.forgetKey as string) : FORGET_KEY,
    FROM: tomlVar('FROM'), MATERIAL_FROM: tomlVar('MATERIAL_FROM'), REPLY_TO: tomlVar('REPLY_TO'),
    SEGMENT_ID: 'seg-1', TOPIC_ID: 'topic-1', SITE_ORIGIN: tomlVar('SITE_ORIGIN'), BLOG_URL: tomlVar('BLOG_URL'),
    WORKER_URL: tomlVar('WORKER_URL'), TURNSTILE_HOSTNAME: tomlVar('TURNSTILE_HOSTNAME'),
    RL_EMAIL: { limit: async () => ({ success: true }) },
    RL_IP: { limit: async ({ key }) => (rl.push('ip:' + key), { success: true }) },
    RL_CURSO: { limit: async ({ key }) => (rl.push(key), { success: opts.rlIp ?? true }) },
    RL_CONTA: { limit: async () => ({ success: true }) },
    DB: db, GA4_MEASUREMENT_ID: tomlVar('GA4_MEASUREMENT_ID'),
  };
  const run = async (req: Request) => {
    const pendentes: Promise<unknown>[] = [];
    const r = await handle(req, env, { fetch: fetchFn as typeof fetch, now: () => NOW, waitUntil: p => pendentes.push(p) });
    await Promise.all(pendentes);
    return r;
  };
  return { run, env, emails, fetchFn, db: base.raw, rl, prog: () => rows(base.raw, 'curso_progresso') };
}

function req(o: { method?: string; origin?: string | null; tok?: string | null; body?: string | Uint8Array; query?: string; ip?: string } = {}) {
  const headers: Record<string, string> = {};
  if (o.origin !== null) headers.origin = o.origin ?? 'https://guifav.dev';
  if (o.tok) headers.authorization = `Bearer ${o.tok}`;
  if (o.ip) headers['cf-connecting-ip'] = o.ip;
  const method = o.method ?? 'POST';
  if (method === 'POST' && typeof o.body === 'string') headers['content-type'] = 'application/x-www-form-urlencoded';
  return new Request(`https://insights.guifav.dev/curso/progresso${o.query ?? ''}`, { method, headers, body: o.body });
}
const post = async (s: ReturnType<typeof setup>, body: string, tok?: string | null) =>
  s.run(req({ body, tok: tok === undefined ? await token() : tok }));
const get = async (s: ReturnType<typeof setup>, query = '?curso=sutskever-30', tok?: string | null) =>
  s.run(req({ method: 'GET', query, tok: tok === undefined ? await token() : tok }));

test('migração 0018: curso_progresso aceita só curso, aula, email, uid e data nos formatos do contrato', () => {
  const s = setup();
  const ins = (v: unknown[]) => s.db.prepare('INSERT INTO curso_progresso (curso, email, aula, uid, assistida_em) VALUES (?, ?, ?, ?, ?)').run(...(v as never[]));
  ins(['sutskever-30', 'a@x.com', 0, 'Uid1', NOW_ISO]);
  ins(['sutskever-30', 'a@x.com', 30, 'Uid1', NOW_ISO]);
  for (const [motivo, v] of [
    ['curso com maiúscula', ['Sutskever-30', 'a@x.com', 1, 'Uid1', NOW_ISO]],
    ['curso começando por hífen', ['-sutskever', 'a@x.com', 1, 'Uid1', NOW_ISO]],
    ['email com maiúscula', ['sutskever-30', 'A@x.com', 1, 'Uid1', NOW_ISO]],
    ['aula negativa', ['sutskever-30', 'a@x.com', -1, 'Uid1', NOW_ISO]],
    ['aula acima de 999', ['sutskever-30', 'a@x.com', 1000, 'Uid1', NOW_ISO]],
    // Texto numérico ('2') vira inteiro pela afinidade da coluna; o que não for inteiro é recusado.
    ['aula fracionária', ['sutskever-30', 'a@x.com', 2.5, 'Uid1', NOW_ISO]],
    ['aula em texto não numérico', ['sutskever-30', 'a@x.com', 'dois', 'Uid1', NOW_ISO]],
    ['uid com símbolo', ['sutskever-30', 'a@x.com', 3, 'Uid-1', NOW_ISO]],
    ['data sem milissegundos', ['sutskever-30', 'a@x.com', 4, 'Uid1', '2026-11-29T18:00:00Z']],
    ['data com fuso', ['sutskever-30', 'a@x.com', 5, 'Uid1', '2026-11-29T18:00:00.000+03']],
  ] as const) {
    assert.throws(() => ins([...v]), /CHECK constraint failed/, motivo);
  }
  assert.throws(() => ins(['sutskever-30', 'a@x.com', 0, 'Uid2', NOW_ISO]), /UNIQUE|PRIMARY KEY/);
});

test('catálogo: sutskever-30 com 30 aulas e o HMAC de curso_esquecido igual ao do heating_sync.py', async () => {
  assert.deepEqual({ ...CURSOS_PROGRESSO }, { 'sutskever-30': 30, 'chatgpt-no-dia-a-dia': 31 });
  // Vetor calculado com heating_sync.curso_esquecido_hmac('curso:sutskever-30', 'leitor@exemplo.com', FORGET_KEY).
  assert.equal(await cursoEsquecidoHmac('sutskever-30', 'Leitor@Exemplo.com', FORGET_KEY),
    '902d608e5366e650f1bfab4b11bb9341419350e8ffe02d4cb931cc698d48a0c8');
});

test('POST aula=0 grava a inscrição do email do token (normalizado), com o uid e a hora; responde 204 com CORS', async () => {
  const s = setup();
  const r = await post(s, 'curso=sutskever-30&aula=0');
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://guifav.dev');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual(s.prog(), [{ curso: 'sutskever-30', email: 'leitor@exemplo.com', aula: 0, uid: 'UidCurso123', assistida_em: NOW_ISO }]);
});

test('POST de uma aula grava também a inscrição; a repetição não duplica nem muda a data', async () => {
  const s = setup();
  assert.equal((await post(s, 'curso=sutskever-30&aula=14')).status, 204);
  assert.deepEqual(s.prog().map((r) => r.aula), [0, 14]);
  s.db.prepare("UPDATE curso_progresso SET assistida_em = '2026-11-01T00:00:00.000Z'").run();
  assert.equal((await post(s, 'curso=sutskever-30&aula=14')).status, 204);
  assert.equal((await post(s, 'curso=sutskever-30&aula=0')).status, 204);
  assert.deepEqual(s.prog().map((r) => [r.aula, r.assistida_em]), [[0, '2026-11-01T00:00:00.000Z'], [14, '2026-11-01T00:00:00.000Z']]);
  assert.equal((await post(s, 'curso=sutskever-30&aula=30')).status, 204);
  assert.deepEqual(s.prog().map((r) => r.aula), [0, 14, 30]);
});

test('GET devolve só o progresso do email do token, em ordem numérica', async () => {
  const s = setup();
  for (const a of [14, 3, 10]) await post(s, `curso=sutskever-30&aula=${a}`);
  await post(s, 'curso=sutskever-30&aula=7', await token({ sub: 'OutroUid', email: 'outra@exemplo.com' }));
  const r = await get(s);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://guifav.dev');
  assert.deepEqual(await r.json(), { inscrito: true, aulas: [3, 10, 14], conta: await contaId('leitor@exemplo.com', FORGET_KEY) });
  assert.deepEqual(await (await get(s, '?curso=sutskever-30', await token({ sub: 'OutroUid', email: 'outra@exemplo.com' }))).json(), { inscrito: true, aulas: [7], conta: await contaId('outra@exemplo.com', FORGET_KEY) });
  assert.deepEqual(await (await get(s, '?curso=sutskever-30', await token({ sub: 'Novo', email: 'nova@exemplo.com' }))).json(), { inscrito: false, aulas: [], conta: await contaId('nova@exemplo.com', FORGET_KEY) });
});

test('curso fora do catálogo ou aula fora de 0..30 responde 400 sem gravar', async () => {
  const s = setup();
  for (const body of ['curso=inexistente&aula=0', 'curso=Sutskever-30&aula=0', 'curso=&aula=0', 'aula=0',
    'curso=sutskever-30%20&aula=0', 'curso=constructor&aula=0', 'curso=__proto__&aula=0', 'curso=toString&aula=0']) {
    const r = await post(s, body);
    assert.equal(r.status, 400, body);
    assert.equal(await r.text(), 'curso inválido', body);
  }
  for (const aula of ['31', '-1', '01', '1.0', '+1', ' 1', '1e1', '', '1000', 'um', '0x1']) {
    const r = await post(s, `curso=sutskever-30&aula=${encodeURIComponent(aula)}`);
    assert.equal(r.status, 400, aula);
    assert.equal(await r.text(), 'aula inválida', aula);
  }
  assert.equal((await post(s, 'curso=sutskever-30')).status, 400);
  for (const q of ['', '?curso=inexistente', '?curso=SUTSKEVER-30', '?curso=hasOwnProperty']) {
    const r = await get(s, q);
    assert.equal(r.status, 400, q);
  }
  assert.deepEqual(s.prog(), []);
});

test('sem token, token inválido, de outro tenant ou sem email verificado: 401 sem gravar nem ler', async () => {
  const s = setup();
  await post(s, 'curso=sutskever-30&aula=2');
  const antes = s.prog();
  const ruins: Array<string | null> = [null, 'abc.def.ghi', await token({ firebase: { tenant: 'outro-tenant' } }),
    await token({ email_verified: false }), await token({ exp: NOW_SEC - 1 }), await token({ aud: 'outro-projeto' })];
  for (const t of ruins) {
    const logs = await capturaErros(async () => {
      assert.equal((await post(s, 'curso=sutskever-30&aula=5', t)).status, 401);
      assert.equal((await get(s, '?curso=sutskever-30', t)).status, 401);
    });
    assert.ok(logs.every((l) => l.startsWith('curso/progresso recusado: ')), logs.join('|'));
  }
  assert.deepEqual(s.prog(), antes);
});

test('oposição ao heating (gravada também pelo --forget do site) não barra o progresso: vale só para a nota (decisão A)', async () => {
  const s = setup();
  await post(s, 'curso=sutskever-30&aula=1');
  s.db.prepare('INSERT INTO heating_optout (email_hmac, opted_out_at) VALUES (?, ?)').run(await heatingOptoutHmac('leitor@exemplo.com', FORGET_KEY), NOW_ISO);
  for (const body of ['curso=sutskever-30&aula=2', 'curso=sutskever-30&aula=1', 'curso=sutskever-30&aula=0']) {
    assert.equal((await post(s, body)).status, 204, body);
  }
  assert.deepEqual(s.prog().map((r) => r.aula), [0, 1, 2]);
  assert.deepEqual(await (await get(s)).json(), { inscrito: true, aulas: [1, 2], conta: await contaId('leitor@exemplo.com', FORGET_KEY) });
});

test('remoção do curso que entra entre a leitura e a gravação: 409 sem gravar nem a linha 0 (um lote só)', async () => {
  const esq = await cursoEsquecidoHmac('sutskever-30', 'leitor@exemplo.com', FORGET_KEY);
  const s = setup({ antesDoLote: (raw) => { raw.prepare('INSERT INTO curso_esquecido (context, email_hmac, forgotten_at) VALUES (?, ?, ?)').run('curso:sutskever-30', esq, NOW_ISO); } });
  assert.equal((await post(s, 'curso=sutskever-30&aula=7')).status, 409);
  assert.deepEqual(s.prog(), []);
});

test('curso esquecido (--forget-curso): 409 sem gravar nesse curso; marca de outro curso não barra', async () => {
  const s = setup();
  const ins = (ctx: string, h: string) => s.db.prepare('INSERT INTO curso_esquecido (context, email_hmac, forgotten_at) VALUES (?, ?, ?)').run(ctx, h, NOW_ISO);
  ins('curso:chatgpt-no-dia-a-dia', await cursoEsquecidoHmac('sutskever-30', 'leitor@exemplo.com', FORGET_KEY));
  assert.equal((await post(s, 'curso=sutskever-30&aula=3')).status, 204);
  s.db.prepare('DELETE FROM curso_progresso').run();
  ins('curso:sutskever-30', await cursoEsquecidoHmac('sutskever-30', 'leitor@exemplo.com', FORGET_KEY));
  assert.equal((await post(s, 'curso=sutskever-30&aula=3')).status, 409);
  assert.equal((await post(s, 'curso=sutskever-30&aula=0')).status, 409);
  assert.deepEqual(s.prog(), []);
});

test('CORS: OPTIONS só da origem do site; outra origem ou sem origem é 403; método fora de GET/POST/DELETE é 405', async () => {
  const s = setup();
  const pre = await s.run(req({ method: 'OPTIONS' }));
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-methods'), 'GET, POST, DELETE');
  assert.equal(pre.headers.get('access-control-allow-headers'), 'authorization, content-type, x-conta-esperada');
  assert.equal((await s.run(req({ method: 'OPTIONS', origin: 'https://evil.example' }))).status, 403);
  assert.equal((await s.run(req({ body: 'curso=sutskever-30&aula=0', tok: await token(), origin: 'https://evil.example' }))).status, 403);
  assert.equal((await s.run(req({ body: 'curso=sutskever-30&aula=0', tok: await token(), origin: null }))).status, 403);
  assert.equal((await s.run(req({ method: 'GET', query: '?curso=sutskever-30', tok: await token(), origin: null }))).status, 403);
  const put = await s.run(req({ method: 'PUT', body: 'x', tok: await token() }));
  assert.equal(put.status, 405);
  assert.equal(put.headers.get('allow'), 'GET, POST, DELETE, OPTIONS');
  assert.deepEqual(s.prog(), []);
});

test('corpo acima do teto é 413, UTF-8 inválido é 400; limite por IP é 429; Worker sem chave é 500', async () => {
  const s = setup();
  const grande = 'curso=sutskever-30&aula=0&x=' + 'a'.repeat(CURSO_BODY_MAX);
  assert.equal((await post(s, grande)).status, 413);
  assert.equal((await s.run(req({ body: new Uint8Array([0x63, 0x3d, 0xff, 0xfe]), tok: await token() }))).status, 400);
  const lim = setup({ rlIp: false });
  assert.equal((await lim.run(req({ body: 'curso=sutskever-30&aula=0', tok: await token(), ip: '203.0.113.9' }))).status, 429);
  assert.deepEqual(lim.rl, ['203.0.113.9'], 'só o RL_CURSO, nunca o RL_IP dos formulários');
  // O binding existe no wrangler.toml, com namespace próprio e 60 por minuto.
  assert.match(TOML, /\[\[ratelimits\]\]\nname = "RL_CURSO"\nnamespace_id = "2103"\nsimple = \{ limit = 60, period = 60 \}/);
  assert.equal((TOML.match(/namespace_id = "2103"/g) ?? []).length, 1);
  const semChave = setup({ forgetKey: 'curta' });
  assert.equal((await post(semChave, 'curso=sutskever-30&aula=0')).status, 500);
  assert.deepEqual(s.prog(), []);
});

test('falha do D1 ao gravar ou ler: 500, com log sem o email', async () => {
  const s = setup({ d1Falha: /curso_progresso/ });
  let logs = await capturaErros(async () => assert.equal((await post(s, 'curso=sutskever-30&aula=4')).status, 500));
  assert.ok(logs.some((l) => l.startsWith('curso/progresso não gravado: ')), logs.join('|'));
  assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')));
  logs = await capturaErros(async () => assert.equal((await get(s)).status, 500));
  assert.ok(logs.some((l) => l.startsWith('curso/progresso não lido: ')), logs.join('|'));
  assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')));
});

const chat = 'chatgpt-no-dia-a-dia';
const marcar = async (s: ReturnType<typeof setup>, aula: number, extra = '', uid = 'UidCurso123') =>
  post(s, `curso=${chat}&aula=${aula}${extra}`, await token({ sub: uid }));
const desmarcar = async (s: ReturnType<typeof setup>, aula: number, curso = chat) =>
  s.run(req({ method: 'DELETE', body: `curso=${curso}&aula=${aula}`, tok: await token() }));

function comOpcao(s: ReturnType<typeof setup>, anteriores = 0) {
  s.env.CURSO_EMAILS_ATIVO = '1';
  s.db.prepare(`INSERT INTO curso_inscricao(curso,email,uid,status,emails,fonte,criada_em)
    VALUES (?,?,'UidCurso123','active',1,'site',?)`).run(chat, 'leitor@exemplo.com', NOW_ISO);
  const inserir = s.db.prepare('INSERT INTO curso_progresso SELECT curso,email,?,uid,criada_em FROM curso_inscricao');
  for (let n = 1; n <= anteriores; n++) inserir.run(n);
}

test('POST do Worker responde com aula e reserva duráveis enquanto o Resend aguarda, sem duplicar POST ou rodada', async t => {
  let now = NOW;
  t.mock.method(Date, 'now', () => now);
  const tok = await token();
  for (const aula of [2, 31]) {
    const s = setup();
    comOpcao(s, aula - 1);
    const inicio = Promise.withResolvers<void>();
    const liberar = Promise.withResolvers<Response>();
    const ids: string[] = [];
    const pendentes: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pendentes.push(p) };
    const fetchMock = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === JWKS_URL) return s.fetchFn(input, init);
      assert.equal(String(input), 'https://api.resend.com/emails');
      ids.push(new Headers(init?.headers).get('Idempotency-Key')!);
      inicio.resolve();
      return ids.length === 1 ? liberar.promise : new Response('{}');
    });
    const enviar = () => worker.fetch(req({ tok, body: `curso=${chat}&aula=${aula}` }), s.env, ctx);
    const rodada = async () => {
      const cron: Promise<unknown>[] = [];
      worker.scheduled({ scheduledTime: now }, s.env, { waitUntil: p => cron.push(p) });
      await Promise.all(cron);
    };
    const estado = () => rows(s.db, 'curso_email_envio').map(e => [e.chave, e.estado, e.tentativas]);
    const chave = aula === 31 ? 'conclusao' : 'aula:2';
    const primeira = enviar();
    try {
      // Um turno do event loop depois de entrar no fetch, ainda sem resposta do provedor.
      const r = await Promise.race([primeira, inicio.promise.then(() => new Promise<null>(resolve => setImmediate(resolve, null)))]);
      assert.equal(r?.status, 200, 'POST ficou à espera do Resend');
      assert.deepEqual(await r!.json(), { created: false });
      assert.equal(s.prog().filter(p => p.aula === aula).length, 1);
      assert.deepEqual(estado(), [[chave, 'reservado', 1]]);
      await inicio.promise;
      assert.equal((await enviar()).status, 200);
      assert.equal(pendentes.length, 1);
      await rodada();
      assert.equal(ids.length, 1);
      assert.deepEqual(estado(), [[chave, 'reservado', 1]]);
      const logs = await capturaErros(async () => {
        liberar.resolve(new Response(null, { status: 503 }));
        await Promise.all(pendentes);
      });
      assert.deepEqual(logs, ['curso: envio falhou']);
      assert.deepEqual(estado(), [[chave, 'falhou', 1]]);
      now += 300001;
      await rodada();
      assert.deepEqual(estado(), [[chave, 'enviado', 2]]);
      assert.match(ids[0], /^[a-f0-9]{64}$/);
      assert.deepEqual(ids, [ids[0], ids[0]]);
      if (aula === 31) {
        const [i] = rows(s.db, 'curso_inscricao');
        assert.deepEqual([i.status, i.emails], ['completed', 0]);
        await rodada();
        assert.equal(ids.length, 2);
      }
    } finally {
      liberar.resolve(new Response('{}'));
      await primeira;
      await Promise.all(pendentes);
      fetchMock.mock.restore();
    }
  }
});

function consultaIndisponivel(s: ReturnType<typeof setup>) {
  const prepare = s.env.DB.prepare.bind(s.env.DB);
  s.env.DB.prepare = sql => {
    if (sql.includes('FROM email_bloqueado')) throw new Error('consulta indisponível');
    return prepare(sql);
  };
  return () => { s.env.DB.prepare = prepare; };
}

test('POST preserva aula e conclusão até o cron recuperar a consulta de bloqueio', async () => {
  for (const aula of [2, 31]) {
    const s = setup();
    comOpcao(s, aula - 1);
    const recuperar = consultaIndisponivel(s);
    const rodada = (n: number) => rodadaCurso(s.env, { fetch: s.fetchFn, now: () => NOW + n * 600000 });
    await capturaErros(async () => {
      assert.equal((await marcar(s, aula)).status, 200);
      assert.equal((await marcar(s, aula)).status, 200);
      for (let n = 1; n < 4; n++) await rodada(n);
    });
    assert.equal(s.emails.length, 0);
    assert.equal(s.prog().filter(p => p.aula === aula).length, 1);
    const [i] = rows(s.db, 'curso_inscricao');
    assert.deepEqual([i.status, i.emails, i.opcao_versao], ['active', 1, 0]);
    const [pendente] = rows(s.db, 'curso_email_envio');
    assert.deepEqual([pendente.iniciado_em, pendente.aula, pendente.tentativas], [NOW_ISO, aula, 1]);
    recuperar();
    await Promise.all([rodada(4), rodada(4)]);
    assert.equal(s.emails.length, 1);
    assert.deepEqual(rows(s.db, 'curso_email_envio').map(e => [e.chave, e.estado, e.tentativas]),
      [[aula === 31 ? 'conclusao' : 'aula:2', 'enviado', 1]]);
  }
});

test('desmarcar e remarcar durante falha na consulta cancela a autorização pendente', async () => {
  for (const aula of [2, 31]) {
    const s = setup();
    comOpcao(s, aula - 1);
    const recuperar = consultaIndisponivel(s);
    await capturaErros(async () => assert.equal((await marcar(s, aula)).status, 200));
    recuperar();
    assert.equal((await desmarcar(s, aula)).status, 204);
    assert.equal((await marcar(s, aula)).status, 200);
    await rodadaCurso(s.env, { fetch: s.fetchFn, now: () => NOW + 600000 });
    assert.equal(s.emails.length, 0);
    assert.deepEqual(rows(s.db, 'curso_email_envio').map(e => e.iniciado_em), [null]);
  }
});

test('desmarcar uma aula cancela as mensagens da sequência, mas não o aviso único', async () => {
  const s = setup();
  comOpcao(s, 2);
  const inserir = s.db.prepare(`INSERT INTO curso_email_envio
    (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,versao_email,aulas_marcadas) VALUES (?,?,?,'falhou',1,?,?,3,2147483647)`);
  for (const chave of ['aula:2', 'aviso:2026-12']) inserir.run(chat, 'leitor@exemplo.com', chave, NOW_ISO, NOW_ISO);
  assert.equal((await desmarcar(s, 2)).status, 204);
  assert.equal((await marcar(s, 2)).status, 200);
  const inicio = Object.fromEntries(rows(s.db, 'curso_email_envio').map(e => [e.chave, e.iniciado_em]));
  assert.deepEqual(inicio, { 'aula:2': null, 'aviso:2026-12': NOW_ISO });
});

test('dois POSTs simultâneos da primeira marcação disputam uma única reserva', async () => {
  for (const aula of [2, 31]) {
    const s = setup();
    comOpcao(s, aula - 1);
    const tok = await token();
    const enviar = () => post(s, `curso=${chat}&aula=${aula}`, tok);
    const respostas = await Promise.all([enviar(), enviar()]);
    assert.deepEqual(respostas.map(r => r.status), [200, 200]);
    assert.equal(s.prog().filter(p => p.aula === aula).length, 1);
    assert.equal(s.emails.length, 1);
    assert.deepEqual(rows(s.db, 'curso_email_envio').map(e => [e.estado, e.tentativas]), [['enviado', 1]]);
  }
});

test('falha ao reservar a notificação não deixa uma aula sem intenção que o próximo POST não possa recuperar', async () => {
  const s = setup({ d1Falha: /INSERT INTO curso_email_envio/ });
  comOpcao(s);
  const logs = await capturaErros(async () => assert.equal((await marcar(s, 2)).status, 500));
  assert.ok(logs.length > 0 && logs.every(l => !l.includes('@')));
  assert.equal(s.prog().length, 0);
  assert.equal(rows(s.db, 'curso_inscricao')[0].aulas_locais, 0);
  assert.equal(s.emails.length, 0);
});

test('desmarcar e remarcar a última aula sincronizada não cria notificação nem reativa a opção', async () => {
  const s = setup();
  comOpcao(s, 30);
  await marcar(s, 31, '&sincronizar=1');
  await desmarcar(s, 31);
  const batch = s.env.DB.batch!.bind(s.env.DB);
  s.env.DB.batch = async stmts => {
    const result = await batch(stmts);
    s.env.DB.batch = batch;
    // O cron vê a transação assim que ela termina, antes de o POST continuar.
    await rodadaCurso(s.env, { fetch: s.fetchFn, now: () => NOW });
    return result;
  };
  await marcar(s, 31);
  assert.equal(s.emails.length, 0);
  const [i] = rows(s.db, 'curso_inscricao');
  assert.deepEqual([i.status, i.emails], ['completed', 0]);
});

test('interrupção após o POST deixa reserva recuperável e desmarcar não reabre uma notificação antiga', async () => {
  for (const aula of [2, 31]) {
    for (const remarcou of [false, true]) {
      const s = setup();
      comOpcao(s, aula - 1);
      const prepare = s.env.DB.prepare.bind(s.env.DB);
      s.env.DB.prepare = sql => {
        if (sql.includes('FROM curso_inscricao i')) {
          s.env.DB.prepare = prepare;
          throw new Error('interrupção simulada');
        }
        return prepare(sql);
      };
      const logs = await capturaErros(async () => assert.equal((await marcar(s, aula)).status, 200));
      assert.deepEqual(logs, ['curso: falha na notificação da aula']);
      const entrega = () => rows(s.db, 'curso_email_envio').map(e => [e.estado, e.tentativas]);
      assert.deepEqual(entrega(), [['reservado', 1]]);
      if (remarcou) {
        await desmarcar(s, aula);
        await marcar(s, aula);
      }
      const rodada = (delta: number) => rodadaCurso(s.env, { fetch: s.fetchFn, now: () => NOW + delta });
      await rodada(300000);
      assert.equal(s.emails.length, 0);
      await rodada(300001);
      assert.equal(s.emails.length, remarcou ? 0 : 1);
      if (!remarcou) assert.deepEqual(entrega(), [['enviado', 2]]);
      if (aula === 31) assert.equal(rows(s.db, 'curso_inscricao')[0].status, 'completed');
    }
  }
});

test('curso de texto: ler e entrar não inscrevem, primeira aula informa criação uma vez e valida a origem', async () => {
  const s = setup();
  const ler = async () => (await get(s, '?curso=' + chat)).json();
  assert.deepEqual(await ler(), { inscrito: false, aulas: [], emails: false, conta: await contaId('leitor@exemplo.com', FORGET_KEY) });
  assert.equal((await marcar(s, 0)).status, 400);
  assert.equal((await marcar(s, 32)).status, 400);
  assert.equal((await marcar(s, 2, '&sincronizar=0')).status, 400);
  assert.equal(rows(s.db, 'curso_inscricao').length, 0);
  const first = await marcar(s, 1, '&origem_canal=busca&origem_fonte=google&utm_source=ok&utm_medium=inv%40lido');
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { created: true });
  assert.deepEqual(await (await marcar(s, 1)).json(), { created: false });
  assert.deepEqual(await (await marcar(s, 31, '&sincronizar=1')).json(), { created: false });
  assert.deepEqual(await ler(), { inscrito: true, aulas: [1, 31], emails: false, conta: await contaId('leitor@exemplo.com', FORGET_KEY) });
  assert.deepEqual(rows(s.db, 'curso_inscricao'), [{
    curso: chat, email: 'leitor@exemplo.com', status: 'active', emails: 0, fonte: 'site', nome: null,
    uid: 'UidCurso123', uid_importado: 0, criada_em: NOW_ISO, aulas_locais: 1073741825, sem_praticar: 0, proxima_aula: null, ultimo_email_em: null, opcao_em: null, opcao_versao: 0,
    origin_channel: 'busca', origin_source: 'google', utm_source: 'ok', utm_medium: null, utm_campaign: null, landing_path: null,
  }]);
  assert.deepEqual(rows(s.db, 'curso_email_envio'), []);
});

test('#321 inscrição do LinkedIn em conta vinculada preserva campanha e progresso na troca de provedor', async () => {
  for (const primeira of ['aula', 'emails']) {
    const s = setup();
    s.env.CURSO_EMAILS_ATIVO = '1';
    s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run('outro@exemplo.com', 'leitor@exemplo.com', NOW_ISO);
    const linkedin = await token({ sub: 'UidVinculado', email: 'outro@exemplo.com',
      firebase: { tenant: FIREBASE_TENANT_ID, sign_in_provider: 'oidc.linkedin' } });
    const campanha = '&origem_canal=busca&origem_fonte=google&utm_campaign=curso';
    const aula = (tok: string, extra: string) => post(s, `curso=${chat}&aula=2${extra}`, tok);
    const emails = (tok: string, extra: string) => s.run(new Request(s.env.WORKER_URL + '/curso/emails', {
      method: 'PUT', headers: { origin: s.env.SITE_ORIGIN, authorization: 'Bearer ' + tok }, body: 'emails=1' + extra,
    }));
    const [criar, continuar] = primeira === 'aula' ? [aula, emails] : [emails, aula];
    assert.equal((await (await criar(linkedin, campanha)).json()).created, true);
    assert.equal((await (await continuar(await token(), '')).json()).created, false);
    assert.deepEqual(rows(s.db, 'curso_inscricao').map(i =>
      [i.email, i.uid, i.fonte, i.emails, i.origin_source, i.utm_campaign]),
      [['leitor@exemplo.com', 'UidVinculado', 'site', 1, 'google', 'curso']]);
    assert.deepEqual(s.prog().map(p => [p.aula, p.email, p.uid]),
      [[0, 'leitor@exemplo.com', 'UidVinculado'], [2, 'leitor@exemplo.com', 'UidVinculado']]);
  }
});

test('DELETE só no curso de texto, por email autenticado e sem apagar a inscrição', async () => {
  const s = setup();
  await marcar(s, 1);
  await marcar(s, 2);
  await post(s, `curso=${chat}&aula=1`, await token({ email: 'outra@exemplo.com', sub: 'Outro' }));
  await post(s, 'curso=sutskever-30&aula=1');
  assert.equal((await desmarcar(s, 0)).status, 400);
  assert.equal((await desmarcar(s, 1, 'sutskever-30')).status, 405);
  assert.equal((await s.run(req({ method: 'DELETE', body: `curso=${chat}&aula=1` }))).status, 401);
  for (let i = 0; i < 2; i++) assert.equal((await desmarcar(s, 1)).status, 204);
  assert.deepEqual(s.prog().map(r => r.aula), [0, 2, 0, 1, 0, 1]);
  assert.equal(rows(s.db, 'curso_inscricao').length, 2);
  s.db.exec('UPDATE curso_inscricao SET aulas_locais=0');
  assert.equal((await desmarcar(s, 2)).status, 204);
  assert.deepEqual(rows(s.db, 'curso_inscricao').map(r => r.aulas_locais), [2, 0]);
});

test('UID da inscrição fica estável, progresso por email, somente aula nova zera o contador e não reativa', async () => {
  const s = setup();
  await marcar(s, 2);
  s.db.exec("UPDATE curso_inscricao SET status='unsubscribed', sem_praticar=3");
  await marcar(s, 2, '', 'NovoUid');
  assert.equal(rows(s.db, 'curso_inscricao')[0].sem_praticar, 3);
  await marcar(s, 3, '&sincronizar=1', 'NovoUid');
  const [i] = rows(s.db, 'curso_inscricao');
  assert.deepEqual([i.status, i.emails, i.uid, i.sem_praticar], ['unsubscribed', 0, 'UidCurso123', 0]);
  assert.deepEqual(s.prog().map(r => r.uid), ['UidCurso123', 'UidCurso123', 'UidCurso123']);
});

test('inscrição sem conta ganha uid e aula zero, preservando criação e opção de emails', async () => {
  const s = setup();
  const inicio = '2026-10-01T00:00:00.000Z';
  s.db.prepare("INSERT INTO curso_inscricao(curso,email,status,emails,fonte,criada_em,proxima_aula) VALUES (?,?,'active',1,'web_email_form',?,4)")
    .run(chat, 'leitor@exemplo.com', inicio);
  assert.deepEqual(await (await marcar(s, 7)).json(), { created: false });
  const [i] = rows(s.db, 'curso_inscricao');
  assert.deepEqual([i.uid, i.emails, i.proxima_aula, i.criada_em], ['UidCurso123', 1, null, inicio]);
  assert.equal(i.fonte, 'web_email_form');
  assert.equal(s.prog()[0].assistida_em, inicio);
  assert.deepEqual(await (await get(s, '?curso=' + chat)).json(), { inscrito: true, aulas: [7], emails: true, conta: await contaId('leitor@exemplo.com', FORGET_KEY) });
});

test('#321 confirmação sem login mantém a fonte do formulário e a campanha', async () => {
  const s = setup();
  s.env.CURSO_EMAILS_ATIVO = '1';
  const origem = parseOrigem(new URLSearchParams('origem_canal=social&origem_fonte=linkedin&utm_campaign=curso'));
  const body = await entradaCurso('leitor@exemplo.com', s.env.CONFIRM_SECRET, NOW, origem);
  const r = await s.run(new Request(s.env.WORKER_URL + '/curso/confirmar', { method: 'POST', body }));
  assert.deepEqual(await r.json(), { created: true, emails: true });
  const [i] = rows(s.db, 'curso_inscricao');
  assert.deepEqual([i.fonte, i.uid, i.origin_source, i.utm_campaign], ['web_email_form', null, 'linkedin', 'curso']);
});

test('remoção do curso barra gravação e leitura residual, falha no lote não deixa inscrição parcial', async () => {
  const s = setup();
  await marcar(s, 3);
  s.db.prepare('INSERT INTO curso_esquecido (context,email_hmac,forgotten_at) VALUES (?,?,?)')
    .run('curso:' + chat, await cursoEsquecidoHmac(chat, 'leitor@exemplo.com', FORGET_KEY), NOW_ISO);
  assert.equal((await marcar(s, 4)).status, 409);
  assert.equal((await desmarcar(s, 3)).status, 409);
  assert.equal((await get(s, '?curso=' + chat)).status, 409);
  assert.deepEqual(s.prog().map(r => r.aula), [0, 3]);
  const fail = setup({ d1Falha: /INSERT INTO curso_progresso/ });
  const logs = await capturaErros(async () => assert.equal((await marcar(fail, 2)).status, 500));
  assert.ok(logs.every(l => !l.includes('@')));
  assert.deepEqual(rows(fail.db, 'curso_inscricao'), []);
});

test('O teto de 256 bytes do Sutskever continua separado do corpo de 1024 bytes do ChatGPT', async () => {
  const s = setup();
  const body = (curso: string, size: number) => ('curso=' + curso + '&aula=1&x=').padEnd(size, 'x');
  assert.equal((await post(s, body('sutskever-30', 257))).status, 413);
  assert.equal(s.prog().length, 0);
  assert.equal((await post(s, body('sutskever-30', 256))).status, 204);
  assert.equal((await post(s, body(chat, 1025))).status, 413);
  assert.equal((await post(s, body(chat, 1024))).status, 200);
});

test('Opção no curso com ID token, aula uma vez, pausa, reativação e origem', async () => {
  const s = setup();
  const put = async (emails: number, tok?: string) => s.run(new Request(s.env.WORKER_URL + '/curso/emails', {
    method: 'PUT', headers: { origin: s.env.SITE_ORIGIN, authorization: 'Bearer ' + (tok ?? await token()) },
    body: 'origem_canal=busca&origem_fonte=google&emails=' + emails,
  }));
  assert.equal((await put(1)).status,503);
  assert.equal(s.emails.length,0);
  s.env.CURSO_EMAILS_ATIVO='1';
  assert.equal((await put(1,'invalido')).status,401);
  assert.deepEqual(await (await put(1)).json(),{created:true, emails:true});
  assert.equal(rows(s.db,'curso_inscricao')[0].fonte,'site');
  assert.equal(rows(s.db,'curso_inscricao')[0].origin_source,'google');
  assert.equal(s.emails.length,1);
  await marcar(s,2);
  await desmarcar(s,2);
  await marcar(s,2);
  await marcar(s,3,'&sincronizar=1');
  await desmarcar(s,3);
  await marcar(s,3);
  assert.equal(s.emails.length,2);
  await put(0);
  await marcar(s,4);
  assert.equal(s.emails.length,2);
  assert.deepEqual(await (await put(1)).json(),{created:false, emails:true});
  assert.equal(s.emails.length,2);
  await marcar(s,5);
  assert.deepEqual(rows(s.db,'curso_email_envio').map(e=>e.chave),['boas-vindas','aula:2','aula:5']);
});

async function cursoComWebhook() {
  const s = setup();
  const email = 'aluno@example.org';
  const chave = Buffer.alloc(24, 1);
  s.env.CURSO_EMAILS_ATIVO = '1';
  s.env.HEATING_CURSOS = chat;
  s.env.RESEND_HEATING_WEBHOOK_SECRET = 'whsec_' + chave.toString('base64');
  const headers = { origin: s.env.SITE_ORIGIN, authorization: 'Bearer ' + await token({ email }) };
  const optar = (emails: 0 | 1) => s.run(new Request(s.env.WORKER_URL + '/curso/emails', {
    method: 'PUT', headers, body: 'emails=' + emails,
  }));
  const webhook = async (id: string, type: 'email.complained' | 'email.bounced', quando = NOW) => {
    const data = {
      email_id: 'em_curso', from: 'cursos@guifav.dev', to: [email], tags: { curso: chat, tipo: 'aula' },
      bounce: type === 'email.bounced' ? { type: 'Permanent' } : undefined,
    };
    const body = JSON.stringify({ type, created_at: new Date(quando).toISOString(), data });
    const sig = createHmac('sha256', chave).update(`${id}.${NOW_SEC}.${body}`).digest('base64');
    const r = await s.run(new Request(s.env.WORKER_URL + '/resend/webhook', {
      method: 'POST', body, headers: { 'svix-id': id, 'svix-timestamp': String(NOW_SEC), 'svix-signature': 'v1,' + sig },
    }));
    assert.equal(r.status, 200);
  };
  const opcao = () => {
    const [i] = rows(s.db, 'curso_inscricao');
    return [i.status, i.emails, i.opcao_versao, i.opcao_em];
  };
  return { ...s, email, optar, webhook, opcao };
}

test('#321 webhook assinado do envio de boas-vindas usa as tags de saída em formato de evento', async () => {
  const s = await cursoComWebhook();
  await s.optar(1);
  const { from, to, tags, headers } = s.emails[0] as {
    from: string; to: string[]; tags: { name: string; value: string }[]; headers: Record<string, string>;
  };
  assert.ok(headers['List-Unsubscribe'].startsWith('<' + s.env.WORKER_URL + '/curso/descadastro?'));
  assert.ok(Array.isArray(tags));
  const data = { from, to, tags: Object.fromEntries(tags.map(t => [t.name, t.value])),
    message_id: '<curso@exemplo.org>', email_id: 'em_boas_vindas' };
  const body = JSON.stringify({ type: 'email.delivered', created_at: NOW_ISO, data });
  const sig = createHmac('sha256', Buffer.alloc(24, 1)).update(`boas.${NOW_SEC}.${body}`).digest('base64');
  for (const gravados of [1, 0]) {
    const r = await s.run(new Request(s.env.WORKER_URL + '/resend/webhook', {
      method: 'POST', body, headers: { 'svix-id': 'boas', 'svix-timestamp': String(NOW_SEC), 'svix-signature': 'v1,' + sig },
    }));
    assert.deepEqual(await r.json(), { ok: true, gravados });
  }
  assert.deepEqual(rows(s.db, 'engagement_events').map(e => [e.context,e.signal]), [['curso:' + chat,'email_entregue']]);
});

for (const oposicao of [true, false]) {
  test(`#321: reentrega de spam após reativação no mesmo milissegundo, ${oposicao ? 'com' : 'sem'} oposição ao heating`, async () => {
    const s = await cursoComWebhook();
    if (oposicao) s.db.prepare('INSERT INTO heating_optout VALUES (?,?)').run(await heatingOptoutHmac(s.email, FORGET_KEY), NOW_ISO);
    assert.deepEqual(await (await s.optar(1)).json(), { created: true, emails: true });
    assert.deepEqual(s.opcao(), ['active', 1, 0, NOW_ISO]);

    // A primeira denúncia vence o empate com a adesão.
    await s.webhook('spam', 'email.complained');
    assert.deepEqual(s.opcao(), ['unsubscribed', 0, 1, NOW_ISO]);
    assert.deepEqual(await (await s.optar(1)).json(), { created: false, emails: true });
    const reativada = s.opcao();
    assert.deepEqual(reativada.slice(0, 3), ['active', 1, 2]);
    await s.webhook('spam', 'email.complained');
    assert.deepEqual(s.opcao(), reativada);
    assert.equal(reativada[3], new Date(NOW + 1).toISOString());
    assert.equal(rows(s.db, 'engagement_events').length, oposicao ? 0 : 1);

    // Mesmo anterior à nova opção, a devolução permanente continua bloqueando.
    await s.webhook('bounce', 'email.bounced');
    await s.webhook('bounce', 'email.bounced');
    assert.deepEqual(s.opcao(), ['bounced', 0, 3, reativada[3]]);
    assert.equal((await s.optar(1)).status, 409);
    assert.equal(s.emails.length, 1);
  });
}

test('#321: relógio local atrasado não recua a opção nem impede nova denúncia ou descadastro', async () => {
  const s = await cursoComWebhook();
  await s.optar(1);
  await s.webhook('spam', 'email.complained', NOW + 999);
  await s.optar(1);
  const seguinte = new Date(NOW + 1000).toISOString();
  assert.deepEqual(s.opcao(), ['active', 1, 2, seguinte]);
  await s.webhook('segunda', 'email.complained', NOW + 1000);
  assert.deepEqual(s.opcao(), ['unsubscribed', 0, 3, seguinte]);
  await s.optar(1);
  await s.optar(0);
  assert.deepEqual(s.opcao(), ['unsubscribed', 0, 5, new Date(NOW + 1001).toISOString()]);
});

test('#321: reativação usa a hora atual se posterior e preserva a saída se não houver próximo ms representável', async () => {
  const s = await cursoComWebhook();
  s.db.prepare(`INSERT INTO curso_inscricao(curso,email,status,emails,fonte,criada_em,opcao_em)
    VALUES (?,?,'unsubscribed',0,'site',?,?)`).run(chat, s.email, new Date(NOW - 2000).toISOString(), new Date(NOW - 500).toISOString());
  assert.equal((await s.optar(1)).status, 200);
  assert.deepEqual(s.opcao(), ['active', 1, 1, NOW_ISO]);
  const limite = '9999-12-31T23:59:59.999Z';
  await s.webhook('limite', 'email.complained', Date.parse(limite));
  assert.equal((await s.optar(1)).status, 409);
  assert.deepEqual(s.opcao(), ['unsubscribed', 0, 2, limite]);
});

test('Reativar uma inscrição importada não repete as boas-vindas nem troca o uid', async () => {
  const s = setup();
  s.env.CURSO_EMAILS_ATIVO = '1';
  s.db.prepare(`INSERT INTO curso_inscricao(curso,email,uid,status,emails,fonte,criada_em,sem_praticar)
    VALUES (?,?,'Historico','churned',0,'google_login',?,4)`).run(chat,'leitor@exemplo.com',NOW_ISO);
  const r = await s.run(new Request(s.env.WORKER_URL + '/curso/emails', {
    method: 'PUT', headers: { origin: s.env.SITE_ORIGIN, authorization: 'Bearer ' + await token() }, body: 'emails=1',
  }));
  assert.deepEqual(await r.json(),{created:false,emails:true});
  const [i] = rows(s.db,'curso_inscricao');
  assert.deepEqual([i.status,i.sem_praticar,i.uid],['active',0,'Historico']);
  assert.equal(i.fonte,'google_login');
  assert.equal(s.emails.length,0);
});

test('Cenário 7 (#304): erro em resolverConta em /curso/progresso responde 500 sem gravar (Sutskever e ChatGPT)', async () => {
  const s = setup({ d1Falha: /FROM conta_email/ });
  const logs = await capturaErros(async () => {
    assert.equal((await get(s, '?curso=sutskever-30')).status, 500);
    assert.equal((await post(s, 'curso=sutskever-30&aula=1')).status, 500);
    assert.equal((await post(s, `curso=${chat}&aula=1`)).status, 500);
  });
  assert.equal(s.prog().length, 0);
  assert.equal(rows(s.db, 'curso_inscricao').length, 0);
  assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')));
});

test('#321 marcar e desmarcar outra aula não restaura o retry de uma notificação anterior', async () => {
  const s = setup();
  comOpcao(s);
  const recuperar = consultaIndisponivel(s);
  await capturaErros(async () => assert.equal((await marcar(s, 3)).status, 200));
  recuperar();
  assert.equal((await marcar(s, 1, '&sincronizar=1')).status, 200);
  assert.equal((await desmarcar(s, 1)).status, 204);
  await rodadaCurso(s.env, { fetch: s.fetchFn, now: () => NOW + 600000 });
  assert.equal(s.emails.length, 0);
  assert.deepEqual(s.prog().map(p => p.aula), [0, 3]);
});

test('#321 DELETE elimina o mapa e os metadados na própria transação e não reabre a chave', async () => {
  const s = setup();
  comOpcao(s);
  const tok = await token();
  const fila: Promise<unknown>[] = [];
  let chamadas = 0;
  const r = await handle(req({tok, body: `curso=${chat}&aula=4`}), s.env, {
    now: () => NOW, waitUntil: p => fila.push(p),
    fetch: async (url, init) => {
      if (String(url) === JWKS_URL) return s.fetchFn(url, init);
      chamadas++;
      return new Response(null, {status: 503});
    },
  });
  assert.equal(r.status, 200);
  await capturaErros(() => Promise.all(fila));
  assert.equal(chamadas, 1);
  const envio = () => rows(s.db, 'curso_email_envio')[0];
  assert.ok(envio().payload_sha256 && envio().aulas_marcadas === 8);
  assert.equal((await desmarcar(s, 4)).status, 204);
  const e = envio();
  assert.equal(e.chave, 'aula:4');
  for (const campo of ['iniciado_em','aulas_marcadas','dia_id','dados_aula','payload_sha256']) assert.ok(e[campo] === null, campo);
  assert.equal((await marcar(s, 4)).status, 200);
  await rodadaCurso(s.env, { fetch: s.fetchFn, now: () => NOW + 600000 });
  assert.equal(s.emails.length, 0);
  assert.deepEqual(envio(), e);
});
