// Testes do Worker de inscrição (issue #21, parte A). Cada bloco cobre uma garantia do PR (A1 a A9).
// Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { handle, contactPath, normalizeEmail, type Env } from '../src/index.ts';
import { signLink, verifyLink, verifyConfirmLink } from '../src/token.ts';
import { confirmationEmail, radarConfirmationEmail } from '../src/email.ts';
import { bloqueadoHmac } from '../src/bloqueio.ts';
import { forgetHmac } from '../src/forget.ts';
import { parseOrigem } from '../src/origem.ts';
import { createHash } from 'node:crypto';
import { d1, rows, capturaErros, variantes, SEM_ORIGEM } from './d1.ts';

const NOW = Date.UTC(2026, 10, 11, 12, 0, 0);
const SECRET = 'segredo-de-teste-com-tamanho-suficiente-0123456789';
const FORGET_KEY = 'chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789';

type Call = { url: string; method: string; body: unknown };

// Valores reais do wrangler.toml: o teste usa a mesma configuração que vai para o deploy (A9).
const TOML = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf-8');
const tomlVar = (k: string) => {
  const m = TOML.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, 'm'));
  assert.ok(m, `variável ${k} ausente do wrangler.toml`);
  return m[1];
};

type Opts = {
  turnstile?: unknown;
  contact?: 'none' | 'active' | 'unsubscribed';
  rlEmail?: boolean;
  rlIp?: boolean;
  createStatus?: number;
  emailStatus?: number;
  patchStatus?: number;
  segStatus?: number;
  segments?: string[];
  segListStatus?: number;
  topicStatus?: number;
  topic?: 'opt_in' | 'opt_out'; // estado do contato existente no tópico
  radar?: 'opt_in' | 'opt_out'; // estado do contato existente no tópico do Radar (#261; padrão opt_out, como no Resend)
  semRadar?: 'topico' | 'remetente'; // Worker sem a configuração do Radar
  throwOn?: string;
  badJsonOn?: string;
  d1Falha?: RegExp; d1Pendura?: RegExp; d1Porta?: Promise<void>; forgetTimeoutMs?: number; semGa4?: boolean; ga4Status?: number | 'throw';
};

