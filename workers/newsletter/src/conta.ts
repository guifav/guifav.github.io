// Área logada /conta/ (issue #284, cortes 1, 3, 4 e 5):
//   GET  /conta/perfil        lê o perfil opcional do email do ID token em `user_profiles` (D1)
//   PUT  /conta/perfil        valida e salva o perfil em `user_profiles` (preservando colunas `crm_*`)
//   POST /conta/lgpd-remocao  envia alerta operacional ao Gui via Resend (trava de 1 pedido por 24 h em `lgpd_pedidos`)
//   GET|PUT|DELETE /conta/salvos  lista, salva/atualiza estado de leitura e remove artigos salvos em `saved_articles` (D1)
//   POST /conta/material      envia material por email usando o mesmo fluxo de POST /material (sem Turnstile, #284 corte 4)
//   GET  /conta/materiais     devolve o último download comprovado por material do email do token (#284 corte 4)
//   GET|PUT /conta/emails     lê e atualiza Expert Insights e AI Intelligence Radar ao vivo no Resend (#284 corte 5)
//   GET|POST /conta/certificados              lista certificados e cursos elegíveis, ou emite certificado (#305)
//   PATCH    /conta/certificados/<codigo>     edita nome ou alterna publicação (publico 0/1) (#305)
//   POST     /conta/certificados/<codigo>/publicar  publica o certificado no LinkedIn com limite próprio de corpo (#305)
//
// Regras de segurança comuns a todas as rotas `/conta/*`:
// - CORS restrito a `env.SITE_ORIGIN` (sem credenciais/cookies); `cache-control: no-store` em todas as respostas.
// - Rate limit próprio por IP (`RL_CONTA`), separado de `RL_IP` e `RL_CURSO`.
// - Autenticação via `extractBearer` + `verifyIdToken` RS256 de `src/identidade.ts` (tenant do site, email verificado).
//   O email do titular é extraído exclusivamente do token verificado, nunca do corpo da requisição.
// - Corpo limitado a `CONTA_BODY_MAX` bytes (413 se exceder), exceto `/conta/certificados/<codigo>/publicar` que usa
//   `LINKEDIN_PUBLISH_BODY_MAX` (multipart com PNG até 2 MB), e logs sempre sanitizados via `motivo()` (nunca email).
// - Gravação na conta principal passa pela trava da conta esperada (#350, `src/conta-esperada.ts`). `/conta/material` e
//   `/conta/emails` gravam no próprio email do login, que não muda com a união nem com a separação, e ficam fora dela.
import { extractBearer, verifyIdToken, type IdentidadeDeps } from './identidade.ts';
import { normalizeEmail } from './email.ts';
import { lgpdPedidoHmac } from './forget.ts';
import { motivo, type D1Like } from './conversoes.ts';
import { readBoundedBytes } from './resend-webhook.ts';
import { MIN_SECRET } from './token.ts';
import {
  abrirTrava, condicaoConta, contaId, contaMudou, CORS_HEADERS_CONTA, respostaContaMudou, type Trava,
} from './conta-esperada.ts';
import { handleDeleteSalvos, handleGetSalvos, handlePutSalvos } from './salvos.ts';
import { handleGetContaMateriais, handlePostContaMaterial, type MaterialEnvioDeps, type MaterialEnvioEnv } from './material-envio.ts';
import { handleGetContaEmails, handlePutContaEmails, type ContaEmailsDeps, type ContaEmailsEnv } from './conta-emails.ts';
import {
  emailsDaConta,
  handleDeleteVinculos,
  handleGetVinculos,
  handlePostVinculos,
  handlePostVinculosConfirmar,
  handlePostVinculosPedido,
  resolverConta,
} from './conta-vinculos.ts';
import {
  handleGetContaCertificados,
  handlePatchContaCertificado,
  handlePostContaCertificados,
} from './certificados.ts';
import { handlePostPublicarLinkedin, type LinkedinDeps, type LinkedinEnv } from './linkedin-publicar.ts';

