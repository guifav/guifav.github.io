// Envio compartilhado de materiais por email (POST /material público e POST /conta/material autenticado, issue #284 corte 4)
// e consulta do histórico de downloads comprovados do titular (GET /conta/materiais).
//
// `enviarMaterial` centraliza a trava de `email_bloqueado` (#214), o limite compartilhado `RL_EMAIL` (`material:<email>`),
// o registro de `material_request` em `conversions` + evento `generate_lead` no GA4 (só quando `'inserted'`, PR #283),
// a assinatura dos links com `MATERIAL_TTL_MS` (7 dias, preservando `x * 1000 - MATERIAL_TTL_MS` no download e `--forget`)
// e o envio pelo Resend com `materialEmail`.
import { checkBloqueado } from './bloqueio.ts';
import { motivo, recordConversion, requestId, type D1Like } from './conversoes.ts';
import { materialEmail } from './email.ts';
import { parseGaClientId, parseGaSessionId, sendLeadEvent } from './ga4.ts';
import { material, type Material } from './materiais.ts';
import { CAMPOS, parseOrigem, type Origem } from './origem.ts';
import { materialExp, MIN_SECRET, signLink, signMaterialLink } from './token.ts';

const RESEND = 'https://api.resend.com';

export interface MaterialEnvioEnv {
  RESEND_API_KEY: string;
  CONFIRM_SECRET: string;
  FORGET_HMAC_KEY: string;
  MATERIAL_FROM: string;
  REPLY_TO: string;
  SITE_ORIGIN: string;
  WORKER_URL: string;
  RL_EMAIL: { limit(o: { key: string }): Promise<{ success: boolean }> };
  DB: D1Like;
  GA4_MEASUREMENT_ID: string;
  GA4_API_SECRET?: string;
}

export interface MaterialEnvioDeps {
  fetch: typeof fetch;
  now: () => number;
  waitUntil: (p: Promise<unknown>) => void;
  forgetTimeoutMs?: number;
}

export interface EnviarMaterialOpts {
  gaClientId: string | null;
  gaSessionId: string | null;
  origem: Origem;
  /** Só no fluxo público quando a caixa dos Expert Insights veio marcada; em /conta/material é sempre false. */
  includeInsights?: boolean;
}

export type EnviarMaterialResult = 'sent' | 'rate_limited' | 'blocked' | 'unavailable' | 'send_failed';

function json(status: number, data: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

export function parseJsonObject(
  req: Request,
  rawBody: Uint8Array,
  h: Record<string, string>,
): { ok: true; obj: Record<string, unknown> } | { ok: false; res: Response } {
  const ct = (req.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
  if (ct !== 'application/json') {
    return { ok: false, res: json(400, { ok: false, erro: 'Envie os dados em JSON.' }, h) };
  }
  let bodyText: string;
  try {
    bodyText = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
  } catch {
    return { ok: false, res: json(400, { ok: false, erro: 'Corpo da requisição inválido.' }, h) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { ok: false, res: json(400, { ok: false, erro: 'JSON inválido.' }, h) };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, res: json(400, { ok: false, erro: 'JSON inválido.' }, h) };
  }
  return { ok: true, obj: parsed as Record<string, unknown> };
}

export function parseOrigemJson(obj: Record<string, unknown>): Origem {
  const params = new URLSearchParams();
  const setStr = (param: string, ...keys: string[]) => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === 'string' && v !== '') {
        params.set(param, v);
        return;
      }
    }
  };
  setStr(CAMPOS.canal, 'canal', CAMPOS.canal);
  setStr(CAMPOS.fonte, 'fonte', CAMPOS.fonte);
  setStr(CAMPOS.utmSource, 'utm_source');
  setStr(CAMPOS.utmMedium, 'utm_medium');
  setStr(CAMPOS.utmCampaign, 'utm_campaign');
  setStr(CAMPOS.entrada, 'entrada', CAMPOS.entrada);
  return parseOrigem(params);
}

/**
 * Fluxo único de envio de material por email, compartilhado por `POST /material` e `POST /conta/material`.
 * Requer `email` já normalizado e `m` já validado contra o catálogo de `src/materiais.ts`.
 */
