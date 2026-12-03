// Respostas aos emails, corte D (issue #253, épico #197). Email Worker na rota de `contact@guifav.dev`, o `reply_to`
// dos disparos: encaminha primeiro, sem alterar a mensagem, para o destino de hoje (`CONTACT_FORWARD_TO`, endereço já
// verificado no Email Routing) e só depois registra a resposta. Falha no registro nunca impede o encaminhamento.
//
// O registro guarda só metadados: o remetente (cabeçalho From, normalizado), o instante de chegada, o Message-ID do
// envio respondido (`mensagem`, lido de `In-Reply-To`/`References`) e o disparo dele (`campanha`). Nunca assunto, corpo
// ou anexos: o Worker não lê o conteúdo da mensagem. Grava `email_respondido` (origem `resposta`, contexto `site`) só
// quando a mensagem responde a um envio do site já registrado pelo webhook do Resend; email novo para o contato, resposta
// automática (férias, sistema) e lista de discussão não contam. Respeita `heating_optout` na mesma instrução do INSERT.
import { normalizeEmail } from './email.ts';
import { heatingOptoutHmac } from './forget.ts';
import type { D1Like } from './conversoes.ts';

export interface EmailMensagem {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  forward(rcptTo: string, headers?: Headers): Promise<unknown>;
}

export interface RespostaEnv {
  CONTACT_FORWARD_TO?: string;
  FORGET_HMAC_KEY: string;
  DB: D1Like;
}

export type RespostaResultado =
  | 'gravado'
  | 'com_oposicao'
  | 'ja_gravado'
  | 'resposta_automatica'
  | 'sem_remetente'
  | 'nao_responde_envio'
  | 'falha_registro';

const MENSAGEM_RE = /^<[!-~]{1,298}>$/;
const ID_NO_CABECALHO_RE = /<[^<>\s]{1,298}>/g;
const MAX_IDS = 20;
const PRECEDENCIA_AUTOMATICA = new Set(['bulk', 'junk', 'list', 'auto_reply']);

function mensagemValida(id: string): boolean {
  return MENSAGEM_RE.test(id) && id.slice(1, -1).includes('@'); // 3 a 300 caracteres pelo MENSAGEM_RE; com `@`, 5 ou mais
}

/** Message-IDs citados em `In-Reply-To` e `References`, na ordem (In-Reply-To primeiro), sem repetição, no máximo 20. */
export function idsRespondidos(headers: Headers): string[] {
  const out: string[] = [];
  for (const nome of ['in-reply-to', 'references']) {
    const v = headers.get(nome) ?? '';
    for (const m of v.matchAll(ID_NO_CABECALHO_RE)) {
      const id = m[0];
      if (mensagemValida(id) && !out.includes(id)) out.push(id);
      if (out.length >= MAX_IDS) return out;
    }
  }
  return out;
}

/** Resposta automática ou de lista (RFC 3834 e cabeçalhos usuais): não é uma pessoa respondendo. */
export function respostaAutomatica(headers: Headers): boolean {
  const auto = (headers.get('auto-submitted') ?? '').toLowerCase(); // Headers já tira os espaços das pontas
  if (auto && auto !== 'no') return true;
  if (headers.has('x-autoreply') || headers.has('x-autorespond') || headers.has('list-id')) return true;
  const prec = (headers.get('precedence') ?? '').trim().toLowerCase();
  return PRECEDENCIA_AUTOMATICA.has(prec);
}

/** Endereço do cabeçalho From: `endereco` ou `Nome <endereco>`, com um único par `<>` no fim. */
export function remetenteDe(raw: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim();
  const lt = s.lastIndexOf('<');
  if (lt === -1) return normalizeEmail(s); // vírgula, espaço e `<>` não passam no normalizeEmail
  if (!s.endsWith('>') || s.indexOf('<') !== lt || s.indexOf('>') !== s.length - 1) return null;
  return normalizeEmail(s.slice(lt + 1, -1));
}

async function sha256Hex(s: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...h].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isoMs(ms: number): string {
  return new Date(ms).toISOString();
}

const ENVIO_RESPONDIDO = (n: number) => `SELECT mensagem, campanha FROM engagement_events
  WHERE source = 'resend' AND context = 'site' AND mensagem IN (${Array(n).fill('?').join(', ')})
  ORDER BY (campanha IS NULL), occurred_at DESC LIMIT 1`;

const INSERT_RESPOSTA = `INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at,
    campanha, mensagem)
  SELECT ?, 'site', ?, 'email_respondido', 'resposta', NULL, ?, ?, ?, ?
  WHERE NOT EXISTS (SELECT 1 FROM heating_optout WHERE email_hmac = ?)
  ON CONFLICT(id) DO NOTHING`;

/** Registra a resposta (só metadados). Nunca lança: erro vira `falha_registro` com log sem email. */
export async function registrarResposta(msg: EmailMensagem, env: RespostaEnv, agora: number): Promise<RespostaResultado> {
  try {
    if (respostaAutomatica(msg.headers)) return 'resposta_automatica';
    const email = remetenteDe(msg.headers.get('from'));
    if (!email) return 'sem_remetente';
    const ids = idsRespondidos(msg.headers);
    if (ids.length === 0) return 'nao_responde_envio';
    const envio = await env.DB.prepare(ENVIO_RESPONDIDO(ids.length)).bind(...ids)
      .first<{ mensagem: string; campanha: string | null }>();
    if (!envio) return 'nao_responde_envio';
    const propria = (msg.headers.get('message-id') ?? '').trim();
    const chave = mensagemValida(propria) ? propria : `${msg.headers.get('date') ?? ''}\n${ids[0]}`;
    const id = `rp:${await sha256Hex(`${chave}\n${email}`)}`;
    const ja = await env.DB.prepare('SELECT 1 AS n FROM engagement_events WHERE id = ?').bind(id).first();
    if (ja) return 'ja_gravado';
    const instante = isoMs(agora);
    const r = await env.DB.prepare(INSERT_RESPOSTA)
      .bind(id, email, instante, instante, envio.campanha, envio.mensagem, await heatingOptoutHmac(email, env.FORGET_HMAC_KEY))
      .run();
    return (r.meta?.changes ?? 0) > 0 ? 'gravado' : 'com_oposicao';
  } catch {
    console.error('resposta: falha ao registrar (encaminhamento já feito)');
    return 'falha_registro';
  }
}

/**
 * Entrada do Email Worker: encaminha e depois registra. Sem `CONTACT_FORWARD_TO` válido, lança antes de qualquer coisa
 * (o Cloudflare devolve erro temporário ao remetente em vez de perder a mensagem). Falha no encaminhamento também lança,
 * sem registrar nada.
 */
export async function handleEmail(msg: EmailMensagem, env: RespostaEnv, agora: () => number): Promise<RespostaResultado> {
  const destino = env.CONTACT_FORWARD_TO ? normalizeEmail(env.CONTACT_FORWARD_TO) : null;
  if (!destino) throw new Error('CONTACT_FORWARD_TO ausente ou inválido');
  await msg.forward(destino);
  const resultado = await registrarResposta(msg, env, agora());
  console.log(`resposta: ${resultado}`);
  return resultado;
}
