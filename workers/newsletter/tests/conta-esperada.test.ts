// Trava da conta esperada (#350): a gravação informa a conta a que se destina, e o Worker a recusa, sem gravar nada,
// quando essa conta não é mais a do login. Cada rota passa pelos mesmos casos: pedido que chega depois da separação,
// separação ou união entre a leitura e a gravação, conta certa e pedido sem a conta informada.
// Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { handle, type Env } from '../src/index.ts';
import { CONTA_OBRIGATORIA_DESDE } from '../src/conta-esperada.ts';
import { FIREBASE_ISSUER, FIREBASE_PROJECT_ID, FIREBASE_TENANT_ID, JWKS_URL, resetJwksCache } from '../src/identidade.ts';
import type { D1Like, D1Stmt } from '../src/conversoes.ts';
import { d1, rows, capturaErros } from './d1.ts';

const HEADER = 'x-conta-esperada';
const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const NOW_SEC = Math.floor(NOW / 1000);
const ISO = new Date(NOW).toISOString();
const ANTES = new Date(NOW - 3 * 86400000).toISOString();
/** Validade do pedido de união semeado: passa da data em que a conta vira obrigatória, para os casos dos dois lados dela. */
const DEPOIS = new Date(CONTA_OBRIGATORIA_DESDE + 86400000).toISOString();
const KEY = 'chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789';
const TOML = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf-8');
const tomlVar = (k: string) => TOML.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, 'm'))![1];
const CHAT = 'chatgpt-no-dia-a-dia';
const SUTS = 'sutskever-30';

/** L é adicional de P (o login da pessoa); C é outra conta; A é o email a unir. */
const P = 'principal@exemplo.com';
const L = 'login@exemplo.com';
const C = 'outra@exemplo.com';
const A = 'novo@exemplo.com';
const TOKEN_UNIAO = 'u'.repeat(43);
const CODIGO = 'C'.repeat(22);

const enc = new TextEncoder();
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf-8').toString('base64url');
const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify']);
const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
const JWK = { kty: pub.kty, n: pub.n, e: pub.e, alg: 'RS256', use: 'sig', kid: 'kid-esperada' };