export async function enviarMaterial(
  m: Material,
  email: string,
  opts: EnviarMaterialOpts,
  env: MaterialEnvioEnv,
  deps: MaterialEnvioDeps,
): Promise<EnviarMaterialResult> {
  // Chave própria e compartilhada entre o fluxo público e a área logada: pedir material não gasta o limite da newsletter.
  if (!(await env.RL_EMAIL.limit({ key: `material:${email}` })).success) return 'rate_limited';
  // Issue #214: email bloqueado não recebe nem entra no registro; lista ilegível (fail-closed) também fecha o envio,
  // devolvendo 'unavailable' para POST /conta/material responder 503 sem expor bloqueio do CRM.
  const bloqueio = await checkBloqueado(env.DB, email, env.FORGET_HMAC_KEY, deps.forgetTimeoutMs);
  if (bloqueio === 'bloqueado') return 'blocked';
  if (bloqueio !== 'ok') return 'unavailable';

  const now = deps.now();
  const page = `${env.SITE_ORIGIN}${m.pagina}`;
  const { gaClientId, gaSessionId, origem } = opts;

  const links = await Promise.all(m.arquivos.map(async (a) => ({
    rotulo: a.rotulo,
    url: `${env.WORKER_URL}/material/download?${await signMaterialLink(a.id, email, now, env.CONFIRM_SECRET)}`,
  })));
  const confirmLink = opts.includeInsights
    ? `${env.WORKER_URL}/confirm?${await signLink(email, now, env.CONFIRM_SECRET, origem)}`
    : null;
  const mail = materialEmail(email, m.titulo, links, confirmLink);

  let accepted = false;
  try {
    const r = await deps.fetch(`${RESEND}/emails`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: env.MATERIAL_FROM,
        to: [email],
        reply_to: env.REPLY_TO,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        tags: [{ name: 'material', value: m.id }, { name: 'insights', value: confirmLink ? 'sim' : 'nao' }],
      }),
    });
    if (r.ok) {
      accepted = true;
    } else {
      console.error(`envio do material falhou: HTTP ${r.status}`);
    }
  } catch (e) {
    console.error(`envio do material falhou: ${motivo(e)}`);
  }
  if (!accepted) return 'send_failed';

  deps.waitUntil((async () => {
    const status = await recordConversion(env.DB, {
      id: await requestId(m.id, email, materialExp(now)),
      acao: 'material_request',
      email,
      material: m.id,
      interesses: m.interesses,
      nowMs: now,
      verified: false,
      gaClientId,
      gaSessionId,
      origem,
    });
    if (status === 'inserted') {
      await sendLeadEvent(
        { measurementId: env.GA4_MEASUREMENT_ID, apiSecret: env.GA4_API_SECRET },
        deps.fetch,
        {
          clientId: gaClientId,
          sessionId: gaSessionId,
          material: m.id,
          originChannel: origem.canal,
          originSource: origem.fonte,
          pageLocation: page,
        },
      );
    }
  })());

  return 'sent';
}

export async function handlePostContaMaterial(
  req: Request,
  rawBody: Uint8Array,
  email: string,
  env: MaterialEnvioEnv,
  deps: MaterialEnvioDeps,
  h: Record<string, string>,
): Promise<Response> {
  const parsed = parseJsonObject(req, rawBody, h);
  if (!parsed.ok) return parsed.res;
  const obj = parsed.obj;

  const materialId = typeof obj.material === 'string' ? obj.material : '';
  const m = material(materialId);
  if (!m) {
    return json(400, { ok: false, erro: 'Material desconhecido.' }, h);
  }

  if (
    !env.CONFIRM_SECRET || env.CONFIRM_SECRET.length < MIN_SECRET
    || !env.FORGET_HMAC_KEY || env.FORGET_HMAC_KEY.length < MIN_SECRET
    || !env.RESEND_API_KEY || !env.MATERIAL_FROM || !env.WORKER_URL || !env.REPLY_TO
  ) {
    console.error('conta/material sem configuração');
    return json(500, { ok: false, erro: 'Serviço temporariamente indisponível.' }, h);
  }

  const gaClientId = parseGaClientId(typeof obj.ga_cid === 'string' ? obj.ga_cid : null);
  const gaSessionId = gaClientId ? parseGaSessionId(typeof obj.ga_sid === 'string' ? obj.ga_sid : null) : null;
  const origem = parseOrigemJson(obj);

  const result = await enviarMaterial(m, email, { gaClientId, gaSessionId, origem, includeInsights: false }, env, deps);
  if (result === 'rate_limited') {
    return json(429, {
      ok: false,
      erro: 'Você acabou de pedir um material. Aguarde um minuto antes de pedir outro.',
    }, h);
  }
  if (result === 'unavailable') {
    return json(503, {
      ok: false,
      erro: 'Não foi possível enviar agora. Tente novamente em instantes.',
    }, h);
  }
  if (result === 'send_failed') {
    return json(502, {
      ok: false,
      erro: 'Não foi possível enviar o email agora. Tente novamente em instantes.',
    }, h);
  }

  // Apenas email efetivamente em email_bloqueado (#214) devolve 200 indistinguível (sem expor bloqueio do CRM).
  const plural = m.arquivos.length > 1;
  const mensagem = plural
    ? `Enviamos os links para ${email}. Eles valem por 7 dias.`
    : `Enviamos o link para ${email}. Ele vale por 7 dias.`;
  return json(200, { ok: true, mensagem }, h);
}

interface DownloadRow {
  material: string;
  ultimo_download: string;
}

export async function handleGetContaMateriais(
  email: string,
  db: D1Like,
  h: Record<string, string>,
): Promise<Response> {
  try {
    const stmt = db
      .prepare(
        `SELECT material, MAX(occurred_at) AS ultimo_download
         FROM conversions
         WHERE email = ? AND action = 'material_download' AND verified = 1 AND material IS NOT NULL
         GROUP BY material`,
      )
      .bind(email);
    if (typeof stmt.all !== 'function') {
      throw new Error('D1Stmt sem all()');
    }
    const res = await stmt.all<DownloadRow>();
    const rows = Array.isArray(res?.results) ? res.results : [];
    const downloads: Record<string, string> = {};
    for (const row of rows) {
      if (typeof row?.material === 'string' && row.material && typeof row?.ultimo_download === 'string' && row.ultimo_download) {
        downloads[row.material] = row.ultimo_download;
      }
    }
    return json(200, { downloads }, h);
  } catch (e) {
    console.error(`conta/materiais não lidos: ${motivo(e)}`);
    return json(500, { ok: false, erro: 'Falha ao carregar o histórico de materiais.' }, h);
  }
}
