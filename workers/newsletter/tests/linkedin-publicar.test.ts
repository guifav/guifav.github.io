// Testes da publicação direta de certificados no LinkedIn (issue #305, entrega 2):
// GET /linkedin/autorizar e POST /conta/certificados/<codigo>/publicar.
// Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handle, type Env } from '../src/index.ts';
import { FIREBASE_ISSUER, FIREBASE_PROJECT_ID, FIREBASE_TENANT_ID, JWKS_URL, resetJwksCache } from '../src/identidade.ts';
import {
  LINKEDIN_IMAGE_MAX,
  LINKEDIN_REGISTER_UPLOAD_URL,
  LINKEDIN_TEXT_MAX,
  LINKEDIN_TOKEN_URL,
  LINKEDIN_UGC_POSTS_URL,
  LINKEDIN_USERINFO_URL,
} from '../src/linkedin-publicar.ts';
import { d1, capturaErros } from './d1.ts';

const NOW = Date.UTC(2026, 11, 16, 19, 0, 0);
const NOW_SEC = Math.floor(NOW / 1000);
const NOW_ISO = new Date(NOW).toISOString();
const FORGET_KEY = 'chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789';
const CLIENT_ID = 'client_id_linkedin_teste';
const CLIENT_SECRET = 'client_secret_linkedin_ultra_secreto_123';
const AUTH_CODE = 'AQAuthCodeSecretoLinkedin987654321';
const ACCESS_TOKEN = 'AQAccessTokenSecretoLinkedinXYZ123456';
const UPLOAD_URL = 'https://api.linkedin.com/mediaUpload/C5522AQUploadTest/feedshare-uploadedImage/0';
const TOML = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf-8');
const tomlVar = (k: string) => TOML.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, 'm'))![1];
const enc = new TextEncoder();
const b64urlJson = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf-8').toString('base64url');
const VALID_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
const JWK = { kty: pub.kty, n: pub.n, e: pub.e, alg: 'RS256', use: 'sig', kid: 'kid-li' };

