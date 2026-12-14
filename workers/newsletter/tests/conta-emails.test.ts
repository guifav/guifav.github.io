// Testes das preferências de email da área logada /conta/ (issue #284, corte 5):
//   GET /conta/emails  leitura ao vivo no Resend (bloqueado, 404, unsubscribed, segmento, tópicos paginados, 502/503)
//   PUT /conta/emails  Decisões 1 e 2, proteção contra tópico dormente, prova de consentimento HEX64, opt_out por tópico
// Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handle, type Env } from '../src/index.ts';
import { FIREBASE_ISSUER, FIREBASE_PROJECT_ID, FIREBASE_TENANT_ID, JWKS_URL, resetJwksCache } from '../src/identidade.ts';
import { CONTA_BODY_MAX } from '../src/conta.ts';
import { contaNewsletterConfirmId } from '../src/conta-emails.ts';
import { conversionId } from '../src/conversoes.ts';
import { INTERESSES } from '../src/materiais.ts';
import { bloqueadoHmac } from '../src/bloqueio.ts';
import { d1, rows, capturaErros } from './d1.ts';

const NOW = Date.UTC(2026, 11, 10, 5, 0, 0);
const NOW_SEC = Math.floor(NOW / 1000);
const FORGET_KEY = 'chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789';
const TOML = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf-8');
const tomlVar = (k: string) => TOML.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, 'm'))![1];
const enc = new TextEncoder();
const b64urlJson = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf-8').toString('base64url');

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true, ['sign', 'verify'],
);
const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
const JWK = { kty: pub.kty, n: pub.n, e: pub.e, alg: 'RS256', use: 'sig', kid: 'kid-emails' };

async function token(over: Record<string, unknown> = {}, nowSec = NOW_SEC): Promise<string> {
  const payload = {
    iss: FIREBASE_ISSUER, aud: FIREBASE_PROJECT_ID, sub: 'UidEmails123', iat: nowSec - 60, exp: nowSec + 3600,
    email: 'Leitor@Exemplo.com', email_verified: true, firebase: { tenant: FIREBASE_TENANT_ID, sign_in_provider: 'google.com' },
    ...over,
  };
  const input = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: JWK.kid })}.${b64urlJson(payload)}`;
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, enc.encode(input)));
  return `${input}.${Buffer.from(sig).toString('base64url')}`;
}

type TopicSub = 'opt_in' | 'opt_out' | null;
type Call = { url: string; method: string; body: any };

interface SetupOpts {
  contact?: 'none' | 'active' | 'unsubscribed';
  segments?: string[];
  ei?: TopicSub;
  radar?: TopicSub;
  props?: Record<string, string>;
  extraTopics?: Array<{ id: string; subscription: 'opt_in' | 'opt_out' }>;
  topicsPageSize?: number;
  rlConta?: boolean;
  resendKey?: string;
  forgetKey?: string;
  segmentId?: string;
  topicId?: string;
  radarTopicId?: string | undefined;
  contactGetStatus?: number | (() => number | undefined);
  contactGetBadJson?: boolean;
  segmentsStatus?: number;
  segmentsCursorMode?: 'repeat' | 'cycle' | 'missing' | (() => 'repeat' | 'cycle' | 'missing' | null);
  topicsStatus?: number | (() => number | undefined);
  topicsBadJson?: boolean;
  topicsBadSub?: boolean;
  topicsRepeatCursor?: boolean;
  createStatus?: number | (() => number | undefined);
  patchContactStatus?: number;
  patchTopicsStatus?: number | (() => number | undefined);
  throwOnPatchTopics?: () => 'before' | 'after' | false;
  onPatchTopics?: (state: { ei: TopicSub; radar: TopicSub; exists: boolean; unsubscribed: boolean; segments: string[]; props: Record<string, string> }) => void | Promise<void>;
  addSegStatus?: number;
  throwOnAddSeg?: boolean;
  throwOn?: string;
  d1Falha?: RegExp;
  d1FailFn?: (sql: string) => boolean;
  onD1Run?: (sql: string) => void | Promise<void>;
  d1Pendura?: RegExp;
  forgetTimeoutMs?: number;
  now?: number;
}

function setup(opts: SetupOpts = {}) {
  resetJwksCache();
  const base = d1(opts.d1Falha, 'D1_ERROR: falha para leitor@exemplo.com', opts.d1Pendura);
  const dbLike = (opts.d1FailFn || opts.onD1Run)
    ? {
      prepare: (sql: string) => {
        const wrap = (stmt: ReturnType<typeof base.prepare>): ReturnType<typeof base.prepare> => ({
          bind: (...v: unknown[]) => wrap(stmt.bind(...v)),
          run: async () => {
            if (opts.onD1Run) await opts.onD1Run(sql);
            if (opts.d1FailFn?.(sql)) throw new Error('D1_ERROR: falha dinâmica para leitor@exemplo.com');
            return stmt.run();
          },
          first: async <T>() => {
            if (opts.d1FailFn?.(sql)) throw new Error('D1_ERROR: falha dinâmica para leitor@exemplo.com');
            return stmt.first<T>();
          },
          all: async <T>() => {
            if (opts.d1FailFn?.(sql)) throw new Error('D1_ERROR: falha dinâmica para leitor@exemplo.com');
            return stmt.all!<T>();
          },
        });
        return wrap(base.prepare(sql));
      },
    }
    : base;
  const calls: Call[] = [];
  const rl: string[] = [];
  let clock = opts.now ?? NOW;

  const exists = Boolean(opts.contact && opts.contact !== 'none');
  const state = {
    exists,
    id: 'c1',
    unsubscribed: opts.contact === 'unsubscribed',
    segments: [...(opts.segments ?? (opts.contact === 'active' ? ['seg-1'] : []))],
    ei: ('ei' in opts ? opts.ei : (exists ? 'opt_in' : null)) as TopicSub,
    radar: ('radar' in opts ? opts.radar : (exists ? 'opt_out' : null)) as TopicSub,
    props: { ...(opts.props ?? {}) } as Record<string, string>,
  };

  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const method = init?.method ?? 'GET';
    if (url === JWKS_URL) {
      return new Response(JSON.stringify({ keys: [JWK] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'max-age=3600' },
      });
    }
    let body: any = init?.body;
    if (typeof body === 'string' && (body.startsWith('{') || body.startsWith('['))) body = JSON.parse(body);
    calls.push({ url, method, body });

    if (opts.throwOn && url.includes(opts.throwOn)) {
      throw new TypeError('falha de rede para leitor@exemplo.com');
    }

    // POST /contacts (upsert)
    if (url === 'https://api.resend.com/contacts' && method === 'POST') {
      const cStatus = typeof opts.createStatus === 'function' ? opts.createStatus() : opts.createStatus;
      if (cStatus) return Response.json({ name: 'error' }, { status: cStatus });
      state.exists = true;
      if (typeof body.unsubscribed === 'boolean') state.unsubscribed = body.unsubscribed;
      for (const s of body.segments ?? []) {
        if (s?.id && !state.segments.includes(s.id)) state.segments.push(s.id);
      }
      Object.assign(state.props, body.properties ?? {});
      for (const t of body.topics ?? []) {
        if (t.id === 'topic-1') state.ei = t.subscription;
        if (t.id === 'topic-radar') state.radar = t.subscription;
      }
      return Response.json({ object: 'contact', id: state.id }, { status: 201 });
    }

    // GET /contacts/{id}/segments
    if (url.startsWith(`https://api.resend.com/contacts/${state.id}/segments?`) && method === 'GET') {
      if (opts.segmentsStatus) return Response.json({ name: 'error' }, { status: opts.segmentsStatus });
      const q = new URL(url).searchParams;
      const limit = Number(q.get('limit') ?? 100);
      const after = q.get('after');
      const cursorMode = typeof opts.segmentsCursorMode === 'function' ? opts.segmentsCursorMode() : opts.segmentsCursorMode;
      if (cursorMode === 'repeat') {
        return Response.json({ object: 'list', has_more: true, data: [{ id: 'seg-other', name: 'seg-other' }] });
      }
      if (cursorMode === 'cycle') {
        const nextId = after === 'seg-a' ? 'seg-b' : 'seg-a';
        return Response.json({ object: 'list', has_more: true, data: [{ id: nextId, name: nextId }] });
      }
      if (cursorMode === 'missing') {
        return Response.json({ object: 'list', has_more: true, data: [] });
      }
      const start = after ? state.segments.indexOf(after) + 1 : 0;
      const page = state.segments.slice(start, start + limit);
      return Response.json({
        object: 'list',
        has_more: start + limit < state.segments.length,
        data: page.map((id) => ({ id, name: id })),
      });
    }

    // POST /contacts/{id}/segments/{segId}
    if (url.startsWith(`https://api.resend.com/contacts/${state.id}/segments/`) && method === 'POST') {
      if (opts.throwOnAddSeg) throw new TypeError('rede caiu em POST /segments para leitor@exemplo.com');
      const segId = url.split('/').pop()!;
      const st = opts.addSegStatus ?? 201;
      if (st < 300 && !state.segments.includes(segId)) state.segments.push(segId);
      return st < 300 ? Response.json({ id: segId }, { status: st }) : Response.json({ name: 'conflict' }, { status: st });
    }

    // GET /contacts/{id}/topics
    if (url.startsWith(`https://api.resend.com/contacts/${state.id}/topics?`) && method === 'GET') {
      const tStatus = typeof opts.topicsStatus === 'function' ? opts.topicsStatus() : opts.topicsStatus;
      if (tStatus) return Response.json({ name: 'error' }, { status: tStatus });
      if (opts.topicsBadJson) return new Response('<html>bad</html>', { status: 200, headers: { 'content-type': 'application/json' } });
      if (opts.topicsBadSub) {
        return Response.json({ object: 'list', has_more: false, data: [{ id: 'topic-1', subscription: 'invalido' }] });
      }
      const list: Array<{ id: string; subscription: string }> = [...(opts.extraTopics ?? [])];
      if (state.ei !== null) list.push({ id: 'topic-1', subscription: state.ei });
      if (state.radar !== null) list.push({ id: 'topic-radar', subscription: state.radar });

      if (opts.topicsRepeatCursor) {
        return Response.json({ object: 'list', has_more: true, data: [{ id: 't-other', subscription: 'opt_out' }] });
      }
      const q = new URL(url).searchParams;
      const pageSize = opts.topicsPageSize ?? Number(q.get('limit') ?? 100);
      const after = q.get('after');
      const start = after ? list.findIndex((x) => x.id === after) + 1 : 0;
      const page = list.slice(start, start + pageSize);
      return Response.json({
        object: 'list',
        has_more: start + pageSize < list.length,
        data: page,
      });
    }

    // PATCH /contacts/{id}/topics
    if (url === `https://api.resend.com/contacts/${state.id}/topics` && method === 'PATCH') {
      if (!Array.isArray(body)) return Response.json({ name: 'validation_error' }, { status: 422 });
      await opts.onPatchTopics?.(state);
      const throwMode = opts.throwOnPatchTopics?.() ?? false;
      if (throwMode === 'before') throw new TypeError('rede caiu antes do PATCH /topics para leitor@exemplo.com');
      const pStatus = typeof opts.patchTopicsStatus === 'function' ? opts.patchTopicsStatus() : opts.patchTopicsStatus;
      const st = pStatus ?? 200;
      if (st < 300) {
        for (const t of body) {
          if (t.id === 'topic-1') state.ei = t.subscription;
          if (t.id === 'topic-radar') state.radar = t.subscription;
        }
      }
      if (throwMode === 'after') throw new TypeError('rede caiu depois do PATCH /topics para leitor@exemplo.com');
      return st < 300 ? Response.json({ object: 'contact_topics', id: state.id }) : Response.json({ name: 'error' }, { status: st });
    }

    // GET /contacts/{email}
    if (url.startsWith('https://api.resend.com/contacts/') && method === 'GET') {
      const gStatus = typeof opts.contactGetStatus === 'function' ? opts.contactGetStatus() : opts.contactGetStatus;
      if (gStatus) return Response.json({ name: 'error' }, { status: gStatus });
      if (opts.contactGetBadJson) return new Response('not-json', { status: 200, headers: { 'content-type': 'application/json' } });
      if (!state.exists) return Response.json({ name: 'not_found' }, { status: 404 });
      return Response.json({ id: state.id, email: 'leitor@exemplo.com', unsubscribed: state.unsubscribed, properties: state.props });
    }

    // PATCH /contacts/{email}
    if (url.startsWith('https://api.resend.com/contacts/') && method === 'PATCH') {
      const st = opts.patchContactStatus ?? 200;
      if (st < 300) {
        if (typeof body.unsubscribed === 'boolean') state.unsubscribed = body.unsubscribed;
        Object.assign(state.props, body.properties ?? {});
      }
      return st < 300 ? Response.json({ id: state.id }) : Response.json({ name: 'error' }, { status: st });
    }

    return new Response('inesperado', { status: 500 });
  };

  const env: Env = {
    RESEND_API_KEY: 'resendKey' in opts ? (opts.resendKey as string) : 're_teste',
    TURNSTILE_SECRET: 'ts_teste',
    CONFIRM_SECRET: FORGET_KEY,
    FORGET_HMAC_KEY: 'forgetKey' in opts ? (opts.forgetKey as string) : FORGET_KEY,
    FROM: tomlVar('FROM'),
    MATERIAL_FROM: tomlVar('MATERIAL_FROM'),
    REPLY_TO: tomlVar('REPLY_TO'),
    CONTA_FROM: tomlVar('CONTA_FROM'),
    SEGMENT_ID: 'segmentId' in opts ? (opts.segmentId as string) : 'seg-1',
    TOPIC_ID: 'topicId' in opts ? (opts.topicId as string) : 'topic-1',
    RADAR_TOPIC_ID: 'radarTopicId' in opts ? opts.radarTopicId : 'topic-radar',
    RADAR_FROM: tomlVar('RADAR_FROM'),
    SITE_ORIGIN: tomlVar('SITE_ORIGIN'),
    BLOG_URL: tomlVar('BLOG_URL'),
    WORKER_URL: tomlVar('WORKER_URL'),
    TURNSTILE_HOSTNAME: tomlVar('TURNSTILE_HOSTNAME'),
    RL_EMAIL: { limit: async () => ({ success: true }) },
    RL_IP: { limit: async () => ({ success: true }) },
    RL_CURSO: { limit: async () => ({ success: true }) },
    RL_CONTA: { limit: async ({ key }) => (rl.push(key), { success: opts.rlConta ?? true }) },
    DB: dbLike,
    GA4_MEASUREMENT_ID: tomlVar('GA4_MEASUREMENT_ID'),
  };

  const run = (req: Request) =>
    handle(req, env, {
      fetch: fetchFn as typeof fetch,
      now: () => clock,
      waitUntil: () => {},
      forgetTimeoutMs: opts.forgetTimeoutMs,
    });

  return {
    run,
    env,
    fetch: fetchFn as typeof fetch,
    db: base.raw,
    calls,
    rl,
    state,
    setNow: (ms: number) => { clock = ms; },
    conversions: () => rows(base.raw, 'conversions'),
    bloquear: async (email = 'leitor@exemplo.com') => {
      const hmac = await bloqueadoHmac(email, FORGET_KEY);
      base.raw.prepare('INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES (?, ?)').run(hmac, new Date(NOW).toISOString());
    },
  };
}

