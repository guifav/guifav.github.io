// Testes das rotas de materiais da área logada /conta/ (issue #284, corte 4):
//   POST /conta/material   envio por email reutilizando enviarMaterial (sem Turnstile, sem Expert Insights)
//   GET  /conta/materiais  último download comprovado por material do email do token
// Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handle, type Env } from '../src/index.ts';
import { FIREBASE_ISSUER, FIREBASE_PROJECT_ID, FIREBASE_TENANT_ID, JWKS_URL, resetJwksCache } from '../src/identidade.ts';
import { CONTA_BODY_MAX } from '../src/conta.ts';
import { MATERIAL_TTL_MS, materialExp } from '../src/token.ts';
import { INTERESSES } from '../src/materiais.ts';
import { bloqueadoHmac } from '../src/bloqueio.ts';
import { d1, rows, capturaErros } from './d1.ts';

const NOW = Date.UTC(2026, 11, 10, 4, 30, 0);
const NOW_SEC = Math.floor(NOW / 1000);
const SECRET = 'segredo-de-teste-com-tamanho-suficiente-0123456789';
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
const JWK = { kty: pub.kty, n: pub.n, e: pub.e, alg: 'RS256', use: 'sig', kid: 'kid-mat' };

async function token(over: Record<string, unknown> = {}, nowSec = NOW_SEC): Promise<string> {
  const payload = {
    iss: FIREBASE_ISSUER, aud: FIREBASE_PROJECT_ID, sub: 'UidMat123', iat: nowSec - 60, exp: nowSec + 3600,
    email: 'Leitor@Exemplo.com', email_verified: true, firebase: { tenant: FIREBASE_TENANT_ID, sign_in_provider: 'google.com' },
    ...over,
  };
  const input = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: JWK.kid })}.${b64urlJson(payload)}`;
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, enc.encode(input)));
  return `${input}.${Buffer.from(sig).toString('base64url')}`;
}

type Call = { url: string; method: string; body: any };

function setup(opts: {
  rlConta?: boolean;
  rlEmail?: boolean | ((key: string) => boolean);
  confirmSecret?: string;
  forgetKey?: string;
  resendKey?: string;
  materialFrom?: string;
  emailStatus?: number | 'throw';
  d1Falha?: RegExp;
  d1Pendura?: RegExp;
  forgetTimeoutMs?: number;
  now?: number;
} = {}) {
  resetJwksCache();
  const base = d1(opts.d1Falha, 'D1_ERROR: falha para leitor@exemplo.com', opts.d1Pendura);
  const calls: Call[] = [];
  const rl: string[] = [];
  const pending: Promise<unknown>[] = [];
  let clock = opts.now ?? NOW;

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
    if (typeof body === 'string' && body.startsWith('{')) body = JSON.parse(body);
    calls.push({ url, method, body });
    if (url === 'https://api.resend.com/emails') {
      if (opts.emailStatus === 'throw') throw new Error('falha de rede resend');
      return opts.emailStatus ? new Response('erro', { status: opts.emailStatus }) : Response.json({ id: 'em_mat_1' });
    }
    if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
      return Response.json({ success: true, hostname: tomlVar('TURNSTILE_HOSTNAME') });
    }
    if (url.startsWith('https://www.google-analytics.com/mp/collect?')) {
      return new Response(null, { status: 204 });
    }
    return new Response('inesperado', { status: 500 });
  };

  const env: Env = {
    RESEND_API_KEY: 'resendKey' in opts ? (opts.resendKey as string) : 're_teste',
    TURNSTILE_SECRET: 'ts_teste',
    CONFIRM_SECRET: 'confirmSecret' in opts ? (opts.confirmSecret as string) : SECRET,
    FORGET_HMAC_KEY: 'forgetKey' in opts ? (opts.forgetKey as string) : FORGET_KEY,
    FROM: tomlVar('FROM'),
    MATERIAL_FROM: 'materialFrom' in opts ? (opts.materialFrom as string) : tomlVar('MATERIAL_FROM'),
    REPLY_TO: tomlVar('REPLY_TO'),
    CONTA_FROM: tomlVar('CONTA_FROM'),
    SEGMENT_ID: 'seg-1',
    TOPIC_ID: 'topic-1',
    SITE_ORIGIN: tomlVar('SITE_ORIGIN'),
    BLOG_URL: tomlVar('BLOG_URL'),
    WORKER_URL: tomlVar('WORKER_URL'),
    TURNSTILE_HOSTNAME: tomlVar('TURNSTILE_HOSTNAME'),
    RL_EMAIL: {
      limit: async ({ key }) => {
        rl.push('email:' + key);
        const ok = typeof opts.rlEmail === 'function' ? opts.rlEmail(key) : (opts.rlEmail ?? true);
        return { success: ok };
      },
    },
    RL_IP: { limit: async ({ key }) => (rl.push('ip:' + key), { success: true }) },
    RL_CURSO: { limit: async ({ key }) => (rl.push('curso:' + key), { success: true }) },
    RL_CONTA: { limit: async ({ key }) => (rl.push('conta:' + key), { success: opts.rlConta ?? true }) },
    DB: base,
    GA4_MEASUREMENT_ID: tomlVar('GA4_MEASUREMENT_ID'),
    GA4_API_SECRET: 'mp_teste_segredo',
  };

  const files: Record<string, ArrayBuffer> = {
    'planilha-custos-ia': enc.encode('conteudo:planilha').buffer as ArrayBuffer,
    'mapa-decisao-pdf': enc.encode('conteudo:mapa').buffer as ArrayBuffer,
    'conta-custo-por-pergunta': enc.encode('conteudo:conta').buffer as ArrayBuffer,
  };

  const run = (req: Request) =>
    handle(req, env, {
      fetch: fetchFn as typeof fetch,
      now: () => clock,
      file: async (id) => files[id] ?? null,
      waitUntil: (p) => void pending.push(p),
      forgetTimeoutMs: opts.forgetTimeoutMs,
    });
  const settle = () => Promise.all(pending);
  const avanca = (ms: number) => { clock += ms; };

  return {
    run,
    env,
    db: base.raw,
    calls,
    rl,
    settle,
    avanca,
    conversions: async () => (await settle(), rows(base.raw, 'conversions')),
  };
}

const emails = (calls: Call[]) => calls.filter((c) => c.url === 'https://api.resend.com/emails');
const ga4 = (calls: Call[]) => calls.filter((c) => c.url.startsWith('https://www.google-analytics.com/mp/collect?'));
const links = (html: string) => [...html.matchAll(/href="(https:\/\/insights\.guifav\.dev\/[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));

function req(
  path: '/conta/material' | '/conta/materiais',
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
  } else if (o.contentType === undefined && o.method === 'POST' && o.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  return new Request(`https://insights.guifav.dev${path}`, { method: o.method ?? 'GET', headers, body: o.body });
}