export const CONTA_BODY_MAX = 4096;
export const PROFILE_TEXT_MAX = 200;
export const PROFILE_WEBSITE_MAX = 255;
export const LGPD_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const LGPD_LEASE_MS = 60 * 1000;
export const LGPD_FETCH_TIMEOUT_MS = 30 * 1000;
export const DEFAULT_CONTA_FROM = 'Guilherme Favaron | Conta <conta@guifav.dev>';

const RESEND_EMAILS_URL = 'https://api.resend.com/emails';
const CTRL_RE = /[\u0000-\u001F\u007F]/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HTTP_SCHEME_RE = /^https?:\/\//i;
const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const IPV4_OR_NUM_RE = /^\d+(?:\.\d+)*$/;
const PRIVATE_HOST_SUFFIX_RE = /\.(?:localhost|local|internal|localdomain|arpa|lan|home|intranet|corp)$/;

const CERT_ITEM_RE = /^\/conta\/certificados\/([^/]+)$/;
const CERT_PUBLISH_RE = /^\/conta\/certificados\/([^/]+)\/publicar$/;

export interface ContaEnv extends MaterialEnvioEnv, ContaEmailsEnv, LinkedinEnv {
  CONTACT_FORWARD_TO?: string;
  CONTA_FROM?: string;
  RL_CONTA: { limit(o: { key: string }): Promise<{ success: boolean }> };
}

export interface ContaDeps extends IdentidadeDeps, MaterialEnvioDeps, ContaEmailsDeps, LinkedinDeps {
  /** Prazo máximo do envio ao Resend em POST /conta/lgpd-remocao; sempre limitado estritamente abaixo de LGPD_LEASE_MS. */
  lgpdTimeoutMs?: number;
}

export interface ProfileData {
  email: string;
  name: string;
  role: string;
  company: string;
  company_website: string;
  updated_at: string | null;
}

interface ProfileRow {
  name: string | null;
  role: string | null;
  company: string | null;
  company_website: string | null;
  updated_at: string;
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function cors(origin: string): Record<string, string> {
  return { 'access-control-allow-origin': origin, vary: 'Origin' };
}

function json(status: number, data: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

function plain(status: number, body: string, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

function empty(status: number, extra: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { 'cache-control': 'no-store', ...extra } });
}

function cleanTextField(raw: string): string | null {
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned === '' ? null : cleaned;
}

/**
 * Valida e normaliza o site opcional da empresa como host público (sem esquema, porta, caminho, credenciais nem `www.`
 * redundante). Vazio vira `null`. Rejeita localhost, sufixos internos, IPs literais (IPv4/IPv6) e esquemas não http(s).
 */
export function normalizeCompanyWebsite(raw: string): { ok: true; value: string | null } | { ok: false } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: null };
  if (trimmed.length > PROFILE_WEBSITE_MAX) return { ok: false };
  if (CTRL_RE.test(trimmed) || /\s/.test(trimmed) || trimmed.includes('\\')) return { ok: false };
  if (trimmed.startsWith('//')) return { ok: false };

  let candidate: string;
  if (HTTP_SCHEME_RE.test(trimmed)) {
    candidate = trimmed;
  } else if (SCHEME_RE.test(trimmed)) {
    return { ok: false };
  } else {
    candidate = `https://${trimmed}`;
  }

  let u: URL;
  try {
    u = new URL(candidate);
  } catch {
    return { ok: false };
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false };
  if (u.username || u.password || u.port) return { ok: false };

  const host = u.hostname.toLowerCase();
  if (!host || host.length > 253 || host.startsWith('.') || host.endsWith('.')) return { ok: false };
  if (host.startsWith('[') || host.includes(':')) return { ok: false };
  if (IPV4_OR_NUM_RE.test(host)) return { ok: false };
  if (host === 'localhost' || PRIVATE_HOST_SUFFIX_RE.test(host)) return { ok: false };

  const labels = host.split('.');
  if (labels.length < 2) return { ok: false };
  for (const label of labels) {
    if (!HOST_LABEL_RE.test(label)) return { ok: false };
  }
  if (!TLD_RE.test(labels[labels.length - 1])) return { ok: false };

  const normalized = labels.length >= 3 && labels[0] === 'www' ? labels.slice(1).join('.') : host;
  if (normalized.length > PROFILE_WEBSITE_MAX) return { ok: false };
  return { ok: true, value: normalized };
}