function makeReq(o: {
  method?: string;
  origin?: string | null;
  tok?: string | null;
  body?: string | Uint8Array;
  contentType?: string | null;
  ip?: string;
} = {}) {
  const headers: Record<string, string> = {};
  if (o.origin !== null) headers.origin = o.origin ?? 'https://guifav.dev';
  if (o.tok) headers.authorization = `Bearer ${o.tok}`;
  if (o.ip) headers['cf-connecting-ip'] = o.ip;
  if (o.contentType !== null && o.contentType !== undefined) {
    headers['content-type'] = o.contentType;
  } else if (o.contentType === undefined && o.method === 'PUT' && o.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  return new Request('https://insights.guifav.dev/conta/emails', { method: o.method ?? 'GET', headers, body: o.body });
}

// ---------------------------------------------------------------- GET /conta/emails

test('GET /conta/emails: 404, unsubscribed:true e fora do segmento devolvem ambos false sem inventar estado', async () => {
  const tok = await token();

  // Contato ausente (404)
  const s404 = setup({ contact: 'none' });
  const r404 = await s404.run(makeReq({ tok }));
  assert.equal(r404.status, 200);
  assert.equal(r404.headers.get('cache-control'), 'no-store');
  assert.equal(r404.headers.get('access-control-allow-origin'), 'https://guifav.dev');
  assert.deepEqual(await r404.json(), { expert_insights: false, radar: false, bloqueado: false });
  assert.equal(s404.calls.length, 1, '404 não precisa chamar /segments nem /topics');

  // Contato unsubscribed:true mesmo com tópicos opt_in dormentes
  const sUns = setup({ contact: 'unsubscribed', segments: ['seg-1'], ei: 'opt_in', radar: 'opt_in' });
  const rUns = await sUns.run(makeReq({ tok }));
  assert.equal(rUns.status, 200);
  assert.deepEqual(await rUns.json(), { expert_insights: false, radar: false, bloqueado: false });
  assert.equal(sUns.calls.length, 1, 'unsubscribed:true não precisa chamar /segments nem /topics');

  // Contato fora do SEGMENT_ID mesmo com tópicos opt_in dormentes
  const sOut = setup({ contact: 'active', segments: ['seg-outro'], ei: 'opt_in', radar: 'opt_in' });
  const rOut = await sOut.run(makeReq({ tok }));
  assert.equal(rOut.status, 200);
  assert.deepEqual(await rOut.json(), { expert_insights: false, radar: false, bloqueado: false });
  assert.ok(!sOut.calls.some((c) => c.url.includes('/topics')), 'fora do segmento não precisa chamar /topics');
});

test('GET /conta/emails: ativo no segmento devolve combinações exatas de tópicos e pagina /topics', async () => {
  const tok = await token();

  const combos: Array<[TopicSub, TopicSub, boolean, boolean]> = [
    ['opt_in', 'opt_in', true, true],
    ['opt_in', 'opt_out', true, false],
    ['opt_out', 'opt_in', false, true],
    ['opt_out', 'opt_out', false, false],
    [null, null, false, false],
  ];
  for (const [ei, radar, expEi, expRadar] of combos) {
    const s = setup({ contact: 'active', segments: ['seg-1'], ei, radar });
    const r = await s.run(makeReq({ tok }));
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { expert_insights: expEi, radar: expRadar, bloqueado: false });
  }

  // Paginação de /topics em 3 páginas (t-a, t-b na p1; topic-1 na p2; topic-radar na p3)
  const sPag = setup({
    contact: 'active',
    segments: ['seg-1'],
    ei: 'opt_in',
    radar: 'opt_in',
    extraTopics: [
      { id: 't-a', subscription: 'opt_out' },
      { id: 't-b', subscription: 'opt_out' },
    ],
    topicsPageSize: 2,
  });
  const rPag = await sPag.run(makeReq({ tok }));
  assert.equal(rPag.status, 200);
  assert.deepEqual(await rPag.json(), { expert_insights: true, radar: true, bloqueado: false });
  const topicGets = sPag.calls.filter((c) => c.url.includes('/topics?'));
  assert.equal(topicGets.length, 2);
  assert.match(topicGets[1].url, /after=t-b/);
});

