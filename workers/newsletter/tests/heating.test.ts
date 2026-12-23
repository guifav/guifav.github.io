// Testes do heating de contatos (épico #197, corte 1): migrações 0010 e 0011, POST /resend/webhook e a oposição (a rota /prioridade saiu em 28/11).
// Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handle, type Env } from '../src/index.ts';
import type { D1Like, D1Stmt } from '../src/conversoes.ts';
import { forgetHmac, heatingOptoutHmac } from '../src/forget.ts';
import { MAX_WEBHOOK_BODY, clickDestino, campanhaDe, mensagemDe, uaClasse } from '../src/resend-webhook.ts';
import { guardaCurso, CHATGPT } from '../src/curso-estado.ts';
import { MODELOS } from '../src/curso-email.ts';
import { handleEmail } from '../src/resposta.ts';
import { bloqueadoHmac } from '../src/bloqueio.ts';
import { d1, rows, capturaErros } from './d1.ts';

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
const SECRET = 'segredo-de-teste-com-tamanho-suficiente-0123456789';
const FORGET_KEY = 'chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789';
// Chave svix fictícia de 24 bytes em base64 (formato `whsec_` + base64).
const WEBHOOK_RAW = Buffer.from('0123456789abcdef01234567', 'utf-8');
const WEBHOOK_SECRET = `whsec_${WEBHOOK_RAW.toString('base64')}`;

const TOML = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf-8');
const tomlVar = (k: string) => TOML.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, 'm'))![1];

const FROM_SITE = 'Guilherme Favaron <insights@guifav.dev>';
const FROM_EXPERT = 'Guilherme Favaron | Expert Insights <insights@expert.guifav.dev>';

function assinarSvix(id: string, tsSec: number, body: string, rawKey: Buffer = WEBHOOK_RAW): string {
  const mac = createHmac('sha256', rawKey).update(`${id}.${tsSec}.${body}`).digest('base64');
  return `v1,${mac}`;
}

/** Altera um bit de padding inutilizado em base64 canônico com `=`/`==`: decodifica para os mesmos bytes, mas não é canônico. */
function base64NaoCanonico(b64: string): string {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const pos = b64.endsWith('==') ? b64.length - 3 : b64.endsWith('=') ? b64.length - 2 : -1;
  assert.ok(pos >= 0, `esperado base64 com padding: ${b64}`);
  const i = A.indexOf(b64[pos]);
  assert.equal(i & 1, 0, 'bit menos significativo deve ser 0 em base64 canônico com padding');
  return b64.slice(0, pos) + A[i | 1] + b64.slice(pos + 1);
}

type SetupOpts = {
  now?: number;
  webhookSecret?: string | undefined;
  heatingSiteSenders?: string | undefined;
  heatingCursos?: string | undefined;
  forgetKey?: string | undefined;
  turnstileSecret?: string | undefined;
  turnstile?: unknown;
  rlIp?: boolean;
  d1Falha?: RegExp;
  d1Mensagem?: string;
  db?: D1Like & { raw: DatabaseSync };
};

function setup(opts: SetupOpts = {}) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const rl: string[] = [];
  const db = opts.db ?? d1(opts.d1Falha, opts.d1Mensagem ?? 'D1_ERROR: falha para leitor@exemplo.com');
  const pending: Promise<unknown>[] = [];
  const waitUntil = (p: Promise<unknown>) => void pending.push(p);
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? 'GET';
    let body: unknown = init?.body;
    if (body instanceof URLSearchParams) body = Object.fromEntries(body);
    calls.push({ url, method, body });
    if (url.includes('turnstile')) {
      if (opts.turnstile instanceof Error) throw opts.turnstile;
      return Response.json(opts.turnstile ?? { success: true, hostname: 'guifav.dev' });
    }
    return new Response('inesperado', { status: 500 });
  };
  const env: Env = {
    RESEND_API_KEY: 're_teste',
    TURNSTILE_SECRET: 'turnstileSecret' in opts ? (opts.turnstileSecret as string) : 'ts_teste',
    CONFIRM_SECRET: SECRET,
    FORGET_HMAC_KEY: 'forgetKey' in opts ? (opts.forgetKey as string) : FORGET_KEY,
    RESEND_HEATING_WEBHOOK_SECRET: 'webhookSecret' in opts ? opts.webhookSecret : WEBHOOK_SECRET,
    HEATING_REMETENTES_SITE: 'heatingSiteSenders' in opts ? opts.heatingSiteSenders : tomlVar('HEATING_REMETENTES_SITE'),
    HEATING_CURSOS: 'heatingCursos' in opts ? opts.heatingCursos : tomlVar('HEATING_CURSOS'),
    FROM: tomlVar('FROM'),
    MATERIAL_FROM: tomlVar('MATERIAL_FROM'),
    REPLY_TO: tomlVar('REPLY_TO'),
    SEGMENT_ID: 'seg-1',
    TOPIC_ID: 'topic-1',
    SITE_ORIGIN: tomlVar('SITE_ORIGIN'),
    BLOG_URL: tomlVar('BLOG_URL'),
    WORKER_URL: tomlVar('WORKER_URL'),
    TURNSTILE_HOSTNAME: tomlVar('TURNSTILE_HOSTNAME'),
    RL_EMAIL: { limit: async ({ key }) => (rl.push('email:' + key), { success: true }) },
    RL_IP: { limit: async ({ key }) => (rl.push('ip:' + key), { success: opts.rlIp ?? true }) }, RL_CURSO: { limit: async () => ({ success: true }) }, RL_CONTA: { limit: async () => ({ success: true }) },
    DB: db,
    GA4_MEASUREMENT_ID: tomlVar('GA4_MEASUREMENT_ID'),
    GA4_API_SECRET: 'mp_teste_segredo',
  };
  let clock = opts.now ?? NOW;
  const run = (req: Request) => handle(req, env, { fetch: fetchFn as typeof fetch, now: () => clock, waitUntil });
  const avanca = (ms: number) => void (clock += ms);
  return { env, run, calls, rl, db: db.raw, pendentes: () => pending.length, avanca, rows: (t: string) => rows(db.raw, t) };
}

function webhookReq(
  payload: unknown,
  opts: {
    id?: string;
    tsSec?: number;
    sig?: string;
    rawBody?: string;
    extraHeaders?: Record<string, string>;
    method?: string;
  } = {},
): Request {
  const id = opts.id ?? 'msg_01JABC123456';
  const tsSec = opts.tsSec ?? Math.floor(NOW / 1000);
  const body = opts.rawBody ?? JSON.stringify(payload);
  const sig = opts.sig ?? assinarSvix(id, tsSec, body);
  return new Request('https://insights.guifav.dev/resend/webhook', {
    method: opts.method ?? 'POST',
    headers: {
      'content-type': 'application/json',
      'svix-id': id,
      'svix-timestamp': String(tsSec),
      'svix-signature': sig,
      ...opts.extraHeaders,
    },
    body: opts.method && opts.method !== 'POST' ? undefined : body,
  });
}

const loc = (r: Response) => r.headers.get('location');

// ---------------------------------------------------------------- Migração 0010 e 0011