function lgpdAlertEmail(emails: string[]): { subject: string; text: string; html: string } {
  const titularEmail = emails[0];
  const todosText = emails.length > 1 ? [`Emails da conta: ${emails.join(', ')}`] : [];
  const todosHtml = emails.length > 1
    ? `<p style="margin:0 0 8px;font-size:15px;line-height:1.5"><strong>Emails da conta:</strong> ${esc(emails.join(', '))}</p>\n`
    : '';
  const subject = 'Pedido de remoção de dados (LGPD) em guifav.dev';
  const text = [
    'Pedido de remoção de dados recebido pela área logada (/conta/).',
    '',
    `Titular: ${titularEmail}`,
    ...todosText,
    'Prazo legal (LGPD): até 15 dias.',
    '',
    'Passos operacionais na KVM:',
    '1. Apagar dados e certificados de cursos antes do --forget (se aplicável, para cada curso do titular):',
    '   printf \'%s\\n\' "$EMAIL" | python3 blog-src/scripts/heating_sync.py --forget-curso sutskever-30 --apply',
    '   printf \'%s\\n\' "$EMAIL" | python3 blog-src/scripts/heating_sync.py --forget-curso chatgpt-no-dia-a-dia --apply',
    '2. Apagar dados do site (perfil, artigos salvos, conversões, heating, identidades, fila GA4 e vínculos):',
    '   printf \'%s\\n\' "$EMAIL" | python3 blog-src/scripts/conversoes_sync.py --forget --apply',
    '3. Conferir descadastro no Resend e limpeza no CRM, e confirmar por email ao titular.',
  ].join('\n');
  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:24px;background:#f6f6f4;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1a1a1a">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;padding:28px">
<p style="margin:0 0 16px;font-size:16px;line-height:1.5">Pedido de remoção de dados recebido pela área logada (<code>/conta/</code>).</p>
<p style="margin:0 0 8px;font-size:15px;line-height:1.5"><strong>Titular:</strong> ${esc(titularEmail)}</p>
${todosHtml}<p style="margin:0 0 18px;font-size:15px;line-height:1.5"><strong>Prazo legal (LGPD):</strong> até 15 dias.</p>
<p style="margin:0 0 8px;font-size:14px;font-weight:600">Passos operacionais na KVM:</p>
<ol style="margin:0;padding-left:20px;font-size:14px;line-height:1.6">
<li>Dados e certificados de cursos antes do <code>--forget</code> (se aplicável, para cada curso do titular):<br><code>printf '%s\\n' "$EMAIL" | python3 blog-src/scripts/heating_sync.py --forget-curso sutskever-30 --apply</code><br><code>printf '%s\\n' "$EMAIL" | python3 blog-src/scripts/heating_sync.py --forget-curso chatgpt-no-dia-a-dia --apply</code></li>
<li>Dados do site (perfil, artigos salvos, conversões, heating, identidades, fila GA4 e vínculos):<br><code>printf '%s\\n' "$EMAIL" | python3 blog-src/scripts/conversoes_sync.py --forget --apply</code></li>
<li>Conferir descadastro no Resend e limpeza no CRM, e confirmar por email ao titular.</li>
</ol>
</div>
</body></html>`;
  return { subject, text, html };
}

async function handleGetPerfil(email: string, conta: string, env: ContaEnv, h: Record<string, string>): Promise<Response> {
  try {
    const row = await env.DB
      .prepare('SELECT name, role, company, company_website, updated_at FROM user_profiles WHERE email = ?')
      .bind(email)
      .first<ProfileRow>();
    const data: ProfileData & { conta: string } = {
      email,
      conta,
      name: row?.name ?? '',
      role: row?.role ?? '',
      company: row?.company ?? '',
      company_website: row?.company_website ?? '',
      updated_at: row?.updated_at ?? null,
    };
    return json(200, data, h);
  } catch (e) {
    console.error(`conta/perfil não lido: ${motivo(e)}`);
    return json(500, { ok: false, erro: 'Falha ao carregar o perfil.' }, h);
  }
}

async function handlePutPerfil(
  req: Request,
  rawBody: Uint8Array,
  email: string,
  trava: Trava,
  env: ContaEnv,
  deps: IdentidadeDeps,
  h: Record<string, string>,
): Promise<Response> {
  const ct = (req.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
  if (ct !== 'application/json') {
    return json(400, { ok: false, erro: 'Envie os dados do perfil em JSON.' }, h);
  }

  let bodyText: string;
  try {
    bodyText = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
  } catch {
    return json(400, { ok: false, erro: 'Corpo da requisição inválido.' }, h);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return json(400, { ok: false, erro: 'JSON inválido.' }, h);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return json(400, { ok: false, erro: 'JSON inválido.' }, h);
  }
  const obj = parsed as Record<string, unknown>;

  const textFields: Array<{ key: 'name' | 'role' | 'company'; label: string }> = [
    { key: 'name', label: 'Nome' },
    { key: 'role', label: 'Cargo' },
    { key: 'company', label: 'Empresa' },
  ];
  const values: Record<'name' | 'role' | 'company', string | null> = { name: null, role: null, company: null };

  for (const { key, label } of textFields) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    const raw = obj[key];
    if (typeof raw !== 'string') {
      return json(400, { ok: false, erro: `O campo ${label} precisa ser texto.` }, h);
    }
    const cleaned = cleanTextField(raw);
    if (cleaned !== null && cleaned.length > PROFILE_TEXT_MAX) {
      return json(400, { ok: false, erro: `O campo ${label} pode ter no máximo ${PROFILE_TEXT_MAX} caracteres.` }, h);
    }
    values[key] = cleaned;
  }

  let companyWebsite: string | null = null;
  if (Object.prototype.hasOwnProperty.call(obj, 'company_website')) {
    const rawSite = obj.company_website;
    if (typeof rawSite !== 'string') {
      return json(400, { ok: false, erro: 'O campo Site da empresa precisa ser texto.' }, h);
    }
    const siteRes = normalizeCompanyWebsite(rawSite);
    if (!siteRes.ok) {
      return json(400, { ok: false, erro: 'Informe um site público válido (por exemplo, empresa.com.br) ou deixe em branco.' }, h);
    }
    companyWebsite = siteRes.value;
  }

  const updatedAt = new Date(deps.now()).toISOString();
  let principal = email;
  const naConta = condicaoConta(trava);
  try {
    for (let tentativa = 0; tentativa < 3; tentativa++) {
      const res = await env.DB
        .prepare(
          `INSERT INTO user_profiles (email, name, role, company, company_website, updated_at)
           SELECT ?, ?, ?, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM conta_email WHERE email = ?) AND ${naConta.sql}
           ON CONFLICT(email) DO UPDATE SET
             name = excluded.name,
             role = excluded.role,
             company = excluded.company,
             company_website = excluded.company_website,
             updated_at = excluded.updated_at`,
        )
        .bind(principal, values.name, values.role, values.company, companyWebsite, updatedAt, principal, ...naConta.args)
        .run();
      if ((res?.meta?.changes ?? 0) > 0) {
        const data: ProfileData = {
          email: principal,
          name: values.name ?? '',
          role: values.role ?? '',
          company: values.company ?? '',
          company_website: companyWebsite ?? '',
          updated_at: updatedAt,
        };
        return json(200, data, h);
      }
      if (await contaMudou(env.DB, trava)) return respostaContaMudou(h);
      const atual = await resolverConta(env.DB, principal);
      if (atual !== principal && tentativa < 2) {
        principal = atual;
        continue;
      }
      throw new Error('nenhuma linha gravada em user_profiles');
    }
    throw new Error('principal alterado repetidamente ao gravar perfil');
  } catch (e) {
    console.error(`conta/perfil não gravado: ${motivo(e)}`);
    return json(500, { ok: false, erro: 'Falha ao salvar o perfil.' }, h);
  }
}

async function isConcurrentIdempotent409(res: Response): Promise<boolean> {
  try {
    const raw = await readBoundedBytes(res, CONTA_BODY_MAX);
    if (!raw) {
      await res.body?.cancel().catch(() => {});
      return false;
    }
    if (raw.byteLength === 0) return false;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    const parsed: unknown = JSON.parse(text);
    return (
      typeof parsed === 'object'
      && parsed !== null
      && !Array.isArray(parsed)
      && (parsed as { name?: unknown }).name === 'concurrent_idempotent_requests'
    );
  } catch {
    return false;
  }
}

async function handlePostLgpdRemocao(
  rawBody: Uint8Array,
  email: string,
  trava: Trava,
  env: ContaEnv,
  deps: ContaDeps,
  h: Record<string, string>,
): Promise<Response> {
  if (rawBody.byteLength > 0) {
    let bodyText: string;
    try {
      bodyText = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
    } catch {
      return json(400, { ok: false, erro: 'Corpo da requisição inválido.' }, h);
    }
    if (bodyText.trim() !== '') {
      try {
        const parsed: unknown = JSON.parse(bodyText);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          return json(400, { ok: false, erro: 'JSON inválido.' }, h);
        }
      } catch {
        return json(400, { ok: false, erro: 'JSON inválido.' }, h);
      }
    }
  }

  const destino = env.CONTACT_FORWARD_TO ? normalizeEmail(env.CONTACT_FORWARD_TO) : null;
  const from = (env.CONTA_FROM ?? DEFAULT_CONTA_FROM).trim();
  if (!env.FORGET_HMAC_KEY || env.FORGET_HMAC_KEY.length < MIN_SECRET || !env.RESEND_API_KEY || !destino || !from) {
    console.error('conta/lgpd-remocao sem configuração');
    return json(500, { ok: false, erro: 'Serviço temporariamente indisponível.' }, h);
  }

  let emailsConta: string[];
  try {
    emailsConta = await emailsDaConta(env.DB, email);
  } catch (e) {
    console.error(`conta/lgpd-remocao vínculos falhou: ${motivo(e)}`);
    return json(500, { ok: false, erro: 'Falha ao processar o pedido.' }, h);
  }

  const nowMs = deps.now();
  const cutoffIso = new Date(nowMs - LGPD_COOLDOWN_MS).toISOString();
  const leaseIso = new Date(nowMs - LGPD_COOLDOWN_MS + LGPD_LEASE_MS).toISOString();
  const emailHmac = await lgpdPedidoHmac(email, env.FORGET_HMAC_KEY);

  // Adquire atomicamente um lease curto de 60 s no D1 (nunca a trava de 24 h) antes de chamar o Resend:
  // barra pedidos simultâneos entre isolates e na virada do dia UTC, mas em falha do Resend (mesmo se o DELETE
  // de liberação falhar) expira sozinho em 60 s sem prender o titular por 24 h.
  // O pedido vale a partir deste lease, e é nele que a trava da conta esperada (#350) é conferida.
  const naConta = condicaoConta(trava);
  let changes: number | undefined;
  let mudou = false;
  try {
    const res = await env.DB
      .prepare(`INSERT INTO lgpd_pedidos (email_hmac, pedido_em)
        SELECT ?, ? WHERE ${naConta.sql}
        ON CONFLICT(email_hmac) DO UPDATE SET pedido_em = excluded.pedido_em
        WHERE lgpd_pedidos.pedido_em <= ?`)
      .bind(emailHmac, leaseIso, ...naConta.args, cutoffIso)
      .run();
    changes = res?.meta?.changes;
    if (changes === 0) mudou = await contaMudou(env.DB, trava);
  } catch (e) {
    console.error(`conta/lgpd-remocao lease falhou: ${motivo(e)}`);
    return json(500, { ok: false, erro: 'Falha ao processar o pedido.' }, h);
  }
  if (typeof changes !== 'number') {
    console.error('conta/lgpd-remocao sem contagem de linhas do D1');
    return json(500, { ok: false, erro: 'Falha ao processar o pedido.' }, h);
  }
  if (mudou) return respostaContaMudou(h);
  if (changes === 0) {
    return json(429, {
      ok: false,
      erro: 'Você já enviou um pedido de remoção nas últimas 24 horas. Aguarde antes de enviar outro.',
    }, h);
  }

  // Idempotency-Key estável por titular (`lgpd-<32 hex>`) e payload sem data variável: o Resend guarda a chave
  // por 24 h exatamente, cobrindo toda a janela do cooldown inclusive na virada do dia UTC (23:59 -> 00:00) sem
  // risco de 409 invalid_idempotent_request. O prazo do envio é limitado estritamente abaixo de LGPD_LEASE_MS.
  const rawTimeout = deps.lgpdTimeoutMs ?? LGPD_FETCH_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.max(1, Math.min(Math.floor(rawTimeout), LGPD_LEASE_MS - 1))
    : LGPD_FETCH_TIMEOUT_MS;

  const mail = lgpdAlertEmail(emailsConta);
  let outcome: 'sent' | 'concurrent' | 'failed' = 'failed';
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const sendAttempt = (async (): Promise<{ outcome: 'sent' | 'concurrent' | 'failed'; status?: number }> => {
      const res = await deps.fetch(RESEND_EMAILS_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.RESEND_API_KEY}`,
          'content-type': 'application/json',
          'Idempotency-Key': `lgpd-${emailHmac.slice(0, 32)}`,
        },
        body: JSON.stringify({
          from,
          to: [destino],
          subject: mail.subject,
          html: mail.html,
          text: mail.text,
        }),
        signal: ac.signal,
      });
      if (res.ok) return { outcome: 'sent' };
      if (res.status === 409 && (await isConcurrentIdempotent409(res))) return { outcome: 'concurrent' };
      return { outcome: 'failed', status: res.status };
    })();
    // Evita rejeição sem tratamento se o fetch ou a leitura do corpo falhar depois que o prazo já estourou.
    sendAttempt.catch(() => {});
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ac.abort();
        reject(new Error(`tempo esgotado (${timeoutMs} ms)`));
      }, timeoutMs);
    });
    const resOutcome = await Promise.race([sendAttempt, timeoutPromise]);
    outcome = resOutcome.outcome;
    if (outcome === 'failed' && resOutcome.status !== undefined) {
      console.error(`conta/lgpd-remocao envio falhou: HTTP ${resOutcome.status}`);
    }
  } catch (e) {
    console.error(`conta/lgpd-remocao envio falhou: ${motivo(e)}`);
  } finally {
    clearTimeout(timer);
  }

  if (outcome === 'concurrent') {
    // Outro pedido com a mesma Idempotency-Key ainda está em andamento no Resend: não promove para 24 h
    // (quem promove é o pedido original ao confirmar 2xx) e mantém o lease curto de 60 s para evitar
    // novas chamadas enquanto o original termina (expirando sozinho em 60 s se o original falhar).
    return json(429, {
      ok: false,
      erro: 'Você já enviou um pedido de remoção nas últimas 24 horas. Aguarde antes de enviar outro.',
    }, h);
  }

  if (outcome === 'failed') {
    try {
      await env.DB
        .prepare('DELETE FROM lgpd_pedidos WHERE email_hmac = ? AND pedido_em = ?')
        .bind(emailHmac, leaseIso)
        .run();
    } catch (e) {
      console.error(`conta/lgpd-remocao liberação do lease falhou: ${motivo(e)}`);
    }
    return json(502, {
      ok: false,
      erro: 'Não foi possível enviar seu pedido agora. Tente novamente em alguns minutos ou escreva para contact@guifav.dev.',
    }, h);
  }

  // Somente após 2xx do Resend promove o lease curto para a trava real de 24 h (monotônica), usando o instante
  // pós-resposta (`Math.max(nowMs, deps.now())`) para que o D1 nunca libere antes do vencimento da chave de 24 h no
  // Resend sob latência positiva. Se essa escrita posterior falhar no D1, o alerta já foi enviado e a Idempotency-Key
  // de 24 h protege contra duplicata, então logamos o erro sanitizado (sem email) e respondemos 200.
  const promotedIso = new Date(Math.max(nowMs, deps.now())).toISOString();
  try {
    await env.DB
      .prepare(`INSERT INTO lgpd_pedidos (email_hmac, pedido_em)
        VALUES (?, ?)
        ON CONFLICT(email_hmac) DO UPDATE SET pedido_em = excluded.pedido_em
        WHERE lgpd_pedidos.pedido_em < excluded.pedido_em`)
      .bind(emailHmac, promotedIso)
      .run();
  } catch (e) {
    console.error(`conta/lgpd-remocao trava não gravada: ${motivo(e)}`);
  }

  return json(200, {
    ok: true,
    mensagem: 'Pedido recebido. Você receberá a confirmação por email em até 15 dias.',
  }, h);
}