test('GET /conta/emails: email_bloqueado devolve bloqueado:true sem chamar Resend; erros/429 devolvem 502/503 sem inventar estado nem vazar email', async () => {
  const tok = await token();

  // Bloqueado
  const sBloq = setup({ contact: 'active', ei: 'opt_in', radar: 'opt_in' });
  await sBloq.bloquear();
  const rBloq = await sBloq.run(makeReq({ tok }));
  assert.equal(rBloq.status, 200);
  assert.deepEqual(await rBloq.json(), { expert_insights: false, radar: false, bloqueado: true });
  assert.equal(sBloq.calls.length, 0, 'email bloqueado não chama Resend');

  // Erro na consulta de email_bloqueado -> 502 sem chamar Resend e sem email no log
  const sD1Err = setup({ d1Falha: /email_bloqueado/ });
  let logs = await capturaErros(async () => {
    const r = await sD1Err.run(makeReq({ tok }));
    assert.equal(r.status, 502);
  });
  assert.equal(sD1Err.calls.length, 0);
  assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')), logs.join('|'));

  // Falhas no Resend: 429 -> 503; 500/rede/JSON inválido/cursor inválido -> 502
  const casos: Array<[string, SetupOpts, number]> = [
    ['contato 429', { contact: 'active', contactGetStatus: 429 }, 503],
    ['contato 500', { contact: 'active', contactGetStatus: 500 }, 502],
    ['contato json inválido', { contact: 'active', contactGetBadJson: true }, 502],
    ['contato rede', { contact: 'active', throwOn: '/contacts/' }, 502],
    ['segments 429', { contact: 'active', segmentsStatus: 429 }, 502],
    ['segments 500', { contact: 'active', segmentsStatus: 500 }, 502],
    ['topics 429', { contact: 'active', topicsStatus: 429 }, 503],
    ['topics 500', { contact: 'active', topicsStatus: 500 }, 502],
    ['topics json inválido', { contact: 'active', topicsBadJson: true }, 502],
    ['topics subscription inválida', { contact: 'active', topicsBadSub: true }, 502],
    ['topics cursor repetido', { contact: 'active', ei: null, radar: null, topicsRepeatCursor: true }, 502],
  ];
  for (const [nome, opts, expectedStatus] of casos) {
    const s = setup(opts);
    logs = await capturaErros(async () => {
      const r = await s.run(makeReq({ tok }));
      assert.equal(r.status, expectedStatus, nome);
    });
    assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')), `${nome}: ${logs.join('|')}`);
  }
});

// ---------------------------------------------------------------- PUT ligar expert_insights

test('PUT /conta/emails ligar expert_insights: contato 404 grava ambos os tópicos explicitamente e registra conversão HEX64 com origem', async () => {
  const tok = await token();
  const s = setup({ contact: 'none' });
  const r = await s.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({
      email: 'outro@evil.example', // ignorado: email sempre do token
      lista: 'expert_insights',
      ativo: true,
      canal: 'social',
      fonte: 'linkedin',
      utm_source: 'linkedin',
      utm_medium: 'social',
      utm_campaign: 'c5',
      entrada: '/conta/',
    }),
  }));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), {
    ok: true,
    expert_insights: true,
    radar: false,
    expert_insights_ligado_junto: false,
  });

  const post = s.calls.find((c) => c.url === 'https://api.resend.com/contacts' && c.method === 'POST');
  assert.ok(post);
  assert.equal(post!.body.email, 'leitor@exemplo.com');
  assert.equal(post!.body.unsubscribed, false);
  assert.deepEqual(post!.body.segments, [{ id: 'seg-1' }]);
  assert.equal(post!.body.properties.site_confirmed_at, new Date(NOW).toISOString());
  assert.deepEqual(post!.body.topics, [
    { id: 'topic-1', subscription: 'opt_in' },
    { id: 'topic-radar', subscription: 'opt_out' },
  ]);
  assert.equal(s.state.ei, 'opt_in');
  assert.equal(s.state.radar, 'opt_out');

  const convs = s.conversions();
  assert.equal(convs.length, 1);
  const expectedId = await contaNewsletterConfirmId('leitor@exemplo.com', ['expert_insights'], '2026-12-10');
  assert.match(expectedId, /^[0-9a-f]{64}$/);
  assert.equal(convs[0].id, expectedId);
  assert.equal(convs[0].email, 'leitor@exemplo.com');
  assert.equal(convs[0].action, 'newsletter_confirm');
  assert.equal(convs[0].material, null);
  assert.deepEqual(JSON.parse(convs[0].interests), [INTERESSES.EXPERT_INSIGHTS]);
  assert.equal(convs[0].verified, 1);
  assert.equal(convs[0].origin_channel, 'social');
  assert.equal(convs[0].origin_source, 'linkedin');
  assert.equal(convs[0].utm_campaign, 'c5');
  assert.equal(convs[0].landing_path, '/conta/');
});

test('PUT /conta/emails ligar expert_insights: NUNCA ressuscita RADAR_TOPIC_ID opt_in dormente atrás de unsubscribed:true ou fora do segmento', async () => {
  const tok = await token();

  // Caso 1: unsubscribed:true com RADAR_TOPIC_ID: opt_in dormente
  const sUns = setup({ contact: 'unsubscribed', segments: ['seg-1'], ei: 'opt_out', radar: 'opt_in' });
  const rUns = await sUns.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
  }));
  assert.equal(rUns.status, 200);
  assert.deepEqual(await rUns.json(), {
    ok: true,
    expert_insights: true,
    radar: false,
    expert_insights_ligado_junto: false,
  });
  assert.equal(sUns.state.unsubscribed, false);
  assert.equal(sUns.state.ei, 'opt_in');
  assert.equal(sUns.state.radar, 'opt_out', 'Radar dormente DEVE ser sobrescrito para opt_out');
  assert.deepEqual(JSON.parse(sUns.conversions()[0].interests), [INTERESSES.EXPERT_INSIGHTS]);

  // Caso 2: fora do SEGMENT_ID com RADAR_TOPIC_ID: opt_in dormente
  const sOut = setup({ contact: 'active', segments: ['seg-outro'], ei: 'opt_out', radar: 'opt_in' });
  const rOut = await sOut.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
  }));
  assert.equal(rOut.status, 200);
  assert.deepEqual(await rOut.json(), {
    ok: true,
    expert_insights: true,
    radar: false,
    expert_insights_ligado_junto: false,
  });
  assert.ok(sOut.state.segments.includes('seg-1'));
  assert.equal(sOut.state.ei, 'opt_in');
  assert.equal(sOut.state.radar, 'opt_out', 'Radar dormente fora do segmento DEVE ser sobrescrito para opt_out');
  assert.deepEqual(JSON.parse(sOut.conversions()[0].interests), [INTERESSES.EXPERT_INSIGHTS]);

  // Caso 3: contato já ativo no segmento com Radar ligado -> mantém Radar ligado!
  const sActive = setup({ contact: 'active', segments: ['seg-1'], ei: 'opt_out', radar: 'opt_in' });
  const rActive = await sActive.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
  }));
  assert.equal(rActive.status, 200);
  assert.deepEqual(await rActive.json(), {
    ok: true,
    expert_insights: true,
    radar: true,
    expert_insights_ligado_junto: false,
  });
  assert.equal(sActive.state.ei, 'opt_in');
  assert.equal(sActive.state.radar, 'opt_in');
  assert.deepEqual(JSON.parse(sActive.conversions()[0].interests), [INTERESSES.EXPERT_INSIGHTS]);
});

test('PUT /conta/emails: fallback 409 no POST /contacts aplica PATCH /topics ANTES de PATCH unsubscribed:false e verifica inSegment', async () => {
  const tok = await token();

  // Fallback bem-sucedido (POST /contacts -> 409, POST /segments -> 409 mas já está no segmento)
  const sOk = setup({
    contact: 'unsubscribed',
    segments: ['seg-1'],
    ei: 'opt_out',
    radar: 'opt_in',
    createStatus: 409,
    addSegStatus: 409,
  });
  const rOk = await sOk.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
  }));
  assert.equal(rOk.status, 200);
  assert.equal(sOk.state.unsubscribed, false);
  assert.equal(sOk.state.ei, 'opt_in');
  assert.equal(sOk.state.radar, 'opt_out');
  const idxPatchTopics = sOk.calls.findIndex((c) => c.url.endsWith('/topics') && c.method === 'PATCH');
  const idxPatchContact = sOk.calls.findIndex((c) => c.url.includes('leitor@exemplo.com') && c.method === 'PATCH');
  assert.ok(idxPatchTopics >= 0 && idxPatchContact > idxPatchTopics, 'PATCH /topics deve vir antes de remover unsubscribed:true');

  // Exceção de rede no POST /segments após PATCHs bem-sucedidos, mas safeInSegment confirma inclusão -> grava prova e 200!
  const sNetSegOk = setup({
    contact: 'unsubscribed',
    segments: ['seg-1'],
    ei: 'opt_out',
    radar: 'opt_in',
    createStatus: 409,
    throwOnAddSeg: true,
  });
  const logsNetOk = await capturaErros(async () => {
    const rNetOk = await sNetSegOk.run(makeReq({
      method: 'PUT',
      tok,
      body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
    }));
    assert.equal(rNetOk.status, 200);
    assert.deepEqual(await rNetOk.json(), {
      ok: true,
      expert_insights: true,
      radar: false,
      expert_insights_ligado_junto: false,
    });
  });
  assert.equal(sNetSegOk.conversions().length, 1, 'prova gravada após safeInSegment confirmar inclusão');
  assert.ok(logsNetOk.every((l) => !l.includes('leitor@exemplo.com')), logsNetOk.join('|'));

  // Exceção de rede no POST /segments e contato fora do segmento -> 502 sem gravar prova
  const sNetSegFail = setup({
    contact: 'unsubscribed',
    segments: ['seg-outro'],
    ei: 'opt_out',
    radar: 'opt_out',
    createStatus: 409,
    throwOnAddSeg: true,
  });
  await capturaErros(async () => {
    const rNetFail = await sNetSegFail.run(makeReq({
      method: 'PUT',
      tok,
      body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
    }));
    assert.equal(rNetFail.status, 502);
  });
  assert.deepEqual(sNetSegFail.conversions(), []);

  // Se PATCH /topics falhar no fallback, unsubscribed:true permanece intacto e responde 502 sem conversão!
  const sFail = setup({
    contact: 'unsubscribed',
    segments: ['seg-1'],
    ei: 'opt_out',
    radar: 'opt_in',
    createStatus: 409,
    patchTopicsStatus: 500,
  });
  await capturaErros(async () => {
    const rFail = await sFail.run(makeReq({
      method: 'PUT',
      tok,
      body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
    }));
    assert.equal(rFail.status, 502);
  });
  assert.equal(sFail.state.unsubscribed, true, 'contato permanece unsubscribed se PATCH /topics falhou');
  assert.deepEqual(sFail.conversions(), []);

  // Fallback de POST /contacts só vale para 409 ou 422; 400/401/403 falham fechado com 502, sem PATCH e com rollback D1!
  for (const badStatus of [400, 401, 403]) {
    const sBad4xx = setup({
      contact: 'unsubscribed',
      segments: ['seg-1'],
      ei: 'opt_out',
      radar: 'opt_out',
      createStatus: badStatus,
    });
    const logsBad = await capturaErros(async () => {
      const rBad = await sBad4xx.run(makeReq({
        method: 'PUT',
        tok,
        body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
      }));
      assert.equal(rBad.status, 502, `POST /contacts ${badStatus} deve responder 502`);
    });
    assert.ok(!sBad4xx.calls.some((c) => c.method === 'PATCH'), `POST /contacts ${badStatus} não pode disparar PATCH`);
    assert.ok(!sBad4xx.calls.some((c) => c.url.includes('/segments/') && c.method === 'POST'), `POST /contacts ${badStatus} não pode disparar POST /segments`);
    assert.equal(sBad4xx.state.unsubscribed, true);
    assert.deepEqual(sBad4xx.conversions(), [], `POST /contacts ${badStatus} deve fazer rollback da prova no D1`);
    assert.ok(logsBad.every((l) => !l.includes('leitor@exemplo.com')), logsBad.join('|'));
  }

  // POST /contacts 422 entra normalmente no fallback de PATCH + POST /segments
  const s422 = setup({
    contact: 'unsubscribed',
    segments: ['seg-1'],
    ei: 'opt_out',
    radar: 'opt_in',
    createStatus: 422,
    addSegStatus: 409,
  });
  const r422 = await s422.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
  }));
  assert.equal(r422.status, 200);
  assert.equal(s422.state.unsubscribed, false);
  assert.equal(s422.state.ei, 'opt_in');
  assert.equal(s422.state.radar, 'opt_out');
});