async function token(email: string, emitido = NOW_SEC) {
  const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: JWK.kid })}.${b64({
    iss: FIREBASE_ISSUER, aud: FIREBASE_PROJECT_ID, sub: 'Uid' + email.split('@')[0], iat: emitido - 60, exp: emitido + 3600,
    email, email_verified: true, firebase: { tenant: FIREBASE_TENANT_ID, sign_in_provider: 'google.com' },
  })}`;
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, enc.encode(input)));
  return `${input}.${Buffer.from(sig).toString('base64url')}`;
}
const TOK = { [L]: await token(L), [P]: await token(P), [C]: await token(C) };
const TOK_CORTE = await token(L, CONTA_OBRIGATORIA_DESDE / 1000);

type Raw = ReturnType<typeof d1>['raw'];
type Stmt = D1Stmt & { sql: string; base: D1Stmt };

function setup() {
  resetJwksCache();
  const base = d1();
  const raw = base.raw;
  const enviados: string[] = [];
  // `corrida`: roda uma vez, imediatamente antes da primeira instrução (ou lote) cujo SQL casar com a expressão.
  let corrida: { re: RegExp; fn: () => void } | null = null;
  let disparou = false;
  // `voltar`: roda uma vez, logo depois da mesma instrução (ou lote).
  let voltar: (() => void) | null = null;
  const depois = () => { const f = disparou ? voltar : null; if (f) { voltar = null; f(); } };
  const conferir = (sqls: string[]) => {
    if (!corrida || disparou || !sqls.some((q) => corrida!.re.test(q))) return;
    disparou = true;
    corrida.fn();
  };
  const wrap = (sql: string, st: D1Stmt): Stmt => ({
    sql, base: st,
    bind: (...v: unknown[]) => wrap(sql, st.bind(...v)),
    run: async () => { conferir([sql]); const r = await st.run(); depois(); return r; },
    first: async <T>() => { conferir([sql]); return st.first<T>(); },
    all: async <T>() => { conferir([sql]); return st.all!<T>(); },
  });
  const DB: D1Like = {
    prepare: (sql) => wrap(sql, base.prepare(sql)),
    batch: async (stmts) => {
      conferir((stmts as Stmt[]).map((s) => s.sql));
      try { return await base.batch!((stmts as Stmt[]).map((s) => s.base)); } finally { depois(); }
    },
  };
  const fetchFn = async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === JWKS_URL) {
      return new Response(JSON.stringify({ keys: [JWK] }), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=3600' } });
    }
    enviados.push(url);
    return new Response(JSON.stringify({ id: 'em_1' }));
  };
  const livre = { limit: async () => ({ success: true }) };
  const env: Env = {
    RESEND_API_KEY: 're_teste', TURNSTILE_SECRET: 'ts', CONFIRM_SECRET: KEY, FORGET_HMAC_KEY: KEY, CURSO_EMAILS_ATIVO: '1',
    CONTACT_FORWARD_TO: 'destino@guifav.dev', FROM: tomlVar('FROM'), MATERIAL_FROM: tomlVar('MATERIAL_FROM'),
    REPLY_TO: tomlVar('REPLY_TO'), CONTA_FROM: tomlVar('CONTA_FROM'), SEGMENT_ID: 'seg', TOPIC_ID: 'topic',
    SITE_ORIGIN: tomlVar('SITE_ORIGIN'), BLOG_URL: tomlVar('BLOG_URL'), WORKER_URL: tomlVar('WORKER_URL'),
    TURNSTILE_HOSTNAME: tomlVar('TURNSTILE_HOSTNAME'), GA4_MEASUREMENT_ID: tomlVar('GA4_MEASUREMENT_ID'),
    LINKEDIN_CLIENT_ID: 'li', LINKEDIN_CLIENT_SECRET: 'segredo-li',
    RL_EMAIL: livre, RL_IP: livre, RL_CURSO: livre, RL_CONTA: livre, DB,
  };
  const run = async (req: Request, agora = NOW) => {
    const pendentes: Promise<unknown>[] = [];
    const r = await handle(req, env, { fetch: fetchFn as typeof fetch, now: () => agora, waitUntil: (p) => void pendentes.push(p) });
    await Promise.all(pendentes);
    return r;
  };
  const vincular = (email: string, principal: string) =>
    raw.prepare('INSERT INTO conta_email (email, principal, confirmado_em) VALUES (?, ?, ?)').run(email, principal, ANTES);
  const separar = () => void raw.prepare('DELETE FROM conta_email WHERE email = ?').run(L);
  // Como a união real: move os dados de P e o vínculo de L para C, e torna P adicional de C.
  const unirEmC = () => {
    raw.exec('BEGIN; PRAGMA defer_foreign_keys = ON');
    for (const t of ['user_profiles', 'saved_articles', 'certificado', 'curso_progresso', 'curso_inscricao', 'curso_email_envio']) {
      raw.prepare(`UPDATE ${t} SET email = ? WHERE email = ?`).run(C, P);
    }
    raw.prepare('UPDATE conta_email SET principal = ? WHERE principal = ?').run(C, P);
    vincular(P, C);
    raw.exec('COMMIT');
  };
  /** Tudo o que existe no banco, menos os vínculos, que a própria corrida muda. */
  const foto = () => {
    const tabelas = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[])
      .map((t) => t.name).filter((n) => n !== 'conta_email').sort();
    return Object.fromEntries(tabelas.map((t) => [t, rows(raw, t)]));
  };
  const vinculos = () => rows(raw, 'conta_email').map((r) => `${r.email}>${r.principal}`).sort();
  vincular(L, P);
  return {
    run, raw, env, enviados, separar, unirEmC, vincular, foto, vinculos,
    correr: (re: RegExp, fn: () => void, apos: (() => void) | null = null) => { corrida = { re, fn }; voltar = apos; disparou = false; },
    disparou: () => disparou,
  };
}
type S = ReturnType<typeof setup>;

function pedido(path: string, method: string, o: { corpo?: unknown; form?: string; conta?: string; login?: string } = {}) {
  const headers: Record<string, string> = { origin: 'https://guifav.dev', authorization: `Bearer ${TOK[o.login ?? L]}` };
  if (o.conta !== undefined) headers[HEADER] = o.conta;
  if (o.corpo !== undefined) headers['content-type'] = 'application/json';
  if (o.form !== undefined) headers['content-type'] = 'application/x-www-form-urlencoded';
  return new Request(`https://insights.guifav.dev${path}`, { method, headers, body: o.form ?? (o.corpo === undefined ? undefined : JSON.stringify(o.corpo)) });
}

/** Identificador da conta como a página o recebe: na leitura do perfil. */
async function contaDe(s: S, login: string): Promise<string> {
  const r = await s.run(pedido('/conta/perfil', 'GET', { login }));
  assert.equal(r.status, 200);
  return ((await r.json()) as { conta: string }).conta;
}

const inscrever = (raw: Raw, o: { status?: string; emails?: number; opcao?: string | null; uid?: string | null } = {}) =>
  raw.prepare(`INSERT INTO curso_inscricao (curso, email, status, emails, fonte, uid, criada_em, opcao_em)
    VALUES (?, ?, ?, ?, 'site', ?, ?, ?)`).run(CHAT, P, o.status ?? 'active', o.emails ?? 1, o.uid === undefined ? 'UidP' : o.uid, ANTES, o.opcao ?? null);
const aulas = (raw: Raw, curso: string, de: number, ate: number) => {
  for (let n = de; n <= ate; n++) raw.prepare('INSERT INTO curso_progresso (curso, email, aula, uid, assistida_em) VALUES (?, ?, ?, ?, ?)').run(curso, P, n, 'UidP', ANTES);
};
const pedirUniao = (raw: Raw) => raw.prepare('INSERT INTO conta_email_pedido VALUES (?, ?, ?, ?, ?, NULL)')
  .run(createHash('sha256').update(TOKEN_UNIAO).digest('hex'), P, A, ANTES, DEPOIS);