test('POST /conta/material: envia email com link de 7 dias, grava material_request, emite generate_lead e nunca inclui confirmLink', async () => {
  const s = setup();
  const tok = await token();

  const r = await s.run(req('/conta/material', {
    method: 'POST',
    tok,
    ip: '203.0.113.55',
    body: JSON.stringify({
      material: 'planilha-custos-ia',
      email: 'outro@evil.example', // ignorado: email sempre vem do token
      insights: 'sim', // ignorado: /conta/material nunca inclui link de inscrição
      ga_cid: '1234567890.1700000000',
      ga_sid: '1765000999',
      canal: 'social',
      fonte: 'linkedin',
      utm_source: 'linkedin',
      utm_medium: 'social',
      utm_campaign: 'lancamento',
      entrada: '/blog/post-x/',
    }),
  }));

  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://guifav.dev');
  assert.deepEqual(await r.json(), {
    ok: true,
    mensagem: 'Enviamos o link para leitor@exemplo.com. Ele vale por 7 dias.',
  });

  // RL_CONTA (por IP) + RL_EMAIL compartilhado (`material:<email>`).
  assert.deepEqual(s.rl, ['conta:203.0.113.55', 'email:material:leitor@exemplo.com']);

  // Email enviado via Resend com MATERIAL_FROM, links assinados de 7 dias e confirmLink === null.
  const sent = emails(s.calls);
  assert.equal(sent.length, 1);
  const b = sent[0].body;
  assert.equal(b.from, tomlVar('MATERIAL_FROM'));
  assert.deepEqual(b.to, ['leitor@exemplo.com']);
  assert.deepEqual(b.tags, [{ name: 'material', value: 'planilha-custos-ia' }, { name: 'insights', value: 'nao' }]);
  const ls = links(b.html);
  assert.equal(ls.length, 1);
  assert.ok(ls[0].startsWith('https://insights.guifav.dev/material/download?f=planilha-custos-ia&'));
  assert.ok(!b.html.includes('/confirm?'));
  assert.ok(!b.text.includes('/confirm?'));
  const expParam = Number(new URL(ls[0]).searchParams.get('x'));
  assert.equal(expParam, materialExp(NOW));
  assert.equal(expParam * 1000 - MATERIAL_TTL_MS, Math.floor(NOW / 1000) * 1000);

  // Conversão material_request gravada e generate_lead enviado ao GA4.
  const convs = await s.conversions();
  assert.equal(convs.length, 1);
  assert.equal(convs[0].action, 'material_request');
  assert.equal(convs[0].email, 'leitor@exemplo.com');
  assert.equal(convs[0].material, 'planilha-custos-ia');
  assert.equal(convs[0].verified, 0);
  assert.equal(convs[0].ga_client_id, '1234567890.1700000000');
  assert.equal(convs[0].ga_session_id, '1765000999');
  assert.equal(convs[0].origin_channel, 'social');
  assert.equal(convs[0].origin_source, 'linkedin');
  assert.equal(convs[0].utm_source, 'linkedin');
  assert.equal(convs[0].utm_medium, 'social');
  assert.equal(convs[0].utm_campaign, 'lancamento');
  assert.equal(convs[0].landing_path, '/blog/post-x/');
  assert.equal(convs[0].interests, JSON.stringify([INTERESSES.CUSTO_IA]));

  const g = ga4(s.calls);
  assert.equal(g.length, 1);
  assert.deepEqual(g[0].body.events[0], {
    name: 'generate_lead',
    params: {
      material_id: 'planilha-custos-ia',
      origin_channel: 'social',
      origin_source: 'linkedin',
      page_location: 'https://guifav.dev/ferramentas/planilha-custos-ia/',
      engagement_time_msec: 1,
      session_id: '1765000999',
    },
  });

  // Reenvio no mesmo segundo: recordConversion retorna 'duplicate', logo não duplica generate_lead.
  await s.run(req('/conta/material', {
    method: 'POST',
    tok,
    body: JSON.stringify({ material: 'planilha-custos-ia', ga_cid: '1234567890.1700000000', ga_sid: '1765000999' }),
  }));
  await s.settle();
  assert.equal(ga4(s.calls).length, 1);

  // Fluxo ponta a ponta: abrir o link em GET /material/download comprova o email, herda origem/GA4 e aparece em GET /conta/materiais!
  s.avanca(60_000);
  const dl = await s.run(new Request(ls[0]));
  assert.equal(dl.status, 200);
  assert.equal(await dl.text(), 'conteudo:planilha');
  await s.settle();

  const hist = await s.run(req('/conta/materiais', { method: 'GET', tok }));
  assert.equal(hist.status, 200);
  assert.deepEqual(await hist.json(), {
    downloads: {
      'planilha-custos-ia': new Date(NOW + 60_000).toISOString(),
    },
  });
});