test('inSegment fail-closed: has_more:true com cursor repetido, ciclo ou ausente responde 502 em GET e PUT (e indeterminado na confirmação)', async () => {
  const tok = await token();

  for (const mode of ['repeat', 'cycle', 'missing'] as const) {
    const sGet = setup({
      contact: 'active',
      segments: ['seg-1'],
      ei: 'opt_in',
      radar: 'opt_in',
      segmentsCursorMode: mode,
    });
    const rGet = await sGet.run(makeReq({ tok }));
    assert.equal(rGet.status, 502, `GET /conta/emails com /segments ${mode} deve falhar fechado com 502`);

    const sPut = setup({
      contact: 'active',
      segments: ['seg-1'],
      ei: 'opt_out',
      radar: 'opt_out',
      segmentsCursorMode: mode,
    });
    const rPut = await sPut.run(makeReq({
      method: 'PUT',
      tok,
      body: JSON.stringify({ lista: 'radar', ativo: true }),
    }));
    assert.equal(rPut.status, 502, `PUT /conta/emails com /segments ${mode} deve falhar fechado com 502`);
    assert.ok(!sPut.calls.some((c) => c.method === 'PATCH' || c.method === 'POST'));
    assert.deepEqual(sPut.conversions(), []);
  }

  // Durante confirmActivatedInResend após queda de rede no PATCH aplicado: cursor inválido em /segments -> 'indeterminado'
  // -> preserva prova no D1 e responde 502!
  let badSegConfirm = false;
  const sIndetSeg = setup({
    contact: 'active',
    segments: ['seg-1'],
    ei: 'opt_in',
    radar: 'opt_out',
    onPatchTopics: () => {
      badSegConfirm = true;
    },
    throwOnPatchTopics: () => 'after',
    segmentsCursorMode: () => (badSegConfirm ? 'repeat' : null),
  });
  await capturaErros(async () => {
    const r = await sIndetSeg.run(makeReq({
      method: 'PUT',
      tok,
      body: JSON.stringify({ lista: 'radar', ativo: true }),
    }));
    assert.equal(r.status, 502);
  });
  assert.equal(sIndetSeg.state.radar, 'opt_in');
  assert.equal(sIndetSeg.conversions().length, 1, 'cursor inválido em /segments na confirmação é indeterminado e preserva prova no D1');
});

// ---------------------------------------------------------------- PUT ligar radar (Decisão 2) + idempotência + bloqueio

test('PUT /conta/emails ligar radar (Decisão 2): contato 404 liga Expert Insights junto; quem tinha opt_out em EI continua fora', async () => {
  const tok = await token();

  // Contato novo (404) -> liga ambos (expert_insights_ligado_junto: true) e grava ambos os interesses
  const sNew = setup({ contact: 'none' });
  const rNew = await sNew.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'radar', ativo: true }),
  }));
  assert.equal(rNew.status, 200);
  assert.deepEqual(await rNew.json(), {
    ok: true,
    expert_insights: true,
    radar: true,
    expert_insights_ligado_junto: true,
  });
  assert.equal(sNew.state.ei, 'opt_in');
  assert.equal(sNew.state.radar, 'opt_in');
  const convNew = sNew.conversions();
  assert.equal(convNew.length, 1);
  assert.equal(
    convNew[0].id,
    await contaNewsletterConfirmId('leitor@exemplo.com', ['expert_insights', 'radar'], '2026-12-10'),
  );
  assert.deepEqual(JSON.parse(convNew[0].interests), [INTERESSES.EXPERT_INSIGHTS, INTERESSES.AI_RADAR]);

  // Contato ativo que já desligou Expert Insights (opt_out) -> liga SOMENTE Radar!
  const sOptOut = setup({ contact: 'active', segments: ['seg-1'], ei: 'opt_out', radar: 'opt_out' });
  const rOptOut = await sOptOut.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'radar', ativo: true }),
  }));
  assert.equal(rOptOut.status, 200);
  assert.deepEqual(await rOptOut.json(), {
    ok: true,
    expert_insights: false,
    radar: true,
    expert_insights_ligado_junto: false,
  });
  assert.equal(sOptOut.state.ei, 'opt_out');
  assert.equal(sOptOut.state.radar, 'opt_in');
  const convOptOut = sOptOut.conversions();
  assert.equal(convOptOut.length, 1);
  assert.equal(
    convOptOut[0].id,
    await contaNewsletterConfirmId('leitor@exemplo.com', ['radar'], '2026-12-10'),
  );
  assert.deepEqual(JSON.parse(convOptOut[0].interests), [INTERESSES.AI_RADAR]);

  // Contato unsubscribed:true que já desligou Expert Insights (opt_out) -> reativa mantendo EI opt_out
  const sUnsOptOut = setup({ contact: 'unsubscribed', segments: ['seg-1'], ei: 'opt_out', radar: 'opt_out' });
  const rUnsOptOut = await sUnsOptOut.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'radar', ativo: true }),
  }));
  assert.equal(rUnsOptOut.status, 200);
  assert.deepEqual(await rUnsOptOut.json(), {
    ok: true,
    expert_insights: false,
    radar: true,
    expert_insights_ligado_junto: false,
  });
  assert.equal(sUnsOptOut.state.unsubscribed, false);
  assert.equal(sUnsOptOut.state.ei, 'opt_out');
  assert.equal(sUnsOptOut.state.radar, 'opt_in');

  // Contato unsubscribed:true que nunca desligou Expert Insights (null) -> liga ambos
  const sUnsNull = setup({ contact: 'unsubscribed', segments: ['seg-1'], ei: null, radar: 'opt_out' });
  const rUnsNull = await sUnsNull.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'radar', ativo: true }),
  }));
  assert.equal(rUnsNull.status, 200);
  assert.deepEqual(await rUnsNull.json(), {
    ok: true,
    expert_insights: true,
    radar: true,
    expert_insights_ligado_junto: true,
  });
  assert.equal(sUnsNull.state.ei, 'opt_in');
  assert.equal(sUnsNull.state.radar, 'opt_in');
});