interface Rota {
  nome: string;
  /** Instrução que grava: a corrida acontece imediatamente antes dela. */
  grava: RegExp;
  req: (conta?: string) => Request;
  semear?: (raw: Raw, s: S) => void;
  ok: number;
  /** Status sem a conta informada, com o pedido chegando depois da separação (comportamento anterior à trava). */
  semConta: number;
}

const json = (path: string, method: string, corpo?: unknown) => (conta?: string) => pedido(path, method, { corpo, conta });
const form = (path: string, method: string, f: string) => (conta?: string) => pedido(path, method, { form: f, conta });

const ROTAS: Rota[] = [
  { nome: 'PUT /conta/perfil', grava: /INSERT INTO user_profiles/, ok: 200, semConta: 200,
    req: json('/conta/perfil', 'PUT', { name: 'Nome antigo' }) },
  { nome: 'PUT /conta/salvos (artigo novo)', grava: /^\s*UPDATE saved_articles/, ok: 200, semConta: 200,
    req: json('/conta/salvos', 'PUT', { slug: 'artigo' }) },
  { nome: 'PUT /conta/salvos (já salvo)', grava: /^\s*UPDATE saved_articles/, ok: 200, semConta: 404,
    req: json('/conta/salvos', 'PUT', { slug: 'artigo', read: true, only_existing: true }),
    semear: (raw) => void raw.prepare('INSERT INTO saved_articles VALUES (?, ?, 0, ?, ?)').run(P, 'artigo', ANTES, ANTES) },
  { nome: 'DELETE /conta/salvos (sem corpo)', grava: /DELETE FROM saved_articles/, ok: 200, semConta: 200,
    req: json('/conta/salvos?slug=artigo', 'DELETE'),
    semear: (raw) => void raw.prepare('INSERT INTO saved_articles VALUES (?, ?, 0, ?, ?)').run(P, 'artigo', ANTES, ANTES) },
  { nome: 'POST /conta/lgpd-remocao', grava: /INSERT INTO lgpd_pedidos/, ok: 200, semConta: 200,
    req: json('/conta/lgpd-remocao', 'POST') },
  { nome: 'POST /conta/vinculos', grava: /INSERT INTO conta_email_pedido/, ok: 202, semConta: 202,
    req: json('/conta/vinculos', 'POST', { email: A }) },
  { nome: 'DELETE /conta/vinculos (outro adicional)', grava: /DELETE FROM conta_email WHERE/, ok: 200, semConta: 404,
    req: json('/conta/vinculos', 'DELETE', { email: A }),
    semear: (raw, s) => { s.vincular(A, P); pedirUniao(raw); } },
  { nome: 'POST /conta/vinculos/confirmar', grava: /INSERT INTO conta_email /, ok: 200, semConta: 403,
    req: json('/conta/vinculos/confirmar', 'POST', { token: TOKEN_UNIAO }),
    semear: (raw) => { pedirUniao(raw); raw.prepare("INSERT INTO user_profiles (email, name, updated_at) VALUES (?, 'Do A', ?)").run(A, ANTES); } },
  { nome: 'POST /conta/vinculos/confirmar (já unido)', grava: /UPDATE conta_email_pedido SET usado_em/, ok: 200, semConta: 403,
    req: json('/conta/vinculos/confirmar', 'POST', { token: TOKEN_UNIAO }),
    semear: (raw, s) => { pedirUniao(raw); s.vincular(A, P); } },
  { nome: 'POST /conta/certificados', grava: /INSERT INTO certificado/, ok: 201, semConta: 409,
    req: json('/conta/certificados', 'POST', { curso: SUTS, nome: 'Ana Souza' }),
    semear: (raw) => aulas(raw, SUTS, 0, 30) },
  { nome: 'PATCH /conta/certificados/<codigo>', grava: /UPDATE certificado/, ok: 200, semConta: 404,
    req: json(`/conta/certificados/${CODIGO}`, 'PATCH', { nome: 'Outro Nome', publico: false }),
    semear: (raw) => void raw.prepare('INSERT INTO certificado (codigo, curso, email, nome, concluido_em, emitido_em, publico) VALUES (?, ?, ?, ?, ?, ?, 1)')
      .run(CODIGO, SUTS, P, 'Ana Souza', ANTES, ANTES) },
  { nome: 'POST /curso/progresso (Sutskever)', grava: /INSERT INTO curso_progresso/, ok: 204, semConta: 204,
    req: form('/curso/progresso', 'POST', `curso=${SUTS}&aula=3`) },
  { nome: 'POST /curso/progresso (texto, sem inscrição)', grava: /INSERT INTO curso_progresso/, ok: 200, semConta: 200,
    req: form('/curso/progresso', 'POST', `curso=${CHAT}&aula=3`) },
  { nome: 'POST /curso/progresso (texto, inscrição com emails)', grava: /INSERT INTO curso_progresso/, ok: 200, semConta: 200,
    req: form('/curso/progresso', 'POST', `curso=${CHAT}&aula=3`), semear: (raw) => void inscrever(raw) },
  { nome: 'POST /curso/progresso (texto, última aula)', grava: /INSERT INTO curso_progresso/, ok: 200, semConta: 200,
    req: form('/curso/progresso', 'POST', `curso=${CHAT}&aula=31`),
    semear: (raw) => { inscrever(raw, { emails: 0 }); aulas(raw, CHAT, 0, 30); } },
  { nome: 'DELETE /curso/progresso', grava: /DELETE FROM curso_progresso/, ok: 204, semConta: 204,
    req: form('/curso/progresso', 'DELETE', `curso=${CHAT}&aula=2`),
    semear: (raw) => {
      inscrever(raw);
      aulas(raw, CHAT, 0, 2);
      raw.prepare(`INSERT INTO curso_email_envio (curso, email, chave, estado, tentativas, atualizado_em, iniciado_em)
        VALUES (?, ?, 'aula:2', 'reservado', 1, ?, ?)`).run(CHAT, P, ANTES, ANTES);
    } },
  { nome: 'PUT /curso/emails (ligar, sem inscrição)', grava: /INSERT INTO curso_inscricao/, ok: 200, semConta: 200,
    req: form('/curso/emails', 'PUT', 'emails=1') },
  { nome: 'PUT /curso/emails (ligar, primeira adesão)', grava: /INSERT INTO curso_inscricao/, ok: 200, semConta: 200,
    req: form('/curso/emails', 'PUT', 'emails=1'), semear: (raw) => void inscrever(raw, { emails: 0 }) },
  { nome: 'PUT /curso/emails (religar depois da saída)', grava: /INSERT INTO curso_inscricao/, ok: 200, semConta: 200,
    req: form('/curso/emails', 'PUT', 'emails=1'), semear: (raw) => void inscrever(raw, { status: 'unsubscribed', emails: 0, opcao: ANTES }) },
  { nome: 'PUT /curso/emails (já ligado, falta a linha 0)', grava: /INSERT INTO curso_inscricao/, ok: 200, semConta: 200,
    req: form('/curso/emails', 'PUT', 'emails=1'), semear: (raw) => void inscrever(raw) },
  { nome: 'PUT /curso/emails (desligar)', grava: /curso_confirmacao_cancelada/, ok: 200, semConta: 200,
    req: form('/curso/emails', 'PUT', 'emails=0'), semear: (raw) => void inscrever(raw) },
];