test('M1: migração 0010 preserva table_xinfo, índices, linhas e todos os CHECKs de conversions e passa a recusar verified fora de 0 e 1', () => {
  const db = new DatabaseSync(':memory:');
  const dir = new URL('../../admin/migrations/', import.meta.url);
  const sqlFiles = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of sqlFiles.filter((f) => f < '0010_')) {
    db.exec(readFileSync(new URL(f, dir), 'utf-8'));
  }

  const lerXinfo = () =>
    JSON.parse(JSON.stringify(db.prepare('PRAGMA table_xinfo(conversions)').all())) as Array<{
      cid: number;
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
      hidden: number;
    }>;
  const lerIndices = () => {
    const lista = JSON.parse(JSON.stringify(db.prepare('PRAGMA index_list(conversions)').all())) as Array<{
      name: string;
      unique: number;
      origin: string;
      partial: number;
    }>;
    return lista
      .map((idx) => ({
        name: idx.name,
        unique: idx.unique,
        origin: idx.origin,
        partial: idx.partial,
        cols: JSON.parse(JSON.stringify(db.prepare(`PRAGMA index_info("${idx.name}")`).all())),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  };

  const xinfoAntes = lerXinfo();
  const indicesAntes = lerIndices();
  db.prepare(`INSERT INTO conversions
    (id, email, action, material, interests, occurred_at, synced_at, verified, ga_client_id, request_id, file,
     origin_channel, origin_source, utm_source, utm_medium, utm_campaign, landing_path, twenty_person_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('id-0', 'um@exemplo.com', 'material_request', 'planilha-custos-ia', '[{"id":"CUSTO_IA","rotulo":"Custo de IA"}]',
      '2026-11-26T10:00:00.000Z', null, 0, '123.456', null, null, 'busca', 'google', 'g', 'organic', 'camp', '/ferramentas/planilha-custos-ia/', null);
  db.prepare(`INSERT INTO conversions
    (id, email, action, material, interests, occurred_at, synced_at, verified, ga_client_id, request_id, file,
     origin_channel, origin_source, utm_source, utm_medium, utm_campaign, landing_path, twenty_person_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('id-1', 'dois@exemplo.com', 'newsletter_confirm', null, '[{"id":"EXPERT_INSIGHTS","rotulo":"Expert Insights"}]',
      '2026-11-26T11:00:00.000Z', '2026-11-26T11:23:00.000Z', 1, null, null, null, 'direto', null, null, null, null, '/blog/assinar/', 'person-uuid-1');

  const linhasAntes = rows(db, 'conversions');

  db.exec(readFileSync(new URL('0010_conversions_verified_check.sql', dir), 'utf-8'));

  const xinfoDepois = lerXinfo();
  const indicesDepois = lerIndices();
  assert.deepEqual(xinfoDepois, xinfoAntes);
  assert.equal(xinfoDepois.find((c) => c.name === 'verified')?.dflt_value, '1');
  assert.deepEqual(indicesDepois, indicesAntes);
  assert.deepEqual(
    indicesDepois.filter((i) => i.origin === 'c').map((i) => [i.name, i.cols.map((c: { name: string }) => c.name)]),
    [['conversions_email', ['email']], ['conversions_pending', ['synced_at']]],
  );
  assert.deepEqual(rows(db, 'conversions'), linhasAntes);

  // Default de verified continua sendo 1 quando omitido no INSERT.
  db.prepare(`INSERT INTO conversions (id, email, action, interests, occurred_at)
    VALUES ('id-def', 'def@exemplo.com', 'newsletter_confirm', '[]', '2026-11-27T12:00:00.000Z')`).run();
  assert.equal(rows(db, 'conversions').find((r) => r.id === 'id-def')?.verified, 1);

  // Prova cada CHECK depois da 0010 com uma linha inválida por coluna com CHECK.
  const checksInvalidos: Array<[string, unknown]> = [
    ['origin_channel', 'canal_invalido'],
    ['origin_source', 'fonte_invalida'],
    ['origin_source', 'facebook'],
    ['utm_source', 'MAIUSCULA'],
    ['utm_medium', 'com espaco'],
    ['utm_campaign', 'camp?query=1'],
    ['landing_path', 'sem-barra-inicial'],
    ['landing_path', '/blog//post'],
    ['twenty_person_id', 'id/invalido'],
    ['verified', 2],
    ['verified', -1],
  ];
  for (let i = 0; i < checksInvalidos.length; i++) {
    const [col, ruim] = checksInvalidos[i];
    assert.throws(
      () => db.prepare(`INSERT INTO conversions (id, email, action, interests, occurred_at, ${col})
        VALUES (?, 'tres@exemplo.com', 'material_request', '[]', '2026-11-27T12:00:00.000Z', ?)`).run(`bad-${col}-${i}`, ruim as never),
      /CHECK constraint failed/,
      `${col}=${String(ruim)}`,
    );
  }
});

test('M2: migração 0010 falha sem perder a tabela original se houver linha com verified = 2 antes dela', () => {
  const db = new DatabaseSync(':memory:');
  const dir = new URL('../../admin/migrations/', import.meta.url);
  const sqlFiles = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of sqlFiles.filter((f) => f < '0010_')) {
    db.exec(readFileSync(new URL(f, dir), 'utf-8'));
  }

  db.prepare(`INSERT INTO conversions (id, email, action, interests, occurred_at, verified)
    VALUES ('ok-1', 'ok@exemplo.com', 'newsletter_confirm', '[]', '2026-11-26T10:00:00.000Z', 1)`).run();
  db.prepare(`INSERT INTO conversions (id, email, action, interests, occurred_at, verified)
    VALUES ('bad-2', 'bad@exemplo.com', 'material_request', '[]', '2026-11-26T10:01:00.000Z', 2)`).run();

  assert.throws(
    () => db.exec(readFileSync(new URL('0010_conversions_verified_check.sql', dir), 'utf-8')),
    /CHECK constraint failed/,
  );

  // A tabela conversions original permanece inteira com as duas linhas.
  const restantes = rows(db, 'conversions');
  assert.equal(restantes.length, 2);
  assert.deepEqual(restantes.map((r) => [r.id, r.verified]), [['ok-1', 1], ['bad-2', 2]]);
});

test('M3: migração 0011 aplica CHECKs de context, PK composta (context, email) e índices em engagement_events, heating e heating_optout', () => {
  const db = d1().raw;
  const iso = '2026-11-27T12:00:00.000Z';

  // engagement_events: contextos válidos (`site` e `curso:<slug>` com 1..64 chars de [a-z0-9-] começando por letra/número) passam.
  const contextosValidos = ['site', 'curso:a', 'curso:0', 'curso:chatgpt-no-dia-a-dia', `curso:${'a'.repeat(64)}`, 'curso:a--b-1'];
  for (let i = 0; i < contextosValidos.length; i++) {
    db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at)
      VALUES (?, ?, 'leitor@exemplo.com', 'email_aberto', 'resend', 'email_123', ?, ?)`).run(`rs:ok_${i}`, contextosValidos[i], iso, iso);
  }
  const contextosInvalidos = [
    '',
    'SITE',
    'curso',
    'curso:',
    'curso:-abc',
    'curso:Abc',
    'curso:abcDef',
    'curso:abc_def',
    'curso:abc:def',
    'curso:abc.def',
    'curso:abc def',
    `curso:${'a'.repeat(65)}`,
    'outro:abc',
  ];
  for (let i = 0; i < contextosInvalidos.length; i++) {
    const ruim = contextosInvalidos[i];
    assert.throws(
      () => db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at)
        VALUES (?, ?, 'leitor@exemplo.com', 'email_aberto', 'resend', null, ?, ?)`).run(`rs:badctx_${i}`, ruim, iso, iso),
      /CHECK/,
      `engagement_events context=${ruim}`,
    );
    assert.throws(
      () => db.prepare(`INSERT INTO heating (context, email, score, band, signals, computed_at)
        VALUES (?, 'ctx@exemplo.com', 50, 'morno', '[]', ?)`).run(ruim, iso),
      /CHECK/,
      `heating context=${ruim}`,
    );
  }

  // Outros CHECKs de engagement_events: sinal fora da lista, fonte, email maiúsculo, id/ref fora do GLOB e data fora do formato são recusados.
  assert.throws(() => db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at)
    VALUES ('id-2', 'site', 'Leitor@exemplo.com', 'email_aberto', 'resend', null, ?, ?)`).run(iso, iso), /CHECK/);
  assert.throws(() => db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at)
    VALUES ('id-3', 'site', 'leitor@exemplo.com', 'sinal_falso', 'resend', null, ?, ?)`).run(iso, iso), /CHECK/);
  assert.throws(() => db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at)
    VALUES ('id-4', 'site', 'leitor@exemplo.com', 'email_aberto', 'outra', null, ?, ?)`).run(iso, iso), /CHECK/);
  assert.throws(() => db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at)
    VALUES ('id/ruim', 'site', 'leitor@exemplo.com', 'email_aberto', 'resend', null, ?, ?)`).run(iso, iso), /CHECK/);
  assert.throws(() => db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at)
    VALUES ('id-ref-ruim', 'site', 'leitor@exemplo.com', 'email_aberto', 'resend', 'ref/invalida', ?, ?)`).run(iso, iso), /CHECK/);
  assert.throws(() => db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at)
    VALUES ('id-5', 'site', 'leitor@exemplo.com', 'email_aberto', 'resend', null, '2026-11-27T12:00:00Z', ?)`).run(iso), /CHECK/);

  // heating: dois contextos para o mesmo email coexistem (PK composta), mas repetir o mesmo (context, email) falha.
  db.prepare(`INSERT INTO heating (context, email, score, band, signals, computed_at, twenty_person_id)
    VALUES ('site', 'leitor@exemplo.com', 75, 'quente', '["site_agende","email_clicado"]', ?, 'uuid-123')`).run(iso);
  db.prepare(`INSERT INTO heating (context, email, score, band, signals, computed_at, twenty_person_id)
    VALUES ('curso:chatgpt-no-dia-a-dia', 'leitor@exemplo.com', 40, 'morno', '["curso_aula"]', ?, 'uuid-123')`).run(iso);
  assert.equal(rows(db, 'heating').length, 2);
  assert.throws(() => db.prepare(`INSERT INTO heating (context, email, score, band, signals, computed_at)
    VALUES ('site', 'leitor@exemplo.com', 10, 'frio', '[]', ?)`).run(iso), /UNIQUE|PRIMARY KEY/);

  // Outros CHECKs de heating: email maiúsculo, score 0..100, band, json_valid(signals) <= 2000, twenty_person_id.
  assert.throws(() => db.prepare(`INSERT INTO heating (context, email, score, band, signals, computed_at)
    VALUES ('site', 'Leitor@exemplo.com', 50, 'morno', '[]', ?)`).run(iso), /CHECK/);
  assert.throws(() => db.prepare(`INSERT INTO heating (context, email, score, band, signals, computed_at)
    VALUES ('site', 'a@b.co', 101, 'quente', '[]', ?)`).run(iso), /CHECK/);
  assert.throws(() => db.prepare(`INSERT INTO heating (context, email, score, band, signals, computed_at)
    VALUES ('site', 'a@b.co', 50, 'fervendo', '[]', ?)`).run(iso), /CHECK/);
  assert.throws(() => db.prepare(`INSERT INTO heating (context, email, score, band, signals, computed_at)
    VALUES ('site', 'a@b.co', 50, 'morno', 'nao-json', ?)`).run(iso), /CHECK/);
  assert.throws(() => db.prepare(`INSERT INTO heating (context, email, score, band, signals, computed_at, twenty_person_id)
    VALUES ('site', 'a@b.co', 50, 'morno', '[]', ?, 'id/invalido')`).run(iso), /CHECK/);

  // heating_optout: 64 hex minúsculos e ISO UTC com ms (sem contexto: vale para todos).
  db.prepare('INSERT INTO heating_optout (email_hmac, opted_out_at) VALUES (?, ?)').run('a'.repeat(64), iso);
  assert.throws(() => db.prepare('INSERT INTO heating_optout (email_hmac, opted_out_at) VALUES (?, ?)').run('A'.repeat(64), iso), /CHECK/);
  assert.throws(() => db.prepare('INSERT INTO heating_optout (email_hmac, opted_out_at) VALUES (?, ?)').run('b'.repeat(64), '2026-11-27'), /CHECK/);

  // Índices esperados para leitura do job por contexto e DELETE por email.
  const idxEvents = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'engagement_events' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>).map((i) => i.name);
  // A 0020 (#250) acrescenta os índices parciais de `campanha` e `mensagem`.
  assert.deepEqual(idxEvents, ['engagement_events_campanha', 'engagement_events_context_email_occurred', 'engagement_events_email',
    'engagement_events_mensagem', 'engagement_events_signal_ref']);
  const idxHeating = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'heating' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>).map((i) => i.name);
  assert.deepEqual(idxHeating, ['heating_context_score_email', 'heating_email']);
});

// ---------------------------------------------------------------- HMAC com prefixo separado

test('H1: heatingOptoutHmac usa prefixo próprio e nunca coincide com forgetHmac', async () => {
  const hForget = await forgetHmac('leitor@exemplo.com', FORGET_KEY);
  const hOptout = await heatingOptoutHmac('leitor@exemplo.com', FORGET_KEY);
  assert.notEqual(hOptout, hForget);
  assert.equal(hOptout, await heatingOptoutHmac('  LEITOR@EXEMPLO.COM ', FORGET_KEY));
  assert.equal(
    hOptout,
    createHmac('sha256', FORGET_KEY).update('heating-optout-v1\nleitor@exemplo.com').digest('hex'),
  );
});

// ---------------------------------------------------------------- POST /resend/webhook

test('W1: assinatura válida grava os quatro tipos mapeados de forma síncrona (sem waitUntil)', async () => {
  const s = setup();
  const casos: Array<[string, string, Record<string, unknown>]> = [
    ['email.delivered', 'email_entregue', { email_id: 'em_del_1', from: FROM_SITE, to: ['Leitor@Exemplo.com'] }],
    ['email.opened', 'email_aberto', { email_id: 'em_open_1', from: FROM_EXPERT, to: 'leitor@exemplo.com' }],
    ['email.clicked', 'email_clicado', { email_id: 'em_click_1', from: FROM_SITE, to: ['leitor@exemplo.com'], click: { link: 'https://guifav.dev/blog/artigo/?utm_source=email' } }],
    ['email.complained', 'email_spam', { email_id: 'em_spam_1', from: FROM_EXPERT, to: ['leitor@exemplo.com'] }],
  ];
  for (let i = 0; i < casos.length; i++) {
    const [type, expectedSignal, data] = casos[i];
    const svixId = `msg_teste_${i}`;
    const r = await s.run(webhookReq({ type, created_at: '2026-11-27T08:59:10.123456-03:00', data }, { id: svixId }));
    assert.equal(r.status, 200, type);
    assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
    assert.equal(s.pendentes(), 0, 'gravação do webhook deve ser síncrona, fora de waitUntil');
    const todas = s.rows('engagement_events');
    assert.equal(todas.length, i + 1);
    const linha = todas[i];
    assert.deepEqual(linha, {
      id: `rs:${createHash('sha256').update(`${svixId}\nleitor@exemplo.com`).digest('hex')}`,
      context: 'site',
      email: 'leitor@exemplo.com',
      signal: expectedSignal,
      source: 'resend',
      ref: data.email_id,
      occurred_at: '2026-11-27T11:59:10.123Z',
      recorded_at: new Date(NOW).toISOString(),
      // Só o clique grava o destino (issue #226), sem a consulta do link.
      link: type === 'email.clicked' ? 'https://guifav.dev/blog/artigo/' : null,
      // Sem broadcast_id/message_id no payload: nulos; o clique sem user agent fica `desconhecido` (#250).
      campanha: null,
      mensagem: null,
      ua_classe: type === 'email.clicked' ? 'desconhecido' : null,
    });
  }
});

test('W21: destino do clique (#226): esquema, host e caminho, sem consulta, fragmento nem usuário; nulo com @ no caminho', () => {
  const casos: Array<[string, string | null]> = [
    ['https://guifav.dev/blog/artigo/?utm_source=expert-insights&utm_campaign=x', 'https://guifav.dev/blog/artigo/'],
    ['https://www.science.org/doi/10.1126/science.adh2586', 'https://www.science.org/doi/10.1126/science.adh2586'],
    ['https://WWW.LinkedIn.com/newsletters/o-cto-na-mesa-7085701437812281345#topo', 'https://www.linkedin.com/newsletters/o-cto-na-mesa-7085701437812281345'],
    ['https://user:senha@guifav.dev/x', 'https://guifav.dev/x'],
    ['http://exemplo.com:8080/a b', 'http://exemplo.com:8080/a%20b'],
    ['https://bücher.de/ação', 'https://xn--bcher-kva.de/a%C3%A7%C3%A3o'],
    ['https://guifav.dev', 'https://guifav.dev/'],
    ['https://insights.guifav.dev/material/download?f=abc&t=token', 'https://insights.guifav.dev/material/download'],
    ['https://exemplo.com/perfil/leitor@exemplo.com', null],
    ['https://exemplo.com/perfil/leitor%40exemplo.com', null],
    ['https://exemplo.com/%E0%A4%A', 'https://exemplo.com/%E0%A4%A'],
    ['https://exemplo.com/' + 'a'.repeat(2100), null],
    ['mailto:contato@guifav.dev', null],
    ['ftp://exemplo.com/x', null],
    ['nao-e-url', null],
    // r1 do #227: abaixo do mínimo do CHECK da 0017 (10) e @ codificado junto de % inválido ou codificado de novo.
    ['http://a', null],
    ['http://ab', 'http://ab/'],
    ['https://exemplo.com/50%/perfil/leitor%40exemplo.com', null],
    ['https://exemplo.com/%E0%A4%A/leitor%40exemplo.com', null],
    ['https://exemplo.com/perfil/leitor%2540exemplo.com', null],
    ['https://exemplo.com/perfil/leitor%252540exemplo.com', null],
    ['https://exemplo.com/perfil/leitor%2a40exemplo.com', 'https://exemplo.com/perfil/leitor%2a40exemplo.com'],
    // r2 do #227: dígitos do %40 também codificados, e codificação aninhada além do limite de voltas.
    ['https://exemplo.com/u/leitor%25%34%30exemplo.com', null],
    ['https://exemplo.com/u/leitor%25%32%35%34%30exemplo.com', null],
    ['https://exemplo.com/u/leitor%2525252525252540exemplo.com', null],
    ['https://exemplo.com/100%25/relatorio', 'https://exemplo.com/100%25/relatorio'],
    ['https://exemplo.com/a%25252541', 'https://exemplo.com/a%25252541'],
  ];
  for (const [link, esperado] of casos) assert.equal(clickDestino(link), esperado, link);
});

test('W22: clique com destino nulo (caminho com @) ainda grava o sinal, com link nulo', async () => {
  const s = setup();
  const r = await s.run(webhookReq({
    type: 'email.clicked',
    created_at: '2026-11-27T12:00:00.000Z',
    data: { email_id: 'em_click_at', from: FROM_EXPERT, to: ['leitor@exemplo.com'], click: { link: 'https://exemplo.com/u/leitor@exemplo.com?x=1' } },
  }, { id: 'msg_at_1' }));
  assert.equal(r.status, 200);
  const [linha] = s.rows('engagement_events');
  assert.equal(linha.signal, 'email_clicado');
  assert.equal(linha.link, null);
  assert.ok(!JSON.stringify(linha).includes('exemplo.com/u'));
});

