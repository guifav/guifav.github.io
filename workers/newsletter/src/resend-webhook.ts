import { CHATGPT, EMAIL_CURSOS, pararCurso, guardaCurso, PERMITIDO } from './curso-estado.ts';
import { MODELOS } from './curso-email.ts';
import { resolverConta } from './conta-vinculos.ts';
// Webhook do Resend para o heating de contatos (épico #197, corte 1): POST /resend/webhook.
// Recebe email.delivered, email.opened, email.clicked e email.complained de todos os envios da conta, verifica a
// assinatura svix via WebCrypto (sem dependências) sobre `id.ts.` + bytes brutos do corpo, filtra cliques que não
// pontuam (links inválidos, descadastro, página /prioridade e link de confirmação da inscrição; abertura e clique do
// email de confirmação, pela tag `tipo=confirmacao`, também não), classifica o contexto a partir de `data.from` com
// `HEATING_CURSOS` (`curso:<slug>` para `<slug>@guifav.dev` na lista, recusando qualquer slug cujo `<slug>@guifav.dev`
// também esteja em `HEATING_REMETENTES_SITE`) e `HEATING_REMETENTES_SITE` (`site` só para endereços nessa lista;
// cursos@ exige também as tags assinadas de curso e tipo), exige lista `to` com exatamente um item (contando inválidos) para
// abertura e clique, respeita a oposição global em `heating_optout` e grava de forma síncrona em `engagement_events`
// antes de responder 200. No clique, grava também o destino (`link`: esquema, host e caminho, sem consulta, fragmento
// nem usuário; issue #226), ou nulo quando o caminho tem `@` ou o destino fica fora de 10 a 2048 caracteres. Em falha do D1, devolve 500 para o Resend reenviar, com log curto sem email.
//
// Corte A dos sinais do Resend (issue #250): `email.bounced` permanente vira `email_bounce` (um destinatário só, como
// abertura e clique; devolução temporária é ignorada); todo evento de email grava o disparo de origem (`campanha`, o
// `broadcast_id`) e o Message-ID (`mensagem`), ou nulo quando faltam ou saem do formato (nunca recusa o evento); o clique
// grava só a classe do navegador (`ua_classe`), nunca o user agent. Eventos de contato, sem remetente, ficam no contexto
// `site`: `contact.topics.updated` no tópico dos Expert Insights (`TOPIC_ID`) grava `email_descadastro` (opt_out) ou
// `email_reinscricao` (opt_in) com `ref = topico`; `contact.updated` com `unsubscribed: true` grava `email_descadastro`
// com `ref = conta`, exceto quando o email está bloqueado no CRM (`email_bloqueado`, a marcação vem do sync de bloqueio,
// não da pessoa), e `unsubscribed: false` grava `email_reinscricao` só se o último estado da conta até o evento for
// descadastro.
import { normalizeEmail } from './email.ts';
import { heatingOptoutHmac } from './forget.ts';
import { motivo, type D1Like } from './conversoes.ts';
import { MIN_SECRET } from './token.ts';
import { checkBloqueado } from './bloqueio.ts';

const enc = new TextEncoder();

export const MAX_WEBHOOK_BODY = 65_536; // 64 KiB
const SVIX_TOLERANCE_MS = 5 * 60 * 1000;
const SVIX_MAX_SIGNATURES = 16;
const SVIX_ID_RE = /^[0-9A-Za-z_-]{1,100}$/;
const SVIX_TS_RE = /^\d{1,12}$/;
const REF_RE = /^[0-9A-Za-z:_.-]{1,128}$/;
const CURSO_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CURSO_DOMAIN = 'guifav.dev';
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}(?::?\d{2})?)$/;
const ISO_UTC_MS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CAMPANHA_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Mesmos limites do CHECK de `mensagem` na 0020: 5 a 300 caracteres ASCII visíveis, `<`...`@`...`>`.
const MENSAGEM_RE = /^<[!-~]*@[!-~]*>$/;