test('PUT /conta/emails ligar: bloqueado responde 403 transparente; ligar já ligado não duplica; mesmo dia UTC deduplica e dia seguinte cria nova prova', async () => {
  const tok = await token();

  // Bloqueado -> 403 sem chamar Resend nem gravar conversão
  const sBloq = setup({ contact: 'none' });
  await sBloq.bloquear();
  const rBloq = await sBloq.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'radar', ativo: true }),
  }));
  assert.equal(rBloq.status, 403);
  const jBloq = (await rBloq.json()) as { ok: boolean; bloqueado: boolean; erro: string };
  assert.equal(jBloq.ok, false);
  assert.equal(jBloq.bloqueado, true);
  assert.match(jBloq.erro, /contact@guifav\.dev/);
  assert.equal(sBloq.calls.length, 0);
  assert.deepEqual(sBloq.conversions(), []);

  // Alternar liga -> ligar já ligado (no-op puro, inclusive com prova legada do /confirm) -> desliga -> mesmo dia vs dia seguinte
  const s = setup({
    contact: 'active',
    segments: ['seg-1'],
    ei: 'opt_in',
    radar: 'opt_out',
  });
  // Regressão 1: prova legada criada pelo /confirm (conversionId com assinatura, não contaNewsletterConfirmId)
  const legacyId = await conversionId('newsletter_confirm', 'assinatura-legada-confirm-v1');
  s.db.prepare(
    `INSERT INTO conversions (id, email, action, material, interests, occurred_at, verified)
     VALUES (?, ?, 'newsletter_confirm', NULL, ?, ?, 1)`,
  ).run(legacyId, 'leitor@exemplo.com', JSON.stringify([INTERESSES.EXPERT_INSIGHTS]), '2026-12-09T12:00:00.000Z');

  // 1) Ligar EI já ligado -> no-op puro (não escreve no Resend nem cria nova linha em conversions)
  const rAlready = await s.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
  }));
  assert.equal(rAlready.status, 200);
  assert.deepEqual(await rAlready.json(), {
    ok: true,
    expert_insights: true,
    radar: false,
    expert_insights_ligado_junto: false,
  });
  assert.equal(s.conversions().length, 1);
  assert.equal(s.conversions()[0].id, legacyId);
  assert.ok(!s.calls.some((c) => c.method === 'PATCH' || c.method === 'POST'));

  // 2) Ligar Radar no dia 2026-12-10 -> grava 2ª conversão (AI_RADAR)
  const rOn1 = await s.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'radar', ativo: true }),
  }));
  assert.equal(rOn1.status, 200);
  assert.equal(s.conversions().length, 2);

  // Regressão 2: EI ativo desde o dia 9 + Radar ligado no dia 10 + PUT EI ativo:true no dia 10 -> no-op puro (continua 2 linhas!)
  const callsBeforeReEi = s.calls.length;
  const rReEi = await s.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
  }));
  assert.equal(rReEi.status, 200);
  assert.deepEqual(await rReEi.json(), {
    ok: true,
    expert_insights: true,
    radar: true,
    expert_insights_ligado_junto: false,
  });
  assert.equal(s.conversions().length, 2, 'PUT EI já ativo no dia 10 não pode gravar 3ª conversão');
  assert.ok(!s.calls.slice(callsBeforeReEi).some((c) => c.method === 'PATCH' || c.method === 'POST'));

  // 3) Desligar Radar -> não grava conversão
  const rOff = await s.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'radar', ativo: false }),
  }));
  assert.equal(rOff.status, 200);
  assert.equal(s.conversions().length, 2);

  // 4) Religar Radar no MESMO dia UTC (2 horas depois) -> mesmo HEX64 -> ON CONFLICT DO NOTHING -> continua 2 conversões
  const laterSameDay = NOW + 2 * 3600 * 1000;
  s.setNow(laterSameDay);
  const tokSameDay = await token({}, Math.floor(laterSameDay / 1000));
  const rOn2 = await s.run(makeReq({
    method: 'PUT',
    tok: tokSameDay,
    body: JSON.stringify({ lista: 'radar', ativo: true }),
  }));
  assert.equal(rOn2.status, 200);
  assert.equal(s.conversions().length, 2);

  // 5) Desligar e religar no DIA UTC SEGUINTE (2026-12-11) -> novo HEX64 -> 3 conversões
  const nextDay = Date.UTC(2026, 11, 11, 10, 0, 0);
  s.setNow(nextDay);
  const tokNextDay = await token({}, Math.floor(nextDay / 1000));
  await s.run(makeReq({ method: 'PUT', tok: tokNextDay, body: JSON.stringify({ lista: 'radar', ativo: false }) }));
  const rOn3 = await s.run(makeReq({ method: 'PUT', tok: tokNextDay, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
  assert.equal(rOn3.status, 200);
  const convs = s.conversions();
  assert.equal(convs.length, 3);
  assert.notEqual(convs[1].id, convs[2].id);
  assert.equal(convs[2].id, await contaNewsletterConfirmId('leitor@exemplo.com', ['radar'], '2026-12-11'));
});

test('PUT /conta/emails: write-ahead no D1 antes do Resend, rollback condicional em falha do Resend e idempotência entre dias', async () => {
  const tok = await token();

  // Caso 1: 1º INSERT no D1 falha, retry imediato dentro da mesma requisição sucede -> 200 com prova gravada e Resend atualizado
  let insertAttempts1 = 0;
  const sRetryOk = setup({
    contact: 'none',
    d1FailFn: (sql) => {
      if (sql.includes('INSERT INTO conversions')) {
        insertAttempts1 += 1;
        return insertAttempts1 === 1;
      }
      return false;
    },
  });
  const logs1 = await capturaErros(async () => {
    const r = await sRetryOk.run(makeReq({
      method: 'PUT',
      tok,
      body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
    }));
    assert.equal(r.status, 200);
  });
  assert.equal(insertAttempts1, 2);
  assert.equal(sRetryOk.state.ei, 'opt_in');
  assert.equal(sRetryOk.conversions().length, 1);
  assert.ok(logs1.every((l) => !l.includes('leitor@exemplo.com')), logs1.join('|'));

  // Caso 2 (EI+Radar -> desliga ambos -> religa só Radar com falha D1 -> retry):
  // Na falha do D1, devolve 502 ANTES de chamar escrita no Resend (0 POST/PATCH, Radar continua opt_out).
  // No retry com D1 recuperado, grava a prova exata de ['radar'] e ativa Radar no Resend -> 200.
  let failInsert2 = false;
  let insertAttempts2 = 0;
  const sD1BeforeResend = setup({
    contact: 'none',
    d1FailFn: (sql) => {
      if (sql.includes('INSERT INTO conversions')) {
        insertAttempts2 += 1;
        return failInsert2;
      }
      return false;
    },
  });
  const r2a = await sD1BeforeResend.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
  assert.equal(r2a.status, 200);
  const idBothDay1 = await contaNewsletterConfirmId('leitor@exemplo.com', ['expert_insights', 'radar'], '2026-12-10');
  assert.deepEqual(sD1BeforeResend.conversions().map((c) => c.id), [idBothDay1]);

  assert.equal((await sD1BeforeResend.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'expert_insights', ativo: false }) }))).status, 200);
  assert.equal((await sD1BeforeResend.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: false }) }))).status, 200);

  failInsert2 = true;
  insertAttempts2 = 0;
  const callsBeforeFail = sD1BeforeResend.calls.length;
  const logs2 = await capturaErros(async () => {
    const r2b = await sD1BeforeResend.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
    assert.equal(r2b.status, 502);
  });
  assert.equal(insertAttempts2, 2, 'tenta 1 vez + 1 retry imediato no D1 antes de responder 502');
  assert.ok(
    !sD1BeforeResend.calls.slice(callsBeforeFail).some((c) => c.method === 'POST' || c.method === 'PATCH'),
    'falha no D1 não pode chamar escrita no Resend',
  );
  assert.equal(sD1BeforeResend.state.ei, 'opt_out');
  assert.equal(sD1BeforeResend.state.radar, 'opt_out', 'Radar permanece desligado no Resend');
  assert.equal(sD1BeforeResend.conversions().length, 1);
  assert.ok(logs2.every((l) => !l.includes('leitor@exemplo.com')), logs2.join('|'));

  // Retry com D1 recuperado: entra na transição desligado -> ligado, grava ['radar'] e ativa no Resend
  failInsert2 = false;
  const r2c = await sD1BeforeResend.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
  assert.equal(r2c.status, 200);
  assert.deepEqual(await r2c.json(), {
    ok: true,
    expert_insights: false,
    radar: true,
    expert_insights_ligado_junto: false,
  });
  assert.equal(sD1BeforeResend.state.radar, 'opt_in');
  const idRadarDay1 = await contaNewsletterConfirmId('leitor@exemplo.com', ['radar'], '2026-12-10');
  assert.deepEqual(sD1BeforeResend.conversions().map((c) => c.id), [idBothDay1, idRadarDay1]);
  assert.deepEqual(JSON.parse(sD1BeforeResend.conversions()[1].interests), [INTERESSES.AI_RADAR]);

  // Caso 3a (Rollback em falha do Resend quando D1 inseriu linha nova 'inserted'):
  // D1 insere -> Resend responde 500 -> worker apaga linha recém-inserida (0 órfãs) e devolve 502 -> retry grava e ativa 200!
  let failCreate3 = true;
  const sRollback = setup({
    contact: 'none',
    createStatus: () => (failCreate3 ? 500 : undefined),
  });
  await capturaErros(async () => {
    const r3a = await sRollback.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
    assert.equal(r3a.status, 502);
  });
  assert.deepEqual(sRollback.conversions(), [], 'rollback remove linha recém-inserida quando Resend falha');
  assert.equal(sRollback.state.exists, false);

  failCreate3 = false;
  const r3b = await sRollback.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
  assert.equal(r3b.status, 200);
  assert.equal(sRollback.state.radar, 'opt_in');
  assert.equal(sRollback.state.ei, 'opt_in');
  assert.equal(sRollback.conversions().length, 1);

  // Caso 3b (Linha pré-existente no mesmo dia 'duplicate'): falha do Resend NÃO apaga a prova anterior!
  let failPatch3b = false;
  const sDup = setup({
    contact: 'active',
    segments: ['seg-1'],
    ei: 'opt_in',
    radar: 'opt_out',
    patchTopicsStatus: () => (failPatch3b ? 500 : 200),
  });
  assert.equal((await sDup.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }))).status, 200);
  assert.equal(sDup.conversions().length, 1);
  const existingId = sDup.conversions()[0].id;
  assert.equal((await sDup.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: false }) }))).status, 200);

  failPatch3b = true;
  await capturaErros(async () => {
    const r3bFail = await sDup.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
    assert.equal(r3bFail.status, 502);
  });
  assert.equal(sDup.conversions().length, 1, 'falha do Resend com duplicate NÃO pode apagar prova pré-existente');
  assert.equal(sDup.conversions()[0].id, existingId);
  assert.equal(sDup.state.radar, 'opt_out');

  // Caso 3c (Erro de rede ambíguo no PATCH /topics):
  // - Se o Resend chegou a aplicar (after), confirma estado ao vivo, mantém a prova e devolve 200.
  // - Se o Resend não aplicou (before), faz rollback condicional (0 órfãs) e devolve 502.
  let netMode: 'before' | 'after' | false = 'before';
  const sAmb = setup({
    contact: 'active',
    segments: ['seg-1'],
    ei: 'opt_in',
    radar: 'opt_out',
    throwOnPatchTopics: () => netMode,
  });
  await capturaErros(async () => {
    const rAmbBefore = await sAmb.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
    assert.equal(rAmbBefore.status, 502);
  });
  assert.deepEqual(sAmb.conversions(), [], 'erro de rede antes da mutação faz rollback da prova');
  assert.equal(sAmb.state.radar, 'opt_out');

  netMode = 'after';
  await capturaErros(async () => {
    const rAmbAfter = await sAmb.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
    assert.equal(rAmbAfter.status, 200);
  });
  assert.equal(sAmb.state.radar, 'opt_in');
  assert.equal(sAmb.conversions().length, 1, 'mutação confirmada no Resend mantém a prova e responde 200');

  // Caso 3d (Rollback com erro no D1): log sanitizado sem email e ainda devolve 502 sem quebrar
  const sRbErr = setup({
    contact: 'none',
    createStatus: 500,
    d1FailFn: (sql) => sql.includes('DELETE FROM conversions'),
  });
  const logsRbErr = await capturaErros(async () => {
    const rRbErr = await sRbErr.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
    assert.equal(rRbErr.status, 502);
  });
  assert.ok(logsRbErr.some((l) => l.includes('rollback prova falhou')));
  assert.ok(logsRbErr.every((l) => !l.includes('leitor@exemplo.com')), logsRbErr.join('|'));

  // Caso 4 (Virada de dia UTC): dia 1 liga Radar (1 linha) -> dia 2 chama PUT Radar já ativo -> no-op puro 200 (continua 1 linha)
  const sDayFlip = setup({ contact: 'none' });
  const rDay1 = await sDayFlip.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
  assert.equal(rDay1.status, 200);
  assert.equal(sDayFlip.conversions().length, 1);

  const day2Ms = Date.UTC(2026, 11, 11, 14, 0, 0);
  sDayFlip.setNow(day2Ms);
  const tokDay2 = await token({}, Math.floor(day2Ms / 1000));
  const callsBeforeDay2 = sDayFlip.calls.length;
  const rDay2 = await sDayFlip.run(makeReq({ method: 'PUT', tok: tokDay2, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
  assert.equal(rDay2.status, 200);
  assert.deepEqual(await rDay2.json(), {
    ok: true,
    expert_insights: true,
    radar: true,
    expert_insights_ligado_junto: false,
  });
  assert.equal(sDayFlip.conversions().length, 1, 'virada de dia UTC com tópico já ativo é no-op puro');
  assert.ok(!sDayFlip.calls.slice(callsBeforeDay2).some((c) => c.method === 'PATCH' || c.method === 'POST'));

  // Caso 5 (Regressão 2 ponta a ponta): EI ligado no dia 9 (1 linha) -> Radar ligado no dia 10 (2 linhas) -> PUT EI dia 10 (no-op, continua 2 linhas)
  const day9Ms = Date.UTC(2026, 11, 9, 12, 0, 0);
  const sSeq = setup({ contact: 'none', now: day9Ms });
  const tokDay9 = await token({}, Math.floor(day9Ms / 1000));
  assert.equal((await sSeq.run(makeReq({ method: 'PUT', tok: tokDay9, body: JSON.stringify({ lista: 'expert_insights', ativo: true }) }))).status, 200);
  assert.equal(sSeq.conversions().length, 1);

  sSeq.setNow(NOW);
  assert.equal((await sSeq.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }))).status, 200);
  assert.equal(sSeq.conversions().length, 2);

  const callsBeforeSeqEi = sSeq.calls.length;
  const rSeqEi = await sSeq.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'expert_insights', ativo: true }) }));
  assert.equal(rSeqEi.status, 200);
  assert.equal(sSeq.conversions().length, 2, 'EI dia 9 + Radar dia 10 + PUT EI dia 10 não gera 3ª conversão');
  assert.ok(!sSeq.calls.slice(callsBeforeSeqEi).some((c) => c.method === 'PATCH' || c.method === 'POST'));
});