async function conflito(r: Response, nome: string) {
  assert.equal(r.status, 409, nome);
  const texto = await r.text();
  assert.equal((JSON.parse(texto) as { codigo?: string }).codigo, 'conta_mudou', nome);
  assert.ok(!texto.includes('@'), `${nome}: a resposta não traz email`);
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://guifav.dev', `${nome}: a página consegue ler o conflito`);
  assert.equal(r.headers.get('cache-control'), 'no-store', nome);
}

for (const rota of ROTAS) {
  const preparar = async () => {
    const s = setup();
    rota.semear?.(s.raw, s);
    return { s, conta: await contaDe(s, L) };
  };

  test(`#350 ${rota.nome}: conta certa grava`, async () => {
    const { s, conta } = await preparar();
    const antes = s.foto();
    const vinculos = s.vinculos();
    assert.equal((await s.run(rota.req(conta))).status, rota.ok);
    assert.notDeepEqual([s.foto(), s.vinculos()], [antes, vinculos], 'a rota grava de fato, senão os casos abaixo não provam nada');
  });

  test(`#350 ${rota.nome}: pedido que chega depois da separação é recusado sem gravar, e a repetição também`, async () => {
    const { s, conta } = await preparar();
    s.separar();
    const antes = s.foto();
    const vinculos = s.vinculos();
    const log = await capturaErros(async () => {
      await conflito(await s.run(rota.req(conta)), rota.nome);
      await conflito(await s.run(rota.req(conta)), `${rota.nome} (repetido)`);
    });
    assert.deepEqual(s.foto(), antes);
    assert.deepEqual(s.vinculos(), vinculos);
    assert.deepEqual(s.enviados, []);
    assert.ok(!log.join('\n').includes('@') && !log.join('\n').includes(conta), 'nem email nem identificador no log');
  });

  for (const [caso, mudar] of [['separação', 'separar'], ['união com outra conta', 'unirEmC']] as const) {
    test(`#350 ${rota.nome}: ${caso} entre a leitura e a gravação é recusada sem gravar`, async () => {
      const { s, conta } = await preparar();
      let antes = {};
      let vinculos: string[] = [];
      s.correr(rota.grava, () => { s[mudar](); antes = s.foto(); vinculos = s.vinculos(); });
      await capturaErros(async () => conflito(await s.run(rota.req(conta)), rota.nome));
      assert.equal(s.disparou(), true, 'a corrida aconteceu na instrução que grava');
      assert.deepEqual(s.foto(), antes);
      assert.deepEqual(s.vinculos(), vinculos);
      assert.deepEqual(s.enviados, []);
    });
  }

  test(`#350 ${rota.nome}: sem a conta informada responde como antes`, async () => {
    const { s } = await preparar();
    assert.equal((await s.run(rota.req())).status, rota.ok, 'antes da separação');
    const { s: s2 } = await preparar();
    s2.separar();
    const r = await s2.run(rota.req());
    assert.equal(r.status, rota.semConta, 'depois da separação');
    assert.ok(!(await r.text()).includes('conta_mudou'));
  });
}