export async function handleConta(
  req: Request,
  env: ContaEnv,
  deps: ContaDeps,
): Promise<Response> {
  const pathname = new URL(req.url).pathname;
  const origin = req.headers.get('origin');

  if (req.method === 'OPTIONS') {
    if (origin !== env.SITE_ORIGIN) return plain(403, 'origem não permitida');
    return empty(204, {
      ...cors(env.SITE_ORIGIN),
      'access-control-allow-methods': 'GET, PUT, POST, PATCH, DELETE',
      'access-control-allow-headers': CORS_HEADERS_CONTA,
      'access-control-max-age': '600',
    });
  }

  const certPublishMatch = CERT_PUBLISH_RE.exec(pathname);
  const certItemMatch = certPublishMatch ? null : CERT_ITEM_RE.exec(pathname);

  if (pathname === '/conta/perfil' && req.method !== 'GET' && req.method !== 'PUT') {
    return plain(405, 'método não permitido', { allow: 'GET, PUT, OPTIONS' });
  }
  if (pathname === '/conta/lgpd-remocao' && req.method !== 'POST') {
    return plain(405, 'método não permitido', { allow: 'POST, OPTIONS' });
  }
  if (pathname === '/conta/salvos' && req.method !== 'GET' && req.method !== 'PUT' && req.method !== 'DELETE') {
    return plain(405, 'método não permitido', { allow: 'GET, PUT, DELETE, OPTIONS' });
  }
  if (pathname === '/conta/material' && req.method !== 'POST') {
    return plain(405, 'método não permitido', { allow: 'POST, OPTIONS' });
  }
  if (pathname === '/conta/materiais' && req.method !== 'GET') {
    return plain(405, 'método não permitido', { allow: 'GET, OPTIONS' });
  }
  if (pathname === '/conta/emails' && req.method !== 'GET' && req.method !== 'PUT') {
    return plain(405, 'método não permitido', { allow: 'GET, PUT, OPTIONS' });
  }
  if (pathname === '/conta/certificados' && req.method !== 'GET' && req.method !== 'POST') {
    return plain(405, 'método não permitido', { allow: 'GET, POST, OPTIONS' });
  }
  if (certItemMatch && req.method !== 'PATCH') {
    return plain(405, 'método não permitido', { allow: 'PATCH, OPTIONS' });
  }
  if (certPublishMatch && req.method !== 'POST') {
    return plain(405, 'método não permitido', { allow: 'POST, OPTIONS' });
  }
  if (pathname === '/conta/vinculos' && req.method !== 'GET' && req.method !== 'POST' && req.method !== 'DELETE') {
    return plain(405, 'método não permitido', { allow: 'GET, POST, DELETE, OPTIONS' });
  }
  if (pathname === '/conta/vinculos/pedido' && req.method !== 'POST') {
    return plain(405, 'método não permitido', { allow: 'POST, OPTIONS' });
  }
  if (pathname === '/conta/vinculos/confirmar' && req.method !== 'POST') {
    return plain(405, 'método não permitido', { allow: 'POST, OPTIONS' });
  }

  if (origin !== env.SITE_ORIGIN) return plain(403, 'origem não permitida');
  const h = cors(env.SITE_ORIGIN);

  const ip = req.headers.get('cf-connecting-ip') ?? 'desconhecido';
  if (!(await env.RL_CONTA.limit({ key: ip })).success) {
    return json(429, { ok: false, erro: 'Muitas requisições. Tente novamente em instantes.' }, h);
  }

  let rawBody: Uint8Array = new Uint8Array(0);
  if ((req.method === 'PUT' || req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE') && !certPublishMatch) {
    const bounded = await readBoundedBytes(req, CONTA_BODY_MAX);
    if (bounded === null) {
      return json(413, { ok: false, erro: 'Corpo da requisição grande demais.' }, h);
    }
    rawBody = bounded;
  }

  const token = extractBearer(req.headers.get('authorization'));
  if (!token) {
    console.error('conta recusada: authorization_ausente');
    return json(401, { ok: false, erro: 'Sessão inválida ou expirada.' }, h);
  }
  const v = await verifyIdToken(token, deps);
  if (!v.ok) {
    console.error(`conta recusada: ${v.reason}`);
    return json(401, { ok: false, erro: 'Sessão inválida ou expirada.' }, h);
  }

  if (pathname === '/conta/material') {
    return handlePostContaMaterial(req, rawBody, v.email, env, deps, h);
  }
  if (pathname === '/conta/materiais') {
    return handleGetContaMateriais(v.email, env.DB, h);
  }
  if (pathname === '/conta/emails') {
    if (req.method === 'GET') return handleGetContaEmails(v.email, env, deps, h);
    return handlePutContaEmails(req, rawBody, v.email, env, deps, h);
  }

  let principal: string;
  let conta = '';
  let trava: Trava = null;
  try {
    principal = await resolverConta(env.DB, v.email);
    if (req.method === 'GET') {
      conta = await contaId(principal, env.FORGET_HMAC_KEY);
    } else {
      const aberta = await abrirTrava(req, v.email, principal, env.FORGET_HMAC_KEY);
      if (aberta === false) return respostaContaMudou(h);
      trava = aberta;
    }
  } catch (e) {
    console.error(`conta resolverConta falhou: ${motivo(e)}`);
    return json(500, { ok: false, erro: 'Falha ao carregar os dados da conta.' }, h);
  }

  if (pathname === '/conta/perfil') {
    if (req.method === 'GET') return handleGetPerfil(principal, conta, env, h);
    return handlePutPerfil(req, rawBody, principal, trava, env, deps, h);
  }
  if (pathname === '/conta/salvos') {
    if (req.method === 'GET') return handleGetSalvos(principal, conta, env.DB, h);
    if (req.method === 'PUT') return handlePutSalvos(req, rawBody, principal, trava, env.DB, deps.now(), h);
    return handleDeleteSalvos(req, rawBody, principal, trava, env.DB, h);
  }
  if (pathname === '/conta/vinculos') {
    if (req.method === 'GET') return handleGetVinculos(principal, v.email, conta, env.DB, h);
    if (req.method === 'POST') return handlePostVinculos(req, rawBody, principal, trava, env, deps, h);
    return handleDeleteVinculos(req, rawBody, principal, trava, env.DB, new Date(deps.now()).toISOString(), h);
  }
  if (pathname === '/conta/vinculos/pedido') {
    return handlePostVinculosPedido(req, rawBody, principal, env, deps, h);
  }
  if (pathname === '/conta/vinculos/confirmar') {
    return handlePostVinculosConfirmar(req, rawBody, principal, trava, env, deps, h);
  }
  if (pathname === '/conta/certificados') {
    if (req.method === 'GET') return handleGetContaCertificados(principal, conta, env, h);
    return handlePostContaCertificados(req, rawBody, principal, trava, env, deps, h);
  }
  if (certItemMatch) {
    return handlePatchContaCertificado(req, rawBody, certItemMatch[1], principal, trava, env, h);
  }
  if (certPublishMatch) {
    return handlePostPublicarLinkedin(req, certPublishMatch[1], principal, env, deps, h);
  }
  return handlePostLgpdRemocao(rawBody, principal, trava, env, deps, h);
}