test('PUT /conta/emails: confirmActivatedInResend indeterminado preserva prova, site_confirmed_at em activeInSeg e corrida concorrente', async () => {
  const tok = await token();

  // 1) confirmActivatedInResend em 3 estados ('indeterminado'):
  // PATCH aplicado no Resend + queda de rede ('after') + falha no GET de confirmação (500) ->
  // responde 502 SEM executar rollback (linha preservada no D1); retry seguinte vira no-op 200 com a prova intacta!
  let failGetAfterPatch = false;
  let patchThrowMode: 'before' | 'after' | false = 'after';
  const sIndet = setup({
    contact: 'active',
    segments: ['seg-1'],
    ei: 'opt_in',
    radar: 'opt_out',
    onPatchTopics: () => {
      if (patchThrowMode === 'after') failGetAfterPatch = true;
    },
    throwOnPatchTopics: () => patchThrowMode,
    contactGetStatus: () => (failGetAfterPatch ? 500 : undefined),
  });
  await capturaErros(async () => {
    const rIndet = await sIndet.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
    assert.equal(rIndet.status, 502);
  });
  assert.equal(sIndet.state.radar, 'opt_in', 'PATCH foi aplicado no Resend antes da queda');
  assert.equal(sIndet.conversions().length, 1, 'estado indeterminado NÃO pode apagar a prova no D1');
  const idIndet = await contaNewsletterConfirmId('leitor@exemplo.com', ['radar'], '2026-12-10');
  assert.equal(sIndet.conversions()[0].id, idIndet);

  // Retry seguinte com Resend saudável: tópico já está opt_in -> no-op puro 200 preservando a prova
  failGetAfterPatch = false;
  patchThrowMode = false;
  const callsBeforeRetry = sIndet.calls.length;
  const rIndetRetry = await sIndet.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
  assert.equal(rIndetRetry.status, 200);
  assert.deepEqual(await rIndetRetry.json(), {
    ok: true,
    expert_insights: true,
    radar: true,
    expert_insights_ligado_junto: false,
  });
  assert.equal(sIndet.conversions().length, 1);
  assert.equal(sIndet.conversions()[0].id, idIndet);
  assert.ok(!sIndet.calls.slice(callsBeforeRetry).some((c) => c.method === 'PATCH' || c.method === 'POST'));

  // 2) site_confirmed_at nas transições reais em activeInSeg (contato vindo do Substack sem site_confirmed_at):
  const sSubstack = setup({
    contact: 'active',
    segments: ['seg-1'],
    ei: 'opt_out',
    radar: 'opt_out',
    props: { source: 'substack' },
  });
  const rSub = await sSubstack.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
  }));
  assert.equal(rSub.status, 200);
  assert.equal(sSubstack.state.ei, 'opt_in');
  assert.equal(sSubstack.state.props.source, 'substack');
  assert.equal(sSubstack.state.props.site_confirmed_at, new Date(NOW).toISOString(), 'transição em activeInSeg grava site_confirmed_at');
  const idxPatchContact = sSubstack.calls.findIndex((c) => c.url.includes('leitor@exemplo.com') && c.method === 'PATCH');
  const idxPatchTopics = sSubstack.calls.findIndex((c) => c.url.endsWith('/topics') && c.method === 'PATCH');
  assert.ok(idxPatchContact >= 0 && idxPatchTopics > idxPatchContact, 'PATCH /contacts com site_confirmed_at vem antes de PATCH /topics');
  assert.deepEqual(sSubstack.calls[idxPatchContact].body, {
    unsubscribed: false,
    properties: { site_confirmed_at: new Date(NOW).toISOString() },
  });

  // No-op subsequente no mesmo contato ativo -> 0 escritas no Resend e 0 novas conversões
  const callsBeforeNoop = sSubstack.calls.length;
  const rSubNoop = await sSubstack.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
  }));
  assert.equal(rSubNoop.status, 200);
  assert.ok(!sSubstack.calls.slice(callsBeforeNoop).some((c) => c.method === 'PATCH' || c.method === 'POST'));
  assert.equal(sSubstack.conversions().length, 1);

  // 3a) Concorrência no mesmo isolate (prova real de withEmailLock com gate adiado):
  // Retém a 1ª chamada dentro de PATCH /topics, dispara a 2ª para o mesmo email e comprova que a 2ª fica
  // bloqueada antes de qualquer fetch/mutação até a 1ª liberar o gate (1ª falha 500 -> rollback -> 502; 2ª sucede 200).
  let patchCount = 0;
  let markFirstEntered!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    markFirstEntered = resolve;
  });
  let releaseFirstGate!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirstGate = resolve;
  });
  const sRaceSame = setup({
    contact: 'active',
    segments: ['seg-1'],
    ei: 'opt_in',
    radar: 'opt_out',
    onPatchTopics: async () => {
      patchCount += 1;
      if (patchCount === 1) {
        markFirstEntered();
        await firstGate;
      }
    },
    patchTopicsStatus: () => (patchCount === 1 ? 500 : 200),
  });
  let resSame: [Response, Response] = [] as unknown as [Response, Response];
  await capturaErros(async () => {
    const pFirst = sRaceSame.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
    await firstEntered;
    const callsWhileFirstHeld = sRaceSame.calls.length;

    const pSecond = sRaceSame.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
    for (let i = 0; i < 5; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      sRaceSame.calls.length,
      callsWhileFirstHeld,
      'withEmailLock deve impedir a 2ª chamada no mesmo email de entrar no fetch enquanto a 1ª segura o lock',
    );

    releaseFirstGate();
    resSame = await Promise.all([pFirst, pSecond]);
  });
  assert.deepEqual(resSame.map((r) => r.status), [502, 200]);
  assert.equal(sRaceSame.state.radar, 'opt_in');
  assert.equal(sRaceSame.conversions().length, 1);
  assert.equal(sRaceSame.conversions()[0].id, await contaNewsletterConfirmId('leitor@exemplo.com', ['radar'], '2026-12-10'));

  // 3b) Concorrência entre isolates (defesa b): chamada A recebe HTTP 500 no PATCH /topics, mas outro isolate
  // já ativou Radar no Resend antes da verificação -> confirmActivatedInResend retorna 'ativo', não apaga a prova e responde 200.
  const sRaceOtherActive = setup({
    contact: 'active',
    segments: ['seg-1'],
    ei: 'opt_in',
    radar: 'opt_out',
    onPatchTopics: (st) => {
      st.radar = 'opt_in'; // simula outro isolate ativando Radar no Resend concorrentemente
    },
    patchTopicsStatus: 500,
  });
  await capturaErros(async () => {
    const rCrossA = await sRaceOtherActive.run(makeReq({
      method: 'PUT',
      tok,
      body: JSON.stringify({ lista: 'radar', ativo: true }),
    }));
    assert.equal(rCrossA.status, 200);
  });
  assert.equal(sRaceOtherActive.state.radar, 'opt_in');
  assert.equal(sRaceOtherActive.conversions().length, 1, 'não pode apagar prova compartilhada quando outro isolate já ativou no Resend');

  // 3c) Concorrência entre isolates (defesa c): Passo 1 de B recebe 'duplicate' (linha inserida por outro isolate A),
  // A faz rollback durante o PATCH de B, e B conclui no Resend (200) -> garantia pós-sucesso de B regrava a prova no D1!
  const idRaceC = await contaNewsletterConfirmId('leitor@exemplo.com', ['radar'], '2026-12-10');
  let dbRefC: ReturnType<typeof setup>['db'];
  const sRaceDupRollback = setup({
    contact: 'active',
    segments: ['seg-1'],
    ei: 'opt_in',
    radar: 'opt_out',
    onPatchTopics: () => {
      // Simula o outro isolate apagando a linha no rollback entre o Passo 1 ('duplicate') e o fim do PATCH de B
      dbRefC.prepare('DELETE FROM conversions WHERE id = ?').run(idRaceC);
    },
  });
  dbRefC = sRaceDupRollback.db;
  // Linha pré-inserida pelo outro isolate antes de B rodar o Passo 1
  sRaceDupRollback.db.prepare(
    `INSERT INTO conversions (id, email, action, material, interests, occurred_at, verified)
     VALUES (?, ?, 'newsletter_confirm', NULL, ?, ?, 1)`,
  ).run(idRaceC, 'leitor@exemplo.com', JSON.stringify([INTERESSES.AI_RADAR]), new Date(NOW).toISOString());

  const rCrossB = await sRaceDupRollback.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'radar', ativo: true }),
  }));
  assert.equal(rCrossB.status, 200);
  assert.equal(sRaceDupRollback.state.radar, 'opt_in');
  assert.equal(sRaceDupRollback.conversions().length, 1, 'garantia pós-sucesso em duplicate regrava prova apagada por rollback concorrente');
  assert.equal(sRaceDupRollback.conversions()[0].id, idRaceC);

  // 3d) Concorrência entre isolates: duplicate no Passo 1 + outro isolate apaga prova no rollback + PATCH aplicado
  // com queda de rede + GET de confirmação falha ('indeterminado') -> regrava a prova no D1 e devolve 502;
  // retry seguinte vira no-op 200 com a prova preservada!
  let failGetIndetDup = false;
  let throwIndetDup: 'before' | 'after' | false = 'after';
  let dbRefD: ReturnType<typeof setup>['db'];
  const sDupIndet = setup({
    contact: 'active',
    segments: ['seg-1'],
    ei: 'opt_in',
    radar: 'opt_out',
    onPatchTopics: () => {
      // Outro isolate apagou a prova no rollback durante o PATCH e o GET de confirmação vai falhar
      dbRefD.prepare('DELETE FROM conversions WHERE id = ?').run(idRaceC);
      if (throwIndetDup === 'after') failGetIndetDup = true;
    },
    throwOnPatchTopics: () => throwIndetDup,
    contactGetStatus: () => (failGetIndetDup ? 500 : undefined),
  });
  dbRefD = sDupIndet.db;
  sDupIndet.db.prepare(
    `INSERT INTO conversions (id, email, action, material, interests, occurred_at, verified)
     VALUES (?, ?, 'newsletter_confirm', NULL, ?, ?, 1)`,
  ).run(idRaceC, 'leitor@exemplo.com', JSON.stringify([INTERESSES.AI_RADAR]), new Date(NOW).toISOString());

  await capturaErros(async () => {
    const rDupIndet = await sDupIndet.run(makeReq({
      method: 'PUT',
      tok,
      body: JSON.stringify({ lista: 'radar', ativo: true }),
    }));
    assert.equal(rDupIndet.status, 502);
  });
  assert.equal(sDupIndet.state.radar, 'opt_in');
  assert.equal(sDupIndet.conversions().length, 1, 'duplicate + indeterminado deve regravar prova apagada por rollback concorrente');
  assert.equal(sDupIndet.conversions()[0].id, idRaceC);

  failGetIndetDup = false;
  throwIndetDup = false;
  const callsBeforeDupRetry = sDupIndet.calls.length;
  const rDupIndetRetry = await sDupIndet.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'radar', ativo: true }),
  }));
  assert.equal(rDupIndetRetry.status, 200);
  assert.equal(sDupIndet.conversions().length, 1);
  assert.ok(!sDupIndet.calls.slice(callsBeforeDupRetry).some((c) => c.method === 'PATCH' || c.method === 'POST'));

  // 4) activeInSeg envia somente os tópicos em transição para opt_in (nunca opt_out obsoleto no outro tópico):
  // Contato activeInSeg com ambos opt_out -> chamada EI lê ambos opt_out -> outro isolate liga Radar antes do PATCH
  // -> chamada EI envia somente [{ id: 'topic-1', subscription: 'opt_in' }] -> ambos permanecem opt_in no Resend!
  const sPartialPatch = setup({
    contact: 'active',
    segments: ['seg-1'],
    ei: 'opt_out',
    radar: 'opt_out',
    onPatchTopics: (st) => {
      st.radar = 'opt_in'; // simula outro isolate ativando Radar entre a leitura e o PATCH de EI
    },
  });
  const rPartial = await sPartialPatch.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'expert_insights', ativo: true }),
  }));
  assert.equal(rPartial.status, 200);
  const patchEiCall = sPartialPatch.calls.find((c) => c.url.endsWith('/topics') && c.method === 'PATCH');
  assert.ok(patchEiCall);
  assert.deepEqual(patchEiCall!.body, [{ id: 'topic-1', subscription: 'opt_in' }]);
  assert.equal(sPartialPatch.state.ei, 'opt_in');
  assert.equal(sPartialPatch.state.radar, 'opt_in', 'PATCH de EI em activeInSeg não pode sobrescrever Radar ativado concorrentemente');
});