test('W23: clique com destino curto demais para o CHECK da 0017 responde 200 e grava o sinal com link nulo', async () => {
  const s = setup();
  const r = await s.run(webhookReq({
    type: 'email.clicked',
    created_at: '2026-11-27T12:00:00.000Z',
    data: { email_id: 'em_click_curto', from: FROM_EXPERT, to: ['leitor@exemplo.com'], click: { link: 'http://a' } },
  }, { id: 'msg_curto_1' }));
  assert.equal(r.status, 200);
  const [linha] = s.rows('engagement_events');
  assert.equal(linha.signal, 'email_clicado');
  assert.equal(linha.link, null);
});

test('M4: migração 0017 adiciona engagement_events.link nula e o CHECK recusa consulta, fragmento, @, não ASCII e outro esquema', () => {
  const s = setup();
  const db = s.db;
  const col = (db.prepare("SELECT name, type, \"notnull\" AS nn, dflt_value AS d FROM pragma_table_info('engagement_events') WHERE name = 'link'").all() as Array<Record<string, unknown>>)[0];
  assert.deepEqual({ ...col }, { name: 'link', type: 'TEXT', nn: 0, d: null });
  const ins = db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at, link)
    VALUES (?, 'site', 'a@b.co', 'email_clicado', 'resend', 'em1', '2026-11-27T12:00:00.000Z', '2026-11-27T12:00:00.000Z', ?)`);
  let n = 0;
  for (const ok of [null, 'https://guifav.dev/', 'http://exemplo.com:8080/a%20b']) ins.run(`ok${n++}`, ok);
  for (const ruim of ['https://guifav.dev/?a=1', 'https://guifav.dev/#x', 'https://exemplo.com/a@b', 'https://exemplo.com/ação',
    'https://exemplo.com/a b', 'ftp://exemplo.com/x', 'https://', 'https://' + 'a'.repeat(2050), 'javascript:alert(1)']) {
    assert.throws(() => ins.run(`ruim${n++}`, ruim), /CHECK constraint failed/, ruim);
  }
});

test('W2: múltiplas assinaturas em svix-signature (rotação): aceita até 16 quando qualquer v1 bate e recusa acima de 16', async () => {
  const s = setup();
  const body = JSON.stringify({ type: 'email.opened', created_at: '2026-11-27T12:00:00.000Z', data: { email_id: 'em_rot', from: FROM_SITE, to: ['a@b.com'] } });
  const ts = Math.floor(NOW / 1000);
  const valida = assinarSvix('msg_rot_1', ts, body);
  const outra = assinarSvix('msg_rot_1', ts, body, Buffer.from('ffffffffffffffffffffffff', 'utf-8'));
  const r = await s.run(webhookReq(null, { id: 'msg_rot_1', tsSec: ts, rawBody: body, sig: `v2,AAAA ${outra} ${valida}` }));
  assert.equal(r.status, 200);
  assert.equal(s.rows('engagement_events').length, 1);

  // Exatamente 16 assinaturas (a última válida): aceita.
  const valida16 = assinarSvix('msg_rot_16', ts, body);
  const sig16 = [...Array(15).fill(outra), valida16].join(' ');
  const r16 = await s.run(webhookReq(null, { id: 'msg_rot_16', tsSec: ts, rawBody: body, sig: sig16 }));
  assert.equal(r16.status, 200);
  assert.equal(s.rows('engagement_events').length, 2);

  // Mais de 16 assinaturas (17, mesmo contendo a assinatura válida): recusa com 401.
  const valida17 = assinarSvix('msg_rot_17', ts, body);
  const sig17 = [valida17, ...Array(16).fill(outra)].join(' ');
  const r17 = await s.run(webhookReq(null, { id: 'msg_rot_17', tsSec: ts, rawBody: body, sig: sig17 }));
  assert.equal(r17.status, 401);
  assert.equal(s.rows('engagement_events').length, 2);
});

test('W3: assinatura errada, base64 não canônico na assinatura, timestamp fora da janela e svix-id inválido devolvem 401 sem gravar', async () => {
  const s = setup();
  const payload = { type: 'email.opened', created_at: '2026-11-27T12:00:00.000Z', data: { email_id: 'em_1', from: FROM_SITE, to: ['a@b.com'] } };
  const tsNow = Math.floor(NOW / 1000);
  const raw = JSON.stringify(payload);

  // Assinatura errada
  assert.equal((await s.run(webhookReq(payload, { sig: assinarSvix('msg_1', tsNow, raw, Buffer.from('chave-errada-0123456789a', 'utf-8')) }))).status, 401);
  // Base64 não canônico na assinatura (decodifica para os mesmos 32 bytes do HMAC válido, mas falha a checagem canônica)
  const macCanonico = createHmac('sha256', WEBHOOK_RAW).update(`msg_b64.${tsNow}.${raw}`).digest('base64');
  const macNaoCanonico = base64NaoCanonico(macCanonico);
  assert.ok(Buffer.from(macNaoCanonico, 'base64').equals(Buffer.from(macCanonico, 'base64')));
  assert.equal((await s.run(webhookReq(null, { id: 'msg_b64', tsSec: tsNow, rawBody: raw, sig: `v1,${macNaoCanonico}` }))).status, 401);
  // Prefixo v2 com base64 válido do HMAC certo é recusado (o prefixo v1, é obrigatório)
  assert.equal((await s.run(webhookReq(null, { id: 'msg_b64', tsSec: tsNow, rawBody: raw, sig: `v2,${macCanonico}` }))).status, 401);
  // Sem header svix-signature
  assert.equal((await s.run(webhookReq(payload, { sig: '' }))).status, 401);
  // Timestamp 5 min + 1 s no passado e no futuro
  assert.equal((await s.run(webhookReq(payload, { tsSec: tsNow - 301 }))).status, 401);
  assert.equal((await s.run(webhookReq(payload, { tsSec: tsNow + 301 }))).status, 401);
  // svix-id inválido (espaço, barra, longo demais)
  for (const badId of ['msg/1', 'msg 1', 'x'.repeat(101), 'msg:1']) {
    assert.equal((await s.run(webhookReq(payload, { id: badId }))).status, 401, badId);
  }
  assert.equal(s.rows('engagement_events').length, 0);

  // No limite exato da janela (300 s) ainda passa.
  assert.equal((await s.run(webhookReq(payload, { id: 'msg_lim_pass', tsSec: tsNow - 300 }))).status, 200);
  assert.equal((await s.run(webhookReq(payload, { id: 'msg_lim_fut', tsSec: tsNow + 300 }))).status, 200);
  assert.equal(s.rows('engagement_events').length, 2);
});

test('W4: segredo ausente, fora do formato ou base64 não canônico devolve 503 sem ler o corpo', async () => {
  // Chave de 20 bytes (20 % 3 !== 0 -> padding `=`) para testar base64 canônico vs não canônico.
  const chave20 = Buffer.from('0123456789abcdefghij', 'utf-8');
  const chave20B64 = chave20.toString('base64');
  const chave20NaoCanonica = base64NaoCanonico(chave20B64);
  assert.ok(Buffer.from(chave20NaoCanonica, 'base64').equals(chave20));

  for (const badSecret of [undefined, '', 'sem-prefixo-01234567890123456789', 'whsec_', 'whsec_!!!', 'whsec_AAAA', `whsec_${chave20NaoCanonica}`]) {
    const s = setup({ webhookSecret: badSecret });
    let leuCorpo = false;
    const stream = new ReadableStream({
      pull(controller) {
        leuCorpo = true;
        controller.enqueue(new TextEncoder().encode('{}'));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const req = new Request('https://insights.guifav.dev/resend/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit);
    const r = await s.run(req);
    assert.equal(r.status, 503, String(badSecret));
    assert.equal(await r.text(), 'webhook não configurado');
    assert.equal(leuCorpo, false, `não deve ler o corpo com segredo=${String(badSecret)}`);
    assert.equal(req.bodyUsed, false, `bodyUsed deve continuar false com segredo=${String(badSecret)}`);
    assert.equal(s.rows('engagement_events').length, 0);
  }

  // A mesma chave de 20 bytes em base64 canônico funciona normalmente.
  const sOk = setup({ webhookSecret: `whsec_${chave20B64}` });
  const bodyOk = JSON.stringify({ type: 'email.delivered', created_at: '2026-11-27T12:00:00.000Z', data: { email_id: 'em_20', from: FROM_SITE, to: ['a@b.com'] } });
  const ts = Math.floor(NOW / 1000);
  const rOk = await sOk.run(webhookReq(null, { id: 'msg_20_ok', tsSec: ts, rawBody: bodyOk, sig: assinarSvix('msg_20_ok', ts, bodyOk, chave20) }));
  assert.equal(rOk.status, 200);
  assert.equal(sOk.rows('engagement_events').length, 1);
});

test('W5: método diferente de POST devolve 405 com allow: POST', async () => {
  const s = setup();
  for (const method of ['GET', 'PUT', 'HEAD']) {
    const r = await s.run(new Request('https://insights.guifav.dev/resend/webhook', { method }));
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.get('allow'), 'POST', method);
  }
});

test('W6: reentrega com o mesmo svix-id não duplica', async () => {
  const s = setup();
  const payload = { type: 'email.delivered', created_at: '2026-11-27T12:00:00.000Z', data: { email_id: 'em_dup', from: FROM_SITE, to: ['leitor@exemplo.com'] } };
  const r1 = await s.run(webhookReq(payload, { id: 'msg_mesmo' }));
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { ok: true, gravados: 1 });
  s.avanca(10_000);
  const r2 = await s.run(webhookReq(payload, { id: 'msg_mesmo', tsSec: Math.floor((NOW + 10_000) / 1000) }));
  assert.equal(r2.status, 200);
  assert.deepEqual(await r2.json(), { ok: true, gravados: 0 });
  const todas = s.rows('engagement_events');
  assert.equal(todas.length, 1);
  assert.equal(todas[0].recorded_at, new Date(NOW).toISOString());
});

test('W7: vários destinatários: entrega e spam gravam por destinatário (pulando inválidos sem logar email), abertura e clique são ignorados', async () => {
  const s = setup();
  const payload = {
    type: 'email.delivered',
    created_at: '2026-11-27T12:00:00.000Z',
    data: { email_id: 'em_multi', from: FROM_SITE, to: ['Um@Exemplo.com', 'dois@exemplo.com', 'um@exemplo.com', 'invalido-sem-arroba', 'ruim@segredo.local\nbcc'] },
  };
  let r!: Response;
  const erros = await capturaErros(async () => {
    r = await s.run(webhookReq(payload, { id: 'msg_multi' }));
  });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, gravados: 2 });
  assert.deepEqual(s.rows('engagement_events').map((x) => x.email), ['um@exemplo.com', 'dois@exemplo.com']);
  assert.equal(erros.length, 1);
  assert.match(erros[0], /2 destinatário/);
  assert.ok(!erros[0].includes('segredo.local'), erros[0]);
  assert.ok(!erros[0].includes('invalido-sem-arroba'), erros[0]);

  // Spam (email.complained) também continua gravando por destinatário.
  const rSpam = await s.run(webhookReq({
    type: 'email.complained',
    created_at: '2026-11-27T12:00:00.000Z',
    data: { email_id: 'em_multi_spam', from: FROM_SITE, to: ['um@exemplo.com', 'dois@exemplo.com'] },
  }, { id: 'msg_multi_spam' }));
  assert.equal(rSpam.status, 200);
  assert.deepEqual(await rSpam.json(), { ok: true, gravados: 2 });
  assert.equal(s.rows('engagement_events').length, 4);

  // Abertura e clique só gravam quando a lista `to` inteira tem exatamente um item (contando inválidos e repetidos).
  for (const [idPrefix, to] of [
    ['multi', ['um@exemplo.com', 'dois@exemplo.com']],
    ['com_invalido', ['um@exemplo.com', 'Dois <dois@exemplo.com>']],
    ['repetido', ['Um@Exemplo.com', 'um@exemplo.com']],
  ] as const) {
    const rOpen = await s.run(webhookReq({
      type: 'email.opened',
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: `em_open_${idPrefix}`, from: FROM_SITE, to },
    }, { id: `msg_open_${idPrefix}` }));
    assert.equal(rOpen.status, 200, idPrefix);
    assert.deepEqual(await rOpen.json(), { ok: true, ignorado: 'varios_destinatarios' }, idPrefix);

    const rClick = await s.run(webhookReq({
      type: 'email.clicked',
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: `em_click_${idPrefix}`, from: FROM_SITE, to, click: { link: 'https://guifav.dev/blog/post/' } },
    }, { id: `msg_click_${idPrefix}` }));
    assert.equal(rClick.status, 200, idPrefix);
    assert.deepEqual(await rClick.json(), { ok: true, ignorado: 'varios_destinatarios' }, idPrefix);
  }
  assert.equal(s.rows('engagement_events').length, 4);

  // Com exatamente 1 item válido em `to`, abertura volta a gravar normalmente.
  const rOpenUnico = await s.run(webhookReq({
    type: 'email.opened',
    created_at: '2026-11-27T12:00:00.000Z',
    data: { email_id: 'em_open_unico', from: FROM_SITE, to: ['Um@Exemplo.com'] },
  }, { id: 'msg_open_unico' }));
  assert.equal(rOpenUnico.status, 200);
  assert.deepEqual(await rOpenUnico.json(), { ok: true, gravados: 1 });
  assert.equal(s.rows('engagement_events').length, 5);
});

test('W8: cliques de descadastro, /prioridade (inclusive percent-encoded e host com ponto final) e URL inválida são ignorados com 200 sem gravar', async () => {
  const s = setup();
  const linksIgnorados: Array<[string, string]> = [
    ['https://resend.com/unsubscribe/abc', 'descadastro'],
    ['https://resend.com./u/123', 'descadastro'],
    ['https://links.resend.com/u/123', 'descadastro'],
    ['https://links.resend.com./u/123', 'descadastro'],
    ['https://track.resend.dev/x', 'descadastro'],
    ['https://resend.dev./x', 'descadastro'],
    ['https://guifav.dev/blog/UNSUBSCRIBE/1', 'descadastro'],
    ['https://guifav.dev/blog/%75nsubscribe/1', 'descadastro'],
    ['https://guifav.dev/descadastrar/', 'descadastro'],
    ['https://guifav.dev/prioridade', 'oposicao'],
    ['https://guifav.dev/prioridade/', 'oposicao'],
    ['https://guifav.dev/PRIORIDADE/?utm=1', 'oposicao'],
    ['https://guifav.dev/%70rioridade', 'oposicao'],
    ['https://guifav.dev/%70rioridade/', 'oposicao'],
    ['https://guifav.dev./prioridade', 'oposicao'],
    ['https://insights.guifav.dev/prioridade', 'oposicao'],
    ['https://insights.guifav.dev/%70rioridade', 'oposicao'],
    ['https://insights.guifav.dev/confirm?e=x&x=1&o=a&l=radar&s=y', 'confirmacao'],
    ['https://insights.guifav.dev/CONFIRM?e=x', 'confirmacao'],
    ['https://insights.guifav.dev/%63onfirm?e=x', 'confirmacao'],
    ['https://insights.guifav.dev./confirm?e=x', 'confirmacao'],
    ['mailto:contact@guifav.dev', 'link_invalido'],
    ['javascript:alert(1)', 'link_invalido'],
    ['nao-e-url', 'link_invalido'],
    ['', 'link_invalido'],
  ];
  for (let i = 0; i < linksIgnorados.length; i++) {
    const [link, motivoEsperado] = linksIgnorados[i];
    const r = await s.run(webhookReq({
      type: 'email.clicked',
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: 'em_click', from: FROM_SITE, to: ['leitor@exemplo.com'], click: { link } },
    }, { id: `msg_ign_${i}` }));
    assert.equal(r.status, 200, link);
    assert.deepEqual(await r.json(), { ok: true, ignorado: motivoEsperado }, link);
  }
  assert.equal(s.rows('engagement_events').length, 0);

  // Links parecidos mas legítimos continuam pontuando.
  for (const [i, link] of ['https://notresend.com/artigo', 'https://guifav.dev/blog/prioridades/'].entries()) {
    const r = await s.run(webhookReq({
      type: 'email.clicked',
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: 'em_click_ok', from: FROM_SITE, to: ['leitor@exemplo.com'], click: { link } },
    }, { id: `msg_ok_${i}` }));
    assert.equal(r.status, 200, link);
  }
  assert.equal(s.rows('engagement_events').length, 2);
});

test('W9: tipo que não interessa (inclusive propriedades do Object.prototype) responde 200 com ignorado sem gravar', async () => {
  const s = setup();
  for (const [i, type] of ['email.sent', 'toString', 'constructor', '__proto__'].entries()) {
    const r = await s.run(webhookReq({
      type,
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: `em_ign_${i}`, from: FROM_SITE, to: ['leitor@exemplo.com'] },
    }, { id: `msg_ign_type_${i}` }));
    assert.equal(r.status, 200, type);
    assert.deepEqual(await r.json(), { ok: true, ignorado: type }, type);
  }
  assert.equal(s.rows('engagement_events').length, 0);
});

test('W10: corpo maior que 64 KiB devolve 413 (com Content-Length sem ler o corpo e em streaming sem Content-Length)', async () => {
  const s = setup();
  const grande = 'x'.repeat(MAX_WEBHOOK_BODY + 1);
  assert.equal((await s.run(webhookReq(null, { rawBody: grande }))).status, 413);

  // Content-Length acima de 64 KiB é recusado sem ler o corpo.
  let leuCorpo = false;
  const streamNaoLido = new ReadableStream({
    pull(controller) {
      leuCorpo = true;
      controller.enqueue(new TextEncoder().encode('{}'));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const reqClGrande = new Request('https://insights.guifav.dev/resend/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(MAX_WEBHOOK_BODY + 1),
    },
    body: streamNaoLido,
    duplex: 'half',
  } as RequestInit);
  assert.equal((await s.run(reqClGrande)).status, 413);
  assert.equal(leuCorpo, false, 'não deve ler o corpo quando Content-Length já excede 64 KiB');
  assert.equal(reqClGrande.bodyUsed, false, 'bodyUsed deve continuar false quando Content-Length já excede 64 KiB');

  // Streaming sem content-length também barra ao passar de 64 KiB.
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('a'.repeat(40_000)));
      c.enqueue(new TextEncoder().encode('b'.repeat(30_000)));
      c.close();
    },
  });
  const reqStream = new Request('https://insights.guifav.dev/resend/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: stream,
    duplex: 'half',
  } as RequestInit);
  assert.equal((await s.run(reqStream)).status, 413);
  assert.equal(s.rows('engagement_events').length, 0);
});

test('W11: corpo com UTF-8 inválido, JSON inválido e campos fora do formato (inclusive to vazio ou só espaços) devolvem 400 sem gravar', async () => {
  const s = setup();
  // UTF-8 inválido no corpo -> 400
  const reqUtf8Ruim = new Request('https://insights.guifav.dev/resend/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: new Uint8Array([0xff, 0xfe, 0x80]),
  });
  assert.equal((await s.run(reqUtf8Ruim)).status, 400, 'utf8 inválido');

  const invalidos: Array<[string, string]> = [
    ['json quebrado', '{nao-json'],
    ['array na raiz', '[]'],
    ['sem type', JSON.stringify({ created_at: '2026-11-27T12:00:00.000Z', data: {} })],
    ['data inválida', JSON.stringify({ type: 'email.opened', created_at: 'ontem', data: { email_id: 'e1', from: FROM_SITE, to: ['a@b.com'] } })],
    ['data inexistente', JSON.stringify({ type: 'email.opened', created_at: '2026-02-30T12:00:00Z', data: { email_id: 'e1', from: FROM_SITE, to: ['a@b.com'] } })],
    ['email_id inválido', JSON.stringify({ type: 'email.opened', created_at: '2026-11-27T12:00:00Z', data: { email_id: 'id com espaco', from: FROM_SITE, to: ['a@b.com'] } })],
    ['to array vazio', JSON.stringify({ type: 'email.opened', created_at: '2026-11-27T12:00:00Z', data: { email_id: 'e1', from: FROM_SITE, to: [] } })],
    ['to string vazia', JSON.stringify({ type: 'email.opened', created_at: '2026-11-27T12:00:00Z', data: { email_id: 'e1', from: FROM_SITE, to: '' } })],
    ['to só espaços', JSON.stringify({ type: 'email.opened', created_at: '2026-11-27T12:00:00Z', data: { email_id: 'e1', from: FROM_SITE, to: '   \t ' } })],
    ['to não string', JSON.stringify({ type: 'email.opened', created_at: '2026-11-27T12:00:00Z', data: { email_id: 'e1', from: FROM_SITE, to: [123] } })],
    ['clique sem click.link', JSON.stringify({ type: 'email.clicked', created_at: '2026-11-27T12:00:00Z', data: { email_id: 'e1', from: FROM_SITE, to: ['a@b.com'] } })],
  ];
  for (const [nome, rawBody] of invalidos) {
    const r = await s.run(webhookReq(null, { rawBody }));
    assert.equal(r.status, 400, nome);
  }
  assert.equal(s.rows('engagement_events').length, 0);
});

test('W12: email com oposição em heating_optout não grava (200), enquanto outro destinatário do mesmo envio grava', async () => {
  const s = setup();
  const hmac = await heatingOptoutHmac('oposto@exemplo.com', FORGET_KEY);
  s.db.prepare('INSERT INTO heating_optout (email_hmac, opted_out_at) VALUES (?, ?)').run(hmac, new Date(NOW).toISOString());

  const r = await s.run(webhookReq({
    type: 'email.delivered',
    created_at: '2026-11-27T12:00:00.000Z',
    data: { email_id: 'em_opt', from: FROM_SITE, to: ['oposto@exemplo.com', 'ativo@exemplo.com'] },
  }, { id: 'msg_opt_1' }));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  assert.deepEqual(s.rows('engagement_events').map((x) => x.email), ['ativo@exemplo.com']);

  // Abertura de destinatário único com oposição também não grava.
  const rOpen = await s.run(webhookReq({
    type: 'email.opened',
    created_at: '2026-11-27T12:00:00.000Z',
    data: { email_id: 'em_opt_open', from: FROM_SITE, to: ['oposto@exemplo.com'] },
  }, { id: 'msg_opt_2' }));
  assert.equal(rOpen.status, 200);
  assert.deepEqual(await rOpen.json(), { ok: true, gravados: 0 });
  assert.deepEqual(s.rows('engagement_events').map((x) => x.email), ['ativo@exemplo.com']);
});

test('W13: falha do D1 no webhook devolve 500 e o log não contém o email', async () => {
  for (const regex of [/heating_optout/, /engagement_events/]) {
    const s = setup({ d1Falha: regex, d1Mensagem: 'D1_ERROR: constraint para sigiloso@exemplo.com' });
    let r!: Response;
    const erros = await capturaErros(async () => {
      r = await s.run(webhookReq({
        type: 'email.opened',
        created_at: '2026-11-27T12:00:00.000Z',
        data: { email_id: 'em_err', from: FROM_SITE, to: ['sigiloso@exemplo.com'] },
      }));
    });
    assert.equal(r.status, 500, String(regex));
    assert.equal(erros.length, 1);
    assert.ok(!erros[0].includes('sigiloso'), erros[0]);
    assert.ok(!erros[0].includes('exemplo.com'), erros[0]);
    assert.ok(erros[0].includes('<email>'), erros[0]);
  }
});

test('W14: contexto de curso e de site saem apenas das listas HEATING_CURSOS e HEATING_REMETENTES_SITE (em minúsculas)', async () => {
  const s = setup({ heatingCursos: 'chatgpt-no-dia-a-dia, ia-para-lideres' });
  const casos: Array<[string, string]> = [
    ['Guilherme Favaron | ChatGPT no dia a dia <chatgpt-no-dia-a-dia@guifav.dev>', 'curso:chatgpt-no-dia-a-dia'],
    ['chatgpt-no-dia-a-dia@guifav.dev', 'curso:chatgpt-no-dia-a-dia'],
    ['Curso <ChatGPT-No-Dia-A-Dia@GUIFAV.DEV>', 'curso:chatgpt-no-dia-a-dia'],
    ['Guilherme <ia-para-lideres@guifav.dev>', 'curso:ia-para-lideres'],
    ['insights@guifav.dev', 'site'],
    ['Guilherme Favaron <INSIGHTS@GUIFAV.DEV>', 'site'],
    ['insights@expert.guifav.dev', 'site'],
    ['Guilherme Favaron | Expert Insights <Insights@Expert.GuiFav.Dev>', 'site'],
  ];
  for (let i = 0; i < casos.length; i++) {
    const [from, esperado] = casos[i];
    const r = await s.run(webhookReq({
      type: 'email.opened',
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: `em_c_${i}`, from, to: ['aluna@exemplo.com'] },
    }, { id: `msg_curso_${i}` }));
    assert.equal(r.status, 200, from);
    assert.equal(s.rows('engagement_events')[i].context, esperado, from);
  }
});

test('W15: remetente desconhecido, ausente ou malformado (extractFromAddress estrito) é ignorado com 200 e loga só a contagem', async () => {
  const s = setup();
  const casos: Array<[string, unknown]> = [
    ['outro endereço em guifav.dev fora das listas', 'Guilherme Favaron <outro-sigiloso@guifav.dev>'],
    ['outro endereço em expert.guifav.dev fora da lista', 'Guilherme Favaron | Expert Insights <newsletter@expert.guifav.dev>'],
    ['mesmo slug em subdomínio', 'chatgpt-no-dia-a-dia@expert.guifav.dev'],
    ['mesmo slug em outro domínio', 'Curso <chatgpt-no-dia-a-dia@outro.com>'],
    ['from ausente', undefined],
    ['from vazio', '   '],
    ['from não string', 42],
    ['from sem arroba', 'chatgpt-no-dia-a-dia'],
    ['from sem nome antes de <>', '<insights@guifav.dev>'],
    ['from com lixo depois de >', 'Guilherme <insights@guifav.dev> extra'],
    ['from com segundo endereço depois de >', 'Guilherme <insights@guifav.dev>, outro@exemplo.com'],
    ['from com @ antes de <', 'outro@exemplo.com <insights@guifav.dev>'],
    ['from com vírgula antes de <', 'A, B <insights@guifav.dev>'],
    ['from com ponto e vírgula antes de <', 'A; B <insights@guifav.dev>'],
    ['from com quebra de linha antes de <', 'A\nB <insights@guifav.dev>'],
    ['from com < sem >', 'Curso <chatgpt-no-dia-a-dia@guifav.dev'],
    ['from com > sem <', 'Curso chatgpt-no-dia-a-dia@guifav.dev>'],
    ['from com dois pares <>', '<outro@exemplo.com> <insights@guifav.dev>'],
    ['from com espaços dentro de <>', 'Guilherme < insights@guifav.dev >'],
    ['from com endereço inválido dentro de <>', 'Guilherme <nao-e-email>'],
  ];
  for (let i = 0; i < casos.length; i++) {
    const [nome, from] = casos[i];
    const data: Record<string, unknown> = { email_id: `em_desc_${i}`, to: ['leitor@exemplo.com'] };
    if (from !== undefined) data.from = from;
    let r!: Response;
    const erros = await capturaErros(async () => {
      r = await s.run(webhookReq({
        type: 'email.delivered',
        created_at: '2026-11-27T12:00:00.000Z',
        data,
      }, { id: `msg_desc_${i}` }));
    });
    assert.equal(r.status, 200, nome);
    assert.deepEqual(await r.json(), { ok: true, ignorado: 'remetente_desconhecido' }, nome);
    assert.equal(erros.length, 1, nome);
    assert.match(erros[0], /\b1\b.*remetente desconhecido/i, nome);
    assert.ok(!erros[0].includes('outro-sigiloso'), erros[0]);
    assert.ok(!erros[0].includes('insights@'), erros[0]);
  }
  assert.equal(s.rows('engagement_events').length, 0);

  // Sem HEATING_CURSOS configurada, remetente do curso vira remetente desconhecido (não cai em site).
  const sSemCurso = setup({ heatingCursos: undefined });
  let rSemCurso!: Response;
  await capturaErros(async () => {
    rSemCurso = await sSemCurso.run(webhookReq({
      type: 'email.delivered',
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: 'em_sem_curso', from: 'chatgpt-no-dia-a-dia@guifav.dev', to: ['leitor@exemplo.com'] },
    }, { id: 'msg_sem_curso' }));
  });
  assert.equal(rSemCurso.status, 200);
  assert.deepEqual(await rSemCurso.json(), { ok: true, ignorado: 'remetente_desconhecido' });
  assert.equal(sSemCurso.rows('engagement_events').length, 0);

  // Sem HEATING_REMETENTES_SITE configurada, remetente do site também vira remetente desconhecido.
  const sSemSite = setup({ heatingSiteSenders: undefined });
  let rSemSite!: Response;
  await capturaErros(async () => {
    rSemSite = await sSemSite.run(webhookReq({
      type: 'email.delivered',
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: 'em_sem_site', from: FROM_SITE, to: ['leitor@exemplo.com'] },
    }, { id: 'msg_sem_site' }));
  });
  assert.equal(rSemSite.status, 200);
  assert.deepEqual(await rSemSite.json(), { ok: true, ignorado: 'remetente_desconhecido' });
  assert.equal(sSemSite.rows('engagement_events').length, 0);
});

test('W16: entradas inválidas em HEATING_CURSOS e HEATING_REMETENTES_SITE são ignoradas com log curto enquanto as válidas continuam valendo', async () => {
  const s = setup({
    heatingCursos: `chatgpt-no-dia-a-dia, -invalido, Maiuscula, com_underline, ${'a'.repeat(65)}`,
    heatingSiteSenders: 'INSIGHTS@GUIFAV.DEV, nao-e-email, Nome <insights@expert.guifav.dev>, sigiloso@semtld',
  });
  let rCurso!: Response;
  let rSite!: Response;
  let rIgnorado!: Response;
  const erros = await capturaErros(async () => {
    rCurso = await s.run(webhookReq({
      type: 'email.opened',
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: 'em_v', from: 'chatgpt-no-dia-a-dia@guifav.dev', to: ['leitor@exemplo.com'] },
    }, { id: 'msg_slug_ok' }));
    rSite = await s.run(webhookReq({
      type: 'email.opened',
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: 'em_s', from: 'insights@guifav.dev', to: ['leitor@exemplo.com'] },
    }, { id: 'msg_site_ok' }));
    rIgnorado = await s.run(webhookReq({
      type: 'email.opened',
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: 'em_i', from: 'maiuscula@guifav.dev', to: ['leitor@exemplo.com'] },
    }, { id: 'msg_slug_bad' }));
  });
  assert.equal(rCurso.status, 200);
  assert.equal(rSite.status, 200);
  assert.equal(rIgnorado.status, 200);
  assert.deepEqual(await rIgnorado.json(), { ok: true, ignorado: 'remetente_desconhecido' });
  const todas = s.rows('engagement_events');
  assert.deepEqual(todas.map((x) => x.context), ['curso:chatgpt-no-dia-a-dia', 'site']);
  assert.ok(erros.some((e) => /4 slug\(s\) inválido\(s\) em HEATING_CURSOS ignorado\(s\)/.test(e)), erros.join('\n'));
  assert.ok(erros.some((e) => /3 remetente\(s\) inválido\(s\) em HEATING_REMETENTES_SITE ignorado\(s\)/.test(e)), erros.join('\n'));
  for (const e of erros) {
    assert.ok(!e.includes('sigiloso@semtld'), e);
    assert.ok(!e.includes('nao-e-email'), e);
  }
});

test('W17: corrida com a oposição (--optout) — se a marca é gravada a marca imediatamente antes do INSERT do webhook, nenhum evento do email fica gravado', async () => {
  const base = d1();
  const email = 'corrida@exemplo.com';
  const hmac = await heatingOptoutHmac(email, FORGET_KEY);
  const isoAnterior = new Date(NOW - 60_000).toISOString();
  base.raw.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at)
    VALUES ('rs:previo', 'site', ?, 'email_entregue', 'resend', 'em_previo', ?, ?)`).run(email, isoAnterior, isoAnterior);

  let prioridadeExecutou = false;
  const d1Corrida: D1Like & { raw: DatabaseSync } = {
    raw: base.raw,
    prepare(sql: string) {
      const wrap = (inner: D1Stmt): D1Stmt => ({
        bind: (...v: unknown[]) => wrap(inner.bind(...v)),
        first: <T>() => inner.first<T>(),
        run: async () => {
          if (!prioridadeExecutou && /INSERT\s+INTO\s+engagement_events\b/i.test(sql)) {
            prioridadeExecutou = true;
            // Simula a oposição (--optout) terminando imediatamente antes do INSERT do webhook:
            // grava a marca de oposição e apaga eventos e heating anteriores do email.
            base.raw.prepare(
              'INSERT INTO heating_optout (email_hmac, opted_out_at) VALUES (?, ?) ON CONFLICT(email_hmac) DO UPDATE SET opted_out_at = excluded.opted_out_at',
            ).run(hmac, new Date(NOW).toISOString());
            base.raw.prepare('DELETE FROM engagement_events WHERE email = ?').run(email);
            base.raw.prepare('DELETE FROM heating WHERE email = ?').run(email);
          }
          return inner.run();
        },
      });
      return wrap(base.prepare(sql));
    },
  };

  const s = setup({ db: d1Corrida });
  const r = await s.run(webhookReq({
    type: 'email.opened',
    created_at: new Date(NOW).toISOString(),
    data: { email_id: 'em_corrida', from: FROM_SITE, to: [email] },
  }, { id: 'msg_corrida_1' }));

  assert.equal(r.status, 200);
  assert.equal(prioridadeExecutou, true);
  assert.equal(s.rows('heating_optout').length, 1);
  assert.equal(s.rows('engagement_events').length, 0);
  assert.deepEqual(await r.json(), { ok: true, gravados: 0 });
});