function setup(opts: Opts = {}) {
  const calls: Call[] = [];
  const db = d1(opts.d1Falha, undefined, opts.d1Pendura, opts.d1Porta);
  const pending: Promise<unknown>[] = [];
  const waitUntil = (p: Promise<unknown>) => void pending.push(p);
  // Espera o trabalho feito depois da resposta (o que o Cloudflare faria com ctx.waitUntil).
  const settle = () => Promise.all(pending);
  // Estado do contato no Resend, para provar o efeito e não só as chamadas.
  const exists = Boolean(opts.contact && opts.contact !== 'none');
  const state = { exists, unsubscribed: opts.contact === 'unsubscribed', topic: opts.topic ?? 'opt_in', radar: opts.radar ?? 'opt_out',
    inSegment: exists && (opts.segments ?? []).includes('seg-1'), props: {} as Record<string, string> };
  const rl: string[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? 'GET';
    let body: unknown = init?.body;
    if (typeof body === 'string' && (body.startsWith('{') || body.startsWith('['))) body = JSON.parse(body);
    if (body instanceof URLSearchParams) body = Object.fromEntries(body);
    calls.push({ url, method, body });
    if (opts.throwOn && url.includes(opts.throwOn)) throw new TypeError('fetch failed');
    if (opts.badJsonOn && url.includes(opts.badJsonOn)) return new Response('<html>', { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('turnstile')) {
      if (opts.turnstile instanceof Error) throw opts.turnstile;
      return Response.json(opts.turnstile ?? { success: true, hostname: 'guifav.dev' });
    }
    if (url.startsWith('https://www.google-analytics.com/mp/collect?')) return new Response(null, { status: 204 });
    if (url === 'https://api.resend.com/emails') {
      return opts.emailStatus ? new Response('falha', { status: opts.emailStatus }) : Response.json({ id: 'email-1' });
    }
    if (url === 'https://api.resend.com/contacts' && method === 'POST') {
      // Contrato real (sondado em 2026-11-12): email que já existe NÃO dá erro; é upsert, 201 com o mesmo id.
      // Aplica unsubscribed, segments, properties e topics do corpo; sem `topics`, o tópico fica como estava.
      if (opts.createStatus) return Response.json({ name: 'conflict' }, { status: opts.createStatus });
      const b = body as { unsubscribed?: boolean; segments?: { id: string }[]; properties?: Record<string, string>;
        topics?: { id: string; subscription: 'opt_in' | 'opt_out' }[] };
      state.exists = true;
      if (b.unsubscribed !== undefined) state.unsubscribed = b.unsubscribed;
      if (b.segments?.some((x) => x.id === 'seg-1')) state.inSegment = true;
      Object.assign(state.props, b.properties ?? {});
      for (const t of b.topics ?? []) if (t.id === 'topic-1') state.topic = t.subscription;
      for (const t of b.topics ?? []) if (t.id === 'topic-radar') state.radar = t.subscription;
      return Response.json({ object: 'contact', id: 'c1' }, { status: 201 });
    }
    if (url === 'https://api.resend.com/contacts/c1/segments/seg-1' && method === 'POST') {
      const st = opts.segStatus ?? 201;
      if (st < 300) state.inSegment = true;
      return st < 300 ? Response.json({ id: 'seg-1' }, { status: st }) : Response.json({ name: 'resource_locked' }, { status: st });
    }
    if (url.startsWith('https://api.resend.com/contacts/c1/segments?') && method === 'GET') {
      if (opts.segListStatus) return Response.json({ name: 'internal_server_error' }, { status: opts.segListStatus });
      // Paginação do Resend: limit (sem limit, 20), after = id do último item da página anterior, excluído.
      const q = new URL(url).searchParams;
      const all = opts.segments ?? [];
      const limit = Number(q.get('limit') ?? 20);
      const after = q.get('after');
      const start = after ? all.indexOf(after) + 1 : 0;
      const page = all.slice(start, start + limit);
      return Response.json({ object: 'list', has_more: start + limit < all.length, data: page.map((id) => ({ id, name: 'x' })) });
    }
    if (url === 'https://api.resend.com/contacts/c1/topics' && method === 'PATCH') {
      // Contrato conferido na API em 2026-11-12: corpo é um array puro; {topics: [...]} dá 422.
      if (!Array.isArray(body)) return Response.json({ name: 'validation_error' }, { status: 422 });
      const st = opts.topicStatus ?? 200;
      if (st < 300) {
        for (const t of body as { id: string; subscription: 'opt_in' | 'opt_out' }[]) {
          if (t.id === 'topic-1') state.topic = t.subscription;
          if (t.id === 'topic-radar') state.radar = t.subscription;
        }
      }
      return st < 300 ? Response.json({ object: 'contact_topics', id: 'c1' }) : Response.json({ name: 'internal_server_error' }, { status: st });
    }
    if (url.startsWith('https://api.resend.com/contacts/') && method === 'GET') {
      if (!opts.contact || opts.contact === 'none') return Response.json({ name: 'not_found' }, { status: 404 });
      return Response.json({ id: 'c1', email: 'x', unsubscribed: opts.contact === 'unsubscribed' });
    }
    if (url.startsWith('https://api.resend.com/contacts/') && method === 'PATCH') {
      const st = opts.patchStatus ?? 200;
      if (st < 300) {
        const b = body as { unsubscribed?: boolean; properties?: Record<string, string> };
        if (b.unsubscribed !== undefined) state.unsubscribed = b.unsubscribed;
        Object.assign(state.props, b.properties ?? {});
      }
      return st < 300 ? Response.json({ id: 'c1' }) : Response.json({ name: 'internal_server_error' }, { status: st });
    }
    return new Response('inesperado', { status: 500 });
  };
  const env: Env = {
    RESEND_API_KEY: 're_teste',
    TURNSTILE_SECRET: 'ts_teste',
    CONFIRM_SECRET: SECRET,
    FORGET_HMAC_KEY: FORGET_KEY,
    FROM: tomlVar('FROM'),
    MATERIAL_FROM: tomlVar('MATERIAL_FROM'),
    REPLY_TO: tomlVar('REPLY_TO'),
    SEGMENT_ID: 'seg-1', // id usado pelos mocks; o real fica no wrangler.toml
    TOPIC_ID: 'topic-1',
    RADAR_TOPIC_ID: opts.semRadar === 'topico' ? undefined : 'topic-radar',
    RADAR_FROM: opts.semRadar === 'remetente' ? undefined : tomlVar('RADAR_FROM'),
    SITE_ORIGIN: tomlVar('SITE_ORIGIN'),
    BLOG_URL: tomlVar('BLOG_URL'),
    WORKER_URL: tomlVar('WORKER_URL'),
    TURNSTILE_HOSTNAME: tomlVar('TURNSTILE_HOSTNAME'),
    RL_EMAIL: { limit: async ({ key }) => (rl.push('email:' + key), { success: opts.rlEmail ?? true }) },
    RL_IP: { limit: async ({ key }) => (rl.push('ip:' + key), { success: opts.rlIp ?? true }) }, RL_CURSO: { limit: async () => ({ success: true }) }, RL_CONTA: { limit: async () => ({ success: true }) },
    DB: db,
    GA4_MEASUREMENT_ID: tomlVar('GA4_MEASUREMENT_ID'),
    GA4_API_SECRET: opts.semGa4 ? undefined : 'mp_teste_segredo',
  };
  let clock = NOW;
  const run = (req: Request) => handle(req, env, { fetch: fetchFn as typeof fetch, now: () => clock, waitUntil, forgetTimeoutMs: opts.forgetTimeoutMs });
  const avanca = (ms: number) => void (clock += ms);
  return { env, run, calls, rl, state, db: db.raw, settle, pendentes: () => pending.length, avanca, rows: async (t: string) => (await settle(), rows(db.raw, t)) };
}

function subscribe(fields: Record<string, string>, headers: Record<string, string> = {}) {
  return new Request('https://insights.guifav.dev/subscribe', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://guifav.dev', 'cf-connecting-ip': '203.0.113.7', ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

const ok = { email: 'Leitor@Exemplo.com ', 'cf-turnstile-response': 'tok' };
const loc = (r: Response) => r.headers.get('location');

// ---------------------------------------------------------------- A1 e A2

test('A1/A2: inscrição válida envia só o email de confirmação e redireciona para inscricao-enviada', async () => {
  const s = setup();
  const r = await s.run(subscribe(ok));
  assert.equal(r.status, 303);
  assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-enviada/');
  const resend = s.calls.filter((c) => c.url.includes('resend.com'));
  assert.deepEqual(resend.map((c) => c.url), ['https://api.resend.com/emails']);
  const mail = resend[0].body as { to: string[] };
  assert.deepEqual(mail.to, ['leitor@exemplo.com']);
});

test('A2: email inválido tem a mesma resposta, sem envio', async () => {
  for (const email of ['', 'sem-arroba', 'a@b', 'a b@c.com', 'x'.repeat(250) + '@e.com', 'a@b.com\r\nBcc: z@z.com']) {
    const s = setup();
    const r = await s.run(subscribe({ ...ok, email }));
    assert.equal(r.status, 303, email);
    assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-enviada/', email);
    assert.equal(s.calls.filter((c) => c.url.includes('resend.com')).length, 0, email);
  }
});

test('A2: email já inscrito tem a mesma resposta (o Worker não consulta a lista no /subscribe)', async () => {
  const s = setup({ contact: 'active' });
  const r = await s.run(subscribe(ok));
  assert.equal(r.status, 303);
  assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-enviada/');
  assert.ok(!s.calls.some((c) => c.url.includes('/contacts')));
});

test('A1/A2: falha do Resend no envio não muda a resposta nem cria contato', async () => {
  const s = setup({ emailStatus: 500 });
  const r = await s.run(subscribe(ok));
  assert.equal(r.status, 303);
  assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-enviada/');
  assert.ok(!s.calls.some((c) => c.url.includes('/contacts')));
});

// ---------------------------------------------------------------- A3

test('A3: sem token, token reprovado, hostname errado ou siteverify fora do ar: erro de verificação, sem envio', async () => {
  const cases: Array<[string, Parameters<typeof setup>[0], Record<string, string>]> = [
    ['sem token', {}, { email: 'a@b.com' }],
    ['reprovado', { turnstile: { success: false, 'error-codes': ['invalid-input-response'] } }, ok],
    ['outro host', { turnstile: { success: true, hostname: 'evil.example' } }, ok],
    ['fora do ar', { turnstile: new Error('rede') }, ok],
  ];
  for (const [name, o, fields] of cases) {
    const s = setup(o);
    const r = await s.run(subscribe(fields));
    assert.equal(r.status, 303, name);
    assert.equal(loc(r), 'https://guifav.dev/blog/assinar/#erro-verificacao', name);
    assert.equal(s.calls.filter((c) => c.url.includes('resend.com')).length, 0, name);
  }
});

test('A3: o siteverify recebe o segredo, o token e o IP', async () => {
  const s = setup();
  await s.run(subscribe(ok));
  const v = s.calls.find((c) => c.url.includes('siteverify'));
  assert.equal(v?.method, 'POST');
  assert.deepEqual(v?.body, { secret: 'ts_teste', response: 'tok', remoteip: '203.0.113.7' });
});

// ---------------------------------------------------------------- A4

test('A4: link assinado vale por 48 h e verifica email, validade e assinatura', async () => {
  const q = await signLink('leitor@exemplo.com', NOW, SECRET);
  const p = new URLSearchParams(q);
  assert.equal(await verifyLink(p, SECRET, NOW + 47 * 3600e3), 'leitor@exemplo.com');
  assert.equal(await verifyLink(p, SECRET, NOW + 48 * 3600e3 + 1000), null, 'expirado');
  assert.equal(await verifyLink(p, 'outro-segredo-0123456789-0123456789', NOW), null, 'outro segredo');
  for (const k of ['e', 'x', 's']) {
    const t = new URLSearchParams(q);
    const v = t.get(k)!;
    t.set(k, (v[0] === 'A' ? 'B' : 'A') + v.slice(1));
    assert.equal(await verifyLink(t, SECRET, NOW), null, `adulterado em ${k}`);
    const m = new URLSearchParams(q);
    m.delete(k);
    assert.equal(await verifyLink(m, SECRET, NOW), null, `sem ${k}`);
  }
  for (const bad of ['x=abc', 'x=1e20', 'x=-1', 'x=12.5']) {
    const t = new URLSearchParams(q);
    const [k, v] = bad.split('=');
    t.set(k, v);
    assert.equal(await verifyLink(t, SECRET, NOW), null, bad);
  }
});

test('A4: o email de confirmação leva o link assinado do Worker', async () => {
  const s = setup();
  await s.run(subscribe(ok));
  const mail = s.calls.find((c) => c.url.endsWith('/emails'))!.body as { html: string; text: string };
  const m = mail.text.match(/https:\/\/insights\.guifav\.dev\/confirm\?\S+/);
  assert.ok(m, mail.text);
  assert.equal(await verifyLink(new URL(m[0]).searchParams, SECRET, NOW), 'leitor@exemplo.com');
});

test('A4: /confirm com link inválido ou expirado não chama o Resend', async () => {
  const q = await signLink('leitor@exemplo.com', NOW - 49 * 3600e3, SECRET);
  for (const url of [`https://insights.guifav.dev/confirm?${q}`, 'https://insights.guifav.dev/confirm?e=abc&x=1&s=zz', 'https://insights.guifav.dev/confirm']) {
    const s = setup();
    const r = await s.run(new Request(url));
    assert.equal(r.status, 303, url);
    assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-invalida/', url);
    assert.equal(s.calls.length, 0, url);
  }
});

// ---------------------------------------------------------------- A1 e A5

test('A1: /confirm válido cria o contato no segmento e redireciona para inscricao-confirmada', async () => {
  const s = setup({ contact: 'none' });
  const r = await s.run(new Request(`https://insights.guifav.dev/confirm?${await signLink('leitor@exemplo.com', NOW, SECRET)}`));
  assert.equal(r.status, 303);
  assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-confirmada/');
  const create = s.calls.find((c) => c.url === 'https://api.resend.com/contacts' && c.method === 'POST');
  assert.deepEqual(create?.body, {
    email: 'leitor@exemplo.com', unsubscribed: false, segments: [{ id: 'seg-1' }],
    properties: { site_confirmed_at: new Date(NOW).toISOString() },
    topics: [{ id: 'topic-1', subscription: 'opt_in' }],
  });
});

test('T1: email que já existe (POST real é upsert 201): status global, segmento e tópico voltam, com o opt-in registrado', async () => {
  for (const contact of ['active', 'unsubscribed'] as const) {
    for (const topic of ['opt_in', 'opt_out'] as const) {
      const s = setup({ contact, topic });
      const r = await s.run(new Request(`https://insights.guifav.dev/confirm?${await signLink('leitor@exemplo.com', NOW, SECRET)}`));
      const why = `${contact}/${topic}`;
      assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-confirmada/', why);
      assert.deepEqual({ ...s.state, props: { ...s.state.props } }, { exists: true, unsubscribed: false, topic: 'opt_in', radar: 'opt_out', inSegment: true,
        props: { site_confirmed_at: new Date(NOW).toISOString() } }, why);
    }
  }
});

test('A5: se a API recusar o POST de um email existente (409/422), o caminho de reserva reativa sem duplicar', async () => {
  for (const [contact, createStatus] of [['active', 409], ['unsubscribed', 422]] as const) {
    const s = setup({ contact, createStatus, topic: 'opt_out' });
    const r = await s.run(new Request(`https://insights.guifav.dev/confirm?${await signLink('leitor@exemplo.com', NOW, SECRET)}`));
    assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-confirmada/', contact);
    const writes = s.calls.filter((c) => c.method !== 'GET' && c.url.includes('/contacts'));
    assert.deepEqual(writes.map((c) => `${c.method} ${c.url}`), [
      'POST https://api.resend.com/contacts',
      'PATCH https://api.resend.com/contacts/leitor@exemplo.com',
      'PATCH https://api.resend.com/contacts/c1/topics',
      'POST https://api.resend.com/contacts/c1/segments/seg-1',
    ], contact);
    // Quem tinha saído só da newsletter (tópico) volta para ela ao confirmar pelo site.
    assert.deepEqual(writes[2].body, [{ id: 'topic-1', subscription: 'opt_in' }], contact);
    // A8: a reativação também registra o opt-in pelo site, que protege o contato da sincronização com o Substack.
    assert.deepEqual(writes[1].body, { unsubscribed: false, properties: { site_confirmed_at: new Date(NOW).toISOString() } }, contact);
    assert.deepEqual([s.state.unsubscribed, s.state.topic, s.state.inSegment], [false, 'opt_in', true], contact);
    assert.deepEqual(s.state.props, { site_confirmed_at: new Date(NOW).toISOString() }, contact); // estado final, não só o corpo
  }
});

test('A5: erro do Resend na confirmação devolve 502 e não finge sucesso', async () => {
  const s = setup({ createStatus: 500 });
  const r = await s.run(new Request(`https://insights.guifav.dev/confirm?${await signLink('leitor@exemplo.com', NOW, SECRET)}`));
  assert.equal(r.status, 502);
});

// ---------------------------------------------------------------- A6

test('A6: limite por email e por IP: mesma resposta, sem envio', async () => {
  for (const o of [{ rlEmail: false }, { rlIp: false }]) {
    const s = setup(o);
    const r = await s.run(subscribe(ok));
    assert.equal(r.status, 303);
    assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-enviada/');
    assert.equal(s.calls.filter((c) => c.url.includes('resend.com')).length, 0);
  }
  const s = setup();
  await s.run(subscribe(ok));
  assert.deepEqual(s.rl, ['ip:203.0.113.7', 'email:leitor@exemplo.com']);
});

// ---------------------------------------------------------------- A7

test('A7: origem, método e rota', async () => {
  const s = setup();
  assert.equal((await s.run(subscribe(ok, { origin: 'https://evil.example' }))).status, 403);
  const noOrigin = new Request('https://insights.guifav.dev/subscribe', { method: 'POST', body: 'email=a@b.com' });
  assert.equal((await s.run(noOrigin)).status, 403);
  assert.equal((await s.run(new Request('https://insights.guifav.dev/subscribe'))).status, 405);
  assert.equal((await s.run(new Request('https://insights.guifav.dev/confirm', { method: 'POST', headers: { origin: 'https://guifav.dev' } }))).status, 405);
  assert.equal((await s.run(new Request('https://insights.guifav.dev/'))).status, 404);
  assert.equal((await s.run(new Request('https://insights.guifav.dev/admin'))).status, 404);
  assert.equal(s.calls.length, 0);
});

test('A7: corpo grande demais é recusado', async () => {
  const s = setup();
  const r = await s.run(subscribe({ ...ok, lixo: 'x'.repeat(20_000) }));
  assert.equal(r.status, 413);
  assert.equal(s.calls.length, 0);
});

// ---------------------------------------------------------------- A8

test('A8: wrangler.toml sem segredos e com os nomes dos segredos documentados', () => {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf-8');
  assert.doesNotMatch(toml, /re_[A-Za-z0-9]{8,}|0x[0-9A-Fa-f]{20,}|RESEND_API_KEY\s*=|TURNSTILE_SECRET\s*=|CONFIRM_SECRET\s*=|FORGET_HMAC_KEY\s*=/);
  for (const k of ['RESEND_API_KEY', 'TURNSTILE_SECRET', 'CONFIRM_SECRET', 'FORGET_HMAC_KEY', 'GA4_API_SECRET']) assert.match(toml, new RegExp(`#.*${k}`));
});

test('A8: segredo de confirmação curto demais derruba o Worker em vez de assinar fraco', async () => {
  const s = setup();
  s.env.CONFIRM_SECRET = 'curto';
  const r = await s.run(subscribe(ok));
  assert.equal(r.status, 500);
  assert.equal(s.calls.filter((c) => c.url.includes('resend.com')).length, 0);
});

// ---------------------------------------------------------------- A9

test('A9: email de confirmação com remetente, reply-to, HTML e texto, e um único link', async () => {
  const s = setup();
  await s.run(subscribe(ok));
  const mail = s.calls.find((c) => c.url.endsWith('/emails'))!.body as Record<string, unknown>;
  assert.equal(mail.from, 'Guilherme Favaron | Expert Insights <insights@guifav.dev>');
  assert.equal(mail.reply_to, 'contact@guifav.dev');
  assert.match(String(mail.subject), /Confirme/);
  const links = String(mail.html).match(/href="[^"]+"/g) ?? [];
  assert.equal(links.length, 1, String(mail.html));
  assert.match(links[0], /^href="https:\/\/insights\.guifav\.dev\/confirm\?/);
});

test('A9: endereço com caracteres de HTML é escapado no corpo', () => {
  const { html } = confirmationEmail('a"<b>@exemplo.com', 'https://insights.guifav.dev/confirm?e=1&x=2&s=3');
  assert.ok(!html.includes('<b>@'), html);
  assert.ok(html.includes('&lt;b&gt;'), html);
  assert.ok(html.includes('href="https://insights.guifav.dev/confirm?e=1&amp;x=2&amp;s=3"'), html);
});

test('contactPath: @ literal, o resto codificado', () => {
  assert.equal(contactPath('a+b@x.com'), 'https://api.resend.com/contacts/a%2Bb@x.com');
});

test('normalizeEmail: minúsculas e sem espaço nas pontas; recusa cabeçalho e controle', () => {
  assert.equal(normalizeEmail('  A.B+tag@Exemplo.COM.br '), 'a.b+tag@exemplo.com.br');
  for (const bad of ['a@b', '@b.com', 'a@-b.com', 'a@b.com\nbcc@x.com', 'a@b..com', 'a<b>@c.com', 'a@b.com,c@d.com']) assert.equal(normalizeEmail(bad), null, bad);
});

// ---------------------------------------------------------------- rodada 1 do gate (#31)

const confirmUrl = async () => `https://insights.guifav.dev/confirm?${await signLink('leitor@exemplo.com', NOW, SECRET)}`;

test('A5: erro do Resend ao incluir no segmento não vira sucesso (409 resource_locked, 422, 500)', async () => {
  for (const segStatus of [409, 422, 500]) {
    const s = setup({ contact: 'active', createStatus: 409, segStatus });
    const r = await s.run(new Request(await confirmUrl()));
    assert.equal(r.status, 502, String(segStatus));
    assert.ok(s.calls.some((c) => c.url.startsWith('https://api.resend.com/contacts/c1/segments?') && c.method === 'GET'), String(segStatus));
  }
});

test('A5: inclusão que falha, mas a lista do contato mostra o segmento, é sucesso', async () => {
  const s = setup({ contact: 'active', createStatus: 409, segStatus: 409, segments: ['outro', 'seg-1'] });
  const r = await s.run(new Request(await confirmUrl()));
  assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-confirmada/');
});

test('T1: contato novo entra no tópico pelo próprio POST, sem chamada extra', async () => {
  const s = setup({ contact: 'none' });
  const r = await s.run(new Request(await confirmUrl()));
  assert.equal(r.status, 303);
  assert.equal(s.calls.filter((c) => c.url.includes('/topics')).length, 0);
});

test('T1: falha ao devolver o contato ao tópico vira 502, sem incluir no segmento', async () => {
  for (const topicStatus of [422, 500]) {
    const s = setup({ contact: 'unsubscribed', createStatus: 409, topicStatus });
    const r = await s.run(new Request(await confirmUrl()));
    assert.equal(r.status, 502, String(topicStatus));
    assert.equal(s.calls.filter((c) => c.url.includes('/segments/')).length, 0, String(topicStatus));
  }
});

test('T1: sem TOPIC_ID o Worker não cadastra ninguém (500), e o wrangler.toml traz o tópico real', async () => {
  const s = setup({ contact: 'none' });
  s.env.TOPIC_ID = '';
  const r = await s.run(new Request(await confirmUrl()));
  assert.equal(r.status, 500);
  assert.equal(s.calls.length, 0);
  assert.equal(tomlVar('TOPIC_ID'), '77f2a0b8-16aa-4ac6-9840-c352559edb51');
});

test('A5: falha ao reativar o contato devolve 502', async () => {
  const s = setup({ contact: 'unsubscribed', createStatus: 409, patchStatus: 500 });
  const r = await s.run(new Request(await confirmUrl()));
  assert.equal(r.status, 502);
});

test('A1/A7: HEAD /confirm com link válido responde 405 e não chama o Resend', async () => {
  const s = setup({ contact: 'none' });
  const r = await s.run(new Request(await confirmUrl(), { method: 'HEAD' }));
  assert.equal(r.status, 405);
  assert.equal(s.calls.length, 0);
});

test('A4: validade adulterada para outro horário numérico é recusada pela assinatura, também na rota', async () => {
  const p = new URLSearchParams(await signLink('leitor@exemplo.com', NOW, SECRET));
  p.set('x', String(Number(p.get('x')) + 365 * 86400));
  assert.equal(await verifyLink(p, SECRET, NOW), null);
  const s = setup({ contact: 'none' });
  const r = await s.run(new Request(`https://insights.guifav.dev/confirm?${p}`));
  assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-invalida/');
  assert.equal(s.calls.length, 0);
});

test('A6: limites do wrangler.toml são 5 por IP e 1 por email, a cada 60 s', () => {
  const block = (name: string) => {
    const m = TOML.match(new RegExp(`\\[\\[ratelimits\\]\\]\\s*\\nname = "${name}"\\s*\\nnamespace_id = "\\d+"\\s*\\nsimple = \\{ limit = (\\d+), period = (\\d+) \\}`));
    assert.ok(m, name);
    return [Number(m[1]), Number(m[2])];
  };
  assert.deepEqual(block('RL_IP'), [5, 60]);
  assert.deepEqual(block('RL_EMAIL'), [1, 60]);
});

test('A6: o limite por IP vale antes do Turnstile; acima dele, nem o siteverify é chamado', async () => {
  const s = setup({ rlIp: false });
  const r = await s.run(subscribe(ok));
  assert.equal(r.status, 303);
  assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-enviada/');
  assert.equal(s.calls.length, 0);
  const t = setup({ turnstile: { success: false } });
  await t.run(subscribe(ok));
  assert.deepEqual(t.rl, ['ip:203.0.113.7']);
});

test('A8: nenhum arquivo do Worker atribui segredo, com chave TOML entre aspas ou não', () => {
  const root = new URL('../', import.meta.url);
  const files: string[] = [];
  const walk = (dir: URL) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'tests') continue;
      const u = new URL(e.name + (e.isDirectory() ? '/' : ''), dir);
      if (e.isDirectory()) walk(u);
      else files.push(u.pathname);
    }
  };
  walk(root);
  assert.ok(files.some((f) => f.endsWith('wrangler.toml')));
  const secret = /^\s*["']?(RESEND_API_KEY|TURNSTILE_SECRET|CONFIRM_SECRET|FORGET_HMAC_KEY|GA4_API_SECRET)["']?\s*[=:]\s*["'][^"']+/m;
  for (const f of files) {
    const t = readFileSync(f, 'utf-8');
    assert.doesNotMatch(t, secret, f);
    assert.doesNotMatch(t, /\bre_[A-Za-z0-9_]{16,}/, f);
  }
  assert.ok(secret.test('"CONFIRM_SECRET" = "segredo-real-com-mais-de-32-caracteres"'));
  assert.ok(secret.test("RESEND_API_KEY = 're_xxx'"));
  const gitignore = readFileSync(new URL('../../../.gitignore', import.meta.url), 'utf-8');
  assert.match(gitignore, /^\.dev\.vars$/m);
});

test('A9: remetente e reply-to vêm do wrangler.toml real; um único link, o de confirmação, no HTML e no texto', async () => {
  assert.equal(tomlVar('FROM'), 'Guilherme Favaron | Expert Insights <insights@guifav.dev>');
  assert.equal(tomlVar('REPLY_TO'), 'contact@guifav.dev');
  const s = setup();
  await s.run(subscribe(ok));
  const mail = s.calls.find((c) => c.url.endsWith('/emails'))!.body as { html: string; text: string };
  assert.equal(typeof mail.text, 'string');
  const textUrls = mail.text.match(/https?:\/\/\S+/g) ?? [];
  const hrefs = [...mail.html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
  const htmlUrls = mail.html.match(/https?:\/\/[^\s"'<>]+/g) ?? [];
  assert.equal(textUrls.length, 1, mail.text);
  assert.equal(hrefs.length, 1, mail.html);
  assert.equal(htmlUrls.length, 1, mail.html);
  assert.equal(hrefs[0], textUrls[0]);
  assert.ok(textUrls[0].startsWith('https://insights.guifav.dev/confirm?'));
  assert.equal(await verifyLink(new URL(textUrls[0]).searchParams, SECRET, NOW), 'leitor@exemplo.com');
});

// ---------------------------------------------------------------- rodada 2 do gate (#31), P3 do Astra

test('A5: inclusão recusada e o contato só em outro segmento: 502, nunca sucesso', async () => {
  const s = setup({ contact: 'active', createStatus: 409, segStatus: 409, segments: ['outro'] });
  const r = await s.run(new Request(await confirmUrl()));
  assert.equal(r.status, 502);
  assert.equal(loc(r), null);
});

test('A5: o segmento na segunda página da lista conta (paginação por after, 100 por página)', async () => {
  const many = Array.from({ length: 130 }, (_, i) => `s${i}`);
  many.splice(110, 0, 'seg-1');
  const s = setup({ contact: 'active', createStatus: 409, segStatus: 409, segments: many });
  const r = await s.run(new Request(await confirmUrl()));
  assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-confirmada/');
  const pages = s.calls.filter((c) => c.url.startsWith('https://api.resend.com/contacts/c1/segments?'));
  assert.equal(pages.length, 2);
  assert.equal(new URL(pages[0].url).searchParams.get('limit'), '100');
  assert.equal(new URL(pages[1].url).searchParams.get('after'), 's99');
});

test('A5: lista sem o segmento em nenhuma página, ou página que falha: 502', async () => {
  const many = Array.from({ length: 150 }, (_, i) => `s${i}`);
  const s = setup({ contact: 'active', createStatus: 409, segStatus: 409, segments: many });
  assert.equal((await s.run(new Request(await confirmUrl()))).status, 502);
  const t = setup({ contact: 'active', createStatus: 409, segStatus: 409, segments: many, segListStatus: 500 });
  assert.equal((await t.run(new Request(await confirmUrl()))).status, 502);
});

test('A5: a leitura dos segmentos para em 20 páginas; o segmento na 21ª não conta (502)', async () => {
  // P3 do Astra no #34: sem este teste, trocar o teto de 20 páginas passava em silêncio.
  const many = Array.from({ length: 2100 }, (_, i) => `s${i}`);
  many.splice(2050, 0, 'seg-1');
  const s = setup({ contact: 'active', createStatus: 409, segStatus: 409, segments: many });
  const r = await s.run(new Request(await confirmUrl()));
  assert.equal(r.status, 502);
  assert.notEqual(loc(r), 'https://guifav.dev/blog/inscricao-confirmada/');
  assert.equal(s.calls.filter((c) => c.url.startsWith('https://api.resend.com/contacts/c1/segments?')).length, 20);
});

test('A5: falha de rede ou JSON inválido do Resend na confirmação viram 502, sem rejeitar o handler', async () => {
  const cases: Opts[] = [
    { contact: 'none', throwOn: 'api.resend.com/contacts' },
    { contact: 'active', createStatus: 409, throwOn: 'api.resend.com/contacts/c1/segments' },
    { contact: 'active', createStatus: 409, badJsonOn: 'api.resend.com/contacts/leitor' },
    { contact: 'active', createStatus: 409, segStatus: 409, badJsonOn: 'api.resend.com/contacts/c1/segments?' },
  ];
  for (const o of cases) {
    const s = setup(o);
    const r = await s.run(new Request(await confirmUrl()));
    assert.equal(r.status, 502, JSON.stringify(o));
  }
});

test('nome da lista: Expert Insights, de Guilherme Favaron, sem "newsletter" nem "IA Aplicada" (Gui, 12/11/2026)', () => {
  const m = confirmationEmail('a@b.com', 'https://insights.guifav.dev/confirm?x=1');
  assert.equal(m.subject, 'Confirme sua inscrição nos Expert Insights');
  for (const body of [m.text, m.html]) {
    assert.match(body, /nos Expert Insights, os artigos de Guilherme Favaron por email\./);
    assert.doesNotMatch(body, /newsletter/i);
    assert.doesNotMatch(body, /IA Aplicada/);
  }
});

// ---------------------------------------------------------------- Conversões (issue #97)

const confirmar = async (q: string) => new Request(`https://insights.guifav.dev/confirm?${q}`);

test('C7: /confirm concluído grava uma conversão newsletter_confirm; o mesmo link aberto de novo não duplica', async () => {
  const s = setup({ contact: 'none' });
  const q = await signLink('leitor@exemplo.com', NOW, SECRET);
  assert.equal(loc(await s.run(await confirmar(q))), 'https://guifav.dev/blog/inscricao-confirmada/');
  await s.settle();
  s.avanca(3600e3); // segundo clique uma hora depois, ainda dentro das 48 h: a primeira ocorrência fica como está
  assert.equal(loc(await s.run(await confirmar(q))), 'https://guifav.dev/blog/inscricao-confirmada/');
  const c = await s.rows('conversions');
  assert.equal(c.length, 1);
  assert.deepEqual(c[0], {
    id: createHash('sha256').update(`newsletter_confirm\n${new URLSearchParams(q).get('s')}`).digest('hex'), email: 'leitor@exemplo.com',
    action: 'newsletter_confirm', material: null, interests: JSON.stringify([{ id: 'EXPERT_INSIGHTS', rotulo: 'Expert Insights' }]),
    occurred_at: new Date(NOW).toISOString(), synced_at: null, verified: 1, ga_client_id: null, ga_session_id: null, request_id: null, file: null,
    ...SEM_ORIGEM, // link v1, sem origem (emitido antes da #114)
    twenty_person_id: null, // gravada só pelo conversoes_sync.py (#193)
  });
  assert.ok(!JSON.stringify(c).includes(new URLSearchParams(q).get('s')!), 'o D1 nunca guarda a assinatura do link');
});

test('C7: o link de confirmação só vale com a assinatura canônica; as variantes não confirmam nem gravam', async () => {
  const s = setup({ contact: 'none' });
  const q = await signLink('leitor@exemplo.com', NOW, SECRET);
  const sg = new URLSearchParams(q).get('s')!;
  for (const v of variantes(sg)) {
    assert.equal(loc(await s.run(await confirmar(q.replace(`s=${sg}`, `s=${v}`)))), 'https://guifav.dev/blog/inscricao-invalida/', v);
  }
  assert.equal((await s.rows('conversions')).length, 0);
  assert.equal(s.calls.filter((c) => c.url.startsWith('https://api.resend.com/contacts')).length, 0);
});

test('C7: confirmação que falha (502) ou link inválido não grava conversão', async () => {
  const falha = setup({ createStatus: 500 });
  assert.equal((await falha.run(await confirmar(await signLink('leitor@exemplo.com', NOW, SECRET)))).status, 502);
  assert.equal((await falha.rows('conversions')).length, 0);
  const invalido = setup({ contact: 'none' });
  await invalido.run(await confirmar('e=x&x=1&s=y'));
  assert.equal((await invalido.rows('conversions')).length, 0);
});

test('C7: D1 fora do ar não derruba a confirmação, e o log não leva o email', async () => {
  const s = setup({ contact: 'none', d1Falha: /conversions/ });
  let r: Response | undefined;
  const erros = await capturaErros(async () => {
    r = await s.run(await confirmar(await signLink('leitor@exemplo.com', NOW, SECRET)));
    await s.settle();
  });
  assert.equal(loc(r!), 'https://guifav.dev/blog/inscricao-confirmada/');
  assert.equal(erros.length, 1);
  assert.equal(erros[0], 'conversão não gravada (newsletter_confirm): D1_ERROR: UNIQUE constraint failed for <email>');
  assert.ok(!erros.join('\n').includes('exemplo.com'));
});

test('C8: o wrangler.toml liga o mesmo D1 do painel, com o binding DB', () => {
  const admin = readFileSync(new URL('../../admin/wrangler.toml', import.meta.url), 'utf-8');
  const bloco = (t: string) => t.match(/\[\[d1_databases\]\]\nbinding = "DB"\ndatabase_name = "([^"]+)"\ndatabase_id = "([^"]+)"/)?.slice(1);
  assert.ok(bloco(TOML), 'binding DB ausente do wrangler.toml do newsletter');
  assert.deepEqual(bloco(TOML), bloco(admin));
});

test('C7: D1 que não responde não segura a confirmação (gravação por waitUntil e leitura do marcador com prazo, #134)', async () => {
  const limite = <T>(p: Promise<T>) => Promise.race([p,
    new Promise<never>((_, no) => setTimeout(() => no(new Error('a confirmação esperou o D1')), 1000))]);
  const sConv = setup({ contact: 'none', d1Pendura: /conversions/ });
  const rConv = await limite(sConv.run(await confirmar(await signLink('leitor@exemplo.com', NOW, SECRET))));
  assert.equal(loc(rConv), 'https://guifav.dev/blog/inscricao-confirmada/');

  const s = setup({ contact: 'none', d1Pendura: /conversions|forgotten/, forgetTimeoutMs: 30 });
  let r!: Response;
  const erros = await capturaErros(async () => {
    r = await limite(s.run(await confirmar(await signLink('leitor@exemplo.com', NOW, SECRET))));
  });
  assert.equal(r.status, 502);
  assert.equal(s.calls.length, 0);
  assert.equal(erros.length, 1);
  assert.ok(!erros[0].includes('exemplo.com'), erros[0]);
});

test('C9: a conversão da confirmação passa por waitUntil e só grava quando ele a completa', async () => {
  let libera!: () => void;
  const s = setup({ contact: 'none', d1Porta: new Promise<void>((ok) => (libera = ok)) });
  assert.equal(loc(await s.run(await confirmar(await signLink('leitor@exemplo.com', NOW, SECRET)))), 'https://guifav.dev/blog/inscricao-confirmada/');
  assert.equal(s.pendentes(), 1);
  libera();
  assert.equal((await s.rows('conversions')).length, 1);
});

// ---------------------------------------------------------------- AI Intelligence Radar (issue #261)

const radar = { ...ok, lista: 'radar' };
const origemRadar = parseOrigem(new URLSearchParams({ origem_canal: 'direto' }));
const linkRadar = (nowMs = NOW) => signLink('leitor@exemplo.com', nowMs, SECRET, origemRadar, 'radar');

test('R1: inscrição pela página do Radar manda a confirmação do Radar, do remetente do Radar, com a lista no link', async () => {
  const s = setup();
  const r = await s.run(subscribe(radar));
  assert.equal(r.status, 303);
  assert.equal(loc(r), 'https://guifav.dev/radar/inscricao-enviada/');
  const mail = s.calls.find((c) => c.url.endsWith('/emails'))!.body as { from: string; to: string[]; reply_to: string; subject: string;
    text: string; html: string; tags: unknown };
  assert.deepEqual(mail.tags, [{ name: 'tipo', value: 'confirmacao' }]);
  assert.equal(mail.from, 'Guilherme Favaron | AI Intelligence Radar <radar@expert.guifav.dev>');
  assert.deepEqual(mail.to, ['leitor@exemplo.com']);
  assert.equal(mail.reply_to, 'contact@guifav.dev');
  assert.equal(mail.subject, 'Confirme sua inscrição no AI Intelligence Radar');
  const m = mail.text.match(/https:\/\/insights\.guifav\.dev\/confirm\?\S+/);
  assert.ok(m, mail.text);
  const v = await verifyConfirmLink(new URL(m[0]).searchParams, SECRET, NOW);
  assert.equal(v?.lista, 'radar');
  assert.equal(v?.email, 'leitor@exemplo.com');
  // texto aprovado pelo Gui (05/12), no texto puro com "pelo link abaixo"
  assert.equal(mail.text, ['Olá,', '', 'Para receber o AI Intelligence Radar, a edição diária sobre IA para CTOs, e os Expert Insights, '
    + 'os artigos de Guilherme Favaron, confirme sua inscrição pelo link abaixo. O link vale por 48 horas.', '', m[0], '',
  'Se não foi você quem pediu, ignore este email: sem a confirmação, nada é enviado.'].join('\n'));
  assert.ok(mail.html.includes('confirme sua inscrição pelo botão abaixo. O link vale por 48 horas.'), mail.html);
  assert.ok(mail.html.includes('>Confirmar inscrição</a>'));
  // o pedido dos Expert Insights continua o de sempre
  const e = setup();
  await e.run(subscribe(ok));
  const em = e.calls.find((c) => c.url.endsWith('/emails'))!.body as { from: string; text: string; tags: unknown };
  assert.equal(em.from, tomlVar('FROM'));
  assert.deepEqual(em.tags, [{ name: 'tipo', value: 'confirmacao' }]);
  const lk = em.text.match(/https:\/\/insights\.guifav\.dev\/confirm\?\S+/)![0];
  assert.equal(new URL(lk).searchParams.has('l'), false);
});

test('R1: o email do Radar escapa o link no HTML', () => {
  const m = radarConfirmationEmail('https://insights.guifav.dev/confirm?e=a&x=1"><script>');
  assert.ok(!m.html.includes('"><script>'));
  assert.ok(m.html.includes('&amp;x=1&quot;&gt;&lt;script&gt;'));
});

test('R2: verificação antirrobô reprovada pela página do Radar volta para o Radar, sem envio', async () => {
  const s = setup({ turnstile: { success: false } });
  const r = await s.run(subscribe(radar));
  assert.equal(loc(r), 'https://guifav.dev/radar/#erro-verificacao');
  assert.equal(s.calls.filter((c) => c.url.includes('resend.com')).length, 0);
});

test('R3: lista desconhecida, vazia ou repetida é pedido malformado (400), antes de qualquer chamada', async () => {
  for (const corpo of ['lista=outra', 'lista=', 'lista=radar&lista=radar', 'lista=RADAR', 'lista=radar&lista=outra']) {
    const s = setup();
    const req = new Request('https://insights.guifav.dev/subscribe', { method: 'POST', headers: { 'content-type':
      'application/x-www-form-urlencoded', origin: 'https://guifav.dev', 'cf-connecting-ip': '203.0.113.7' },
    body: `email=a%40b.com&cf-turnstile-response=tok&${corpo}` });
    const r = await s.run(req);
    assert.equal(r.status, 400, corpo);
    assert.equal(s.calls.length, 0, corpo);
    assert.deepEqual(s.rl, [], corpo);
  }
});

test('R4: sem o tópico ou o remetente do Radar, a inscrição no Radar não sai (500) e a dos Expert Insights continua', async () => {
  for (const semRadar of ['topico', 'remetente'] as const) {
    const s = setup({ semRadar, contact: 'none' });
    assert.equal((await s.run(subscribe(radar))).status, 500, semRadar);
    assert.equal((await s.run(new Request(`https://insights.guifav.dev/confirm?${await linkRadar()}`))).status, 500, semRadar);
    assert.equal(s.calls.length, 0, semRadar);
    assert.equal(loc(await s.run(subscribe(ok))), 'https://guifav.dev/blog/inscricao-enviada/', semRadar);
    const c = await s.run(new Request(`https://insights.guifav.dev/confirm?${await signLink('leitor@exemplo.com', NOW, SECRET)}`));
    assert.equal(loc(c), 'https://guifav.dev/blog/inscricao-confirmada/', semRadar);
    assert.deepEqual([s.state.topic, s.state.radar], ['opt_in', 'opt_out'], semRadar);
  }
});

test('R5: o link do Radar inscreve nos Expert Insights e no Radar, e grava a conversão com os dois interesses', async () => {
  const s = setup({ contact: 'none' });
  const q = await linkRadar();
  const r = await s.run(new Request(`https://insights.guifav.dev/confirm?${q}`));
  assert.equal(r.status, 303);
  assert.equal(loc(r), 'https://guifav.dev/radar/inscricao-confirmada/');
  const create = s.calls.find((c) => c.url === 'https://api.resend.com/contacts' && c.method === 'POST');
  assert.deepEqual((create?.body as { topics: unknown }).topics, [{ id: 'topic-1', subscription: 'opt_in' },
    { id: 'topic-radar', subscription: 'opt_in' }]);
  assert.deepEqual([s.state.exists, s.state.unsubscribed, s.state.topic, s.state.radar, s.state.inSegment],
    [true, false, 'opt_in', 'opt_in', true]);
  const c = await s.rows('conversions');
  assert.equal(c.length, 1);
  assert.equal(c[0].action, 'newsletter_confirm');
  assert.equal(c[0].interests, JSON.stringify([{ id: 'EXPERT_INSIGHTS', rotulo: 'Expert Insights' },
    { id: 'AI_RADAR', rotulo: 'AI Intelligence Radar' }]));
  assert.equal(c[0].origin_channel, 'direto');
});

test('R6: contato que saiu de tudo volta aos dois tópicos pelo link do Radar, também pelo caminho de reserva', async () => {
  for (const createStatus of [undefined, 409] as const) {
    const s = setup({ contact: 'unsubscribed', topic: 'opt_out', radar: 'opt_out', createStatus });
    const r = await s.run(new Request(`https://insights.guifav.dev/confirm?${await linkRadar()}`));
    assert.equal(loc(r), 'https://guifav.dev/radar/inscricao-confirmada/', String(createStatus));
    assert.deepEqual([s.state.unsubscribed, s.state.topic, s.state.radar], [false, 'opt_in', 'opt_in'], String(createStatus));
    if (createStatus) {
      const t = s.calls.find((c) => c.url === 'https://api.resend.com/contacts/c1/topics');
      assert.deepEqual(t?.body, [{ id: 'topic-1', subscription: 'opt_in' }, { id: 'topic-radar', subscription: 'opt_in' }]);
    }
  }
});

test('R7: listas separadas: confirmar só os Expert Insights não mexe no Radar, nem para pôr nem para tirar', async () => {
  for (const radarAntes of ['opt_in', 'opt_out'] as const) {
    for (const createStatus of [undefined, 409] as const) {
      const s = setup({ contact: 'active', topic: 'opt_out', radar: radarAntes, createStatus });
      const r = await s.run(new Request(`https://insights.guifav.dev/confirm?${await signLink('leitor@exemplo.com', NOW, SECRET)}`));
      const why = `${radarAntes}/${createStatus}`;
      assert.equal(loc(r), 'https://guifav.dev/blog/inscricao-confirmada/', why);
      assert.deepEqual([s.state.topic, s.state.radar], ['opt_in', radarAntes], why);
      assert.ok(!JSON.stringify(s.calls).includes('topic-radar'), why);
    }
  }
});

test('R8: link do Radar inválido, de email esquecido ou bloqueado vai para a página de link inválido do Radar', async () => {
  const q = await linkRadar(NOW - 49 * 3600e3);
  const s = setup({ contact: 'none' });
  assert.equal(loc(await s.run(new Request(`https://insights.guifav.dev/confirm?${q}`))), 'https://guifav.dev/radar/inscricao-invalida/');
  const adulterado = new URLSearchParams(await linkRadar());
  adulterado.set('o', 'pago~google~~~~/');
  assert.equal(loc(await s.run(new Request(`https://insights.guifav.dev/confirm?${adulterado}`))), 'https://guifav.dev/radar/inscricao-invalida/');
  assert.equal(s.calls.length, 0);
  const b = setup({ contact: 'none' });
  b.db.prepare('INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES (?, ?)')
    .run(await bloqueadoHmac('leitor@exemplo.com', FORGET_KEY), '2026-11-10T11:00:00.000Z');
  assert.equal(loc(await b.run(new Request(`https://insights.guifav.dev/confirm?${await linkRadar()}`))), 'https://guifav.dev/radar/inscricao-invalida/');
  assert.equal(b.calls.length, 0);
  const f = setup({ contact: 'none' });
  f.db.prepare('INSERT INTO forgotten (email_hmac, forgotten_at) VALUES (?, ?)')
    .run(await forgetHmac('leitor@exemplo.com', FORGET_KEY), new Date(NOW + 1000).toISOString());
  assert.equal(loc(await f.run(new Request(`https://insights.guifav.dev/confirm?${await linkRadar()}`))), 'https://guifav.dev/radar/inscricao-invalida/');
  assert.equal(f.calls.length, 0);
  // bloqueado também não recebe a confirmação do Radar; a resposta é a mesma de sempre
  const bs = setup();
  bs.db.prepare('INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES (?, ?)')
    .run(await bloqueadoHmac('leitor@exemplo.com', FORGET_KEY), '2026-11-10T11:00:00.000Z');
  assert.equal(loc(await bs.run(subscribe(radar))), 'https://guifav.dev/radar/inscricao-enviada/');
  assert.ok(!bs.calls.some((c) => c.url.endsWith('/emails')));
});

test('R9: o wrangler.toml traz o tópico real do Radar, o remetente do Radar e o remetente no heating do site', () => {
  assert.equal(tomlVar('RADAR_TOPIC_ID'), 'd52baf21-dc0f-4535-855b-a5a88b8d5b3e');
  assert.notEqual(tomlVar('RADAR_TOPIC_ID'), tomlVar('TOPIC_ID'));
  assert.equal(tomlVar('RADAR_FROM'), 'Guilherme Favaron | AI Intelligence Radar <radar@expert.guifav.dev>');
  assert.ok(tomlVar('HEATING_REMETENTES_SITE').split(',').includes('radar@expert.guifav.dev'));
});