test('POST /conta/material: mapa de decisão gera 2 links assinados e mensagem plural; sem ga_cid não envia evento ao GA4', async () => {
  const s = setup();
  const tok = await token();

  const r = await s.run(req('/conta/material', {
    method: 'POST',
    tok,
    body: JSON.stringify({ material: 'mapa-decisao-ia' }),
  }));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), {
    ok: true,
    mensagem: 'Enviamos os links para leitor@exemplo.com. Eles valem por 7 dias.',
  });

  const sent = emails(s.calls);
  assert.equal(sent.length, 1);
  const ls = links(sent[0].body.html);
  assert.deepEqual(ls.map((u) => new URL(u).searchParams.get('f')), ['mapa-decisao-pdf', 'conta-custo-por-pergunta']);
  const convs = await s.conversions();
  assert.equal(convs.length, 1);
  assert.equal(convs[0].ga_client_id, null);
  assert.equal(convs[0].origin_channel, 'desconhecida');
  assert.equal(ga4(s.calls).length, 0);
});

test('POST /conta/material: email bloqueado (#214) devolve 200 indistinguível; falha ou timeout no D1 devolve 503 sem enviar nem gravar', async () => {
  const tok = await token();
  const esperado = { ok: true, mensagem: 'Enviamos o link para leitor@exemplo.com. Ele vale por 7 dias.' };

  // 1) Email bloqueado.
  const sBloq = setup();
  const h = await bloqueadoHmac('leitor@exemplo.com', FORGET_KEY);
  sBloq.db.prepare('INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES (?, ?)').run(h, '2026-12-10T01:00:00.000Z');
  const rBloq = await sBloq.run(req('/conta/material', {
    method: 'POST',
    tok,
    body: JSON.stringify({ material: 'planilha-custos-ia', ga_cid: '1234567890.1700000000' }),
  }));
  assert.equal(rBloq.status, 200);
  assert.deepEqual(await rBloq.json(), esperado);
  assert.equal((await sBloq.conversions()).length, 0);
  assert.equal(emails(sBloq.calls).length, 0);
  assert.equal(ga4(sBloq.calls).length, 0);

  // 2) Falha ou timeout no D1 ao consultar email_bloqueado -> fail-closed com 503, sem chamar Resend nem gravar, sem email no log.
  for (const [label, opts] of [
    ['erro', { d1Falha: /email_bloqueado/ }],
    ['timeout', { d1Pendura: /email_bloqueado/, forgetTimeoutMs: 20 }],
  ] as const) {
    const sErr = setup(opts);
    const logs = await capturaErros(async () => {
      const r = await sErr.run(req('/conta/material', {
        method: 'POST',
        tok,
        body: JSON.stringify({ material: 'planilha-custos-ia', ga_cid: '1234567890.1700000000' }),
      }));
      assert.equal(r.status, 503, label);
      assert.equal(r.headers.get('cache-control'), 'no-store', label);
      assert.equal(r.headers.get('access-control-allow-origin'), 'https://guifav.dev', label);
      assert.deepEqual(await r.json(), {
        ok: false,
        erro: 'Não foi possível enviar agora. Tente novamente em instantes.',
      }, label);
      await sErr.settle();
    });
    assert.equal((await sErr.conversions()).length, 0, label);
    assert.equal(emails(sErr.calls).length, 0, label);
    assert.equal(ga4(sErr.calls).length, 0, label);
    assert.ok(logs.length > 0 && logs.every((l) => !l.includes('leitor@exemplo.com')), `${label}: ${logs.join('|')}`);
  }
});