test('W18: FORGET_HMAC_KEY ausente ou curta no webhook devolve 500 Worker sem configuração', async () => {
  for (const forgetKey of [undefined, '', 'x'.repeat(31)]) {
    const s = setup({ forgetKey });
    const r = await s.run(webhookReq({
      type: 'email.opened',
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: 'em_cfg', from: FROM_SITE, to: ['leitor@exemplo.com'] },
    }));
    assert.equal(r.status, 500, String(forgetKey));
    assert.equal(await r.text(), 'Worker sem configuração');
    assert.equal(s.rows('engagement_events').length, 0);
  }
});

test('W19: slug de HEATING_CURSOS cujo <slug>@guifav.dev está em HEATING_REMETENTES_SITE sai dos cursos com log curto e continua site', async () => {
  const s = setup({
    heatingCursos: 'insights, chatgpt-no-dia-a-dia',
    heatingSiteSenders: 'insights@guifav.dev, insights@expert.guifav.dev',
  });
  let rSite!: Response;
  let rCurso!: Response;
  const erros = await capturaErros(async () => {
    rSite = await s.run(webhookReq({
      type: 'email.opened',
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: 'em_conf_site', from: 'Guilherme Favaron <insights@guifav.dev>', to: ['leitor@exemplo.com'] },
    }, { id: 'msg_conf_site' }));
    rCurso = await s.run(webhookReq({
      type: 'email.opened',
      created_at: '2026-11-27T12:00:00.000Z',
      data: { email_id: 'em_conf_curso', from: 'chatgpt-no-dia-a-dia@guifav.dev', to: ['leitor@exemplo.com'] },
    }, { id: 'msg_conf_curso' }));
  });
  assert.equal(rSite.status, 200);
  assert.equal(rCurso.status, 200);
  assert.deepEqual(
    s.rows('engagement_events').map((x) => [x.ref, x.context]),
    [['em_conf_site', 'site'], ['em_conf_curso', 'curso:chatgpt-no-dia-a-dia']],
  );
  assert.ok(
    erros.some((e) => /1 slug\(s\) de HEATING_CURSOS em conflito com HEATING_REMETENTES_SITE ignorado\(s\)/.test(e)),
    erros.join('\n'),
  );
  for (const e of erros) {
    assert.ok(!e.includes('insights'), e);
    assert.ok(!e.includes('guifav.dev'), e);
  }
});