// ---------------------------------------------------------------- PUT desligar

test('PUT /conta/emails desligar: usa apenas PATCH /topics com opt_out no tópico alvo (NUNCA unsubscribed:true), preserva outro tópico e não grava conversão', async () => {
  const tok = await token();

  // Desliga Radar mantendo Expert Insights ligado
  const s = setup({ contact: 'active', segments: ['seg-1'], ei: 'opt_in', radar: 'opt_in' });
  const r1 = await s.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'radar', ativo: false }),
  }));
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { ok: true, expert_insights: true, radar: false });
  assert.equal(s.state.unsubscribed, false);
  assert.equal(s.state.ei, 'opt_in');
  assert.equal(s.state.radar, 'opt_out');
  const patch1 = s.calls.filter((c) => c.method === 'PATCH');
  assert.equal(patch1.length, 1);
  assert.equal(patch1[0].url, 'https://api.resend.com/contacts/c1/topics');
  assert.deepEqual(patch1[0].body, [{ id: 'topic-radar', subscription: 'opt_out' }]);
  assert.deepEqual(s.conversions(), []);

  // Desliga Expert Insights em seguida: ainda nunca envia unsubscribed:true
  const r2 = await s.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'expert_insights', ativo: false }),
  }));
  assert.equal(r2.status, 200);
  assert.deepEqual(await r2.json(), { ok: true, expert_insights: false, radar: false });
  assert.equal(s.state.unsubscribed, false);
  assert.equal(s.state.ei, 'opt_out');
  assert.ok(!s.calls.some((c) => c.body && c.body.unsubscribed === true), 'nunca deve enviar unsubscribed:true');
  assert.deepEqual(s.conversions(), []);

  // Somente 404 é no-op sem PATCH
  const s404 = setup({ contact: 'none' });
  const r404 = await s404.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'radar', ativo: false }),
  }));
  assert.equal(r404.status, 200);
  assert.deepEqual(await r404.json(), { ok: true, expert_insights: false, radar: false });
  assert.ok(!s404.calls.some((c) => c.method === 'PATCH' || c.method === 'POST'));

  // Contato unsubscribed:true com TOPIC_ID:opt_in dormente -> desliga EI grava opt_out (sem mexer em unsubscribed);
  // depois, ligar Radar mantém expert_insights: false!
  const sUnsDormant = setup({ contact: 'unsubscribed', segments: ['seg-1'], ei: 'opt_in', radar: 'opt_out' });
  const rUnsOff = await sUnsDormant.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'expert_insights', ativo: false }),
  }));
  assert.equal(rUnsOff.status, 200);
  assert.deepEqual(await rUnsOff.json(), { ok: true, expert_insights: false, radar: false });
  assert.equal(sUnsDormant.state.unsubscribed, true, 'desligar não altera unsubscribed');
  assert.equal(sUnsDormant.state.ei, 'opt_out', 'deve gravar opt_out explicitamente no tópico dormente');
  const rUnsRadar = await sUnsDormant.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'radar', ativo: true }),
  }));
  assert.equal(rUnsRadar.status, 200);
  assert.deepEqual(await rUnsRadar.json(), {
    ok: true,
    expert_insights: false,
    radar: true,
    expert_insights_ligado_junto: false,
  });
  assert.equal(sUnsDormant.state.ei, 'opt_out');
  assert.equal(sUnsDormant.state.radar, 'opt_in');

  // Contato fora do SEGMENT_ID com TOPIC_ID:opt_in dormente -> desliga EI grava opt_out (sem mexer em segmento);
  // depois, ligar Radar mantém expert_insights: false!
  const sOutDormant = setup({ contact: 'active', segments: ['seg-outro'], ei: 'opt_in', radar: 'opt_out' });
  const rOutOff = await sOutDormant.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'expert_insights', ativo: false }),
  }));
  assert.equal(rOutOff.status, 200);
  assert.deepEqual(await rOutOff.json(), { ok: true, expert_insights: false, radar: false });
  assert.deepEqual(sOutDormant.state.segments, ['seg-outro'], 'desligar não altera segmento');
  assert.equal(sOutDormant.state.ei, 'opt_out');
  const rOutRadar = await sOutDormant.run(makeReq({
    method: 'PUT',
    tok,
    body: JSON.stringify({ lista: 'radar', ativo: true }),
  }));
  assert.equal(rOutRadar.status, 200);
  assert.deepEqual(await rOutRadar.json(), {
    ok: true,
    expert_insights: false,
    radar: true,
    expert_insights_ligado_junto: false,
  });
});