test('POST /conta/material: RL_EMAIL compartilhado com POST /material responde 429 sem gravar nem chamar Resend', async () => {
  const tok = await token();

  // 1) RL_EMAIL estourado diretamente.
  const sRl = setup({ rlEmail: false });
  const rRl = await sRl.run(req('/conta/material', {
    method: 'POST',
    tok,
    body: JSON.stringify({ material: 'planilha-custos-ia', ga_cid: '1234567890.1700000000' }),
  }));
  assert.equal(rRl.status, 429);
  assert.equal(rRl.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await rRl.json(), {
    ok: false,
    erro: 'Você acabou de pedir um material. Aguarde um minuto antes de pedir outro.',
  });
  assert.ok(sRl.rl.includes('email:material:leitor@exemplo.com'));
  assert.equal((await sRl.conversions()).length, 0);
  assert.equal(emails(sRl.calls).length, 0);
  assert.equal(ga4(sRl.calls).length, 0);

  // 2) Cota consumida no fluxo público POST /material -> chamada seguinte em POST /conta/material recebe 429 sem chamar Resend.
  const seenKeys = new Set<string>();
  const sShared = setup({
    rlEmail: (key) => {
      if (seenKeys.has(key)) return false;
      seenKeys.add(key);
      return true;
    },
  });
  const pubReq = new Request('https://insights.guifav.dev/material', {
    method: 'POST',
    headers: {
      origin: 'https://guifav.dev',
      'content-type': 'application/x-www-form-urlencoded',
      'cf-connecting-ip': '203.0.113.10',
    },
    body: new URLSearchParams({
      material: 'planilha-custos-ia',
      email: 'Leitor@Exemplo.com',
      'cf-turnstile-response': 'ts-ok',
    }).toString(),
  });
  const rPub = await sShared.run(pubReq);
  assert.equal(rPub.status, 303);
  await sShared.settle();
  assert.equal(emails(sShared.calls).length, 1);

  const rConta = await sShared.run(req('/conta/material', {
    method: 'POST',
    tok,
    body: JSON.stringify({ material: 'mapa-decisao-ia', ga_cid: '1234567890.1700000000' }),
  }));
  assert.equal(rConta.status, 429);
  assert.deepEqual(await rConta.json(), {
    ok: false,
    erro: 'Você acabou de pedir um material. Aguarde um minuto antes de pedir outro.',
  });
  assert.equal(emails(sShared.calls).length, 1, 'POST /conta/material limitado por RL_EMAIL não chama Resend');
  assert.equal((await sShared.conversions()).length, 1, 'não grava segunda conversão material_request');
});