const EVENT_SIGNALS = new Map<string, string>([
  ['email.delivered', 'email_entregue'],
  ['email.opened', 'email_aberto'],
  ['email.clicked', 'email_clicado'],
  ['email.complained', 'email_spam'],
  ['email.bounced', 'email_bounce'],
]);

const CONTACT_EVENTS = new Set(['contact.topics.updated', 'contact.updated']);

/** Disparo de origem (`broadcast_id`), em minúsculas, ou nulo fora do formato UUID. */
export function campanhaDe(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  return CAMPANHA_RE.test(v) ? v : null;
}

/** Message-ID do envio dentro dos limites do CHECK da 0020, ou nulo. */
export function mensagemDe(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (v.length < 5 || v.length > 300) return null;
  return MENSAGEM_RE.test(v) ? v : null;
}

// Ferramentas, bibliotecas HTTP e filtros de segurança de email que se identificam no user agent.
const UA_SCANNER_RE = /(?:^|[^a-z])bot(?:[^a-z]|$)|[a-z]bot\/|crawl|spider|slurp|preview|scan|python|curl\/|wget|go-http|java\/|okhttp|axios|node-fetch|undici|httpclient|libwww|scrapy|headless|phantomjs|barracuda|mimecast|proofpoint|symantec|forcepoint|trendmicro|sophos|fortinet|cisco|ironport|safelinks|msnbot/i;
const UA_NAVEGADOR_RE = /^Mozilla\/5\.0 .*(?:Chrome|CriOS|Safari|Firefox|FxiOS|Edg|OPR)\/\d/;

/** Classe do navegador do clique (o user agent em si nunca é guardado). */
export function uaClasse(raw: unknown): 'navegador' | 'scanner' | 'desconhecido' {
  if (typeof raw !== 'string' || !raw.trim()) return 'desconhecido';
  if (UA_SCANNER_RE.test(raw)) return 'scanner';
  return UA_NAVEGADOR_RE.test(raw.trim()) ? 'navegador' : 'desconhecido';
}

const plain = (status: number, body: string, extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra } });

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