test('W20: assinatura svix é verificada sobre id.ts. + bytes brutos do corpo (corpo com BOM UTF-8 passa só com assinatura sobre os bytes)', async () => {
  const s = setup();
  const ts = Math.floor(NOW / 1000);
  const jsonText = JSON.stringify({
    type: 'email.opened',
    created_at: '2026-11-27T12:00:00.000Z',
    data: { email_id: 'em_bom', from: FROM_SITE, to: ['bom@exemplo.com'] },
  });
  const jsonBytes = Buffer.from(jsonText, 'utf-8');
  const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), jsonBytes]);

  // Assinatura calculada sobre os bytes brutos (com o BOM): passa e grava o evento.
  const sigSobreBytes = `v1,${createHmac('sha256', WEBHOOK_RAW)
    .update(Buffer.concat([Buffer.from(`msg_bom_ok.${ts}.`, 'utf-8'), bomBytes]))
    .digest('base64')}`;
  const reqOk = new Request('https://insights.guifav.dev/resend/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'svix-id': 'msg_bom_ok',
      'svix-timestamp': String(ts),
      'svix-signature': sigSobreBytes,
    },
    body: bomBytes,
  });
  const rOk = await s.run(reqOk);
  assert.equal(rOk.status, 200);
  assert.deepEqual(await rOk.json(), { ok: true, gravados: 1 });
  assert.deepEqual(s.rows('engagement_events').map((x) => [x.email, x.ref]), [['bom@exemplo.com', 'em_bom']]);

  // Assinatura calculada sobre o texto decodificado sem o BOM para o mesmo corpo com BOM: recusada (401).
  const sigSemBom = assinarSvix('msg_bom_sem', ts, jsonText);
  const reqRuim = new Request('https://insights.guifav.dev/resend/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'svix-id': 'msg_bom_sem',
      'svix-timestamp': String(ts),
      'svix-signature': sigSemBom,
    },
    body: bomBytes,
  });
  const rRuim = await s.run(reqRuim);
  assert.equal(rRuim.status, 401);
  assert.equal(s.rows('engagement_events').length, 1);
});

// ---------------------------------------------------------------- /prioridade removida (28/11)

test('P0: a página e o formulário de oposição saíram (decisão do Gui em 28/11): /prioridade responde 404 em qualquer método', async () => {
  // A oposição agora é pedida por email (contact@guifav.dev) e aplicada com o --optout do heating_sync.py.
  const s = setup();
  for (const method of ['GET', 'POST']) {
    const r = await s.run(new Request('https://insights.guifav.dev/prioridade', {
      method,
      headers: method === 'POST' ? { origin: 'https://guifav.dev', 'content-type': 'application/x-www-form-urlencoded' } : {},
      body: method === 'POST' ? 'email=leitor%40exemplo.com&cf-turnstile-response=tok' : undefined,
    }));
    assert.equal(r.status, 404, method);
  }
  assert.equal(s.rows('heating_optout').length, 0);
});

