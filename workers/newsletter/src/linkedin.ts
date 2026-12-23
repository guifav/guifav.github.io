// Login com LinkedIn via OIDC manual (issue #304, PR 1A):
//   GET  /linkedin/autorizar?finalidade=entrar&state=<s>  redireciona (302) para o LinkedIn com os escopos OIDC
//   POST /linkedin/entrar                                 troca o code pelo id_token e exige email verificado
//
// O access_token do LinkedIn é descartado na troca. Nenhum code, token, segredo ou email vai para o log: apenas o
// status HTTP e o código curto do erro. A chamada sem `finalidade` fica reservada para a publicação da #305.
import { normalizeEmail } from './email.ts';
import { readBoundedBytes } from './resend-webhook.ts';

export const LINKEDIN_AUTH_URL = 'https://www.linkedin.com/oauth/v2/authorization';
export const LINKEDIN_TOKEN_URL = 'https://www.linkedin.com/oauth/v2/accessToken';
export const LINKEDIN_SCOPE = 'openid profile email';
export const LINKEDIN_PUBLISH_SCOPE = 'openid profile w_member_social';
export const LINKEDIN_STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;
export const LINKEDIN_BODY_MAX = 4096;
export const LINKEDIN_CODE_MAX = 2048;
export const LINKEDIN_TIMEOUT_MS = 10_000;

const CTRL_RE = /[\u0000-\u001F\u007F]/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

export interface LinkedinEnv {
  SITE_ORIGIN: string;
  RL_CONTA: { limit(o: { key: string }): Promise<{ success: boolean }> };
  LINKEDIN_CLIENT_ID?: string;
  LINKEDIN_CLIENT_SECRET?: string;
}

export interface LinkedinDeps {
  fetch: typeof fetch;
  linkedinTimeoutMs?: number;
}

function redirectUri(env: LinkedinEnv): string {
  return `${env.SITE_ORIGIN.replace(/\/$/, '')}/conta/linkedin/`;
}

function credentials(env: LinkedinEnv): { clientId: string; clientSecret: string } | null {
  const clientId = typeof env.LINKEDIN_CLIENT_ID === 'string' ? env.LINKEDIN_CLIENT_ID.trim() : '';
  const clientSecret = typeof env.LINKEDIN_CLIENT_SECRET === 'string' ? env.LINKEDIN_CLIENT_SECRET.trim() : '';
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    'access-control-allow-origin': origin,
    vary: 'Origin',
  };
}

function preflightHeaders(origin: string): Record<string, string> {
  return {
    ...corsHeaders(origin),
    'access-control-allow-methods': 'POST',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '600',
    'cache-control': 'no-store',
  };
}

const plain = (status: number, body: string, extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra } });

const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const part = parts[1];
  if (!part || part.length % 4 === 1 || !B64URL_RE.test(part)) return null;
  const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64.length % 4 === 0 ? b64 : b64 + '='.repeat(4 - (b64.length % 4));
  try {
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function handleLinkedinAutorizar(req: Request, env: LinkedinEnv): Promise<Response> {
  if (req.method !== 'GET') {
    return plain(405, 'método não permitido', { allow: 'GET' });
  }
  const ip = req.headers.get('cf-connecting-ip') ?? 'desconhecido';
  if (!(await env.RL_CONTA.limit({ key: ip })).success) {
    return plain(429, 'muitas requisições');
  }
  const creds = credentials(env);
  if (!creds) {
    return plain(503, 'login com LinkedIn indisponível');
  }
  const url = new URL(req.url);
  // Chamada sem `finalidade` fica reservada para a publicação de certificados (#305).
  const finalidade = url.searchParams.get('finalidade');
  const state = url.searchParams.get('state') ?? '';
  if ((finalidade !== 'entrar' && finalidade !== null) || !LINKEDIN_STATE_RE.test(state)) {
    return plain(400, 'parâmetros inválidos');
  }

  const dest = new URL(LINKEDIN_AUTH_URL);
  dest.searchParams.set('response_type', 'code');
  dest.searchParams.set('client_id', creds.clientId);
  dest.searchParams.set('redirect_uri', redirectUri(env));
  dest.searchParams.set('state', state);
  dest.searchParams.set('scope', finalidade === 'entrar' ? LINKEDIN_SCOPE : LINKEDIN_PUBLISH_SCOPE);

  return new Response(null, {
    status: 302,
    headers: {
      location: dest.toString(),
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  });
}

export async function handleLinkedinEntrar(req: Request, env: LinkedinEnv, deps: LinkedinDeps): Promise<Response> {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    if (origin !== env.SITE_ORIGIN) return plain(403, 'origem não permitida');
    return new Response(null, { status: 204, headers: preflightHeaders(env.SITE_ORIGIN) });
  }
  if (req.method !== 'POST') {
    return plain(405, 'método não permitido', { allow: 'POST, OPTIONS' });
  }
  if (origin !== env.SITE_ORIGIN) {
    return plain(403, 'origem não permitida');
  }

  const cors = corsHeaders(env.SITE_ORIGIN);
  const ip = req.headers.get('cf-connecting-ip') ?? 'desconhecido';
  if (!(await env.RL_CONTA.limit({ key: ip })).success) {
    return json(429, { ok: false, codigo: 'limite' }, cors);
  }
  const creds = credentials(env);
  if (!creds) {
    return json(503, { ok: false, codigo: 'indisponivel' }, cors);
  }

  const rawBody = await readBoundedBytes(req, LINKEDIN_BODY_MAX);
  if (rawBody === null) {
    return json(413, { ok: false, codigo: 'corpo_grande' }, cors);
  }

  let code = '';
  try {
    const bodyText = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
    const parsed: unknown = JSON.parse(bodyText);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return json(400, { ok: false, codigo: 'code_invalido' }, cors);
    }
    const rawCode = (parsed as { code?: unknown }).code;
    if (typeof rawCode !== 'string' || rawCode.length > LINKEDIN_CODE_MAX || CTRL_RE.test(rawCode)) {
      return json(400, { ok: false, codigo: 'code_invalido' }, cors);
    }
    code = rawCode.trim();
    if (!code) {
      return json(400, { ok: false, codigo: 'code_invalido' }, cors);
    }
  } catch {
    return json(400, { ok: false, codigo: 'code_invalido' }, cors);
  }

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(env),
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
  });

  const controller = new AbortController();
  const timeoutMs = deps.linkedinTimeoutMs ?? LINKEDIN_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('linkedin_timeout'));
    }, timeoutMs);
  });

  let tokenRes: Response;
  let data: unknown;
  try {
    tokenRes = await Promise.race([
      deps.fetch(LINKEDIN_TOKEN_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);
    if (!tokenRes.ok) {
      console.error(`linkedin entrar falhou: status=${tokenRes.status} codigo=linkedin`);
      return json(502, { ok: false, codigo: 'linkedin' }, cors);
    }
    data = await Promise.race([tokenRes.json(), timeoutPromise]);
  } catch {
    console.error('linkedin entrar falhou: status=0 codigo=linkedin');
    return json(502, { ok: false, codigo: 'linkedin' }, cors);
  } finally {
    clearTimeout(timer);
  }

  let idToken = '';
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    console.error(`linkedin entrar falhou: status=${tokenRes.status} codigo=linkedin`);
    return json(502, { ok: false, codigo: 'linkedin' }, cors);
  }
  const rawIdToken = (data as { id_token?: unknown }).id_token;
  if (typeof rawIdToken !== 'string' || !rawIdToken) {
    console.error(`linkedin entrar falhou: status=${tokenRes.status} codigo=linkedin`);
    return json(502, { ok: false, codigo: 'linkedin' }, cors);
  }
  idToken = rawIdToken;

  const payload = decodeJwtPayload(idToken);
  if (!payload || payload.aud !== creds.clientId) {
    console.error(`linkedin entrar falhou: status=${tokenRes.status} codigo=linkedin`);
    return json(502, { ok: false, codigo: 'linkedin' }, cors);
  }

  const verifiedOk = payload.email_verified === true || payload.email_verified === 'true';
  const email = typeof payload.email === 'string' ? normalizeEmail(payload.email) : null;
  if (!verifiedOk || !email) {
    console.error('linkedin entrar recusado: status=422 codigo=email_nao_verificado');
    return json(422, { ok: false, codigo: 'email_nao_verificado' }, cors);
  }

  return json(200, { ok: true, id_token: idToken }, cors);
}