test('POST /conta/material: falha HTTP 500 ou erro de rede no Resend responde 502 e grava 0 conversões material_request', async () => {
  const tok = await token();
  for (const mode of [500, 'throw'] as const) {
    const s = setup({ emailStatus: mode });
    const logs = await capturaErros(async () => {
      const r = await s.run(req('/conta/material', {
        method: 'POST',
        tok,
        body: JSON.stringify({ material: 'planilha-custos-ia', ga_cid: '1234567890.1700000000', ga_sid: '1765000999' }),
      }));
      assert.equal(r.status, 502, String(mode));
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.equal(r.headers.get('access-control-allow-origin'), 'https://guifav.dev');
      assert.deepEqual(await r.json(), {
        ok: false,
        erro: 'Não foi possível enviar o email agora. Tente novamente em instantes.',
      });
      await s.settle();
    });
    assert.equal((await s.conversions()).length, 0, `Resend ${mode} não grava material_request`);
    assert.equal(ga4(s.calls).length, 0, `Resend ${mode} não envia generate_lead`);
    assert.ok(logs.length > 0 && logs.every((l) => !l.includes('leitor@exemplo.com')));
  }
});

test('POST /conta/material: validação (400), falta de configuração (500), CORS, 405, 413, RL_CONTA (429) e auth (401)', async () => {
  const s = setup();
  const tok = await token();

  // OPTIONS preflight.
  for (const path of ['/conta/material', '/conta/materiais'] as const) {
    const pre = await s.run(req(path, { method: 'OPTIONS' }));
    assert.equal(pre.status, 204, path);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://guifav.dev');
    assert.equal((await s.run(req(path, { method: 'OPTIONS', origin: 'https://evil.example' }))).status, 403);
  }

  // Origem inválida -> 403.
  assert.equal((await s.run(req('/conta/material', { method: 'POST', tok, origin: 'https://evil.example', body: '{}' }))).status, 403);
  assert.equal((await s.run(req('/conta/materiais', { method: 'GET', tok, origin: null }))).status, 403);

  // Métodos inválidos -> 405 + Allow.
  const rGetMat = await s.run(req('/conta/material', { method: 'GET', tok }));
  assert.equal(rGetMat.status, 405);
  assert.equal(rGetMat.headers.get('allow'), 'POST, OPTIONS');

  const rPostMats = await s.run(req('/conta/materiais', { method: 'POST', tok, body: '{}' }));
  assert.equal(rPostMats.status, 405);
  assert.equal(rPostMats.headers.get('allow'), 'GET, OPTIONS');

  // 413 acima de CONTA_BODY_MAX.
  const big = JSON.stringify({ material: 'a'.repeat(CONTA_BODY_MAX) });
  assert.equal((await s.run(req('/conta/material', { method: 'POST', tok, body: big }))).status, 413);

  // Auth inválida -> 401.
  for (const bad of [null, 'invalido', await token({ firebase: { tenant: 'outro' } }), await token({ email_verified: false })]) {
    assert.equal((await s.run(req('/conta/material', { method: 'POST', tok: bad, body: JSON.stringify({ material: 'planilha-custos-ia' }) }))).status, 401);
    assert.equal((await s.run(req('/conta/materiais', { method: 'GET', tok: bad }))).status, 401);
  }

  // Validação de JSON / content-type / material desconhecido -> 400.
  assert.equal((await s.run(req('/conta/material', { method: 'POST', tok, contentType: 'text/plain', body: '{}' }))).status, 400);
  assert.equal((await s.run(req('/conta/material', { method: 'POST', tok, body: '{ruim' }))).status, 400);
  assert.equal((await s.run(req('/conta/material', { method: 'POST', tok, body: '[]' }))).status, 400);
  assert.equal((await s.run(req('/conta/material', { method: 'POST', tok, body: JSON.stringify({}) }))).status, 400);
  assert.equal((await s.run(req('/conta/material', { method: 'POST', tok, body: JSON.stringify({ material: '../etc' }) }))).status, 400);
  assert.equal(emails(s.calls).length, 0);

  // RL_CONTA -> 429.
  const lim = setup({ rlConta: false });
  assert.equal((await lim.run(req('/conta/material', { method: 'POST', tok, body: JSON.stringify({ material: 'planilha-custos-ia' }) }))).status, 429);
  assert.equal((await lim.run(req('/conta/materiais', { method: 'GET', tok }))).status, 429);

  // Falta de configuração -> 500.
  for (const cfg of [{ confirmSecret: 'curto' }, { forgetKey: 'curto' }, { resendKey: '' }, { materialFrom: '' }]) {
    const sc = setup(cfg);
    const logs = await capturaErros(async () => {
      const r = await sc.run(req('/conta/material', { method: 'POST', tok, body: JSON.stringify({ material: 'planilha-custos-ia' }) }));
      assert.equal(r.status, 500, JSON.stringify(cfg));
    });
    assert.equal(emails(sc.calls).length, 0);
    assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com')));
  }
});

