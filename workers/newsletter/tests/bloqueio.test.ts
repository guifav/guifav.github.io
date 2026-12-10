// Testes da lista "Emails bloqueados" no Worker (issue #214, corte 1b): email bloqueado não recebe confirmação nem material,
// não confirma inscrição (o POST de contato reativaria no Resend quem o sync descadastrou) e nada é registrado; lista
// ilegível (D1 com erro ou lento) também fecha o envio. Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handle, type Env } from '../src/index.ts';
import { signLink } from '../src/token.ts';
import { bloqueadoHmac, checkBloqueado } from '../src/bloqueio.ts';
import { FORGET_TIMEOUT_MS } from '../src/forget.ts';
import { d1, rows, capturaErros } from './d1.ts';

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const SECRET = 'segredo-de-teste-com-tamanho-suficiente-0123456789';
// Vetor fixo, repetido em blog-src/scripts/test_newsletter_draft.py para provar que TS e Python (bloqueados_sync.py)
// dão o mesmo hex.
const KEY = 'chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789';
const EMAIL = 'leitor@exemplo.com';
const VETOR = 'f1001aa8e6b5631f483a94a1ed8580d1285a567fcaad1b5f26a46cd831c38c54';

const TOML = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf-8');
const tomlVar = (k: string) => TOML.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, 'm'))![1];

type Call = { url: string; method: string; body: any };

function setup(opts: { falha?: RegExp; pendura?: RegExp; timeoutMs?: number } = {}) {
  const calls: Call[] = [];
  const db = d1(opts.falha, undefined, opts.pendura);
  const pending: Promise<unknown>[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? 'GET';
    let body: any = init?.body;
    if (typeof body === 'string' && (body.startsWith('{') || body.startsWith('['))) body = JSON.parse(body);
    calls.push({ url, method, body });
    if (url.includes('turnstile')) return Response.json({ success: true, hostname: 'guifav.dev' });
    if (url === 'https://api.resend.com/emails') return Response.json({ id: 'e1' });
    if (url === 'https://api.resend.com/contacts' && method === 'POST') return Response.json({ object: 'contact', id: 'c1' }, { status: 201 });
    return new Response('inesperado', { status: 500 });
  };
  const env = {
    RESEND_API_KEY: 're_teste', TURNSTILE_SECRET: 'ts_teste', CONFIRM_SECRET: SECRET, FORGET_HMAC_KEY: KEY,
    FROM: tomlVar('FROM'), MATERIAL_FROM: tomlVar('MATERIAL_FROM'), REPLY_TO: tomlVar('REPLY_TO'), SEGMENT_ID: 'seg-1', TOPIC_ID: 'topic-1',
    SITE_ORIGIN: tomlVar('SITE_ORIGIN'), BLOG_URL: tomlVar('BLOG_URL'), WORKER_URL: tomlVar('WORKER_URL'),
    TURNSTILE_HOSTNAME: tomlVar('TURNSTILE_HOSTNAME'),
    RL_EMAIL: { limit: async () => ({ success: true }) }, RL_IP: { limit: async () => ({ success: true }) }, RL_CURSO: { limit: async () => ({ success: true }) }, RL_CONTA: { limit: async () => ({ success: true }) },
    DB: db, GA4_MEASUREMENT_ID: tomlVar('GA4_MEASUREMENT_ID'),
  } as Env;
  const run = (req: Request) => handle(req, env, { fetch: fetchFn as typeof fetch, now: () => NOW, file: async () => null,
    waitUntil: (p) => void pending.push(p), forgetTimeoutMs: opts.timeoutMs });
  const settle = () => Promise.all(pending);
  const bloquear = (h: string) => db.raw.prepare('INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES (?, ?)').run(h, '2026-11-29T11:00:00.000Z');
  const desbloquear = (h: string) => db.raw.prepare('DELETE FROM email_bloqueado WHERE email_hmac = ?').run(h);
  return { run, calls, settle, bloquear, desbloquear, db: db.raw, env };
}

