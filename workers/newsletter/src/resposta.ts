// Respostas aos emails (#253, #321). Encaminha a mensagem inteira antes de
// consultar o D1. Só o envio original registrado pelo webhook define o contexto.
// Assunto, corpo, anexos e cabeçalhos crus ficam fora do registro.
import { EMAIL_CURSOS, guardaCurso, PERMITIDO } from './curso-estado.ts';
import { sha256Hex, type D1Like } from './conversoes.ts';
import { normalizeEmail } from './email.ts';
import { heatingOptoutHmac } from './forget.ts';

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

// Message-ID como o webhook grava (`mensagemDe`) e o CHECK da 0020 aceita: ASCII visível sem `<>` internos, com `@`
// e algo dos dois lados, de 5 a 300 caracteres.
const MENSAGEM_RE = /^<[!-;=?-~]+@[!-;=?-~]+>$/;
const ID_NO_CABECALHO_RE = /<[^<>\s]{1,298}>/g;
const MAX_IDS = 20;
const PRECEDENCIA_AUTOMATICA = new Set(['bulk', 'junk', 'list', 'auto_reply', 'auto-reply']);

function mensagemValida(id: string): boolean {
  return id.length <= 300 && MENSAGEM_RE.test(id); // o padrão já exige 5 ou mais (`<a@b>`)
}

/** IDs distintos em ordem, primeiro In-Reply-To, depois References. */
export function idsRespondidos(headers: Headers, limite = MAX_IDS): string[] {
  const out: string[] = [];
  for (const nome of ['in-reply-to', 'references']) {
    const v = headers.get(nome) ?? '';
    for (const m of v.matchAll(ID_NO_CABECALHO_RE)) {
      const id = m[0];
      if (mensagemValida(id) && !out.includes(id)) out.push(id);
      if (out.length >= limite) return out;
    }
  }
  return out;
}

/**
 * Resposta automática, aviso de entrega ou mensagem de lista (RFC 3834, RFC 6522 e cabeçalhos usuais): não é uma pessoa
 * respondendo. Cabeçalhos repetidos chegam juntos, separados por vírgula, e cada valor conta.
 */
export function respostaAutomatica(headers: Headers, envelopeFrom = 'x'): boolean {
  const env = envelopeFrom.trim();
  if (env === '' || env === '<>') return true; // remetente nulo: aviso de entrega ou resposta automática (RFC 3834 §3.3)
  const autos = (headers.get('auto-submitted') ?? '').toLowerCase().split(',').map((v) => v.trim()).filter(Boolean);
  if (autos.some((v) => v !== 'no')) return true;
  if (headers.has('x-autoreply') || headers.has('x-autorespond') || headers.has('list-id')) return true;
  if (/^\s*multipart\/report\b/i.test(headers.get('content-type') ?? '')) return true; // DSN e confirmação de leitura
  const precs = (headers.get('precedence') ?? '').toLowerCase().split(',').map((v) => v.trim());
  return precs.some((v) => PRECEDENCIA_AUTOMATICA.has(v));
}

/** Endereço do cabeçalho From: `endereco` ou `Nome <endereco>`, com um único par `<>` no fim. */
export function remetenteDe(raw: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim();
  const lt = s.lastIndexOf('<');
  if (lt === -1) return normalizeEmail(s); // vírgula, espaço e `<>` não passam no normalizeEmail
  if (!s.endsWith('>') || s.indexOf('<') !== lt || s.indexOf('>') !== s.length - 1) return null;
  // Nome de exibição com `@`, `,` ou `;` é sinal de vários endereços (`a@x.com, Nome <b@y.com>`). Recusa também quando
  // vem entre aspas (`"Sobrenome, Nome" <b@y.com>`): escolha conservadora, a mensagem é encaminhada e só não pontua.
  if (/[@,;]/.test(s.slice(0, lt))) return null;
  return normalizeEmail(s.slice(lt + 1, -1));
}