for (const rota of ROTAS) {
  test(`#350 ${rota.nome}: o login sai da conta e volta em volta da gravação, e a recusa não vira sucesso`, async () => {
    const s = setup();
    rota.semear?.(s.raw, s);
    const conta = await contaDe(s, L);
    const antes = s.foto();
    s.correr(rota.grava, s.separar, () => s.vincular(L, P));
    let r!: Response;
    await capturaErros(async () => { r = await s.run(rota.req(conta)); });
    assert.equal(s.disparou(), true);
    assert.ok(r.status >= 400, `resposta de sucesso (${r.status}) sem gravar`);
    // Só um lote abortado chega aqui sem o código: a guarda desfaz tudo e a releitura já encontra a conta de volta.
    if (r.status !== 500) await conflito(r, rota.nome);
    assert.deepEqual(s.foto(), antes);
    assert.equal(s.enviados.length, 0);
  });

  for (const mudar of ['separar', 'unirEmC'] as const) {
    test(`#350 ${rota.nome}: a conta muda (${mudar}) logo depois da gravação, e a resposta continua de sucesso`, async () => {
      const s = setup();
      rota.semear?.(s.raw, s);
      const conta = await contaDe(s, L);
      s.correr(rota.grava, () => {}, s[mudar]);
      let r!: Response;
      await capturaErros(async () => { r = await s.run(rota.req(conta)); });
      assert.equal(s.disparou(), true);
      assert.equal(r.status, rota.ok, 'gravou na conta informada e não pode responder conflito');
    });
  }
}

test('#350 gravação que só muda parte do lote, e a conta muda em seguida: sucesso, não conflito', async () => {
  for (const caso of [
    { req: form('/curso/progresso', 'DELETE', `curso=${CHAT}&aula=2`), grava: /DELETE FROM curso_progresso/, status: 204, semear: (raw: Raw) => void inscrever(raw),
      gravado: (raw: Raw) => assert.equal(rows(raw, 'curso_inscricao')[0].aulas_locais, 2) },
    { req: form('/curso/emails', 'PUT', `curso=${CHAT}&emails=1`), grava: /INSERT INTO curso_inscricao/, status: 200, semear: (raw: Raw) => void inscrever(raw),
      gravado: (raw: Raw) => assert.deepEqual(rows(raw, 'curso_progresso').map((r) => r.aula), [0]) },
  ]) {
    for (const mudar of ['separar', 'unirEmC'] as const) {
      const s = setup();
      caso.semear(s.raw);
      const conta = await contaDe(s, L);
      s.correr(caso.grava, () => {}, s[mudar]);
      assert.equal((await s.run(caso.req(conta))).status, caso.status);
      assert.equal(s.disparou(), true);
      caso.gravado(s.raw);
    }
  }
});

test('#350 pedido aceito que não tinha o que mudar, e a conta é unida em seguida: responde o de sempre, sem conflito', async () => {
  for (const caso of [
    { nome: 'salvo ausente', req: json('/conta/salvos?slug=artigo', 'DELETE'), re: /DELETE FROM saved_articles/, status: 200 },
    { nome: 'atualizar salvo ausente', req: json('/conta/salvos', 'PUT', { slug: 'artigo', read: true, only_existing: true }), re: /^\s*UPDATE saved_articles/, status: 404 },
    { nome: 'adicional ausente', req: json('/conta/vinculos', 'DELETE', { email: A }), re: /DELETE FROM conta_email WHERE/, status: 404, codigo: 'nao_encontrado' },
    { nome: 'aula repetida (Sutskever)', req: form('/curso/progresso', 'POST', `curso=${SUTS}&aula=3`), re: /INSERT INTO curso_progresso/, status: 204, semear: (raw: Raw) => aulas(raw, SUTS, 0, 3) },
    { nome: 'aula repetida (texto)', req: form('/curso/progresso', 'POST', `curso=${CHAT}&aula=3`), re: /INSERT INTO curso_progresso/, status: 200,
      semear: (raw: Raw) => { inscrever(raw); aulas(raw, CHAT, 0, 3); } },
  ] as { nome: string; req: (c?: string) => Request; re: RegExp; status: number; codigo?: string; semear?: (raw: Raw) => void }[]) {
    const s = setup();
    caso.semear?.(s.raw);
    const conta = await contaDe(s, L);
    s.correr(caso.re, () => {}, s.unirEmC);
    const r = await s.run(caso.req(conta));
    assert.equal(s.disparou(), true, caso.nome);
    assert.equal(r.status, caso.status, caso.nome);
    if (caso.codigo) assert.equal(((await r.json()) as { codigo: string }).codigo, caso.codigo, caso.nome);
  }
});