// ---------------------------------------------------------------- Segurança, validação e configuração

test('/conta/emails: CORS, OPTIONS, 405, 413, 429 RL_CONTA, 401 auth, 400 validação e 500 sem configuração', async () => {
  const s = setup({ contact: 'none' });
  const tok = await token();

  // OPTIONS preflight
  const pre = await s.run(makeReq({ method: 'OPTIONS' }));
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://guifav.dev');
  assert.equal((await s.run(makeReq({ method: 'OPTIONS', origin: 'https://evil.example' }))).status, 403);

  // 403 origem inválida
  assert.equal((await s.run(makeReq({ tok, origin: 'https://evil.example' }))).status, 403);
  assert.equal((await s.run(makeReq({ tok, origin: null }))).status, 403);

  // 405 método inválido
  for (const method of ['POST', 'DELETE']) {
    const r405 = await s.run(makeReq({ method, tok }));
    assert.equal(r405.status, 405);
    assert.equal(r405.headers.get('allow'), 'GET, PUT, OPTIONS');
  }

  // 413 corpo > CONTA_BODY_MAX
  const big = JSON.stringify({ lista: 'radar', ativo: true, extra: 'a'.repeat(CONTA_BODY_MAX) });
  assert.equal((await s.run(makeReq({ method: 'PUT', tok, body: big }))).status, 413);

  // 429 RL_CONTA
  const sLim = setup({ rlConta: false });
  const r429 = await sLim.run(makeReq({ tok, ip: '203.0.113.99' }));
  assert.equal(r429.status, 429);
  assert.deepEqual(sLim.rl, ['203.0.113.99']);

  // 401 auth (sem token, inválido, tenant errado, email não verificado, expirado)
  for (const badTok of [
    null,
    'abc.def.ghi',
    await token({ firebase: { tenant: 'outro' } }),
    await token({ email_verified: false }),
    await token({ exp: NOW_SEC - 10 }),
  ]) {
    const logs = await capturaErros(async () => {
      assert.equal((await s.run(makeReq({ tok: badTok }))).status, 401);
      assert.equal((await s.run(makeReq({ method: 'PUT', tok: badTok, body: JSON.stringify({ lista: 'radar', ativo: true }) }))).status, 401);
    });
    assert.ok(logs.every((l) => !l.includes('@')), logs.join('|'));
  }

  // 400 validações de corpo
  assert.equal((await s.run(makeReq({ method: 'PUT', tok, contentType: 'text/plain', body: '{}' }))).status, 400);
  assert.equal((await s.run(makeReq({ method: 'PUT', tok, body: '{ruim' }))).status, 400);
  assert.equal((await s.run(makeReq({ method: 'PUT', tok, body: '[]' }))).status, 400);
  for (const bad of [
    {},
    { lista: 'outra', ativo: true },
    { lista: 'radar', ativo: 'true' },
    { lista: 'radar', ativo: 1 },
    { lista: 'expert_insights' },
  ]) {
    assert.equal((await s.run(makeReq({ method: 'PUT', tok, body: JSON.stringify(bad) }))).status, 400, JSON.stringify(bad));
  }

  // 500 configuração obrigatória ausente
  for (const cfg of [
    { resendKey: '' },
    { segmentId: '' },
    { topicId: '' },
    { radarTopicId: undefined },
    { forgetKey: 'curta' },
  ]) {
    const sCfg = setup(cfg);
    await capturaErros(async () => {
      assert.equal((await sCfg.run(makeReq({ tok }))).status, 500);
      assert.equal((await sCfg.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }))).status, 500);
    });
    assert.equal(sCfg.calls.length, 0);
  }

  // Falha/429 do Resend durante escrita em PUT -> 502/503 sem gravar conversão nem vazar email nos logs
  for (const [nome, opts, expectedStatus] of [
    ['POST /contacts 429', { contact: 'none' as const, createStatus: 429 }, 503],
    ['POST /contacts 500', { contact: 'none' as const, createStatus: 500 }, 502],
    ['PATCH /topics 429', { contact: 'active' as const, segments: ['seg-1'], ei: 'opt_in' as const, radar: 'opt_out' as const, patchTopicsStatus: 429 }, 503],
    ['PATCH /topics 500', { contact: 'active' as const, segments: ['seg-1'], ei: 'opt_in' as const, radar: 'opt_out' as const, patchTopicsStatus: 500 }, 502],
    ['checkBloqueado D1 erro', { contact: 'none' as const, d1Falha: /email_bloqueado/ }, 502],
  ] as const) {
    const sErr = setup(opts);
    const logs = await capturaErros(async () => {
      const r = await sErr.run(makeReq({ method: 'PUT', tok, body: JSON.stringify({ lista: 'radar', ativo: true }) }));
      assert.equal(r.status, expectedStatus, nome);
    });
    assert.deepEqual(sErr.conversions(), [], `${nome}: não pode gravar conversão em erro`);
    assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')), `${nome}: ${logs.join('|')}`);
  }
});

test('corrida cross-isolate (rollback atrasado de A vs sucesso de B): occurred_at monotônico impede DELETE atrasado de apagar prova de B', async () => {
  const tok = await token();
  const isolateB = await import('../src/conta-emails.ts?isolate=codex-p2');
  const expectedId = await contaNewsletterConfirmId('leitor@exemplo.com', ['radar'], '2026-12-10');
  const tA = new Date(NOW).toISOString();

  // Testa dois cenários críticos: mesmo milissegundo (T_B === T_A) e clock skew negativo (T_B < T_A)
  for (const [label, nowB] of [
    ['mesmo milissegundo (T_B === T_A)', NOW],
    ['clock skew (T_B < T_A)', NOW - 5000],
  ] as const) {
    let patchCalls = 0;
    let markDeleteReached!: () => void;
    const deleteReached = new Promise<void>((resolve) => {
      markDeleteReached = resolve;
    });
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });

    const s = setup({
      contact: 'active',
      segments: ['seg-1'],
      ei: 'opt_in',
      radar: 'opt_out',
      now: NOW,
      patchTopicsStatus: () => {
        patchCalls += 1;
        return patchCalls === 1 ? 500 : 200;
      },
      onD1Run: async (sql) => {
        if (sql.includes('DELETE FROM conversions')) {
          markDeleteReached();
          await deleteGate;
        }
      },
    });

    let rA!: Response;
    let rB!: Response;
    await capturaErros(async () => {
      // 1) Isolate A insere prova T_A, falha no Resend (500), confirma 'inativo' e pausa exatamente antes do DELETE de rollback
      const pA = s.run(makeReq({
        method: 'PUT',
        tok,
        body: JSON.stringify({ lista: 'radar', ativo: true }),
      }));
      await deleteReached;
      assert.equal(s.conversions().length, 1, `${label}: linha de A existe antes do DELETE`);
      assert.equal(s.conversions()[0].occurred_at, tA);

      // 2) Isolate B (fora do lock de A) recebe 'duplicate', ativa Radar (200) e executa ensureConsentProof monotônico
      const bodyStr = JSON.stringify({ lista: 'radar', ativo: true });
      const rawBodyB = new TextEncoder().encode(bodyStr);
      const reqB = new Request('https://insights.guifav.dev/conta/emails', {
        method: 'PUT',
        headers: { origin: 'https://guifav.dev', 'content-type': 'application/json' },
        body: bodyStr,
      });
      rB = await isolateB.handlePutContaEmails(
        reqB,
        rawBodyB,
        'leitor@exemplo.com',
        s.env,
        { fetch: s.fetch, now: () => nowB },
        { 'access-control-allow-origin': 'https://guifav.dev' },
      );

      // 3) Libera o DELETE atrasado de A (WHERE id = ? AND occurred_at = T_A AND synced_at IS NULL) -> apaga 0 linhas!
      releaseDelete();
      rA = await pA;
    });

    assert.equal(rB.status, 200, `${label}: B deve concluir com 200`);
    assert.equal(rA.status, 502, `${label}: A deve responder 502`);
    assert.equal(s.state.radar, 'opt_in', `${label}: Radar ativo no Resend`);
    const convs = s.conversions();
    assert.equal(convs.length, 1, `${label}: DELETE atrasado de A NÃO pode apagar a prova de B`);
    assert.equal(convs[0].id, expectedId);
    assert.deepEqual(JSON.parse(convs[0].interests), [INTERESSES.AI_RADAR]);
    assert.ok(convs[0].occurred_at > tA, `${label}: occurred_at (${convs[0].occurred_at}) deve ser estritamente > T_A (${tA})`);
    assert.match(convs[0].occurred_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  }

  // Controle: Isolate A sozinho (sem B) continua removendo a própria prova no rollback condicional (0 linhas)
  const sAlone = setup({
    contact: 'active',
    segments: ['seg-1'],
    ei: 'opt_in',
    radar: 'opt_out',
    now: NOW,
    patchTopicsStatus: 500,
  });
  await capturaErros(async () => {
    const rAlone = await sAlone.run(makeReq({
      method: 'PUT',
      tok,
      body: JSON.stringify({ lista: 'radar', ativo: true }),
    }));
    assert.equal(rAlone.status, 502);
  });
  assert.deepEqual(sAlone.conversions(), [], 'A sozinho sem B continua apagando a própria prova no rollback');
});
