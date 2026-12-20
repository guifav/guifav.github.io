// Publicação do certificado diretamente no LinkedIn (issue #305, entrega 2):
//   POST /conta/certificados/<codigo>/publicar recebe { code, texto, imagem PNG } em multipart/form-data, troca o code,
//                                              lê sub em /v2/userinfo, sobe a imagem e publica o ugcPost
// (O GET /linkedin/autorizar vive em ./linkedin.ts e atende #304 e #305.)
//
// Segurança:
// - O token do LinkedIn nunca é gravado em banco, retornado ao navegador nem escrito em log.
// - A permissão é solicitada exclusivamente no clique de publicação (redirect_uri fixa: SITE_ORIGIN/conta/linkedin/).
// - A rota POST tem limite próprio de corpo (LINKEDIN_PUBLISH_BODY_MAX) e confere posse do certificado e assinatura PNG.
import { CERT_CODIGO_RE, type CertificadoEnv } from './certificados.ts';
import type { IdentidadeDeps } from './identidade.ts';
import { readBoundedBytes } from './resend-webhook.ts';

export const LINKEDIN_IMAGE_MAX = 2 * 1024 * 1024;
export const LINKEDIN_PUBLISH_BODY_MAX = LINKEDIN_IMAGE_MAX + 64 * 1024;
export const LINKEDIN_TEXT_MAX = 3000;
export const LINKEDIN_TIMEOUT_MS = 15_000;
export const LINKEDIN_SCOPE = 'openid profile w_member_social';
export const LINKEDIN_AUTH_URL = 'https://www.linkedin.com/oauth/v2/authorization';
export const LINKEDIN_TOKEN_URL = 'https://www.linkedin.com/oauth/v2/accessToken';
export const LINKEDIN_USERINFO_URL = 'https://api.linkedin.com/v2/userinfo';
export const LINKEDIN_REGISTER_UPLOAD_URL = 'https://api.linkedin.com/v2/assets?action=registerUpload';
export const LINKEDIN_UGC_POSTS_URL = 'https://api.linkedin.com/v2/ugcPosts';

const LINKEDIN_SUB_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const CTRL_RE = /[\u0000-\u001F\u007F-\u009F]/;
const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface LinkedinEnv extends CertificadoEnv {
  RL_CONTA: { limit(o: { key: string }): Promise<{ success: boolean }> };
}

export interface LinkedinDeps extends Pick<IdentidadeDeps, 'fetch' | 'now'> {
  linkedinTimeoutMs?: number;
}

function json(status: number, data: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

function linkedinRedirectUri(siteOrigin: string): string {
  return `${siteOrigin.replace(/\/+$/, '')}/conta/linkedin/`;
}

function sanitizarLog(e: unknown, segredos: Array<string | undefined>): string {
  let raw = String((e as Error)?.message ?? e);
  for (const s of segredos) {
    if (s && s.length >= 4) {
      raw = raw.split(s).join('<segredo>');
    }
  }
  return raw.replace(/[^\s@]+@[^\s@]+/g, '<email>').slice(0, 200);
}

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_SIG.byteLength) return false;
  for (let i = 0; i < PNG_SIG.byteLength; i += 1) {
    if (bytes[i] !== PNG_SIG[i]) return false;
  }
  return true;
}

function isAllowedUploadUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'linkedin.com' || host.endsWith('.linkedin.com');
  } catch {
    return false;
  }
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutErr = new Error(`tempo esgotado (${timeoutMs} ms)`);
  timeoutErr.name = 'TimeoutError';
  try {
    const reqPromise = fetchFn(url, { ...init, signal: ac.signal });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ac.abort();
        reject(timeoutErr);
      }, timeoutMs);
    });
    return await Promise.race([reqPromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

/** Falha depois que o post foi enviado: o LinkedIn pode ter publicado, e repetir às cegas duplicaria. */
function postIncerto(status: 502 | 504, etapa: string, h: Record<string, string>): Response {
  return json(status, {
    ok: false,
    etapa,
    possivelmente_publicado: true,
    erro: 'O LinkedIn não confirmou a publicação. O post pode ter sido publicado: confira seu perfil antes de publicar novamente.',
    fallback: true,
  }, h);
}

export async function handlePostPublicarLinkedin(
  req: Request,
  codigo: string,
  email: string,
  env: LinkedinEnv,
  deps: LinkedinDeps,
  h: Record<string, string>,
): Promise<Response> {
  if (!env.LINKEDIN_CLIENT_ID || !env.LINKEDIN_CLIENT_SECRET) {
    return json(
      503,
      { ok: false, erro: 'Publicação direta no LinkedIn indisponível no momento.', fallback: true },
      h,
    );
  }

  if (!CERT_CODIGO_RE.test(codigo)) {
    return json(404, { ok: false, erro: 'Certificado não encontrado.' }, h);
  }

  let certRow: { codigo: string; curso: string; publico: number } | null = null;
  try {
    certRow = await env.DB
      .prepare('SELECT codigo, curso, publico FROM certificado WHERE codigo = ? AND email = ?')
      .bind(codigo, email)
      .first<{ codigo: string; curso: string; publico: number }>();
  } catch (e) {
    console.error(`conta/certificados/publicar consulta D1 falhou: ${sanitizarLog(e, [email])}`);
    return json(500, { ok: false, erro: 'Falha ao verificar o certificado.' }, h);
  }

  if (!certRow) {
    return json(404, { ok: false, erro: 'Certificado não encontrado.' }, h);
  }
  if (certRow.publico !== 1) {
    return json(409, { ok: false, erro: 'O certificado precisa estar público para publicar no LinkedIn.' }, h);
  }

  const contentType = req.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    return json(400, { ok: false, erro: 'Envie o pedido em multipart/form-data.' }, h);
  }

  const rawBody = await readBoundedBytes(req, LINKEDIN_PUBLISH_BODY_MAX);
  if (rawBody === null) {
    return json(413, { ok: false, erro: 'Pedido grande demais. A imagem PNG pode ter no máximo 2 MB.' }, h);
  }

  let form: FormData;
  try {
    form = await new Request(req.url, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: rawBody,
    }).formData();
  } catch {
    return json(400, { ok: false, erro: 'Formulário multipart inválido.' }, h);
  }

  const rawCode = form.get('code');
  if (typeof rawCode !== 'string' || rawCode.length === 0 || rawCode.length > 2048 || CTRL_RE.test(rawCode)) {
    return json(400, { ok: false, erro: 'Código de autorização do LinkedIn inválido.' }, h);
  }
  const code = rawCode;

  const rawTexto = form.get('texto');
  if (typeof rawTexto !== 'string') {
    return json(400, { ok: false, erro: 'Informe o texto do post.' }, h);
  }
  const texto = rawTexto.trim();
  if (texto.length === 0 || texto.length > LINKEDIN_TEXT_MAX) {
    return json(400, { ok: false, erro: `O texto do post deve ter entre 1 e ${LINKEDIN_TEXT_MAX} caracteres.` }, h);
  }

  const rawImagem = form.get('imagem');
  if (!(rawImagem instanceof Blob) || rawImagem.size === 0) {
    return json(400, { ok: false, erro: 'Envie a imagem PNG do certificado.' }, h);
  }
  if (rawImagem.size > LINKEDIN_IMAGE_MAX) {
    return json(413, { ok: false, erro: 'A imagem do certificado não pode passar de 2 MB.' }, h);
  }

  const imgBytes = new Uint8Array(await rawImagem.arrayBuffer());
  if (imgBytes.byteLength === 0 || imgBytes.byteLength > LINKEDIN_IMAGE_MAX || !hasPngSignature(imgBytes)) {
    return json(400, { ok: false, erro: 'O arquivo enviado não é uma imagem PNG válida.' }, h);
  }

  const timeoutMs = deps.linkedinTimeoutMs ?? LINKEDIN_TIMEOUT_MS;
  const redirectUri = linkedinRedirectUri(env.SITE_ORIGIN);
  let accessToken: string | undefined;
  const secretsToScrub = () => [env.LINKEDIN_CLIENT_SECRET, code, accessToken, email];

  // Passo 1: trocar o code pelo token de acesso (descartado em memória ao fim da requisição).
  try {
    const tokenRes = await fetchWithTimeout(
      deps.fetch,
      LINKEDIN_TOKEN_URL,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: env.LINKEDIN_CLIENT_ID,
          client_secret: env.LINKEDIN_CLIENT_SECRET,
          redirect_uri: redirectUri,
        }).toString(),
      },
      timeoutMs,
    );
    if (!tokenRes.ok) {
      await tokenRes.body?.cancel().catch(() => {});
      console.error(`conta/certificados/publicar token falhou: HTTP ${tokenRes.status}`);
      return json(502, {
        ok: false,
        etapa: 'token',
        erro: 'Não foi possível concluir a autorização com o LinkedIn.',
        fallback: true,
      }, h);
    }
    const tokenJson = (await tokenRes.json()) as { access_token?: unknown };
    if (typeof tokenJson?.access_token !== 'string' || !tokenJson.access_token) {
      console.error('conta/certificados/publicar token ausente na resposta');
      return json(502, {
        ok: false,
        etapa: 'token',
        erro: 'Resposta inválida ao autorizar com o LinkedIn.',
        fallback: true,
      }, h);
    }
    accessToken = tokenJson.access_token;
  } catch (e) {
    console.error(`conta/certificados/publicar token erro: ${sanitizarLog(e, secretsToScrub())}`);
    return json(502, {
      ok: false,
      etapa: 'token',
      erro: 'Falha de comunicação ao autorizar com o LinkedIn.',
      fallback: true,
    }, h);
  }

  // Passo 2: obter o identificador sub em /v2/userinfo para montar urn:li:person:<sub>.
  let author: string;
  try {
    const userRes = await fetchWithTimeout(
      deps.fetch,
      LINKEDIN_USERINFO_URL,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}` },
      },
      timeoutMs,
    );
    if (!userRes.ok) {
      await userRes.body?.cancel().catch(() => {});
      console.error(`conta/certificados/publicar userinfo falhou: HTTP ${userRes.status}`);
      return json(502, {
        ok: false,
        etapa: 'userinfo',
        erro: 'Não foi possível identificar sua conta no LinkedIn.',
        fallback: true,
      }, h);
    }
    const userJson = (await userRes.json()) as { sub?: unknown };
    if (typeof userJson?.sub !== 'string' || !LINKEDIN_SUB_RE.test(userJson.sub)) {
      console.error('conta/certificados/publicar sub inválido em userinfo');
      return json(502, {
        ok: false,
        etapa: 'userinfo',
        erro: 'Identificador do LinkedIn ausente ou inválido.',
        fallback: true,
      }, h);
    }
    author = `urn:li:person:${userJson.sub}`;
  } catch (e) {
    console.error(`conta/certificados/publicar userinfo erro: ${sanitizarLog(e, secretsToScrub())}`);
    return json(502, {
      ok: false,
      etapa: 'userinfo',
      erro: 'Falha de comunicação ao identificar sua conta no LinkedIn.',
      fallback: true,
    }, h);
  }

  // Passo 3: registrar o upload da imagem no LinkedIn.
  let asset: string;
  let uploadUrl: string;
  try {
    const regRes = await fetchWithTimeout(
      deps.fetch,
      LINKEDIN_REGISTER_UPLOAD_URL,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          'x-restli-protocol-version': '2.0.0',
        },
        body: JSON.stringify({
          registerUploadRequest: {
            recipes: ['urn:li:digitalmediaRecipe:feedshare-image'],
            owner: author,
            serviceRelationships: [
              {
                relationshipType: 'OWNER',
                identifier: 'urn:li:userGeneratedContent',
              },
            ],
          },
        }),
      },
      timeoutMs,
    );
    if (!regRes.ok) {
      await regRes.body?.cancel().catch(() => {});
      console.error(`conta/certificados/publicar registerUpload falhou: HTTP ${regRes.status}`);
      return json(502, {
        ok: false,
        etapa: 'register_upload',
        erro: 'Não foi possível iniciar o envio da imagem para o LinkedIn.',
        fallback: true,
      }, h);
    }
    const regJson = (await regRes.json()) as {
      value?: {
        asset?: unknown;
        uploadMechanism?: {
          'com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest'?: {
            uploadUrl?: unknown;
          };
        };
      };
    };
    const gotAsset = regJson?.value?.asset;
    const gotUploadUrl =
      regJson?.value?.uploadMechanism?.['com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest']?.uploadUrl;
    if (
      typeof gotAsset !== 'string'
      || !gotAsset.startsWith('urn:li:')
      || typeof gotUploadUrl !== 'string'
      || !isAllowedUploadUrl(gotUploadUrl)
    ) {
      console.error('conta/certificados/publicar resposta de registerUpload inválida');
      return json(502, {
        ok: false,
        etapa: 'register_upload',
        erro: 'Resposta inválida ao registrar o envio da imagem no LinkedIn.',
        fallback: true,
      }, h);
    }
    asset = gotAsset;
    uploadUrl = gotUploadUrl;
  } catch (e) {
    console.error(`conta/certificados/publicar registerUpload erro: ${sanitizarLog(e, secretsToScrub())}`);
    return json(502, {
      ok: false,
      etapa: 'register_upload',
      erro: 'Falha de comunicação ao registrar a imagem no LinkedIn.',
      fallback: true,
    }, h);
  }

  // Passo 4: enviar os bytes do PNG para uploadUrl.
  try {
    const upRes = await fetchWithTimeout(
      deps.fetch,
      uploadUrl,
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'image/png',
        },
        body: imgBytes,
      },
      timeoutMs,
    );
    if (!upRes.ok) {
      await upRes.body?.cancel().catch(() => {});
      console.error(`conta/certificados/publicar upload falhou: HTTP ${upRes.status}`);
      return json(502, {
        ok: false,
        etapa: 'upload',
        erro: 'Não foi possível enviar a imagem do certificado para o LinkedIn.',
        fallback: true,
      }, h);
    }
    await upRes.body?.cancel().catch(() => {});
  } catch (e) {
    console.error(`conta/certificados/publicar upload erro: ${sanitizarLog(e, secretsToScrub())}`);
    return json(502, {
      ok: false,
      etapa: 'upload',
      erro: 'Falha de comunicação ao enviar a imagem para o LinkedIn.',
      fallback: true,
    }, h);
  }

  // Passo 5: publicar o post em /v2/ugcPosts.
  try {
    const postRes = await fetchWithTimeout(
      deps.fetch,
      LINKEDIN_UGC_POSTS_URL,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          'x-restli-protocol-version': '2.0.0',
        },
        body: JSON.stringify({
          author,
          lifecycleState: 'PUBLISHED',
          specificContent: {
            'com.linkedin.ugc.ShareContent': {
              shareCommentary: { text: texto },
              shareMediaCategory: 'IMAGE',
              media: [
                {
                  status: 'READY',
                  media: asset,
                },
              ],
            },
          },
          visibility: {
            'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC',
          },
        }),
      },
      timeoutMs,
    );
    if (!postRes.ok) {
      await postRes.body?.cancel().catch(() => {});
      console.error(`conta/certificados/publicar ugcPosts falhou: HTTP ${postRes.status}`);
      if (postRes.status >= 500) return postIncerto(502, 'post', h);
      return json(502, {
        ok: false,
        etapa: 'post',
        erro: 'Não foi possível publicar o certificado no LinkedIn.',
        fallback: true,
      }, h);
    }
    let postId = postRes.headers.get('X-RestLi-Id') ?? '';
    if (!postId) {
      try {
        const postJson = (await postRes.json()) as { id?: unknown };
        if (typeof postJson?.id === 'string') postId = postJson.id;
      } catch {
        // Ignora corpo vazio/não JSON se X-RestLi-Id também veio vazio.
      }
    } else {
      await postRes.body?.cancel().catch(() => {});
    }
    return json(201, { ok: true, post_id: postId }, h);
  } catch (e) {
    const isTimeout = (e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'AbortError';
    console.error(`conta/certificados/publicar ugcPosts erro: ${sanitizarLog(e, secretsToScrub())}`);
    return isTimeout ? postIncerto(504, 'post_timeout', h) : postIncerto(502, 'post', h);
  }
}