test('#350 pedir união: outra aba já uniu o email e a conta vai para outro principal: conflito, sem descrever a conta nova', async () => {
  const s = setup();
  const conta = await contaDe(s, L);
  s.correr(/INSERT INTO conta_email_pedido/, () => s.vincular(A, P), s.unirEmC);
  await conflito(await s.run(json('/conta/vinculos', 'POST', { email: A })(conta)), 'pedido');
  assert.equal(s.disparou(), true);
  assert.deepEqual(rows(s.raw, 'conta_email_pedido'), []);
});

test('#350 confirmar união já feita, com pedido já usado: não grava, mas também não descreve a conta de que o login saiu', async () => {
  const s = setup();
  pedirUniao(s.raw);
  s.raw.prepare('UPDATE conta_email_pedido SET usado_em = ?').run(ANTES);
  s.vincular(A, P);
  const conta = await contaDe(s, L);
  s.correr(/^SELECT coalesce/, s.separar);
  await conflito(await s.run(json('/conta/vinculos/confirmar', 'POST', { token: TOKEN_UNIAO })(conta)), 'confirmar');
  assert.equal(s.disparou(), true);
});

test('#350 salvos: a união que move o artigo logo depois da gravação não vira conflito nem segunda gravação', async () => {
  const s = setup();
  const conta = await contaDe(s, L);
  s.correr(/^\s*UPDATE saved_articles/, () => {}, s.unirEmC);
  const r = await s.run(json('/conta/salvos', 'PUT', { slug: 'artigo', read: true })(conta));
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as { salvo: { read: boolean } }).salvo.read, true);
  assert.deepEqual(rows(s.raw, 'saved_articles').map((x) => [x.email, x.read]), [[C, 1]]);
});

test('#350 desligar emails: a conta é unida a outra e volta em volta das leituras, e a outra conta não é alcançada', async () => {
  // A primeira leitura do vínculo é a da chegada.
  const LEITURA = /^SELECT principal FROM conta_email WHERE email = \?/;
  const LOTE = /curso_confirmacao_cancelada/;
  for (const caso of ['antes do lote', 'depois do lote abortado'] as const) {
    const s = setup();
    inscrever(s.raw);
    s.raw.prepare("INSERT INTO curso_inscricao (curso, email, status, emails, fonte, uid, criada_em) VALUES (?, ?, 'active', 1, 'site', 'UidC', ?)").run(CHAT, C, ANTES);
    const conta = await contaDe(s, L);
    const voltar = () => { s.raw.exec('DELETE FROM conta_email'); s.vincular(L, P); };
    const unirAteOLote = () => s.correr(LEITURA, () => {
      s.raw.prepare('UPDATE conta_email SET principal = ?').run(C);
      s.vincular(P, C);
      s.correr(LOTE, voltar);
    });
    if (caso === 'antes do lote') s.correr(LEITURA, unirAteOLote);
    else s.correr(LOTE, s.separar, () => { s.vincular(L, P); unirAteOLote(); });
    let r!: Response;
    await capturaErros(async () => { r = await s.run(form('/curso/emails', 'PUT', 'emails=0')(conta)); });
    const gravou = caso === 'antes do lote';
    assert.equal(r.status, gravou ? 200 : 500, caso);
    assert.deepEqual(rows(s.raw, 'curso_inscricao').map((x) => [x.email, x.emails]), [[P, gravou ? 0 : 1], [C, 1]], caso);
  }
});