// A busca pelos IDs (índice de mensagem), a checagem de permissão e a gravação
// veem a mesma versão do banco. O contexto vale para todos os IDs citados.
// Verificamos colisões só no primeiro ID conhecido, sem pular para o próximo.
const INSERT_RESPOSTA = `WITH citadas AS (
    SELECT mensagem, context, email, ref, campanha, occurred_at, ids.key AS ordem
    FROM json_each(?) AS ids CROSS JOIN engagement_events AS ev
    WHERE ev.source = 'resend' AND ev.mensagem = ids.value
  ), envio AS (
    SELECT mensagem, context, email, ref, campanha FROM citadas
    ORDER BY ordem, (campanha IS NULL), occurred_at DESC LIMIT 1
  )
  INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at, campanha, mensagem)
  SELECT ?, context, ?, 'email_respondido', 'resposta', NULL, ?, ?, campanha, mensagem
  FROM envio
  WHERE NOT EXISTS (SELECT 1 FROM heating_optout WHERE email_hmac = ?)
    AND NOT EXISTS (SELECT 1 FROM citadas WHERE context <> envio.context)
    AND NOT EXISTS (
      SELECT 1 FROM citadas AS c
      WHERE c.mensagem = envio.mensagem AND (
        c.email <> envio.email OR c.ref IS NOT envio.ref
        OR (c.campanha IS NOT NULL AND c.campanha IS NOT envio.campanha)
      )
    )
    AND (context = 'site' OR (
      context = ? AND ${PERMITIDO}
      AND envio.email = ? AND envio.ref IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM citadas WHERE mensagem <> envio.mensagem)
    ))
  ON CONFLICT(id) DO NOTHING`;

/** Registra a resposta (só metadados). Nunca lança: erro vira `falha_registro` com log sem email. */
export async function registrarResposta(msg: EmailMensagem, env: RespostaEnv, agora: number): Promise<RespostaResultado> {
  try {
    const destino = normalizeEmail(msg.to);
    if (destino !== 'contact@guifav.dev' && destino !== EMAIL_CURSOS) return 'nao_responde_envio';
    if (respostaAutomatica(msg.headers, msg.from)) return 'resposta_automatica';
    const email = remetenteDe(msg.headers.get('from'));
    if (!email) return 'sem_remetente';
    // Uma referência além do limite poderia esconder um envio de outro contexto.
    const ids = idsRespondidos(msg.headers, MAX_IDS + 1);
    if (!ids.length || ids.length > MAX_IDS) return 'nao_responde_envio';
    const propria = (msg.headers.get('message-id') ?? '').trim();
    const chave = mensagemValida(propria) ? propria : `${msg.headers.get('date') ?? ''}\n${ids[0]}`;
    const id = `rp:${await sha256Hex(`${chave}\n${email}`)}`;
    const instante = new Date(agora).toISOString();
    const hmac = await heatingOptoutHmac(email, env.FORGET_HMAC_KEY);
    const guard = await guardaCurso(email, env);
    const r = await env.DB.prepare(INSERT_RESPOSTA)
      .bind(JSON.stringify(ids), id, email, instante, instante, hmac, guard[0], ...guard, email)
      .run();
    if (r.meta?.changes) return 'gravado';
    // Só para a contagem operacional. A chave única também cobre entregas simultâneas.
    const motivo = await env.DB.prepare(`SELECT
      EXISTS (SELECT 1 FROM engagement_events WHERE id = ?) AS duplicada,
      EXISTS (SELECT 1 FROM heating_optout WHERE email_hmac = ?) AS oposicao`)
      .bind(id, hmac).first<{ duplicada: number; oposicao: number }>();
    if (motivo?.duplicada) return 'ja_gravado';
    return motivo?.oposicao ? 'com_oposicao' : 'nao_responde_envio';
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
  const chegada = agora(); // instante de chegada, antes da latência do encaminhamento
  try {
    await msg.forward(destino);
  } catch {
    // A exceção do provedor pode incluir o endereço privado.
    throw new Error('falha no encaminhamento');
  }
  const resultado = await registrarResposta(msg, env, chegada);
  console.log(`resposta: ${resultado}`);
  return resultado;
}