test('C1: wrangler.toml documenta RESEND_HEATING_WEBHOOK_SECRET sem segredo e declara HEATING_REMETENTES_SITE e HEATING_CURSOS', () => {
  assert.match(TOML, /#.*RESEND_HEATING_WEBHOOK_SECRET/);
  assert.doesNotMatch(TOML, /RESEND_HEATING_WEBHOOK_SECRET\s*=|whsec_[A-Za-z0-9+/=]{16,}/);
  // radar@expert.guifav.dev: o AI Intelligence Radar conta no heating do site (decisão do Gui, 05/12, #261)
  assert.equal(tomlVar('HEATING_REMETENTES_SITE'), 'insights@guifav.dev,insights@expert.guifav.dev,radar@expert.guifav.dev');
  assert.match(TOML, /#.*HEATING_REMETENTES_SITE|#.*remetente novo do site/i);
  assert.equal(tomlVar('HEATING_CURSOS'), 'chatgpt-no-dia-a-dia');
  assert.match(TOML, /#.*<slug>@guifav\.dev/);
});


// ---------------------------------------------------------------- Sinais do Resend, corte A (issue #250)

const BROADCAST = '92aa9b2d-198c-423b-a15e-e59f3d0bb79d';
const MSGID = '<010301a232b78390-ac382f77-c5ac-4b2b-8268-7df2caae35ff-000000@sa-east-1.amazonses.com>';
const UA_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

function migracoesAte(limite: string): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  const dir = new URL('../../admin/migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql') && f < limite).sort()) db.exec(readFileSync(new URL(f, dir), 'utf-8'));
  return db;
}

test('M5: migração 0020 preserva linhas e índices, aceita os sinais novos e os CHECKs de campanha, mensagem e ua_classe recusam fora do formato', () => {
  const db = migracoesAte('0020_');
  db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at, link)
    VALUES ('rs:a', 'site', 'a@exemplo.com', 'email_clicado', 'resend', 'em1', '2026-12-01T17:47:31.637Z', '2026-12-01T17:47:32.000Z', 'https://guifav.dev/')`).run();
  db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at)
    VALUES ('cu:x', 'curso:sutskever-30', 'b@exemplo.com', 'curso_aula', 'curso', NULL, '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:01.000Z')`).run();
  const antes = JSON.parse(JSON.stringify(db.prepare('SELECT * FROM engagement_events ORDER BY id').all()));
  db.exec(readFileSync(new URL('../../admin/migrations/0020_resend_sinais.sql', import.meta.url), 'utf-8'));
  const depois = JSON.parse(JSON.stringify(db.prepare('SELECT * FROM engagement_events ORDER BY id').all()));
  assert.deepEqual(depois, antes.map((r: Record<string, unknown>) => ({ ...r, campanha: null, mensagem: null, ua_classe: null })));
  const idx = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'engagement_events' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
  assert.deepEqual(idx, ['engagement_events_campanha', 'engagement_events_context_email_occurred', 'engagement_events_email', 'engagement_events_mensagem', 'engagement_events_signal_ref']);

  let n = 0;
  const ins = (cols: Record<string, unknown>) => {
    const base: Record<string, unknown> = { id: `t:${n++}`, context: 'site', email: 'c@exemplo.com', signal: 'email_entregue', source: 'resend', ref: null,
      occurred_at: '2026-12-01T10:00:00.000Z', recorded_at: '2026-12-01T10:00:00.000Z', ...cols };
    const k = Object.keys(base);
    db.prepare(`INSERT INTO engagement_events (${k.join(', ')}) VALUES (${k.map(() => '?').join(', ')})`).run(...(Object.values(base) as never[]));
  };
  for (const sig of ['email_bounce', 'email_descadastro', 'email_reinscricao']) ins({ signal: sig });
  ins({ campanha: BROADCAST, mensagem: MSGID, ua_classe: 'navegador' });
  ins({ mensagem: '<a@b>' });
  ins({ mensagem: `<${'a'.repeat(149)}@${'b'.repeat(148)}>` }); // 300 caracteres
  for (const ua of ['scanner', 'desconhecido']) ins({ ua_classe: ua });
  for (const ruim of [
    { signal: 'email_respondido' },
    { campanha: BROADCAST.toUpperCase() },
    { campanha: BROADCAST.slice(0, 35) },
    { campanha: BROADCAST.replace(/-/g, 'x') },
    { campanha: `${BROADCAST.slice(0, 35)}g` },
    { mensagem: '<a@>'.slice(0, 3) + '>' },
    { mensagem: '<ab>' + 'x' },
    { mensagem: 'a@b.c' },
    { mensagem: '<a b@c>' },
    { mensagem: '<aé@c>' },
    { mensagem: `<${'a'.repeat(150)}@${'b'.repeat(148)}>` }, // 301
    { mensagem: '<sem-arroba>' },
    { ua_classe: 'robo' },
    { ua_classe: '' },
  ]) {
    assert.throws(() => ins(ruim), /CHECK constraint failed/, JSON.stringify(ruim));
  }
});

test('W24: campanhaDe, mensagemDe e uaClasse aplicam os mesmos limites do CHECK da 0020', () => {
  assert.equal(campanhaDe(BROADCAST), BROADCAST);
  assert.equal(campanhaDe(` ${BROADCAST.toUpperCase()} `), BROADCAST);
  for (const ruim of [undefined, null, 1, '', 'abc', BROADCAST.slice(1), `${BROADCAST}0`, BROADCAST.replace('-', '_')]) assert.equal(campanhaDe(ruim), null, String(ruim));

  assert.equal(mensagemDe(MSGID), MSGID);
  assert.equal(mensagemDe(` ${MSGID}\n`), MSGID);
  assert.equal(mensagemDe('<a@b>'), '<a@b>');
  const m300 = `<${'a'.repeat(149)}@${'b'.repeat(148)}>`;
  assert.equal(m300.length, 300);
  assert.equal(mensagemDe(m300), m300);
  for (const ruim of [undefined, 7, '', '<@>', '<a@>', '<@a>', '<ab>', 'a@b.c', '<a b@c>', '<aé@c>', `<${'a'.repeat(150)}@${'b'.repeat(148)}>`, '<a@b', 'a@b>']) {
    assert.equal(mensagemDe(ruim), null, String(ruim));
  }

  assert.equal(uaClasse(UA_CHROME), 'navegador');
  assert.equal(uaClasse(UA_IPHONE), 'navegador');
  assert.equal(uaClasse('Mozilla/5.0 (Linux; Android 13; CUBOT X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36'), 'navegador');
  for (const sc of [
    'python-requests/2.31.0',
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0 Safari/537.36',
    'curl/8.4.0',
    'Barracuda Sentinel (EE)',
    'Mozilla/5.0 (compatible; bot)',
  ]) assert.equal(uaClasse(sc), 'scanner', sc);
  for (const d of [undefined, '', '   ', 'Outlook-iOS/2.0', 42]) assert.equal(uaClasse(d), 'desconhecido', String(d));
});

test('W25: entrega, abertura, clique e spam gravam campanha e mensagem do payload; o clique grava só a classe do navegador', async () => {
  const s = setup();
  const casos: Array<[string, Record<string, unknown>, string | null]> = [
    ['email.delivered', {}, null],
    ['email.opened', {}, null],
    ['email.clicked', { click: { link: 'https://guifav.dev/ferramentas/', userAgent: UA_CHROME, ipAddress: '203.0.113.9' } }, 'navegador'],
    ['email.clicked', { click: { link: 'https://guifav.dev/ferramentas/', userAgent: 'python-requests/2.31' } }, 'scanner'],
    ['email.complained', {}, null],
  ];
  for (const [i, [type, extra, ua]] of casos.entries()) {
    const r = await s.run(webhookReq({ type, created_at: '2026-12-01T17:47:31.637Z',
      data: { email_id: `em_c_${i}`, broadcast_id: BROADCAST.toUpperCase(), message_id: MSGID, from: FROM_EXPERT, to: ['leitor@exemplo.com'], ...extra } }, { id: `msg_c_${i}` }));
    assert.equal(r.status, 200, type);
    assert.deepEqual(await r.json(), { ok: true, gravados: 1 }, type);
    const l = s.rows('engagement_events')[i];
    assert.equal(l.campanha, BROADCAST, type);
    assert.equal(l.mensagem, MSGID, type);
    assert.equal(l.ua_classe, ua, type);
  }
  // Nenhuma coluna guarda o user agent nem o IP.
  const tudo = JSON.stringify(s.rows('engagement_events'));
  assert.ok(!tudo.includes('Chrome/') && !tudo.includes('python') && !tudo.includes('203.0.113.9'));

  // broadcast_id e message_id fora do formato viram nulo e o evento grava assim mesmo.
  const r = await s.run(webhookReq({ type: 'email.delivered', created_at: '2026-12-01T17:47:31.637Z',
    data: { email_id: 'em_c_ruim', broadcast_id: 'nao-e-uuid', message_id: '<sem arroba>', from: FROM_EXPERT, to: ['leitor@exemplo.com'] } }, { id: 'msg_c_ruim' }));
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  const ult = s.rows('engagement_events').at(-1)!;
  assert.equal(ult.campanha, null);
  assert.equal(ult.mensagem, null);
});

test('W26: email.bounced permanente grava email_bounce (um destinatário só); temporário, vários destinatários e formato inválido não gravam', async () => {
  const s = setup();
  const base = { email_id: 'em_b_1', broadcast_id: BROADCAST, message_id: MSGID, from: FROM_EXPERT, to: ['Leitor@Exemplo.com'] };
  let r = await s.run(webhookReq({ type: 'email.bounced', created_at: '2026-12-01T17:47:31.637Z',
    data: { ...base, bounce: { type: 'Permanent', subType: 'General', message: 'mailbox unavailable for leitor@exemplo.com' } } }, { id: 'msg_b_1' }));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  const l = s.rows('engagement_events')[0];
  assert.equal(l.signal, 'email_bounce');
  assert.equal(l.context, 'site');
  assert.equal(l.email, 'leitor@exemplo.com');
  assert.equal(l.ref, 'em_b_1');
  assert.equal(l.campanha, BROADCAST);
  assert.equal(l.mensagem, MSGID);
  assert.equal(l.ua_classe, null);

  r = await s.run(webhookReq({ type: 'email.bounced', created_at: '2026-12-01T17:47:31.637Z',
    data: { ...base, email_id: 'em_b_2', bounce: { type: 'Transient', subType: 'MailboxFull' } } }, { id: 'msg_b_2' }));
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'bounce_temporario' });

  r = await s.run(webhookReq({ type: 'email.bounced', created_at: '2026-12-01T17:47:31.637Z',
    data: { ...base, email_id: 'em_b_3', to: ['um@exemplo.com', 'dois@exemplo.com'], bounce: { type: 'Permanent' } } }, { id: 'msg_b_3' }));
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'varios_destinatarios' });

  r = await s.run(webhookReq({ type: 'email.bounced', created_at: '2026-12-01T17:47:31.637Z',
    data: { ...base, email_id: 'em_b_4', from: 'Outro <outro@exemplo.com>', bounce: { type: 'Permanent' } } }, { id: 'msg_b_4' }));
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'remetente_desconhecido' });

  for (const [i, bounce] of [undefined, null, 'Permanent', {}, { type: 1 }].entries()) {
    r = await s.run(webhookReq({ type: 'email.bounced', created_at: '2026-12-01T17:47:31.637Z',
      data: { ...base, email_id: `em_b_x${i}`, bounce } }, { id: `msg_b_x${i}` }));
    assert.equal(r.status, 400, JSON.stringify(bounce));
  }
  // A mensagem do servidor de destino (que pode citar o email) nunca é gravada.
  assert.ok(!JSON.stringify(s.rows('engagement_events')).includes('mailbox'));
  assert.equal(s.rows('engagement_events').length, 1);
});

