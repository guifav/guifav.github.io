// Preferências de email da área logada /conta/ (issue #284, corte 5):
//   GET /conta/emails  lê estado ao vivo dos tópicos Expert Insights (TOPIC_ID) e AI Intelligence Radar (RADAR_TOPIC_ID)
//                      no Resend, conferindo antes `email_bloqueado` (#214), existência do contato, `unsubscribed` global
//                      e pertencimento ao `SEGMENT_ID`.
//   PUT /conta/emails  liga ou desliga `{ lista: 'expert_insights' | 'radar', ativo: boolean }` sem double opt-in
//                      (Decisão 1), gravando ambos os tópicos explicitamente ao criar/reativar para nunca ressuscitar
//                      tópico dormente, ligando Expert Insights junto ao Radar só para quem nunca teve `opt_out` no tópico
//                      (Decisão 2), registrando prova de consentimento `newsletter_confirm` (HEX64) só na transição
//                      desligado -> ligado (write-ahead no D1 antes do Resend, com rollback condicional em falha do Resend),
//                      e desligando apenas o tópico pedido (nunca `unsubscribed: true`).
//
// Chamado exclusivamente por `handleConta` em `src/conta.ts`, depois de CORS, RL_CONTA, limite de corpo e verifyIdToken.
import { checkBloqueado } from './bloqueio.ts';
import { motivo, recordConversion, sha256Hex, type D1Like, type RecordResult } from './conversoes.ts';
import { INTERESSES, type Interesse } from './materiais.ts';
import { parseJsonObject, parseOrigemJson } from './material-envio.ts';
import type { Origem } from './origem.ts';
import { contactPath, inSegment, RESEND_API } from './resend-contacts.ts';
import { MIN_SECRET } from './token.ts';

const TOPICS_PAGE = 100;
const TOPICS_MAX_PAGES = 20;
const emailLocks = new Map<string, Promise<void>>();

/** Serializa mutações `PUT /conta/emails` por email no mesmo isolate, removendo a entrada ao liberar. */
async function withEmailLock<T>(email: string, fn: () => Promise<T>): Promise<T> {
  const prev = emailLocks.get(email) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => mine);
  emailLocks.set(email, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (emailLocks.get(email) === tail) {
      emailLocks.delete(email);
    }
  }
}

export type EmailLista = 'expert_insights' | 'radar';
type TopicSubscription = 'opt_in' | 'opt_out';
type TopicState = TopicSubscription | null;

export interface ContaEmailsEnv {
  RESEND_API_KEY: string;
  FORGET_HMAC_KEY: string;
  SEGMENT_ID: string;
  TOPIC_ID: string;
  RADAR_TOPIC_ID?: string;
  DB: D1Like;
}

export interface ContaEmailsDeps {
  fetch: typeof fetch;
  now: () => number;
  forgetTimeoutMs?: number;
}

interface ConfiguredEmailsEnv extends ContaEmailsEnv {
  RADAR_TOPIC_ID: string;
}

function isConfigured(env: ContaEmailsEnv): env is ConfiguredEmailsEnv {
  return Boolean(
    env.RESEND_API_KEY
    && env.SEGMENT_ID
    && env.TOPIC_ID
    && env.RADAR_TOPIC_ID
    && env.FORGET_HMAC_KEY
    && env.FORGET_HMAC_KEY.length >= MIN_SECRET,
  );
}