const post = (path: string, fields: Record<string, string>) =>
  new Request(`https://insights.guifav.dev${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://guifav.dev', 'cf-connecting-ip': '203.0.113.7' },
    body: new URLSearchParams({ 'cf-turnstile-response': 'tok', ...fields }).toString(),
  });
const inscrever = (email: string) => post('/subscribe', { email });
const pedir = (email: string, extra: Record<string, string> = {}) => post('/material', { email, material: 'planilha-custos-ia', ...extra });
const loc = (r: Response) => r.headers.get('location');
const emails = (calls: Call[]) => calls.filter((c) => c.url === 'https://api.resend.com/emails');
const contatos = (calls: Call[]) => calls.filter((c) => c.url.startsWith('https://api.resend.com/contacts'));

test('B1: bloqueadoHmac bate com o vetor fixo do Python, normaliza e recusa chave curta ou email inválido', async () => {
  assert.equal(await bloqueadoHmac(EMAIL, KEY), VETOR);
  assert.equal(await bloqueadoHmac('  Leitor@Exemplo.COM ', KEY), VETOR);
  await assert.rejects(() => bloqueadoHmac(EMAIL, 'x'.repeat(31)), /FORGET_HMAC_KEY/);
  await assert.rejects(() => bloqueadoHmac('sem-arroba', KEY), /email/);
});

test('B2: migração 0016 cria email_bloqueado e o CHECK recusa HMAC fora de 64 hex minúsculos e data fora do formato', () => {
  const db = d1();
  db.raw.prepare('INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES (?, ?)').run(VETOR, '2026-11-29T11:00:00.000Z');
  for (const [h, at] of [[VETOR.toUpperCase(), '2026-11-29T11:00:00.000Z'], [EMAIL, '2026-11-29T11:00:00.000Z'], ['a'.repeat(63), '2026-11-29T11:00:00.000Z'],
    ['b'.repeat(64), '2026-11-29T11:00:00Z']]) {
    assert.throws(() => db.raw.prepare('INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES (?, ?)').run(h, at), /CHECK constraint failed/, h);
  }
});

test('B3: inscrição de email bloqueado responde igual e não envia a confirmação; outro email continua recebendo', async () => {
  const s = setup();
  s.bloquear(VETOR);
  const r = await s.run(inscrever(' Leitor@Exemplo.COM '));
  assert.equal(r.status, 303);
  assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-enviada/');
  assert.equal(emails(s.calls).length, 0);
  const r2 = await s.run(inscrever('outra@exemplo.com'));
  assert.equal(loc(r2), 'https://guifav.dev/blog/inscricao-enviada/');
  assert.deepEqual(emails(s.calls).map((c) => c.body.to), [['outra@exemplo.com']]);
});

test('B4: retirado da lista, o email volta a receber a confirmação e o material', async () => {
  const s = setup();
  s.bloquear(VETOR);
  await s.run(inscrever(EMAIL));
  await s.run(pedir(EMAIL));
  assert.equal(emails(s.calls).length, 0);
  s.desbloquear(VETOR);
  await s.run(inscrever(EMAIL));
  await s.run(pedir(EMAIL));
  assert.equal(emails(s.calls).length, 2);
});

test('B5: material para email bloqueado responde igual, não envia e não grava conversão', async () => {
  const s = setup();
  s.bloquear(VETOR);
  const r = await s.run(pedir(EMAIL, { insights: 'sim', ga_cid: '123.456' }));
  assert.equal(r.status, 303);
  assert.equal(loc(r), 'https://guifav.dev/ferramentas/planilha-custos-ia/enviado/');
  await s.settle();
  assert.equal(emails(s.calls).length, 0);
  assert.equal(rows(s.db, 'conversions').length, 0);
  // Controle: sem o bloqueio, o mesmo pedido envia e grava.
  s.desbloquear(VETOR);
  await s.run(pedir(EMAIL));
  await s.settle();
  assert.equal(emails(s.calls).length, 1);
  assert.equal(rows(s.db, 'conversions').length, 1);
});

test('B6: confirmação por link emitido antes do bloqueio não toca no Resend nem grava conversão', async () => {
  const s = setup();
  const q = await signLink(EMAIL, NOW - 60e3, SECRET);
  s.bloquear(VETOR);
  const r = await s.run(new Request(`https://insights.guifav.dev/confirm?${q}`));
  assert.equal(r.status, 303);
  assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-invalida/');
  await s.settle();
  assert.equal(contatos(s.calls).length, 0);
  assert.equal(rows(s.db, 'conversions').length, 0);
  // Controle: sem o bloqueio, o mesmo link inscreve.
  s.desbloquear(VETOR);
  const r2 = await s.run(new Request(`https://insights.guifav.dev/confirm?${q}`));
  assert.equal(loc(r2), 'https://guifav.dev/blog/inscricao-confirmada/');
  assert.equal(contatos(s.calls).length, 1);
});