async function token(over: Record<string, unknown> = {}): Promise<string> {
  const payload = {
    iss: FIREBASE_ISSUER,
    aud: FIREBASE_PROJECT_ID,
    sub: 'UidLinkedin123',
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

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyText?: string;
  bodyBytes?: Uint8Array;
}

function setup(opts: {
  secrets?: boolean;
  rlConta?: boolean;
  linkedinTimeoutMs?: number;
  handler?: (call: FetchCall, init?: RequestInit) => Promise<Response> | Response;
} = {}) {
  resetJwksCache();
  const base = d1();
  const calls: FetchCall[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === JWKS_URL) {
      return new Response(JSON.stringify({ keys: [JWK] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'max-age=3600' },
      });
    }
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const call: FetchCall = {
      url,
      method: (init?.method ?? 'GET').toUpperCase(),
      headers,
    };
    if (typeof init?.body === 'string') call.bodyText = init.body;
    else if (init?.body instanceof Uint8Array) call.bodyBytes = init.body;
    calls.push(call);

    if (opts.handler) {
      return opts.handler(call, init);
    }
    if (url === LINKEDIN_TOKEN_URL) {
      return new Response(JSON.stringify({ access_token: ACCESS_TOKEN, expires_in: 3600 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === LINKEDIN_USERINFO_URL) {
      return new Response(JSON.stringify({ sub: 'MemberSub42', name: 'Maria Clara' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === LINKEDIN_REGISTER_UPLOAD_URL) {
      return new Response(
        JSON.stringify({
          value: {
            asset: 'urn:li:digitalmediaAsset:C5522AQAsset99',
            uploadMechanism: {
              'com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest': {
                uploadUrl: UPLOAD_URL,
              },
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === UPLOAD_URL) {
      return new Response(null, { status: 201 });
    }
    if (url === LINKEDIN_UGC_POSTS_URL) {
      return new Response(JSON.stringify({ id: 'urn:li:share:777' }), {
        status: 201,
        headers: { 'content-type': 'application/json', 'X-RestLi-Id': 'urn:li:ugcPost:999888' },
      });
    }
    return new Response('inesperado', { status: 500 });
  };

  const env: Env = {
    RESEND_API_KEY: 're_teste',
    TURNSTILE_SECRET: 'ts_teste',
    CONFIRM_SECRET: FORGET_KEY,
    FORGET_HMAC_KEY: FORGET_KEY,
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
    ...(opts.secrets === false ? {} : { LINKEDIN_CLIENT_ID: CLIENT_ID, LINKEDIN_CLIENT_SECRET: CLIENT_SECRET }),
  };

  base.raw
    .prepare('INSERT INTO certificado (codigo, curso, email, nome, concluido_em, emitido_em, publico) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('CertPublico12345678901', 'sutskever-30', 'aluna@exemplo.com', 'Maria Clara', NOW_ISO, NOW_ISO, 1);

  const run = (req: Request) =>
    handle(req, env, {
      fetch: fetchFn as typeof fetch,
      now: () => NOW,
      waitUntil: () => {},
      linkedinTimeoutMs: opts.linkedinTimeoutMs,
    });
  return { run, db: base.raw, calls };
}

function publishReq(codigo: string, tok: string, fields: { code?: string; texto?: string; imagem?: Uint8Array; filename?: string } = {}) {
  const fd = new FormData();
  if (fields.code !== undefined) fd.set('code', fields.code);
  if (fields.texto !== undefined) fd.set('texto', fields.texto);
  if (fields.imagem !== undefined) {
    fd.set('imagem', new Blob([fields.imagem], { type: 'image/png' }), fields.filename ?? 'certificado.png');
  }
  return new Request(`https://insights.guifav.dev/conta/certificados/${codigo}/publicar`, {
    method: 'POST',
    headers: {
      origin: 'https://guifav.dev',
      authorization: `Bearer ${tok}`,
    },
    body: fd,
  });
}

test('GET /linkedin/autorizar: valida state, segredos, método e monta redirecionamento com escopos exatos', async () => {
  const s = setup();
  const res = await s.run(new Request('https://insights.guifav.dev/linkedin/autorizar?state=StateAleatorioSeguro_123456'));
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  const loc = new URL(res.headers.get('location')!);
  assert.equal(loc.origin + loc.pathname, 'https://www.linkedin.com/oauth/v2/authorization');
  assert.equal(loc.searchParams.get('response_type'), 'code');
  assert.equal(loc.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(loc.searchParams.get('redirect_uri'), 'https://guifav.dev/conta/linkedin/');
  assert.equal(loc.searchParams.get('state'), 'StateAleatorioSeguro_123456');
  assert.equal(loc.searchParams.get('scope'), 'openid profile w_member_social');

  assert.equal((await s.run(new Request('https://insights.guifav.dev/linkedin/autorizar'))).status, 400);
  assert.equal((await s.run(new Request('https://insights.guifav.dev/linkedin/autorizar?state=curto'))).status, 400);
  assert.equal((await s.run(new Request('https://insights.guifav.dev/linkedin/autorizar?state=StateAleatorioSeguro_123456', { method: 'POST' }))).status, 405);

  const semSegredo = setup({ secrets: false });
  assert.equal((await semSegredo.run(new Request('https://insights.guifav.dev/linkedin/autorizar?state=StateAleatorioSeguro_123456'))).status, 503);
});

test('Fluxo feliz de publicação no LinkedIn: 5 passos, headers, urn:li:person:<sub> e retorno 201 com post_id', async () => {
  const s = setup();
  const tok = await token();
  const texto = 'Concluí o curso Sutskever 30 em https://guifav.dev/certificados/CertPublico12345678901';
  const res = await s.run(publishReq('CertPublico12345678901', tok, {
    code: AUTH_CODE,
    texto,
    imagem: VALID_PNG,
  }));

  assert.equal(res.status, 201);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { ok: true, post_id: 'urn:li:ugcPost:999888' });

  assert.equal(s.calls.length, 5);
  assert.equal(s.calls[0].url, LINKEDIN_TOKEN_URL);
  const tokenParams = new URLSearchParams(s.calls[0].bodyText);
  assert.equal(tokenParams.get('grant_type'), 'authorization_code');
  assert.equal(tokenParams.get('code'), AUTH_CODE);
  assert.equal(tokenParams.get('client_id'), CLIENT_ID);
  assert.equal(tokenParams.get('client_secret'), CLIENT_SECRET);
  assert.equal(tokenParams.get('redirect_uri'), 'https://guifav.dev/conta/linkedin/');

  assert.equal(s.calls[1].url, LINKEDIN_USERINFO_URL);
  assert.equal(s.calls[1].headers.authorization, `Bearer ${ACCESS_TOKEN}`);

  assert.equal(s.calls[2].url, LINKEDIN_REGISTER_UPLOAD_URL);
  assert.equal(s.calls[2].headers['x-restli-protocol-version'], '2.0.0');
  const regBody = JSON.parse(s.calls[2].bodyText!);
  assert.equal(regBody.registerUploadRequest.owner, 'urn:li:person:MemberSub42');
  assert.deepEqual(regBody.registerUploadRequest.recipes, ['urn:li:digitalmediaRecipe:feedshare-image']);

  assert.equal(s.calls[3].url, UPLOAD_URL);
  assert.equal(s.calls[3].method, 'PUT');
  assert.equal(s.calls[3].headers['content-type'], 'image/png');
  assert.deepEqual(s.calls[3].bodyBytes, VALID_PNG);

  assert.equal(s.calls[4].url, LINKEDIN_UGC_POSTS_URL);
  assert.equal(s.calls[4].headers['x-restli-protocol-version'], '2.0.0');
  const postBody = JSON.parse(s.calls[4].bodyText!);
  assert.equal(postBody.author, 'urn:li:person:MemberSub42');
  assert.equal(postBody.specificContent['com.linkedin.ugc.ShareContent'].shareCommentary.text, texto);
  assert.equal(postBody.specificContent['com.linkedin.ugc.ShareContent'].shareMediaCategory, 'IMAGE');
  assert.equal(postBody.specificContent['com.linkedin.ugc.ShareContent'].media[0].media, 'urn:li:digitalmediaAsset:C5522AQAsset99');
  assert.equal(postBody.visibility['com.linkedin.ugc.MemberNetworkVisibility'], 'PUBLIC');
});

test('Obrigatório #5 (publicar): quem não é dono recebe 404 sem chamar o LinkedIn; despublicado recebe 409; sem segredos recebe 503', async () => {
  const s = setup();
  const tokOutro = await token({ email: 'outro@exemplo.com', sub: 'UidOutro' });
  const rOutro = await s.run(publishReq('CertPublico12345678901', tokOutro, {
    code: AUTH_CODE,
    texto: 'Post',
    imagem: VALID_PNG,
  }));
  assert.equal(rOutro.status, 404);
  assert.equal(s.calls.length, 0);

  s.db.prepare('UPDATE certificado SET publico = 0 WHERE codigo = ?').run('CertPublico12345678901');
  const tokDono = await token();
  const rDespub = await s.run(publishReq('CertPublico12345678901', tokDono, {
    code: AUTH_CODE,
    texto: 'Post',
    imagem: VALID_PNG,
  }));
  assert.equal(rDespub.status, 409);
  assert.equal(s.calls.length, 0);

  const semSegredo = setup({ secrets: false });
  const r503 = await semSegredo.run(publishReq('CertPublico12345678901', tokDono, {
    code: AUTH_CODE,
    texto: 'Post',
    imagem: VALID_PNG,
  }));
  assert.equal(r503.status, 503);
  assert.equal((await r503.json()).fallback, true);
});

test('Obrigatório #8: recusa arquivo não-PNG (400), PNG > 2 MB (413) e texto vazio ou > 3000 chars (400)', async () => {
  const s = setup();
  const tok = await token();

  const naoPng = await s.run(publishReq('CertPublico12345678901', tok, {
    code: AUTH_CODE,
    texto: 'Texto ok',
    imagem: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
  }));
  assert.equal(naoPng.status, 400);
  assert.equal(s.calls.length, 0);

  const grande = new Uint8Array(LINKEDIN_IMAGE_MAX + 1);
  grande.set(VALID_PNG, 0);
  const r413 = await s.run(publishReq('CertPublico12345678901', tok, {
    code: AUTH_CODE,
    texto: 'Texto ok',
    imagem: grande,
  }));
  assert.equal(r413.status, 413);
  assert.equal(s.calls.length, 0);

  const textoLongo = await s.run(publishReq('CertPublico12345678901', tok, {
    code: AUTH_CODE,
    texto: 'x'.repeat(LINKEDIN_TEXT_MAX + 1),
    imagem: VALID_PNG,
  }));
  assert.equal(textoLongo.status, 400);

  const textoVazio = await s.run(publishReq('CertPublico12345678901', tok, {
    code: AUTH_CODE,
    texto: '   ',
    imagem: VALID_PNG,
  }));
  assert.equal(textoVazio.status, 400);
  assert.equal(s.calls.length, 0);
});

test('Obrigatório #7: falha em cada passo da API do LinkedIn leva ao fallback sem vazar token, code, secret nem email nos logs', async () => {
  const tok = await token();
  const etapas = [
    { nome: 'token', target: LINKEDIN_TOKEN_URL, etapaResp: 'token' },
    { nome: 'userinfo', target: LINKEDIN_USERINFO_URL, etapaResp: 'userinfo' },
    { nome: 'register_upload', target: LINKEDIN_REGISTER_UPLOAD_URL, etapaResp: 'register_upload' },
    { nome: 'upload', target: UPLOAD_URL, etapaResp: 'upload' },
    { nome: 'post', target: LINKEDIN_UGC_POSTS_URL, etapaResp: 'post' },
  ] as const;

  for (const falha of etapas) {
    for (const modo of ['http', 'recusa', 'throw'] as const) {
      const s = setup({
        handler: async (call) => {
          if (call.url === falha.target) {
            if (modo === 'throw') {
              const segredosMsg = falha.nome === 'token'
                ? `${CLIENT_SECRET} e ${AUTH_CODE}`
                : `${ACCESS_TOKEN} e ${CLIENT_SECRET} e ${AUTH_CODE}`;
              throw new Error(`falha com ${segredosMsg} para aluna@exemplo.com`);
            }
            return new Response(JSON.stringify({ error: ACCESS_TOKEN }), { status: modo === 'recusa' ? 422 : 500 });
          }
          if (call.url === LINKEDIN_TOKEN_URL) return new Response(JSON.stringify({ access_token: ACCESS_TOKEN }), { status: 200 });
          if (call.url === LINKEDIN_USERINFO_URL) return new Response(JSON.stringify({ sub: 'MemberSub42' }), { status: 200 });
          if (call.url === LINKEDIN_REGISTER_UPLOAD_URL) {
            return new Response(JSON.stringify({
              value: {
                asset: 'urn:li:digitalmediaAsset:C5522AQAsset99',
                uploadMechanism: { 'com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest': { uploadUrl: UPLOAD_URL } },
              },
            }), { status: 200 });
          }
          if (call.url === UPLOAD_URL) return new Response(null, { status: 201 });
          return new Response(null, { status: 201 });
        },
      });

      let res!: Response;
      const logs = await capturaErros(async () => {
        res = await s.run(publishReq('CertPublico12345678901', tok, {
          code: AUTH_CODE,
          texto: 'Meu certificado',
          imagem: VALID_PNG,
        }));
      });

      assert.equal(res.status, 502, `${falha.nome}:${modo}`);
      const body = await res.json();
      assert.equal(body.fallback, true);
      assert.equal(body.etapa, falha.etapaResp);
      // Só a etapa final pode ter publicado, e uma recusa 4xx dela não publicou: nos outros casos, repetir é seguro.
      assert.equal(body.possivelmente_publicado, falha.nome === 'post' && modo !== 'recusa' ? true : undefined, `${falha.nome}:${modo}`);
      const joined = logs.join('\n');
      assert.ok(logs.length >= 1, `${falha.nome}:${modo} deve logar erro sanitizado`);
      assert.ok(!joined.includes(ACCESS_TOKEN), 'access_token vazou no log');
      assert.ok(!joined.includes(CLIENT_SECRET), 'client_secret vazou no log');
      assert.ok(!joined.includes(AUTH_CODE), 'code vazou no log');
      assert.ok(!joined.toLowerCase().includes('aluna@exemplo.com'), 'email vazou no log');
    }
  }

  // Timeout no passo ugcPosts responde 504 com possivelmente_publicado: true.
  const sTimeout = setup({
    linkedinTimeoutMs: 25,
    handler: async (call, init) => {
      if (call.url === LINKEDIN_UGC_POSTS_URL) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (call.url === LINKEDIN_TOKEN_URL) return new Response(JSON.stringify({ access_token: ACCESS_TOKEN }), { status: 200 });
      if (call.url === LINKEDIN_USERINFO_URL) return new Response(JSON.stringify({ sub: 'MemberSub42' }), { status: 200 });
      if (call.url === LINKEDIN_REGISTER_UPLOAD_URL) {
        return new Response(JSON.stringify({
          value: {
            asset: 'urn:li:digitalmediaAsset:C5522AQAsset99',
            uploadMechanism: { 'com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest': { uploadUrl: UPLOAD_URL } },
          },
        }), { status: 200 });
      }
      if (call.url === UPLOAD_URL) return new Response(null, { status: 201 });
      return new Response(null, { status: 201 });
    },
  });

  const resTimeout = await sTimeout.run(publishReq('CertPublico12345678901', tok, {
    code: AUTH_CODE,
    texto: 'Meu certificado',
    imagem: VALID_PNG,
  }));
  assert.equal(resTimeout.status, 504);
  const bodyTimeout = await resTimeout.json();
  assert.equal(bodyTimeout.possivelmente_publicado, true);
  assert.equal(bodyTimeout.fallback, true);
});