function json(status: number, data: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

function resendHeaders(apiKey: string): Record<string, string> {
  return { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' };
}

function temporaryError(status: 502 | 503, action: 'ler' | 'atualizar', h: Record<string, string>): Response {
  const erro = action === 'ler'
    ? 'Não foi possível verificar suas preferências de email agora. Tente novamente em instantes.'
    : 'Não foi possível atualizar suas preferências agora. Tente novamente em instantes.';
  return json(status, { ok: false, erro }, h);
}

/**
 * Id HEX64 da prova de consentimento gerada pela área logada (`newsletter_confirm` sem link assinado).
 * Mesmo email + mesmos tópicos ordenados no mesmo dia UTC geram o mesmo id (`ON CONFLICT DO NOTHING`),
 * evitando duplicar Conversões no Twenty quando a pessoa alterna o interruptor repetidas vezes no mesmo dia;
 * sair e voltar em outro dia UTC gera uma nova prova.
 */
export function contaNewsletterConfirmId(
  email: string,
  topicos: readonly EmailLista[],
  dayUtc: string,
): Promise<string> {
  const ordenados = [...topicos].sort().join(',');
  return sha256Hex(`conta_newsletter_confirm\n${email}\n${ordenados}\n${dayUtc}`);
}

type ContactFetch =
  | { ok: true; exists: false }
  | { ok: true; exists: true; id: string; unsubscribed: boolean }
  | { ok: false; status: 502 | 503 };

async function fetchContact(
  email: string,
  deps: ContaEmailsDeps,
  headers: Record<string, string>,
): Promise<ContactFetch> {
  let res: Response;
  try {
    res = await deps.fetch(contactPath(email), { headers });
  } catch (e) {
    console.error(`conta/emails contato falhou: ${motivo(e)}`);
    return { ok: false, status: 502 };
  }
  if (res.status === 404) return { ok: true, exists: false };
  if (res.status === 429) {
    console.error('conta/emails contato falhou: HTTP 429');
    return { ok: false, status: 503 };
  }
  if (!res.ok) {
    console.error(`conta/emails contato falhou: HTTP ${res.status}`);
    return { ok: false, status: 502 };
  }
  let body: { id?: unknown; unsubscribed?: unknown };
  try {
    body = (await res.json()) as { id?: unknown; unsubscribed?: unknown };
  } catch (e) {
    console.error(`conta/emails contato json inválido: ${motivo(e)}`);
    return { ok: false, status: 502 };
  }
  if (typeof body?.id !== 'string' || !body.id || typeof body?.unsubscribed !== 'boolean') {
    console.error('conta/emails contato formato inválido');
    return { ok: false, status: 502 };
  }
  return { ok: true, exists: true, id: body.id, unsubscribed: body.unsubscribed };
}

async function safeInSegment(
  id: string,
  env: ConfiguredEmailsEnv,
  deps: ContaEmailsDeps,
  headers: Record<string, string>,
): Promise<boolean | null> {
  try {
    return await inSegment(id, env, deps, headers);
  } catch (e) {
    console.error(`conta/emails segmento falhou: ${motivo(e)}`);
    return null;
  }
}

type TopicsFetch =
  | { ok: true; ei: TopicState; radar: TopicState }
  | { ok: false; status: 502 | 503 };

async function readContactTopics(
  id: string,
  env: ConfiguredEmailsEnv,
  deps: ContaEmailsDeps,
  headers: Record<string, string>,
): Promise<TopicsFetch> {
  let after = '';
  const seen = new Set<string>();
  let ei: TopicState = null;
  let radar: TopicState = null;

  for (let i = 0; i < TOPICS_MAX_PAGES; i++) {
    const q = new URLSearchParams({ limit: String(TOPICS_PAGE) });
    if (after) q.set('after', after);
    let res: Response;
    try {
      res = await deps.fetch(`${RESEND_API}/contacts/${encodeURIComponent(id)}/topics?${q}`, { headers });
    } catch (e) {
      console.error(`conta/emails topicos falhou: ${motivo(e)}`);
      return { ok: false, status: 502 };
    }
    if (res.status === 429) {
      console.error('conta/emails topicos falhou: HTTP 429');
      return { ok: false, status: 503 };
    }
    if (!res.ok) {
      console.error(`conta/emails topicos falhou: HTTP ${res.status}`);
      return { ok: false, status: 502 };
    }
    let body: { data?: Array<{ id?: unknown; subscription?: unknown }>; has_more?: unknown };
    try {
      body = (await res.json()) as { data?: Array<{ id?: unknown; subscription?: unknown }>; has_more?: unknown };
    } catch (e) {
      console.error(`conta/emails topicos json inválido: ${motivo(e)}`);
      return { ok: false, status: 502 };
    }
    if (!Array.isArray(body?.data)) {
      console.error('conta/emails topicos formato inválido');
      return { ok: false, status: 502 };
    }
    for (const item of body.data) {
      if (item?.id === env.TOPIC_ID) {
        if (item.subscription !== 'opt_in' && item.subscription !== 'opt_out') {
          console.error('conta/emails topico ei subscription inválida');
          return { ok: false, status: 502 };
        }
        ei = item.subscription;
      } else if (item?.id === env.RADAR_TOPIC_ID) {
        if (item.subscription !== 'opt_in' && item.subscription !== 'opt_out') {
          console.error('conta/emails topico radar subscription inválida');
          return { ok: false, status: 502 };
        }
        radar = item.subscription;
      }
    }
    if (ei !== null && radar !== null) {
      return { ok: true, ei, radar };
    }
    if (body.has_more !== true) {
      return { ok: true, ei, radar };
    }
    const last = body.data.at(-1)?.id;
    if (typeof last !== 'string' || !last || seen.has(last)) {
      console.error('conta/emails topicos cursor inválido');
      return { ok: false, status: 502 };
    }
    seen.add(last);
    after = last;
  }

  console.error('conta/emails topicos limite de páginas excedido');
  return { ok: false, status: 502 };
}

type WriteResult = { ok: true } | { ok: false; status: 502 | 503; ambiguous?: boolean };

async function patchTopics(
  id: string,
  topics: Array<{ id: string; subscription: TopicSubscription }>,
  deps: ContaEmailsDeps,
  headers: Record<string, string>,
): Promise<WriteResult> {
  let res: Response;
  try {
    res = await deps.fetch(`${RESEND_API}/contacts/${encodeURIComponent(id)}/topics`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(topics),
    });
  } catch (e) {
    console.error(`conta/emails patch topicos falhou: ${motivo(e)}`);
    return { ok: false, status: 502, ambiguous: true };
  }
  if (res.ok) return { ok: true };
  console.error(`conta/emails patch topicos falhou: HTTP ${res.status}`);
  return { ok: false, status: res.status === 429 ? 503 : 502 };
}

async function patchContact(
  email: string,
  body: { unsubscribed: boolean; properties: { site_confirmed_at: string } },
  deps: ContaEmailsDeps,
  headers: Record<string, string>,
): Promise<WriteResult> {
  let res: Response;
  try {
    res = await deps.fetch(contactPath(email), {
      method: 'PATCH',
      headers,
      body: JSON.stringify(body),
    });
  } catch (e) {
    console.error(`conta/emails patch contato falhou: ${motivo(e)}`);
    return { ok: false, status: 502, ambiguous: true };
  }
  if (res.ok) return { ok: true };
  console.error(`conta/emails patch contato falhou: HTTP ${res.status}`);
  return { ok: false, status: res.status === 429 ? 503 : 502 };
}

/**
 * Cria ou reativa contato no segmento com ambos os tópicos gravados explicitamente (`opt_in` ou `opt_out`),
 * impedindo que um tópico dormente volte ativo. Em 409/422 do POST, segue o fallback do `enroll()`, gravando
 * os tópicos antes de remover `unsubscribed: true` para evitar janela de exposição em caso de falha parcial.
 */
async function upsertActiveContact(
  email: string,
  existingId: string | null,
  bothTopics: Array<{ id: string; subscription: TopicSubscription }>,
  properties: { site_confirmed_at: string },
  env: ConfiguredEmailsEnv,
  deps: ContaEmailsDeps,
  headers: Record<string, string>,
): Promise<WriteResult> {
  let created: Response;
  try {
    created = await deps.fetch(`${RESEND_API}/contacts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        email,
        unsubscribed: false,
        segments: [{ id: env.SEGMENT_ID }],
        properties,
        topics: bothTopics,
      }),
    });
  } catch (e) {
    console.error(`conta/emails upsert falhou: ${motivo(e)}`);
    return { ok: false, status: 502, ambiguous: true };
  }
  if (created.ok) return { ok: true };
  if (created.status === 429) {
    console.error('conta/emails upsert falhou: HTTP 429');
    return { ok: false, status: 503 };
  }
  if (created.status !== 409 && created.status !== 422) {
    console.error(`conta/emails upsert falhou: HTTP ${created.status}`);
    return { ok: false, status: 502 };
  }

  let contactId = existingId;
  if (!contactId) {
    const existing = await fetchContact(email, deps, headers);
    if (!existing.ok) return { ok: false, status: existing.status };
    if (!existing.exists) return { ok: false, status: 502 };
    contactId = existing.id;
  }

  const topicsRes = await patchTopics(contactId, bothTopics, deps, headers);
  if (!topicsRes.ok) return topicsRes;

  const updRes = await patchContact(email, { unsubscribed: false, properties }, deps, headers);
  if (!updRes.ok) return updRes;

  try {
    const segRes = await deps.fetch(`${RESEND_API}/contacts/${encodeURIComponent(contactId)}/segments/${env.SEGMENT_ID}`, {
      method: 'POST',
      headers,
    });
    if (segRes.ok) return { ok: true };
    if (segRes.status === 429) {
      console.error('conta/emails add segmento falhou: HTTP 429');
      return { ok: false, status: 503 };
    }
  } catch (e) {
    console.error(`conta/emails add segmento falhou: ${motivo(e)}`);
  }
  const member = await safeInSegment(contactId, env, deps, headers);
  return member === true ? { ok: true } : { ok: false, status: 502, ambiguous: member === null };
}

type ConfirmResult =
  | { state: 'ativo'; ei: boolean; radar: boolean }
  | { state: 'inativo' }
  | { state: 'indeterminado' };

/**
 * Confirma no Resend o estado ao vivo dos tópicos que estavam sendo ativados:
 * - 'ativo': contato existe, !unsubscribed, está no segmento e todos os tópicos ativados estão opt_in;
 * - 'inativo': leitura completou sem erro e confirmou ausência, unsubscribed, fora do segmento ou tópico alvo não opt_in;
 * - 'indeterminado': qualquer falha na leitura (impede rollback destrutivo da prova no D1).
 */
async function confirmActivatedInResend(
  email: string,
  turnedOnEi: boolean,
  turnedOnRadar: boolean,
  env: ConfiguredEmailsEnv,
  deps: ContaEmailsDeps,
  headers: Record<string, string>,
): Promise<ConfirmResult> {
  const contact = await fetchContact(email, deps, headers);
  if (!contact.ok) return { state: 'indeterminado' };
  if (!contact.exists || contact.unsubscribed) return { state: 'inativo' };
  const member = await safeInSegment(contact.id, env, deps, headers);
  if (member === null) return { state: 'indeterminado' };
  if (!member) return { state: 'inativo' };
  const topics = await readContactTopics(contact.id, env, deps, headers);
  if (!topics.ok) return { state: 'indeterminado' };
  const eiOk = !turnedOnEi || topics.ei === 'opt_in';
  const radarOk = !turnedOnRadar || topics.radar === 'opt_in';
  if (eiOk && radarOk) {
    return { state: 'ativo', ei: topics.ei === 'opt_in', radar: topics.radar === 'opt_in' };
  }
  return { state: 'inativo' };
}

async function recordConsentProof(
  db: D1Like,
  email: string,
  topicos: readonly EmailLista[],
  interesses: Interesse[],
  nowMs: number,
  dayUtc: string,
  origem: Origem,
): Promise<{ status: RecordResult; id: string; occurredAt: string }> {
  const id = await contaNewsletterConfirmId(email, topicos, dayUtc);
  const occurredAt = new Date(nowMs).toISOString();
  const payload = {
    id,
    acao: 'newsletter_confirm' as const,
    email,
    material: null,
    interesses,
    nowMs,
    verified: true,
    origem,
  };
  let status = await recordConversion(db, payload);
  if (status === 'error') {
    status = await recordConversion(db, payload);
  }
  return { status, id, occurredAt };
}

/**
 * Garante atomicamente que a prova de consentimento sobreviva contra rollback atrasado de outro isolate:
 * se a linha já foi removida, insere novamente; se ainda existe (não sincronizada), avança `occurred_at`
 * de forma estritamente monotônica para que `DELETE ... WHERE id = ? AND occurred_at = T_A` de outro isolate
 * apague 0 linhas mesmo em chamadas no mesmo milissegundo ou com clock skew.
 */
async function ensureConsentProof(
  db: D1Like,
  email: string,
  topicos: readonly EmailLista[],
  interesses: Interesse[],
  nowMs: number,
  dayUtc: string,
  origem: Origem,
): Promise<'ok' | 'error'> {
  const id = await contaNewsletterConfirmId(email, topicos, dayUtc);
  const occurredAt = new Date(nowMs).toISOString();
  const sql = `INSERT INTO conversions
    (id, email, action, material, interests, occurred_at, verified, ga_client_id, ga_session_id, request_id, file,
     origin_channel, origin_source, utm_source, utm_medium, utm_campaign, landing_path)
    VALUES (?, ?, 'newsletter_confirm', NULL, ?, ?, 1, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      occurred_at = CASE
        WHEN excluded.occurred_at > conversions.occurred_at THEN excluded.occurred_at
        ELSE strftime('%Y-%m-%dT%H:%M:%S.000Z', substr(conversions.occurred_at, 1, 19), '+1 second')
      END
    WHERE conversions.synced_at IS NULL`;
  const runOnce = async (): Promise<'ok' | 'error'> => {
    try {
      await db
        .prepare(sql)
        .bind(
          id,
          email,
          JSON.stringify(interesses),
          occurredAt,
          origem?.canal ?? null,
          origem?.fonte ?? null,
          origem?.utmSource ?? null,
          origem?.utmMedium ?? null,
          origem?.utmCampaign ?? null,
          origem?.entrada ?? null,
        )
        .run();
      return 'ok';
    } catch (e) {
      console.error(`conta/emails garantia prova falhou: ${motivo(e)}`);
      return 'error';
    }
  };
  let status = await runOnce();
  if (status === 'error') {
    status = await runOnce();
  }
  return status;
}

async function rollbackConsentProof(db: D1Like, id: string, occurredAt: string): Promise<void> {
  try {
    await db
      .prepare('DELETE FROM conversions WHERE id = ? AND occurred_at = ? AND synced_at IS NULL')
      .bind(id, occurredAt)
      .run();
  } catch (e) {
    console.error(`conta/emails rollback prova falhou: ${motivo(e)}`);
  }
}

export async function handleGetContaEmails(
  email: string,
  env: ContaEmailsEnv,
  deps: ContaEmailsDeps,
  h: Record<string, string>,
): Promise<Response> {
  if (!isConfigured(env)) {
    console.error('conta/emails sem configuração');
    return json(500, { ok: false, erro: 'Serviço temporariamente indisponível.' }, h);
  }

  const bloqueio = await checkBloqueado(env.DB, email, env.FORGET_HMAC_KEY, deps.forgetTimeoutMs);
  if (bloqueio === 'error') return temporaryError(502, 'ler', h);
  if (bloqueio === 'bloqueado') {
    return json(200, { expert_insights: false, radar: false, bloqueado: true }, h);
  }

  const headers = resendHeaders(env.RESEND_API_KEY);
  const contact = await fetchContact(email, deps, headers);
  if (!contact.ok) return temporaryError(contact.status, 'ler', h);
  if (!contact.exists || contact.unsubscribed) {
    return json(200, { expert_insights: false, radar: false, bloqueado: false }, h);
  }

  const member = await safeInSegment(contact.id, env, deps, headers);
  if (member === null) return temporaryError(502, 'ler', h);
  if (!member) {
    return json(200, { expert_insights: false, radar: false, bloqueado: false }, h);
  }

  const topics = await readContactTopics(contact.id, env, deps, headers);
  if (!topics.ok) return temporaryError(topics.status, 'ler', h);

  return json(200, {
    expert_insights: topics.ei === 'opt_in',
    radar: topics.radar === 'opt_in',
    bloqueado: false,
  }, h);
}

export async function handlePutContaEmails(
  req: Request,
  rawBody: Uint8Array,
  email: string,
  env: ContaEmailsEnv,
  deps: ContaEmailsDeps,
  h: Record<string, string>,
): Promise<Response> {
  if (!isConfigured(env)) {
    console.error('conta/emails sem configuração');
    return json(500, { ok: false, erro: 'Serviço temporariamente indisponível.' }, h);
  }

  const parsed = parseJsonObject(req, rawBody, h);
  if (!parsed.ok) return parsed.res;
  const obj = parsed.obj;

  if (obj.lista !== 'expert_insights' && obj.lista !== 'radar') {
    return json(400, { ok: false, erro: 'Lista de email inválida.' }, h);
  }
  if (typeof obj.ativo !== 'boolean') {
    return json(400, { ok: false, erro: 'Informe se a lista deve ficar ligada ou desligada.' }, h);
  }
  const lista: EmailLista = obj.lista;
  const ativo: boolean = obj.ativo;
  const headers = resendHeaders(env.RESEND_API_KEY);

  return withEmailLock(email, () => applyPutContaEmails(obj, lista, ativo, email, env, deps, headers, h));
}

async function applyPutContaEmails(
  obj: Record<string, unknown>,
  lista: EmailLista,
  ativo: boolean,
  email: string,
  env: ConfiguredEmailsEnv,
  deps: ContaEmailsDeps,
  headers: Record<string, string>,
  h: Record<string, string>,
): Promise<Response> {

  if (!ativo) {
    // Desligar: nunca usa descadastro global (unsubscribed: true). Para qualquer contato existente (inclusive
    // com unsubscribed: true ou fora do SEGMENT_ID), grava explicitamente opt_out no tópico pedido para que um
    // opt_in dormente não volte a ligar caso a pessoa ative o Radar depois. Somente 404 é no-op.
    const contact = await fetchContact(email, deps, headers);
    if (!contact.ok) return temporaryError(contact.status, 'atualizar', h);
    if (!contact.exists) {
      return json(200, { ok: true, expert_insights: false, radar: false }, h);
    }

    const targetTopicId = lista === 'radar' ? env.RADAR_TOPIC_ID : env.TOPIC_ID;
    if (contact.unsubscribed) {
      const patchRes = await patchTopics(contact.id, [{ id: targetTopicId, subscription: 'opt_out' }], deps, headers);
      if (!patchRes.ok) return temporaryError(patchRes.status, 'atualizar', h);
      return json(200, { ok: true, expert_insights: false, radar: false }, h);
    }

    const member = await safeInSegment(contact.id, env, deps, headers);
    if (member === null) return temporaryError(502, 'atualizar', h);
    if (!member) {
      const patchRes = await patchTopics(contact.id, [{ id: targetTopicId, subscription: 'opt_out' }], deps, headers);
      if (!patchRes.ok) return temporaryError(patchRes.status, 'atualizar', h);
      return json(200, { ok: true, expert_insights: false, radar: false }, h);
    }

    const topics = await readContactTopics(contact.id, env, deps, headers);
    if (!topics.ok) return temporaryError(topics.status, 'atualizar', h);

    const patchRes = await patchTopics(contact.id, [{ id: targetTopicId, subscription: 'opt_out' }], deps, headers);
    if (!patchRes.ok) return temporaryError(patchRes.status, 'atualizar', h);

    return json(200, {
      ok: true,
      expert_insights: lista === 'expert_insights' ? false : topics.ei === 'opt_in',
      radar: lista === 'radar' ? false : topics.radar === 'opt_in',
    }, h);
  }

  // Ligar: respeita trava `email_bloqueado` (#214) de forma transparente.
  const bloqueio = await checkBloqueado(env.DB, email, env.FORGET_HMAC_KEY, deps.forgetTimeoutMs);
  if (bloqueio === 'error') return temporaryError(502, 'atualizar', h);
  if (bloqueio === 'bloqueado') {
    return json(403, {
      ok: false,
      bloqueado: true,
      erro: 'Este email está bloqueado para envios no momento. Se quiser reativar, escreva para contact@guifav.dev.',
    }, h);
  }

  const contact = await fetchContact(email, deps, headers);
  if (!contact.ok) return temporaryError(contact.status, 'atualizar', h);

  let member = false;
  let eiPrev: TopicState = null;
  let radarPrev: TopicState = null;

  if (contact.exists) {
    if (!contact.unsubscribed) {
      const m = await safeInSegment(contact.id, env, deps, headers);
      if (m === null) return temporaryError(502, 'atualizar', h);
      member = m;
    }
    // Lemos os tópicos sempre quando o contato está ativo no segmento, ou ao ligar o Radar (Decisão 2:
    // precisamos verificar se o contato já tinha `opt_out` registrado em Expert Insights mesmo se inativo).
    if (member || lista === 'radar') {
      const topics = await readContactTopics(contact.id, env, deps, headers);
      if (!topics.ok) return temporaryError(topics.status, 'atualizar', h);
      eiPrev = topics.ei;
      radarPrev = topics.radar;
    }
  }

  const activeInSeg = contact.exists && !contact.unsubscribed && member;
  const wasEiActive = activeInSeg && eiPrev === 'opt_in';
  const wasRadarActive = activeInSeg && radarPrev === 'opt_in';

  let nextEi: TopicSubscription;
  let nextRadar: TopicSubscription;

  if (lista === 'radar') {
    nextRadar = 'opt_in';
    // Decisão 2: Expert Insights liga junto só se o contato nunca teve `opt_out` registrado no tópico.
    nextEi = eiPrev === 'opt_out' ? 'opt_out' : 'opt_in';
  } else {
    nextEi = 'opt_in';
    // Proteção contra tópico dormente: só mantém Radar ligado se já estava efetivamente ativo no segmento.
    nextRadar = wasRadarActive ? 'opt_in' : 'opt_out';
  }

  const turnedOnEi = !wasEiActive && nextEi === 'opt_in';
  const turnedOnRadar = !wasRadarActive && nextRadar === 'opt_in';

  if (activeInSeg && !turnedOnEi && !turnedOnRadar) {
    // Tópico(s) já ativos no Resend: no-op puro, sem tocar no D1 nem no Resend.
    return json(200, {
      ok: true,
      expert_insights: nextEi === 'opt_in',
      radar: nextRadar === 'opt_in',
      expert_insights_ligado_junto: false,
    }, h);
  }

  // Transição desligado -> ligado: write-ahead da prova no D1 ANTES de mutar o Resend.
  // Se o D1 falhar, responde 502 mantendo o Resend intacto (o retry entra novamente na transição).
  const nowMs = deps.now();
  const dayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const topicos: EmailLista[] = [];
  const interesses: Interesse[] = [];
  if (turnedOnEi) {
    topicos.push('expert_insights');
    interesses.push(INTERESSES.EXPERT_INSIGHTS);
  }
  if (turnedOnRadar) {
    topicos.push('radar');
    interesses.push(INTERESSES.AI_RADAR);
  }
  const origem = parseOrigemJson(obj);
  const proof = await recordConsentProof(env.DB, email, topicos, interesses, nowMs, dayUtc, origem);
  if (proof.status === 'error') return temporaryError(502, 'atualizar', h);

  const properties = { site_confirmed_at: new Date(nowMs).toISOString() };
  let writeRes: WriteResult;
  if (!activeInSeg) {
    const bothTopics: Array<{ id: string; subscription: TopicSubscription }> = [
      { id: env.TOPIC_ID, subscription: nextEi },
      { id: env.RADAR_TOPIC_ID, subscription: nextRadar },
    ];
    writeRes = await upsertActiveContact(
      email,
      contact.exists ? contact.id : null,
      bothTopics,
      properties,
      env,
      deps,
      headers,
    );
  } else {
    // Em contato já ativo no segmento, envia somente os tópicos em transição para opt_in (nunca opt_out obsoleto
    // no outro tópico, evitando sobrescrever ativação concorrente em outro isolate). Grava `site_confirmed_at`
    // antes de ligar o tópico para proteger contatos vindos do Substack contra reversão em `--sync`.
    const activatingTopics: Array<{ id: string; subscription: TopicSubscription }> = [];
    if (turnedOnEi) activatingTopics.push({ id: env.TOPIC_ID, subscription: 'opt_in' });
    if (turnedOnRadar) activatingTopics.push({ id: env.RADAR_TOPIC_ID, subscription: 'opt_in' });
    const contactRes = await patchContact(email, { unsubscribed: false, properties }, deps, headers);
    writeRes = contactRes.ok ? await patchTopics(contact.id, activatingTopics, deps, headers) : contactRes;
  }

  if (!writeRes.ok) {
    if (writeRes.ambiguous === true || proof.status === 'inserted') {
      const confirmed = await confirmActivatedInResend(
        email,
        turnedOnEi,
        turnedOnRadar,
        env,
        deps,
        headers,
      );
      if (confirmed.state === 'ativo') {
        if (proof.status === 'duplicate') {
          const ensured = await ensureConsentProof(env.DB, email, topicos, interesses, nowMs, dayUtc, origem);
          if (ensured === 'error') return temporaryError(502, 'atualizar', h);
        }
        return json(200, {
          ok: true,
          expert_insights: confirmed.ei,
          radar: confirmed.radar,
          expert_insights_ligado_junto: lista === 'radar' && turnedOnEi,
        }, h);
      }
      if (confirmed.state === 'inativo' && proof.status === 'inserted') {
        await rollbackConsentProof(env.DB, proof.id, proof.occurredAt);
      } else if (confirmed.state === 'indeterminado' && proof.status === 'duplicate') {
        // Garante que a prova siga no D1 caso outro isolate tenha feito rollback (ou venha a executar rollback
        // atrasado) enquanto o PATCH pode ter sido aplicado.
        await ensureConsentProof(env.DB, email, topicos, interesses, nowMs, dayUtc, origem);
      }
    }
    return temporaryError(writeRes.status, 'atualizar', h);
  }

  if (proof.status === 'duplicate') {
    // Garantia pós-sucesso contra corrida entre isolates: regrava se outro isolate já apagou a linha ou avança
    // `occurred_at` monotonicamente para tornar inócuo um rollback atrasado de outro isolate.
    const ensured = await ensureConsentProof(env.DB, email, topicos, interesses, nowMs, dayUtc, origem);
    if (ensured === 'error') return temporaryError(502, 'atualizar', h);
  }

  return json(200, {
    ok: true,
    expert_insights: nextEi === 'opt_in',
    radar: nextRadar === 'opt_in',
    expert_insights_ligado_junto: lista === 'radar' && turnedOnEi,
  }, h);
}