function decodeBase64(s: string): Uint8Array<ArrayBuffer> | null {
  if (!s || s.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null;
  if (s.includes('=') && s.length % 4 !== 0) return null;
  const padded = s.length % 4 === 0 ? s : s + '='.repeat(4 - (s.length % 4));
  try {
    const bin = atob(padded);
    if (btoa(bin) !== padded) return null;
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** Decodifica o segredo no formato do Resend/svix (`whsec_` + base64, mínimo de 16 bytes), ou null se inválido. */
export function parseWebhookSecret(secret: string | undefined): Uint8Array<ArrayBuffer> | null {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_')) return null;
  const raw = decodeBase64(secret.slice('whsec_'.length));
  if (!raw || raw.byteLength < 16) return null;
  return raw;
}

/** Lê o corpo da requisição ou resposta até `maxBytes`; devolve null se passar do limite (antes de ler quando Content-Length já excede). */
export async function readBoundedBytes(req: Request | Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const cl = req.headers.get('content-length');
  if (cl !== null) {
    const n = Number(cl);
    if (Number.isFinite(n) && n > maxBytes) return null;
  }
  if (!req.body) return new Uint8Array(new ArrayBuffer(0));
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function sha256Hex(s: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
  return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifySvixSignature(
  headers: Headers,
  rawBytes: Uint8Array<ArrayBuffer>,
  secretBytes: Uint8Array<ArrayBuffer>,
  nowMs: number,
): Promise<string | null> {
  const svixId = headers.get('svix-id');
  const svixTs = headers.get('svix-timestamp');
  const svixSig = headers.get('svix-signature');
  if (!svixId || !svixTs || !svixSig) return null;
  if (!SVIX_ID_RE.test(svixId) || !SVIX_TS_RE.test(svixTs)) return null;

  const tsSec = Number(svixTs);
  if (!Number.isSafeInteger(tsSec) || Math.abs(nowMs - tsSec * 1000) > SVIX_TOLERANCE_MS) return null;

  const tokens = svixSig.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > SVIX_MAX_SIGNATURES) return null;

  const key = await crypto.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const prefix = enc.encode(`${svixId}.${svixTs}.`);
  const signedPayload = new Uint8Array(new ArrayBuffer(prefix.byteLength + rawBytes.byteLength));
  signedPayload.set(prefix, 0);
  signedPayload.set(rawBytes, prefix.byteLength);

  for (const token of tokens) {
    if (!token.startsWith('v1,')) continue;
    const sigBytes = decodeBase64(token.slice(3));
    if (!sigBytes || sigBytes.byteLength !== 32) continue;
    // crypto.subtle.verify compara em tempo constante.
    if (await crypto.subtle.verify('HMAC', key, sigBytes, signedPayload)) return svixId;
  }
  return null;
}

function normalizeIsoUtc(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = ISO_RE.exec(raw.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return null;
  const cal = new Date(Date.UTC(y, mo - 1, d));
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== d) return null;

  const ms = Number((m[7] ?? '').slice(0, 3).padEnd(3, '0'));
  const tz = m[8];
  let offsetMs = 0;
  if (tz !== 'Z') {
    const sign = tz[0] === '-' ? -1 : 1;
    const rest = tz.slice(1).replace(':', '');
    const tzH = Number(rest.slice(0, 2));
    const tzM = rest.length === 4 ? Number(rest.slice(2, 4)) : 0;
    if (tzH > 23 || tzM > 59) return null;
    offsetMs = sign * (tzH * 60 + tzM) * 60_000;
  }
  const utcMs = Date.UTC(y, mo - 1, d, hh, mm, ss, ms) - offsetMs;
  if (!Number.isFinite(utcMs)) return null;
  const iso = new Date(utcMs).toISOString();
  return ISO_UTC_MS_RE.test(iso) ? iso : null;
}

function clickIgnoredReason(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return 'link_invalido';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'link_invalido';

  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'resend.com' || host.endsWith('.resend.com') || host === 'resend.dev' || host.endsWith('.resend.dev')) {
    return 'descadastro';
  }

  const rawPath = url.pathname.toLowerCase();
  let decodedPath = rawPath;
  try {
    decodedPath = decodeURIComponent(rawPath).toLowerCase();
  } catch {
    // mantém o caminho bruto quando a codificação percentual é inválida
  }
  if (
    rawPath.includes('unsubscribe') || rawPath.includes('descadastr')
    || decodedPath.includes('unsubscribe') || decodedPath.includes('descadastr')
  ) {
    return 'descadastro';
  }

  if (
    (host === 'guifav.dev' || host === 'insights.guifav.dev')
    && (rawPath === '/prioridade' || rawPath.startsWith('/prioridade/') || decodedPath === '/prioridade' || decodedPath.startsWith('/prioridade/'))
  ) {
    return 'oposicao';
  }

  // Link de confirmação da inscrição (#261): a confirmação do AI Intelligence Radar sai de expert.guifav.dev, com
  // rastreamento de clique, e o clique nela já vira a conversão newsletter_confirm; contar também no heating seria o
  // mesmo ato duas vezes.
  if (host === 'insights.guifav.dev' && (rawPath === '/confirm' || decodedPath === '/confirm')) {
    return 'confirmacao';
  }

  return null;
}

/** Decodifica os tripletos `%HH` do caminho em voltas, como um leitor faria ao decodificar de novo, até não sobrar
 * nenhum ou achar um `@` (`%40`, `%2540`, `%25%34%30`...). Tripletos inválidos ficam como estão, sem interromper a
 * varredura. Codificação aninhada além de 6 voltas conta como `@`, por segurança. */
function temArrobaCodificado(caminho: string): boolean {
  let s = caminho;
  for (let volta = 0; volta < 6; volta++) {
    if (s.includes('@')) return true;
    const prox = s.replace(/%([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    if (prox === s) return false;
    s = prox;
  }
  return true;
}

/** Destino do clique para `engagement_events.link` (issue #226): `esquema://host/caminho`, sem consulta, fragmento nem
 * usuário e senha. Nulo se o caminho tem `@`, literal ou codificado, se a URL não é http(s) ou se fica fora de 10 a 2048
 * caracteres (os limites do CHECK da 0017). A URL serializada pelo `new URL` já é ASCII (host em punycode, caminho codificado). */
export function clickDestino(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (temArrobaCodificado(url.pathname)) return null; // o `@` literal cai na defesa abaixo
  const out = `${url.protocol}//${url.host}${url.pathname}`;
  // Defesa igual ao CHECK da 0017: o `new URL` já serializa em ASCII sem `?`/`#` no caminho, mas uma linha recusada pelo
  // D1 viraria 500 e reentrega do Resend; aqui vira link nulo.
  if (out.length < 10 || out.length > 2048 || /[^!-~]/.test(out) || /[?#@]/.test(out)) return null;
  return out;
}

function parseHeatingCursos(raw: string | undefined, siteSenders: Set<string>): Set<string> {
  const slugs = new Set<string>();
  if (typeof raw !== 'string' || !raw.trim()) return slugs;
  let invalidCount = 0;
  const conflicts = new Set<string>();
  for (const part of raw.split(',')) {
    const slug = part.trim();
    if (!slug) continue;
    if (!CURSO_SLUG_RE.test(slug)) {
      invalidCount++;
      continue;
    }
    if (siteSenders.has(`${slug}@${CURSO_DOMAIN}`)) {
      conflicts.add(slug);
      continue;
    }
    slugs.add(slug);
  }
  if (invalidCount > 0) {
    console.error(`webhook resend: ${invalidCount} slug(s) inválido(s) em HEATING_CURSOS ignorado(s)`);
  }
  if (conflicts.size > 0) {
    console.error(`webhook resend: ${conflicts.size} slug(s) de HEATING_CURSOS em conflito com HEATING_REMETENTES_SITE ignorado(s)`);
  }
  return slugs;
}

function parseHeatingSiteSenders(raw: string | undefined): Set<string> {
  const senders = new Set<string>();
  if (typeof raw !== 'string' || !raw.trim()) return senders;
  let invalidCount = 0;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const norm = normalizeEmail(trimmed);
    if (!norm) {
      invalidCount++;
      continue;
    }
    senders.add(norm);
  }
  if (invalidCount > 0) {
    console.error(`webhook resend: ${invalidCount} remetente(s) inválido(s) em HEATING_REMETENTES_SITE ignorado(s)`);
  }
  return senders;
}

function extractFromAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lt = trimmed.indexOf('<');
  const gt = trimmed.indexOf('>');
  if (lt === -1 && gt === -1) {
    return normalizeEmail(trimmed);
  }
  if (
    lt <= 0
    || gt !== trimmed.length - 1
    || trimmed.indexOf('<', lt + 1) !== -1
    || trimmed.indexOf('>', gt + 1) !== -1
  ) {
    return null;
  }
  const displayName = trimmed.slice(0, lt);
  if (!displayName.trim() || /[@,;\r\n]/.test(displayName)) return null;
  const inside = trimmed.slice(lt + 1, gt);
  if (!inside || inside !== inside.trim()) return null;
  return normalizeEmail(inside);
}

const TIPOS_CURSO = new Set<string>([...MODELOS, 'confirmacao', 'aviso']);

// JSON.parse conserva só a última chave repetida. No JSON já validado e assinado,
// percorre strings inteiras (inclusive escapes) e separa as chaves de cada objeto.
function chavesAmbiguas(raw: string): boolean {
  const objetos: Set<string>[] = [];
  for (const [token, texto, doisPontos] of raw.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token === '{') objetos.push(new Set());
    else if (token === '}') objetos.pop();
    else if (doisPontos) {
      const chaves = objetos[objetos.length - 1];
      const nome = JSON.parse(texto).trim().toLowerCase();
      if (chaves.has(nome)) return true;
      chaves.add(nome);
    }
  }
  return false;
}

function resolveContext(addr: string | null, cursos: Set<string>, siteSenders: Set<string>, tags: unknown, raw: string): string | null {
  if (!addr) return null;
  if (addr === EMAIL_CURSOS) {
    // Endereço reservado, sem fallback para site ou para um curso chamado "cursos".
    if (siteSenders.has(addr) || cursos.has('cursos') || !cursos.has(CHATGPT)) return null;
    if (!isPlainObject(tags) || tags.curso !== CHATGPT || typeof tags.tipo !== 'string'
        || !TIPOS_CURSO.has(tags.tipo) || Object.values(tags).some(v => typeof v !== 'string')
        || chavesAmbiguas(raw)) return null;
    return 'curso:' + CHATGPT;
  }
  const at = addr.indexOf('@');
  const local = addr.slice(0, at);
  const domain = addr.slice(at + 1);
  if (domain === CURSO_DOMAIN && cursos.has(local)) {
    return `curso:${local}`;
  }
  if (siteSenders.has(addr)) {
    return 'site';
  }
  return null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface ResendWebhookEnv {
  RESEND_HEATING_WEBHOOK_SECRET?: string;
  HEATING_REMETENTES_SITE?: string;
  HEATING_CURSOS?: string;
  TOPIC_ID?: string;
  FORGET_HMAC_KEY: string;
  DB: D1Like;
}

const insertEvento = (curso: boolean) => `INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at, link,
          campanha, mensagem, ua_classe)
          SELECT ?, ?, ?, ?, 'resend', ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM heating_optout WHERE email_hmac = ?)
          ${curso ? 'AND ' + PERMITIDO : ''}
          ON CONFLICT(id) DO NOTHING`;

/** Eventos de contato (sem remetente nem email_id): descadastro e reinscrição no contexto `site`. */
async function handleContato(
  eventType: string,
  occurredAt: string,
  data: Record<string, unknown>,
  svixId: string,
  env: ResendWebhookEnv,
  now: () => number,
): Promise<Response> {
  const email = typeof data.email === 'string' ? normalizeEmail(data.email) : null;
  if (!email) return plain(400, 'email do contato ausente ou inválido');

  let signal: string;
  let ref: string;
  if (eventType === 'contact.topics.updated') {
    const topics = data.topics;
    if (!Array.isArray(topics) || !topics.every((t) => isPlainObject(t) && typeof t.id === 'string')) {
      return plain(400, 'tópicos ausentes ou inválidos');
    }
    const topicId = typeof env.TOPIC_ID === 'string' ? env.TOPIC_ID.trim() : '';
    const doTopico = topicId ? topics.filter((t) => (t as Record<string, unknown>).id === topicId) : [];
    if (doTopico.length === 0) return json(200, { ok: true, ignorado: 'outro_topico' });
    const estados = new Set(doTopico.map((t) => (t as Record<string, unknown>).subscription));
    if (estados.size !== 1) return plain(400, 'tópico repetido com estados diferentes');
    const estado = [...estados][0];
    if (estado === 'opt_out') signal = 'email_descadastro';
    else if (estado === 'opt_in') signal = 'email_reinscricao';
    else return plain(400, 'estado do tópico inválido');
    ref = 'topico';
  } else {
    if (typeof data.unsubscribed !== 'boolean') return plain(400, 'unsubscribed ausente ou inválido');
    signal = data.unsubscribed ? 'email_descadastro' : 'email_reinscricao';
    ref = 'conta';
  }

  try {
    if (ref === 'conta' && signal === 'email_descadastro') {
      // O sync de bloqueio grava o HMAC no D1 antes de descadastrar no Resend: descadastro de email bloqueado é decisão
      // do Gui no CRM, não da pessoa.
      const st = await checkBloqueado(env.DB, email, env.FORGET_HMAC_KEY);
      if (st === 'error') throw new Error('falha ao consultar email_bloqueado');
      if (st === 'bloqueado') return json(200, { ok: true, ignorado: 'bloqueado_no_crm' });
    }
    if (ref === 'conta' && signal === 'email_reinscricao') {
      // `contact.updated` chega em toda alteração do contato: `unsubscribed: false` só vira sinal quando o último estado
      // da conta registrado até o instante do evento é descadastro (uma reinscrição já gravada não se repete).
      const prev = await env.DB
        .prepare(`SELECT signal FROM engagement_events
          WHERE context = 'site' AND email = ? AND occurred_at <= ? AND ref = 'conta'
            AND signal IN ('email_descadastro', 'email_reinscricao')
          ORDER BY occurred_at DESC, recorded_at DESC, id DESC LIMIT 1`)
        .bind(email, occurredAt)
        .first<{ signal: unknown }>();
      if (prev?.signal !== 'email_descadastro') return json(200, { ok: true, ignorado: 'sem_descadastro' });
    }
    const hmac = await heatingOptoutHmac(email, env.FORGET_HMAC_KEY);
    const id = `rs:${await sha256Hex(`${svixId}\n${email}`)}`;
    const recordedAt = new Date(now()).toISOString();
    const res = await env.DB
      .prepare(insertEvento(false))
      .bind(id, 'site', email, signal, ref, occurredAt, recordedAt, null, null, null, null, hmac)
      .run();
    const changes = res?.meta?.changes;
    return json(200, { ok: true, gravados: typeof changes === 'number' && changes > 0 ? changes : 0 });
  } catch (e) {
    console.error(`webhook resend falhou: ${motivo(e)}`);
    return plain(500, 'falha ao gravar evento');
  }
}

export async function handleResendWebhook(
  req: Request,
  env: ResendWebhookEnv,
  now: () => number,
): Promise<Response> {
  if (req.method !== 'POST') return plain(405, 'método não permitido', { allow: 'POST' });

  const secretBytes = parseWebhookSecret(env.RESEND_HEATING_WEBHOOK_SECRET);
  if (!secretBytes) return plain(503, 'webhook não configurado');
  if (!env.FORGET_HMAC_KEY || env.FORGET_HMAC_KEY.length < MIN_SECRET) return plain(500, 'Worker sem configuração');

  const rawBytes = await readBoundedBytes(req, MAX_WEBHOOK_BODY);
  if (rawBytes === null) return plain(413, 'pedido grande demais');

  let rawBody: string;
  try {
    rawBody = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
  } catch {
    return plain(400, 'corpo inválido');
  }

  const svixId = await verifySvixSignature(req.headers, rawBytes, secretBytes, now());
  if (!svixId) return plain(401, 'assinatura inválida');

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return plain(400, 'JSON inválido');
  }
  if (!isPlainObject(payload)) return plain(400, 'JSON inválido');

  const eventType = payload.type;
  if (typeof eventType !== 'string' || eventType.length === 0 || eventType.length > 100) {
    return plain(400, 'tipo ausente ou inválido');
  }

  const signal = EVENT_SIGNALS.get(eventType);
  const contato = CONTACT_EVENTS.has(eventType);
  if (!signal && !contato) return json(200, { ok: true, ignorado: eventType });

  const occurredAt = normalizeIsoUtc(payload.created_at);
  if (!occurredAt) return plain(400, 'data do evento inválida');

  const data = payload.data;
  if (!isPlainObject(data)) return plain(400, 'campo data ausente ou inválido');

  if (contato) return handleContato(eventType, occurredAt, data, svixId, env, now);
  if (!signal) return json(200, { ok: true, ignorado: eventType });

  const siteSenders = parseHeatingSiteSenders(env.HEATING_REMETENTES_SITE);
  const cursos = parseHeatingCursos(env.HEATING_CURSOS, siteSenders);
  const addr = extractFromAddress(data.from);
  const context = resolveContext(addr, cursos, siteSenders, data.tags, rawBody);
  if (!context && addr === EMAIL_CURSOS) {
    console.error('webhook resend: 1 evento ignorado por tags de curso inválidas ou configuração em conflito');
    return json(200, { ok: true, ignorado: 'tags_curso_invalidas' });
  }

  if (eventType === 'email.bounced') {
    if (!isPlainObject(data.bounce) || typeof data.bounce.type !== 'string') {
      return plain(400, 'tipo de devolução ausente ou inválido');
    }
    if (data.bounce.type !== 'Permanent') return json(200, { ok: true, ignorado: 'bounce_temporario' });
  }

  const emailId = data.email_id;
  if (typeof emailId !== 'string' || !REF_RE.test(emailId)) return plain(400, 'email_id inválido');

  const rawTo = data.to;
  let toList: string[];
  if (typeof rawTo === 'string') {
    if (!rawTo.trim()) return plain(400, 'destinatários ausentes ou inválidos');
    toList = [rawTo];
  } else if (Array.isArray(rawTo) && rawTo.length > 0 && rawTo.every((x): x is string => typeof x === 'string')) {
    toList = rawTo;
  } else {
    return plain(400, 'destinatários ausentes ou inválidos');
  }

  // Abertura e clique do email de confirmação da inscrição (tag `tipo=confirmacao`, gravada pelo POST /subscribe) não
  // pontuam: abrir o pedido não é consentimento nem engajamento, e a confirmação já vira a conversão newsletter_confirm.
  if ((eventType === 'email.opened' || eventType === 'email.clicked') && isPlainObject(data.tags) && data.tags.tipo === 'confirmacao') {
    return json(200, { ok: true, ignorado: 'confirmacao' });
  }

  let destino: string | null = null;
  let ua: string | null = null;
  if (eventType === 'email.clicked') {
    if (!isPlainObject(data.click) || typeof data.click.link !== 'string') {
      return plain(400, 'link do clique ausente ou inválido');
    }
    const reason = clickIgnoredReason(data.click.link);
    if (reason) return json(200, { ok: true, ignorado: reason });
    destino = clickDestino(data.click.link);
    ua = uaClasse(data.click.userAgent);
  }
  const campanha = campanhaDe(data.broadcast_id);
  const mensagem = mensagemDe(data.message_id);

  if (!context) {
    console.error('webhook resend: 1 evento ignorado por remetente desconhecido');
    return json(200, { ok: true, ignorado: 'remetente_desconhecido' });
  }

  // Abertura, clique e devolução só valem com um destinatário: com vários, não dá para saber de quem é o evento.
  if ((eventType === 'email.opened' || eventType === 'email.clicked' || eventType === 'email.bounced') && toList.length !== 1) {
    return json(200, { ok: true, ignorado: 'varios_destinatarios' });
  }

  const emails = new Set<string>();
  let invalidCount = 0;
  for (const item of toList) {
    const norm = normalizeEmail(item);
    if (norm) emails.add(norm);
    else invalidCount++;
  }
  if (invalidCount > 0) {
    console.error(`webhook resend: ${invalidCount} destinatário(s) inválido(s) ignorado(s)`);
  }

  const recordedAt = new Date(now()).toISOString();
  let gravados = 0;
  try {
    for (const email of emails) {
      if (context === 'curso:' + CHATGPT && (signal === 'email_bounce' || signal === 'email_spam')) {
        const alvo = signal === 'email_spam' ? await resolverConta(env.DB, email) : email;
        await pararCurso(
          env,
          alvo,
          occurredAt,
          signal === 'email_bounce' ? 'bounced' : 'unsubscribed',
          signal === 'email_spam' ? email : undefined,
          'webhook',
        );
      }
      const hmac = await heatingOptoutHmac(email, env.FORGET_HMAC_KEY);
      const id = `rs:${await sha256Hex(`${svixId}\n${email}`)}`;
      // Checa heating_optout e insere na mesma instrução para eliminar a corrida com a oposição (--optout).
      // O WHERE NOT EXISTS também desambigua o ON CONFLICT no parser do SQLite (INSERT ... SELECT).
      // Só a repetição do id (reentrega do Resend) é ignorada; violação de CHECK continua virando erro 500.
      const guard = context === 'curso:' + CHATGPT ? await guardaCurso(email, env) : [];
      const res = await env.DB
        .prepare(insertEvento(guard.length > 0))
        .bind(id, context, email, signal, emailId, occurredAt, recordedAt, destino, campanha, mensagem, ua, hmac, ...guard)
        .run();
      const changes = res?.meta?.changes;
      if (typeof changes === 'number' && changes > 0) gravados += changes;
    }
  } catch (e) {
    console.error(context === 'site' ? `webhook resend falhou: ${motivo(e)}` : 'webhook resend: falha ao registrar evento de curso');
    return plain(500, 'falha ao gravar evento');
  }

  return json(200, { ok: true, gravados });
}