test('W27: contact.topics.updated no tópico dos Expert Insights grava descadastro e reinscrição (ref topico); outro tópico e formato inválido não gravam', async () => {
  const s = setup();
  const topico = s.env.TOPIC_ID;
  const ev = (id: string, data: unknown, created_at = '2026-12-02T10:00:00.000Z') =>
    s.run(webhookReq({ type: 'contact.topics.updated', created_at, data }, { id }));

  let r = await ev('msg_t_1', { email: 'Leitor@Exemplo.com', topics: [{ id: 'outro', subscription: 'opt_in' }, { id: topico, subscription: 'opt_out' }] });
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  r = await ev('msg_t_2', { email: 'leitor@exemplo.com', topics: [{ id: topico, subscription: 'opt_in' }] }, '2026-12-03T10:00:00.000Z');
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  const ls = s.rows('engagement_events');
  assert.deepEqual(ls.map((l) => [l.context, l.email, l.signal, l.source, l.ref, l.campanha, l.mensagem, l.ua_classe, l.link]), [
    ['site', 'leitor@exemplo.com', 'email_descadastro', 'resend', 'topico', null, null, null, null],
    ['site', 'leitor@exemplo.com', 'email_reinscricao', 'resend', 'topico', null, null, null, null],
  ]);
  assert.equal(ls[0].occurred_at, '2026-12-02T10:00:00.000Z');
  assert.equal(ls[0].id, `rs:${createHash('sha256').update('msg_t_1\nleitor@exemplo.com').digest('hex')}`);

  r = await ev('msg_t_3', { email: 'leitor@exemplo.com', topics: [{ id: 'outro', subscription: 'opt_out' }] });
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'outro_topico' });
  r = await ev('msg_t_4', { email: 'leitor@exemplo.com', topics: [] });
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'outro_topico' });

  for (const [i, data] of [
    { topics: [{ id: topico, subscription: 'opt_out' }] },
    { email: 'sem-arroba', topics: [{ id: topico, subscription: 'opt_out' }] },
    { email: 'leitor@exemplo.com' },
    { email: 'leitor@exemplo.com', topics: [{ subscription: 'opt_out' }] },
    { email: 'leitor@exemplo.com', topics: ['x'] },
    { email: 'leitor@exemplo.com', topics: [{ id: topico, subscription: 'talvez' }] },
    { email: 'leitor@exemplo.com', topics: [{ id: topico, subscription: 'opt_out' }, { id: topico, subscription: 'opt_in' }] },
  ].entries()) {
    r = await ev(`msg_t_x${i}`, data);
    assert.equal(r.status, 400, JSON.stringify(data));
  }
  // Mesmo tópico repetido com o mesmo estado vale como um.
  r = await ev('msg_t_5', { email: 'leitor@exemplo.com', topics: [{ id: topico, subscription: 'opt_out' }, { id: topico, subscription: 'opt_out' }] });
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  assert.equal(s.rows('engagement_events').length, 3);

  // Sem TOPIC_ID configurado, nenhum tópico é o dos Expert Insights.
  const s2 = setup();
  s2.env.TOPIC_ID = '';
  r = await s2.run(webhookReq({ type: 'contact.topics.updated', created_at: '2026-12-02T10:00:00.000Z',
    data: { email: 'leitor@exemplo.com', topics: [{ id: '', subscription: 'opt_out' }] } }, { id: 'msg_t_vazio' }));
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'outro_topico' });
});

test('W28: contact.updated: descadastro da conta grava (exceto email bloqueado no CRM); reinscrição só depois de descadastro da conta', async () => {
  const s = setup();
  const ev = (id: string, data: unknown, created_at = '2026-12-02T10:00:00.000Z') =>
    s.run(webhookReq({ type: 'contact.updated', created_at, data }, { id }));

  // Atualização comum de contato inscrito: não vira sinal.
  let r = await ev('msg_u_1', { id: 'c1', email: 'leitor@exemplo.com', unsubscribed: false });
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'sem_descadastro' });
  // Descadastro só no tópico não habilita reinscrição da conta.
  await s.run(webhookReq({ type: 'contact.topics.updated', created_at: '2026-12-02T09:00:00.000Z',
    data: { email: 'leitor@exemplo.com', topics: [{ id: s.env.TOPIC_ID, subscription: 'opt_out' }] } }, { id: 'msg_u_t' }));
  r = await ev('msg_u_2', { id: 'c1', email: 'leitor@exemplo.com', unsubscribed: false });
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'sem_descadastro' });

  r = await ev('msg_u_3', { id: 'c1', email: 'Leitor@Exemplo.com', unsubscribed: true });
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  r = await ev('msg_u_4', { id: 'c1', email: 'leitor@exemplo.com', unsubscribed: false }, '2026-12-03T10:00:00.000Z');
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  assert.deepEqual(s.rows('engagement_events').map((l) => [l.signal, l.ref]), [
    ['email_descadastro', 'topico'], ['email_descadastro', 'conta'], ['email_reinscricao', 'conta'],
  ]);
  // Depois da reinscrição, novas alterações com `unsubscribed: false` não repetem o sinal (último estado já é reinscrição).
  r = await ev('msg_u_4b', { id: 'c1', email: 'leitor@exemplo.com', unsubscribed: false }, '2026-12-04T10:00:00.000Z');
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'sem_descadastro' });
  // Novo ciclo descadastro -> reinscrição volta a gravar.
  r = await ev('msg_u_4c', { id: 'c1', email: 'leitor@exemplo.com', unsubscribed: true }, '2026-12-05T10:00:00.000Z');
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  r = await ev('msg_u_4d', { id: 'c1', email: 'leitor@exemplo.com', unsubscribed: false }, '2026-12-06T10:00:00.000Z');
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  // O estado considerado é o último até o instante do evento: com um descadastro mais novo (07/12) já gravado, uma
  // atualização de 04/12 (entregue fora de ordem) vê a reinscrição de 03/12 e não grava.
  r = await ev('msg_u_4f', { id: 'c1', email: 'leitor@exemplo.com', unsubscribed: true }, '2026-12-07T10:00:00.000Z');
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  r = await ev('msg_u_4e', { id: 'c1', email: 'leitor@exemplo.com', unsubscribed: false }, '2026-12-04T12:00:00.000Z');
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'sem_descadastro' });
  assert.deepEqual(s.rows('engagement_events').slice(3).map((l) => [l.signal, l.ref]), [
    ['email_descadastro', 'conta'], ['email_reinscricao', 'conta'], ['email_descadastro', 'conta'],
  ]);

  // Email bloqueado no CRM: o descadastro veio do sync de bloqueio, não da pessoa.
  s.db.prepare("INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES (?, '2026-12-01T00:00:00.000Z')").run(await bloqueadoHmac('bloq@exemplo.com', FORGET_KEY));
  r = await ev('msg_u_5', { id: 'c2', email: 'Bloq@Exemplo.com', unsubscribed: true });
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'bloqueado_no_crm' });
  assert.equal(s.rows('engagement_events').length, 6);

  // Oposição ao heating: não grava.
  s.db.prepare('INSERT INTO heating_optout (email_hmac, opted_out_at) VALUES (?, ?)').run(await heatingOptoutHmac('opo@exemplo.com', FORGET_KEY), '2026-12-01T00:00:00.000Z');
  r = await ev('msg_u_6', { id: 'c3', email: 'opo@exemplo.com', unsubscribed: true });
  assert.deepEqual(await r.json(), { ok: true, gravados: 0 });

  for (const [i, data] of [{ email: 'leitor@exemplo.com' }, { email: 'leitor@exemplo.com', unsubscribed: 'true' }, { unsubscribed: true }].entries()) {
    r = await ev(`msg_u_x${i}`, data);
    assert.equal(r.status, 400, JSON.stringify(data));
  }
  assert.equal(s.rows('engagement_events').length, 6);
});

test('W29: falha do D1 ao ler email_bloqueado ou ao gravar evento de contato devolve 500 sem email no log', async () => {
  for (const falha of [/email_bloqueado/, /INSERT INTO engagement_events/]) {
    const s = setup({ d1Falha: falha });
    let r!: Response;
    const erros = await capturaErros(async () => {
      r = await s.run(webhookReq({ type: 'contact.updated', created_at: '2026-12-02T10:00:00.000Z',
        data: { id: 'c1', email: 'leitor@exemplo.com', unsubscribed: true } }, { id: 'msg_f' }));
    });
    assert.equal(r.status, 500, String(falha));
    assert.ok(erros.length >= 1);
    for (const e of erros) assert.ok(!e.includes('leitor@exemplo.com') && !e.includes('exemplo.com'), e);
  }
});

test('W40 (#261): o Radar no heating: abertura e clique de radar@expert.guifav.dev contam no contexto site; o tópico do Radar não vira descadastro nem reinscrição', async () => {
  const s = setup();
  const radarFrom = tomlVar('RADAR_FROM');
  assert.equal(radarFrom, 'Guilherme Favaron | AI Intelligence Radar <radar@expert.guifav.dev>');
  let r = await s.run(webhookReq({ type: 'email.opened', created_at: '2026-12-06T10:05:00.000Z',
    data: { email_id: 'em_radar_1', from: radarFrom, to: ['Leitor@Exemplo.com'] } }, { id: 'msg_radar_open' }));
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  r = await s.run(webhookReq({ type: 'email.clicked', created_at: '2026-12-06T10:06:00.000Z',
    data: { email_id: 'em_radar_1', from: radarFrom, to: ['leitor@exemplo.com'], click: { link: 'https://guifav.dev/radar/2026-12-06/#sinal-1' } } },
  { id: 'msg_radar_click' }));
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  assert.deepEqual(s.rows('engagement_events').map((l) => [l.context, l.email, l.signal, l.link]), [
    ['site', 'leitor@exemplo.com', 'email_aberto', null],
    ['site', 'leitor@exemplo.com', 'email_clicado', 'https://guifav.dev/radar/2026-12-06/'],
  ]);
  // O clique no link de confirmação da inscrição do Radar não pontua (a confirmação já é conversão).
  r = await s.run(webhookReq({ type: 'email.clicked', created_at: '2026-12-06T10:07:00.000Z',
    data: { email_id: 'em_radar_conf', from: radarFrom, to: ['leitor@exemplo.com'],
      click: { link: 'https://insights.guifav.dev/confirm?e=bA&x=1&o=direto&l=radar&s=x' } } }, { id: 'msg_radar_conf' }));
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'confirmacao' });
  // Abertura e clique do próprio email de confirmação (tag tipo=confirmacao) não pontuam, com qualquer link.
  for (const [i, ev] of [
    { type: 'email.opened', data: { email_id: 'em_conf', from: radarFrom, to: ['leitor@exemplo.com'], tags: { tipo: 'confirmacao' } } },
    { type: 'email.clicked', data: { email_id: 'em_conf', from: radarFrom, to: ['leitor@exemplo.com'], tags: { tipo: 'confirmacao' },
      click: { link: 'https://guifav.dev/privacidade/' } } },
  ].entries()) {
    r = await s.run(webhookReq({ ...ev, created_at: '2026-12-06T10:08:00.000Z' }, { id: `msg_radar_conf_tag_${i}` }));
    assert.deepEqual(await r.json(), { ok: true, ignorado: 'confirmacao' }, ev.type);
  }
  // Outras tags (ou tags sem tipo) continuam pontuando.
  r = await s.run(webhookReq({ type: 'email.opened', created_at: '2026-12-06T10:09:00.000Z',
    data: { email_id: 'em_radar_2', from: radarFrom, to: ['leitor@exemplo.com'], tags: { tipo: 'edicao' } } }, { id: 'msg_radar_open_2' }));
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  // A devolução do email de confirmação continua valendo (email inválido é sinal útil).
  r = await s.run(webhookReq({ type: 'email.bounced', created_at: '2026-12-06T10:10:00.000Z',
    data: { email_id: 'em_conf_b', from: radarFrom, to: ['leitor@exemplo.com'], tags: { tipo: 'confirmacao' },
      bounce: { type: 'Permanent', subType: 'General', message: 'x' } } }, { id: 'msg_radar_conf_bounce' }));
  assert.deepEqual(await r.json(), { ok: true, gravados: 1 });
  // Sair só do Radar (o tópico real do wrangler.toml) não grava descadastro: os Expert Insights seguem.
  r = await s.run(webhookReq({ type: 'contact.topics.updated', created_at: '2026-12-06T11:00:00.000Z',
    data: { email: 'leitor@exemplo.com', topics: [{ id: tomlVar('RADAR_TOPIC_ID'), subscription: 'opt_out' }] } }, { id: 'msg_radar_out' }));
  assert.deepEqual(await r.json(), { ok: true, ignorado: 'outro_topico' });
  assert.equal(s.rows('engagement_events').length, 4);
});

test('#306: bounce permanente e spam do curso suspendem as aulas mesmo com oposição ao heating', async () => {
  const curso = 'chatgpt-no-dia-a-dia';
  for (const [type, kind, status] of [
    ['email.bounced','Permanent','bounced'], ['email.bounced','Transient','active'], ['email.complained',null,'unsubscribed'],
  ]) {
    const s = setup({heatingCursos:curso});
    const email = 'curso@example.org';
    const iso = new Date(NOW).toISOString();
    s.db.prepare("INSERT INTO curso_inscricao(curso,email,status,emails,fonte,criada_em) VALUES (?,?,'active',1,'site',?)")
      .run(curso,email,iso);
    s.db.prepare('INSERT INTO heating_optout(email_hmac,opted_out_at) VALUES (?,?)')
      .run(await heatingOptoutHmac(email,s.env.FORGET_HMAC_KEY),iso);
    const payload = { type, created_at:iso, data:{email_id:'curso_1',from:curso+'@guifav.dev',to:[email],bounce:{type:kind}} };
    assert.equal((await s.run(webhookReq(payload,{sig:'invalida'}))).status,401);
    assert.equal(s.rows('curso_inscricao')[0].emails,1);
    assert.equal((await s.run(webhookReq(payload))).status,200);
    assert.equal(s.rows('curso_inscricao')[0].status,status);
    assert.equal(s.rows('curso_inscricao')[0].emails,Number(status==='active'));
    assert.equal(s.rows('engagement_events').length,0);
  }
});

test('#306: webhook atrasado não recria o histórico de uma pessoa esquecida no curso', async () => {
  const s = setup({heatingCursos:CHATGPT});
  const email = 'curso@example.org';
  const iso = new Date(NOW).toISOString();
  s.db.prepare('INSERT INTO curso_esquecido(context,email_hmac,forgotten_at) VALUES (?,?,?)')
    .run(...await guardaCurso(email,s.env),iso);
  const payload = {type:'email.opened',created_at:iso,data:{email_id:'curso_1',from:CHATGPT+'@guifav.dev',to:[email]}};
  assert.equal((await s.run(webhookReq(payload))).status,200);
  assert.equal(s.rows('engagement_events').length,0);
  assert.equal(s.rows('curso_inscricao').length,0);
});