test('GET /conta/materiais: retorna vazio, agrega MAX(occurred_at) apenas de material_download verified=1 e isola por email', async () => {
  const s = setup();
  const tokA = await token({ email: 'Ana@Exemplo.com' });
  const tokB = await token({ sub: 'UidOutro', email: 'bruno@exemplo.com' });

  // Sem downloads -> objeto vazio.
  const rEmpty = await s.run(req('/conta/materiais', { method: 'GET', tok: tokA }));
  assert.equal(rEmpty.status, 200);
  assert.equal(rEmpty.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await rEmpty.json(), { downloads: {} });

  const ins = s.db.prepare(
    `INSERT INTO conversions (id, email, action, material, interests, occurred_at, verified)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  // Dois downloads comprovados da Ana para a planilha -> deve devolver a data mais recente.
  ins.run('a'.repeat(64), 'ana@exemplo.com', 'material_download', 'planilha-custos-ia', '[]', '2026-11-20T10:00:00.000Z', 1);
  ins.run('b'.repeat(64), 'ana@exemplo.com', 'material_download', 'planilha-custos-ia', '[]', '2026-12-05T15:30:00.000Z', 1);
  // Um download comprovado da Ana para o livro.
  ins.run('c'.repeat(64), 'ana@exemplo.com', 'material_download', 'livro-desbloqueando-a-inteligencia-artificial', '[]', '2026-11-26T09:00:00.000Z', 1);
  // material_request (verified=0) para o mapa -> NÃO deve aparecer.
  ins.run('d'.repeat(64), 'ana@exemplo.com', 'material_request', 'mapa-decisao-ia', '[]', '2026-12-08T10:00:00.000Z', 0);
  // material_download não verificado (verified=0) -> NÃO deve aparecer.
  ins.run('e'.repeat(64), 'ana@exemplo.com', 'material_download', 'mapa-decisao-ia', '[]', '2026-12-09T10:00:00.000Z', 0);
  // newsletter_confirm (material null) -> NÃO deve aparecer.
  ins.run('f'.repeat(64), 'ana@exemplo.com', 'newsletter_confirm', null, '[]', '2026-12-09T11:00:00.000Z', 1);
  // Download de outro email (Bruno) -> isolado.
  ins.run('1'.repeat(64), 'bruno@exemplo.com', 'material_download', 'mapa-decisao-ia', '[]', '2026-12-02T12:00:00.000Z', 1);

  const rA = await s.run(req('/conta/materiais', { method: 'GET', tok: tokA }));
  assert.equal(rA.status, 200);
  assert.deepEqual(await rA.json(), {
    downloads: {
      'planilha-custos-ia': '2026-12-05T15:30:00.000Z',
      'livro-desbloqueando-a-inteligencia-artificial': '2026-11-26T09:00:00.000Z',
    },
  });

  const rB = await s.run(req('/conta/materiais', { method: 'GET', tok: tokB }));
  assert.equal(rB.status, 200);
  assert.deepEqual(await rB.json(), {
    downloads: {
      'mapa-decisao-ia': '2026-12-02T12:00:00.000Z',
    },
  });

  // Falha no D1 -> 500 sem vazar email no log.
  const sErr = setup({ d1Falha: /FROM conversions/ });
  const logs = await capturaErros(async () => {
    const r = await sErr.run(req('/conta/materiais', { method: 'GET', tok: tokA }));
    assert.equal(r.status, 500);
  });
  assert.ok(logs.every((l) => !l.includes('leitor@exemplo.com') && !l.includes('ana@exemplo.com')));
});