test('#350 pedido de união recusado não apaga nem pedidos vencidos', async () => {
  const VELHO = '0'.repeat(64);
  const s = setup();
  s.raw.prepare('INSERT INTO conta_email_pedido VALUES (?, ?, ?, ?, ?, NULL)').run(VELHO, C, A, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
  const conta = await contaDe(s, L);
  s.correr(/INSERT INTO conta_email_pedido/, s.separar);
  await conflito(await s.run(json('/conta/vinculos', 'POST', { email: A })(conta)), 'pedido');
  assert.deepEqual(rows(s.raw, 'conta_email_pedido').map((r) => r.token_hash), [VELHO]);
  assert.equal((await s.run(json('/conta/vinculos', 'POST', { email: A })(await contaDe(s, L)))).status, 202);
  assert.equal(rows(s.raw, 'conta_email_pedido').some((r) => r.token_hash === VELHO), false);
});

test('#350 confirmar união: o login sai da conta antes da leitura dos adicionais, e o retrato deles não percebe', async () => {
  const s = setup();
  pedirUniao(s.raw);
  const conta = await contaDe(s, L);
  const antes = s.foto();
  s.correr(/SELECT principal, email, criado_em/, s.separar);
  await capturaErros(async () => conflito(await s.run(json('/conta/vinculos/confirmar', 'POST', { token: TOKEN_UNIAO })(conta)), 'confirmar'));
  assert.equal(s.disparou(), true);
  assert.deepEqual(s.foto(), antes);
  assert.deepEqual(s.vinculos(), [], 'A não foi unido a P por quem já saiu de P');
});

test('#350 confirmar união: outra aba uniu A e, em seguida, o login saiu da conta: conflito e pedido não marcado', async () => {
  const s = setup();
  pedirUniao(s.raw);
  const conta = await contaDe(s, L);
  s.correr(/INSERT INTO conta_email /, () => {
    s.vincular(A, P);
    s.correr(/^\s*UPDATE conta_email_pedido SET usado_em/, s.separar);
  });
  await capturaErros(async () => conflito(await s.run(json('/conta/vinculos/confirmar', 'POST', { token: TOKEN_UNIAO })(conta)), 'confirmar'));
  assert.equal(s.disparou(), true);
  assert.equal(rows(s.raw, 'conta_email_pedido')[0].usado_em, null);
});

test('#350 Sutskever: falha na gravação da aula desfaz também a linha 0', async () => {
  const s = setup();
  s.raw.exec("CREATE TRIGGER falha BEFORE INSERT ON curso_progresso WHEN NEW.aula = 3 BEGIN SELECT RAISE(ABORT, 'falha'); END");
  await capturaErros(async () => assert.equal((await s.run(form('/curso/progresso', 'POST', `curso=${SUTS}&aula=3`)())).status, 500));
  assert.deepEqual(rows(s.raw, 'curso_progresso'), []);
});

test('#350 remover o próprio login: grava uma vez, e a repetição volta como conflito, sem tocar na conta separada', async () => {
  const s = setup();
  const conta = await contaDe(s, L);
  const remover = json('/conta/vinculos', 'DELETE', { email: L });
  assert.equal((await s.run(remover(conta))).status, 200);
  assert.deepEqual(s.vinculos(), []);
  await conflito(await s.run(remover(conta)), 'repetição');
  assert.notEqual(await contaDe(s, L), conta, 'a releitura entrega o identificador da conta separada');
});

test('#350 união concluída antes de o pedido chegar: a conta informada não é seguida até a nova principal', async () => {
  const s = setup();
  const conta = await contaDe(s, L);
  s.unirEmC();
  const antes = s.foto();
  await conflito(await s.run(json('/conta/perfil', 'PUT', { name: 'Nome antigo' })(conta)), 'perfil');
  assert.deepEqual(s.foto(), antes);
  const nova = await contaDe(s, L);
  assert.equal(nova, await contaDe(s, C));
  assert.equal((await s.run(json('/conta/perfil', 'PUT', { name: 'Nome novo' })(nova))).status, 200);
  assert.deepEqual(rows(s.raw, 'user_profiles').map((r) => [r.email, r.name]), [[C, 'Nome novo']]);
});

test('#350 separada e unida de novo à mesma conta: o pedido antigo volta a valer, porque a conta é a mesma', async () => {
  const s = setup();
  const conta = await contaDe(s, L);
  s.separar();
  s.vincular(L, P);
  assert.equal((await s.run(json('/conta/perfil', 'PUT', { name: 'Nome' })(conta))).status, 200);
  assert.deepEqual(rows(s.raw, 'user_profiles').map((r) => r.email), [P]);
});

test('#350 POST /conta/vinculos/pedido e publicação no LinkedIn: conta trocada é recusada antes de qualquer efeito', async () => {
  const s = setup();
  const conta = await contaDe(s, L);
  s.separar();
  await conflito(await s.run(json('/conta/vinculos/pedido', 'POST', { token: TOKEN_UNIAO })(conta)), 'pedido');
  await conflito(await s.run(pedido(`/conta/certificados/${CODIGO}/publicar`, 'POST', { form: 'x', conta })), 'publicar');
  assert.deepEqual(s.enviados, []);
});

/** O mesmo pedido de L, com a sessão válida na data em que a conta vira obrigatória. */
const noCorte = (req: Request) => {
  req.headers.set('authorization', `Bearer ${TOK_CORTE}`);
  return req;
};
const SO_NA_CHEGADA = [
  { nome: 'POST /conta/vinculos/pedido', req: json('/conta/vinculos/pedido', 'POST', { token: TOKEN_UNIAO }) },
  { nome: 'POST /conta/certificados/<codigo>/publicar', req: form(`/conta/certificados/${CODIGO}/publicar`, 'POST', 'x') },
];

async function contaAusente(r: Response, nome: string) {
  assert.equal(r.status, 428, nome);
  assert.deepEqual(await r.json(), {
    ok: false, erro: 'Esta página está desatualizada. Recarregue a página e tente de novo.', codigo: 'conta_ausente',
  }, nome);
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://guifav.dev', `${nome}: a página consegue ler a recusa`);
  assert.equal(r.headers.get('cache-control'), 'no-store', nome);
}

test('#350 a conta passa a ser obrigatória em 22/01/2027, à meia-noite de Brasília', () => {
  assert.equal(new Date(CONTA_OBRIGATORIA_DESDE).toISOString(), '2027-01-22T03:00:00.000Z');
});

for (const rota of [...ROTAS, ...SO_NA_CHEGADA]) {
  test(`#350 ${rota.nome}: a partir da data, sem a conta informada é recusada sem gravar`, async () => {
    const s = setup();
    if ('semear' in rota) rota.semear?.(s.raw, s);
    const antes = s.foto();
    const vinculos = s.vinculos();
    const log = await capturaErros(async () => contaAusente(await s.run(noCorte(rota.req()), CONTA_OBRIGATORIA_DESDE), rota.nome));
    assert.deepEqual(s.foto(), antes);
    assert.deepEqual(s.vinculos(), vinculos);
    assert.deepEqual(s.enviados, []);
    assert.deepEqual(log, ['gravação recusada: conta_ausente'], 'a recusa aparece no log, sem email');
  });
}

for (const rota of ROTAS) {
  test(`#350 ${rota.nome}: um instante antes da data ainda é aceita sem a conta; a partir dela, com a conta certa`, async () => {
    const s = setup();
    rota.semear?.(s.raw, s);
    assert.equal((await s.run(noCorte(rota.req()), CONTA_OBRIGATORIA_DESDE - 1)).status, rota.ok, 'antes');
    const s2 = setup();
    rota.semear?.(s2.raw, s2);
    const conta = await contaDe(s2, L);
    assert.equal((await s2.run(noCorte(rota.req(conta)), CONTA_OBRIGATORIA_DESDE)).status, rota.ok, 'com a conta');
  });
}

test('#350 a partir da data, conta trocada continua 409, e leitura e gravação do próprio login não pedem a conta', async () => {
  const s = setup();
  const conta = await contaDe(s, L);
  const em = (req: Request) => s.run(noCorte(req), CONTA_OBRIGATORIA_DESDE);
  for (const path of ['/conta/perfil', '/conta/salvos', '/conta/vinculos', '/conta/certificados', '/conta/materiais',
    `/curso/progresso?curso=${SUTS}`]) {
    assert.equal((await em(pedido(path, 'GET'))).status, 200, path);
  }
  for (const [path, method] of [['/conta/emails', 'GET'], ['/conta/emails', 'PUT'], ['/conta/material', 'POST'], ['/identidade', 'POST']]) {
    let status = 0;
    await capturaErros(async () => { status = (await em(pedido(path, method, method === 'GET' ? {} : { corpo: {} }))).status; });
    assert.ok(status !== 428 && status !== 409, `${path}: ${status}`);
  }
  s.separar();
  await conflito(await em(json('/conta/perfil', 'PUT', { name: 'X' })(conta)), 'conta trocada');
});

test('#350 cabeçalho vazio, malformado ou com o próprio email não vale como conta', async () => {
  const s = setup();
  const conta = await contaDe(s, L);
  const antes = s.foto();
  for (const valor of ['', 'undefined', P, L, conta.toUpperCase(), conta.slice(1)]) {
    await conflito(await s.run(json('/conta/perfil', 'PUT', { name: 'X' })(valor)), JSON.stringify(valor));
  }
  assert.deepEqual(s.foto(), antes);
});

test('#350 leituras devolvem o mesmo identificador opaco para todos os logins da conta, e outro para outra conta', async () => {
  const s = setup();
  const conta = await contaDe(s, L);
  assert.match(conta, /^[0-9a-f]{64}$/);
  assert.notEqual(conta, createHash('sha256').update(P).digest('hex'), 'não é o hash simples do email');
  for (const path of ['/conta/perfil', '/conta/salvos', '/conta/vinculos', '/conta/certificados',
    `/curso/progresso?curso=${SUTS}`, `/curso/progresso?curso=${CHAT}`]) {
    for (const login of [L, P]) {
      const r = await s.run(pedido(path, 'GET', { login }));
      assert.equal(((await r.json()) as { conta?: string }).conta, conta, `${path} ${login}`);
    }
  }
  assert.notEqual(await contaDe(s, C), conta);
});

test('#350 CORS: o preflight das rotas que gravam na conta libera o cabeçalho; as que gravam no login continuam sem ele', async () => {
  const s = setup();
  const pre = async (path: string) => (await s.run(new Request(`https://insights.guifav.dev${path}`, {
    method: 'OPTIONS', headers: { origin: 'https://guifav.dev' },
  }))).headers.get('access-control-allow-headers')!.split(',').map((h) => h.trim());
  for (const path of ['/conta/perfil', '/conta/salvos', '/conta/lgpd-remocao', '/conta/vinculos', '/conta/vinculos/confirmar',
    '/conta/certificados', `/conta/certificados/${CODIGO}`, `/conta/certificados/${CODIGO}/publicar`, '/curso/progresso', '/curso/emails']) {
    const h = await pre(path);
    for (const nome of ['authorization', 'content-type', HEADER]) assert.ok(h.includes(nome), `${path}: ${nome}`);
  }
  for (const path of ['/identidade', '/linkedin/entrar']) assert.ok(!(await pre(path)).includes(HEADER), path);
});