test('Cenário 10 (#304): webhook spam no adicional descadastra o principal; bounce no adicional não altera o principal', async () => {
  const s = setup({ heatingCursos: CHATGPT });
  const P = 'principal@example.org';
  const A = 'adicional@example.org';
  const iso = new Date(NOW).toISOString();
  s.db.prepare("INSERT INTO curso_inscricao(curso,email,status,emails,fonte,criada_em) VALUES (?,?,'active',1,'site',?)")
    .run(CHATGPT, P, iso);
  s.db.prepare('INSERT INTO conta_email(email,principal,confirmado_em) VALUES (?,?,?)').run(A, P, iso);

  // Devolução permanente no adicional NÃO altera a inscrição do principal (envios já vão para P).
  const bounceRes = await s.run(webhookReq({
    type: 'email.bounced',
    created_at: iso,
    data: { email_id: 'em_b_1', from: CHATGPT + '@guifav.dev', to: [A], bounce: { type: 'Permanent', subType: 'General', message: 'x' } },
  }, { id: 'msg_b_add' }));
  assert.equal(bounceRes.status, 200);
  assert.equal(s.rows('curso_inscricao')[0].status, 'active');
  assert.equal(s.rows('curso_inscricao')[0].emails, 1);

  // Spam (email.complained) vindo do adicional descadastra o principal!
  const spamRes = await s.run(webhookReq({
    type: 'email.complained',
    created_at: iso,
    data: { email_id: 'em_s_1', from: CHATGPT + '@guifav.dev', to: [A] },
  }, { id: 'msg_s_add' }));
  assert.equal(spamRes.status, 200);
  assert.equal(s.rows('curso_inscricao')[0].status, 'unsubscribed');
  assert.equal(s.rows('curso_inscricao')[0].emails, 0);
});

const aluno = 'aluno@example.org';
const compartilhado = 'cursos@guifav.dev';
const instante = new Date(NOW).toISOString();
const tagsCurso = { curso: CHATGPT, tipo: 'aula' };
const envioCurso = {
  from: 'Curso <Cursos@guifav.dev>', to: [aluno], tags: tagsCurso, email_id: 'em_curso', message_id: '<curso@ses>',
};

test('#321: antes da entrega, só a referência já comprovada vincula a resposta. Reentregas não duplicam eventos', async () => {
  const s = setup();
  const evento = (type: string, id: string) => webhookReq({
    type, created_at: type === 'email.delivered' ? new Date(NOW - 60000).toISOString() : instante,
    data: { ...envioCurso, click: { link: 'https://guifav.dev/cursos/?chave=privada' } },
  }, { id });
  let encaminhadas = 0;
  const responder = () => handleEmail({
    from: aluno, to: compartilhado, forward: async () => { encaminhadas++; },
    headers: new Headers({ from: aluno, 'in-reply-to': envioCurso.message_id, 'message-id': '<r@teste>' }),
  }, { ...s.env, CONTACT_FORWARD_TO: 'destino@example.org' }, () => NOW + 1);
  assert.equal(await responder(), 'nao_responde_envio');
  assert.equal(s.rows('engagement_events').length, 0);
  assert.equal((await s.run(webhookReq({ type: 'email.opened', created_at: instante, data: envioCurso }, { sig: 'x' }))).status, 401);
  assert.deepEqual(await (await s.run(evento('email.opened', 'abriu'))).json(), { ok: true, gravados: 1 });
  assert.equal(await responder(), 'gravado');
  for (const [tipo, id] of [['email.clicked', 'clicou'], ['email.delivered', 'chegou']]) {
    for (const gravados of [1, 0]) assert.deepEqual(await (await s.run(evento(tipo, id))).json(), { ok: true, gravados });
  }
  assert.equal(await responder(), 'ja_gravado');
  assert.equal(encaminhadas, 3);
  const eventos = s.rows('engagement_events');
  assert.deepEqual(eventos.map(e => e.signal), ['email_aberto', 'email_respondido', 'email_clicado', 'email_entregue']);
  assert.ok(eventos.every(e => e.context === 'curso:' + CHATGPT && e.mensagem === envioCurso.message_id && e.email === aluno));
  assert.equal(eventos[2].link, 'https://guifav.dev/cursos/');
  assert.ok(eventos[3].occurred_at < eventos[0].occurred_at);
});

test('#321: modelos de curso e confirmação. Abertura e clique da confirmação não contam', async () => {
  const s = setup();
  for (const tipo of [...MODELOS, 'confirmacao', 'aviso']) {
    const data = { ...envioCurso, email_id: tipo, tags: { curso: CHATGPT, tipo } };
    assert.deepEqual(await (await s.run(webhookReq({ type: 'email.delivered', created_at: instante, data }, { id: tipo }))).json(),
      { ok: true, gravados: 1 });
  }
  for (const type of ['email.opened', 'email.clicked']) {
    const data = { ...envioCurso, tags: { curso: CHATGPT, tipo: 'confirmacao' }, click: { link: 'https://guifav.dev/' } };
    assert.deepEqual(await (await s.run(webhookReq({ type, created_at: instante, data }))).json(), { ok: true, ignorado: 'confirmacao' });
  }
  assert.ok(s.rows('engagement_events').every(e => e.signal === 'email_entregue' && e.context === 'curso:' + CHATGPT));
});

test('#321: contrato ausente, inválido ou ambíguo no compartilhado dá só contagem, sem atribuição nem supressão', async () => {
  const casos: [unknown, SetupOpts?, string?][] = [
    [undefined], [null], [{}], [{ tipo: 'aula' }], [{ curso: CHATGPT }], [{ ...tagsCurso, tipo: ['aula'] }],
    [{ ...tagsCurso, tipo: 'desconhecido' }], [{ ...tagsCurso, curso: 'outro' }], [{ ...tagsCurso, curso: ' ' + CHATGPT }],
    [{ ...tagsCurso, curso: [CHATGPT] }], [{ ...tagsCurso, Curso: 'outro' }], [{ ...tagsCurso, tipo: 'privado@example.org' }],
    [{ ...tagsCurso, outra: { tipo: 'confirmacao' } }],
    [[{ name: 'curso', value: CHATGPT }, { name: 'tipo', value: 'aula' }]],
    [tagsCurso, { heatingCursos: undefined }], [tagsCurso, { heatingCursos: 'outro' }],
    [tagsCurso, { heatingSiteSenders: compartilhado }], [tagsCurso, { heatingSiteSenders: CHATGPT + '@guifav.dev' }],
    [tagsCurso, { heatingCursos: CHATGPT + ',cursos' }],
    [tagsCurso, {}, '"curso":"outro",'], [tagsCurso, {}, '"tipo":"confirmacao",'], [tagsCurso, {}, '"t\\u0069po":"confirmacao",'],
  ];
  for (const [i, [tags, opts, duplicada]] of casos.entries()) {
    const s = setup(opts);
    const raw = JSON.stringify({ type: 'email.complained', created_at: instante, data: { ...envioCurso, tags } });
    const rawBody = duplicada ? raw.replace('"tags":{', '"tags":{' + duplicada) : raw;
    const erros = await capturaErros(async () => {
      const r = await s.run(webhookReq(null, { rawBody }));
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { ok: true, ignorado: 'tags_curso_invalidas' }, String(i));
    });
    assert.match(erros.join(' '), /1 evento.*tags/i);
    assert.doesNotMatch(erros.join(' '), /@|privado|outro|chatgpt|em_curso/);
    assert.equal(s.rows('engagement_events').length + s.rows('curso_confirmacao_cancelada').length, 0);
  }
});

test('#321: tags não transferem remetente do site, legado ou desconhecido para o curso compartilhado', async () => {
  const s = setup({ heatingCursos: CHATGPT + ',outro' });
  const origens = [FROM_EXPERT, CHATGPT + '@guifav.dev', 'outro@guifav.dev', 'fora@example.org'];
  await capturaErros(async () => {
    for (const [i, from] of origens.entries()) {
      const data = { ...envioCurso, from, tags: i === 1 ? undefined : tagsCurso };
      await s.run(webhookReq({ type: 'email.delivered', created_at: instante, data }, { id: 'origem_' + i }));
    }
  });
  assert.deepEqual(s.rows('engagement_events').map(e => e.context), ['site', 'curso:' + CHATGPT, 'curso:outro']);
});

test('#321: spam do adicional, bounce local e oposição. A reentrega não altera a versão da preferência', async () => {
  for (const [type, bounce, adicional, esperado] of [
    ['email.bounced', 'Transient', false, 'active'], ['email.bounced', 'Permanent', false, 'bounced'],
    ['email.bounced', 'Permanent', true, 'active'], ['email.complained', '', true, 'unsubscribed'],
  ] as const) {
    const s = setup();
    const principal = adicional ? 'principal@example.org' : aluno;
    s.db.prepare("INSERT INTO curso_inscricao(curso,email,status,emails,fonte,criada_em) VALUES (?,?,'active',1,'site',?)")
      .run(CHATGPT, principal, instante);
    if (adicional) s.db.prepare('INSERT INTO conta_email VALUES (?,?,?)').run(aluno, principal, instante);
    s.db.prepare('INSERT INTO heating_optout VALUES (?,?)').run(await heatingOptoutHmac(aluno, FORGET_KEY), instante);
    const data = { ...envioCurso, tags: { ...tagsCurso, tipo: 'confirmacao' }, bounce: { type: bounce } };
    const req = () => webhookReq({ type, created_at: instante, data });
    assert.equal((await s.run(req())).status, 200);
    const antes = s.rows('curso_inscricao');
    assert.deepEqual([antes[0].status, antes[0].emails], [esperado, Number(esperado === 'active')]);
    s.avanca(1000);
    assert.equal((await s.run(req())).status, 200);
    assert.deepEqual(s.rows('curso_inscricao'), antes);
    assert.equal(s.rows('engagement_events').length, 0);
  }
});

test('#321: entrega tardia e spam não desfazem bounce permanente. Esquecimento barra o histórico', async () => {
  const s = setup();
  s.db.prepare("INSERT INTO curso_inscricao(curso,email,status,emails,fonte,criada_em) VALUES (?,?,'active',1,'site',?)")
    .run(CHATGPT, aluno, instante);
  const enviar = (type: string, id: string) => s.run(webhookReq({ type, created_at: instante,
    data: { ...envioCurso, bounce: { type: 'Permanent' } } }, { id }));
  await enviar('email.bounced', 'bounce');
  await enviar('email.complained', 'spam');
  await enviar('email.delivered', 'entrega');
  assert.equal(s.rows('curso_inscricao')[0].status, 'bounced');
  assert.deepEqual(s.rows('engagement_events').map(e => e.signal), ['email_bounce', 'email_spam', 'email_entregue']);
  s.db.prepare('INSERT INTO curso_esquecido VALUES (?,?,?)').run(...await guardaCurso(aluno, s.env), instante);
  s.db.exec('DELETE FROM engagement_events; DELETE FROM curso_inscricao');
  for (const tipo of ['opened', 'delivered', 'complained']) await enviar('email.' + tipo, tipo);
  assert.equal(s.rows('engagement_events').length + s.rows('curso_confirmacao_cancelada').length, 0);
});

test('#321: reentrega de spam após nova opção não cancela de novo. Bounce permanente continua valendo', async () => {
  const s = setup();
  const depois = new Date(NOW + 500).toISOString();
  s.db.prepare("INSERT INTO curso_inscricao(curso,email,status,emails,fonte,criada_em) VALUES (?,?,'active',1,'site',?)")
    .run(CHATGPT, aluno, instante);
  const spam = () => s.run(webhookReq({ type: 'email.complained', created_at: instante, data: envioCurso }));
  await spam();
  assert.equal(s.rows('curso_inscricao')[0].status, 'unsubscribed');
  s.db.prepare("UPDATE curso_inscricao SET emails=1,status='active',opcao_em=?,opcao_versao=opcao_versao+1").run(depois);
  s.avanca(1000);
  assert.deepEqual(await (await spam()).json(), { ok: true, gravados: 0 });
  assert.equal(s.rows('curso_inscricao')[0].status, 'active');
  await s.run(webhookReq({ type: 'email.bounced', created_at: instante,
    data: { ...envioCurso, bounce: { type: 'Permanent' } } }, { id: 'permanente' }));
  assert.equal(s.rows('curso_inscricao')[0].status, 'bounced');
});

test('#321: falha de registro do curso pede nova entrega sem repassar detalhes do banco ao log', async () => {
  const s = setup({ d1Falha: /INSERT INTO engagement_events/, d1Mensagem: 'detalhe privado em_curso' });
  const erros = await capturaErros(async () => {
    const r = await s.run(webhookReq({ type: 'email.delivered', created_at: instante, data: envioCurso }));
    assert.equal(r.status, 500);
  });
  assert.equal(erros.length, 1);
  assert.doesNotMatch(erros[0], /detalhe|privado|em_curso|@/);
});