for (const [nome, opts] of [
  ['erro', { falha: /email_bloqueado/ }],
  ['lento', { pendura: /email_bloqueado/, timeoutMs: 20 }],
] as const) {
  test(`B7 (${nome}): lista ilegível fecha os três envios, sem registrar nada e sem email no log`, async () => {
    const s = setup(opts);
    const q = await signLink(EMAIL, NOW - 60e3, SECRET);
    let rSub!: Response, rMat!: Response, rConf!: Response;
    const erros = await capturaErros(async () => {
      rSub = await s.run(inscrever(EMAIL));
      rMat = await s.run(pedir(EMAIL));
      rConf = await s.run(new Request(`https://insights.guifav.dev/confirm?${q}`));
      await s.settle();
    });
    assert.equal(loc(rSub), 'https://guifav.dev/blog/inscricao-enviada/');
    assert.equal(loc(rMat), 'https://guifav.dev/ferramentas/planilha-custos-ia/enviado/');
    assert.equal(rConf.status, 502);
    assert.equal(await rConf.text(), 'falha temporária; tente o link de novo em alguns minutos');
    assert.equal(emails(s.calls).length, 0);
    assert.equal(contatos(s.calls).length, 0);
    assert.equal(rows(s.db, 'conversions').length, 0);
    assert.equal(erros.length, 3);
    assert.ok(erros.every((e) => e.startsWith('lista de emails bloqueados não lida') && !e.includes('@')), erros.join(' | '));
    // O prazo configurado (deps.forgetTimeoutMs) chega à trava nas três rotas.
    if (nome === 'lento') assert.ok(erros.every((e) => /tempo esgotado \(20 ms\)/.test(e)), erros.join(' | '));
  });
}

test('B8: checkBloqueado devolve ok, bloqueado ou error; o prazo padrão é o da tabela forgotten', async () => {
  const s = setup();
  assert.equal(await checkBloqueado(s.env.DB, EMAIL, KEY), 'ok');
  s.bloquear(VETOR);
  assert.equal(await checkBloqueado(s.env.DB, EMAIL, KEY), 'bloqueado');
  assert.equal(await checkBloqueado(s.env.DB, 'sem-arroba', KEY), 'error');
  const lento = d1(undefined, undefined, /email_bloqueado/);
  const t0 = Date.now();
  assert.equal(await checkBloqueado(lento, EMAIL, KEY, 30), 'error');
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(FORGET_TIMEOUT_MS, 1500);
});

test('B9: sem prazo explícito, checkBloqueado estoura exatamente em FORGET_TIMEOUT_MS (relógio falso)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let consultou!: () => void;
    const leu = new Promise<void>((ok) => (consultou = ok));
    const dbPendurado = {
      prepare: () => ({
        bind: () => ({
          run: async () => new Promise(() => {}),
          first: () => {
            consultou();
            return new Promise<null>(() => {});
          },
        }),
        run: async () => new Promise(() => {}),
        first: async () => new Promise<null>(() => {}),
      }),
    };
    let status: string | undefined;
    const erros = await capturaErros(async () => {
      const p = checkBloqueado(dbPendurado as never, EMAIL, KEY).then((st) => (status = st));
      await leu;
      await Promise.resolve();
      t.mock.timers.tick(FORGET_TIMEOUT_MS - 1);
      await Promise.resolve();
      assert.equal(status, undefined, 'não deve estourar antes de FORGET_TIMEOUT_MS');
      t.mock.timers.tick(1);
      await p;
    });
    assert.equal(status, 'error');
    assert.equal(erros.length, 1);
    assert.match(erros[0], /tempo esgotado \(1500 ms\)/);
    assert.ok(!erros[0].includes('@'), erros[0]);
  } finally {
    t.mock.timers.reset();
  }
});
