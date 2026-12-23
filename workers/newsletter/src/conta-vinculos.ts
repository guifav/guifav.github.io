// União de contas de emails diferentes (#304, Entrega 2):
//   resolverConta(db, email)    -> principal em conta_email ou o próprio email (lança erro em falha de leitura)
//   emailsDaConta(db, principal) -> [principal, ...adicionais]
//   GET    /conta/vinculos            -> principal, login e lista de adicionais
//   POST   /conta/vinculos            -> gera pedido de uso único (1 h) e envia link por email via Resend
//   DELETE /conta/vinculos            -> remove um email adicional da conta
//   POST   /conta/vinculos/pedido     -> valida o token e devolve os emails + resumo do que será unido
//   POST   /conta/vinculos/confirmar  -> valida o token e executa a união atômica em db.batch
import { bloqueadoHmac, checkBloqueado } from './bloqueio.ts';
import type { ContaDeps, ContaEnv } from './conta.ts';
import { DEFAULT_CONTA_FROM } from './conta.ts';
import { condicaoConta, contaMudou, gravarNaConta, respostaContaMudou, type Trava } from './conta-esperada.ts';
import { motivo, sha256Hex, type D1Like, type D1Stmt } from './conversoes.ts';
import { CHATGPT, CURSOS_PROGRESSO, cursoEsquecidoHmac } from './curso-estado.ts';
import { normalizeEmail } from './email.ts';
import { heatingOptoutHmac } from './forget.ts';
import { parseJsonObject } from './material-envio.ts';
import { MIN_SECRET } from './token.ts';

export const VINCULO_TTL_MS = 60 * 60 * 1000;
export const VINCULO_PEDIDO_RETENCAO_MS = 24 * 60 * 60 * 1000;
export const VINCULO_MAX_ADICIONAIS = 3;
export const VINCULO_MAX_PEDIDOS_24H = 5;

const RESEND_EMAILS_URL = 'https://api.resend.com/emails';
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** Lista canônica das colunas de `curso_inscricao` cobertas pela regra 1 da união (testada contra PRAGMA table_info). */
export const CURSO_INSCRICAO_COLUNAS: readonly string[] = Object.freeze([
  'curso',
  'email',
  'status',
  'emails',
  'fonte',
  'nome',
  'uid',
  'uid_importado',
  'criada_em',
  'aulas_locais',
  'sem_praticar',
  'proxima_aula',
  'ultimo_email_em',
  'origin_channel',
  'origin_source',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'landing_path',
  'opcao_em',
  'opcao_versao',
]);

export interface AdicionalItem {
  email: string;
  confirmado_em: string;
}

interface PedidoRow {
  principal: string;
  email: string;
  criado_em: string;
  expira_em: string;
  usado_em: string | null;
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function json(status: number, data: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

function errJson(status: number, erro: string, codigo: string, h: Record<string, string>): Response {
  return json(status, { ok: false, erro, codigo }, h);
}

function randomBase64UrlToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Resolve o email principal da conta a partir de qualquer email de login.
 * Em falha de leitura no D1 lança erro para que a rota responda 500 e nunca grave na conta errada.
 */
export async function resolverConta(db: D1Like, email: string): Promise<string> {
  const norm = normalizeEmail(email);
  if (!norm) throw new Error('email inválido em resolverConta');
  const row = await db
    .prepare('SELECT principal FROM conta_email WHERE email = ?')
    .bind(norm)
    .first<{ principal: unknown }>();
  if (row && typeof row.principal === 'string' && row.principal) {
    return row.principal;
  }
  return norm;
}

/** Lista `[principal, ...adicionais]` ordenados por `confirmado_em ASC, email ASC`. Lança erro em falha de leitura. */
export async function emailsDaConta(db: D1Like, principal: string): Promise<string[]> {
  const adicionais = await listarAdicionais(db, principal);
  const out = [principal];
  for (const item of adicionais) {
    if (item.email !== principal) out.push(item.email);
  }
  return out;
}

async function listarAdicionais(db: D1Like, principal: string): Promise<AdicionalItem[]> {
  const stmt = db
    .prepare('SELECT email, confirmado_em FROM conta_email WHERE principal = ? ORDER BY confirmado_em ASC, email ASC')
    .bind(principal);
  if (typeof stmt.all !== 'function') {
    throw new Error('D1Stmt sem all()');
  }
  const res = await stmt.all<{ email: unknown; confirmado_em: unknown }>();
  const rows = Array.isArray(res?.results) ? res.results : [];
  const out: AdicionalItem[] = [];
  for (const r of rows) {
    if (typeof r?.email === 'string' && r.email && typeof r?.confirmado_em === 'string' && r.confirmado_em) {
      out.push({ email: r.email, confirmado_em: r.confirmado_em });
    }
  }
  return out;
}

export function vinculoConfirmacaoEmail(
  principal: string,
  destino: string,
  link: string,
): { subject: string; text: string; html: string } {
  const subject = 'Confirme para unir este email à sua conta em guifav.dev';
  const text = [
    'Olá,',
    '',
    `Alguém logado na conta ${principal} em guifav.dev pediu para adicionar ${destino} à mesma conta.`,
    '',
    'Para continuar, abra o link abaixo. A página vai mostrar os dois emails e pedir sua confirmação no botão "Unir contas" enquanto você estiver logado na conta que fez o pedido. Abrir o link sozinho não altera nada.',
    '',
    link,
    '',
    'O link é de uso único e vale por 1 hora.',
    '',
    'Se não foi você, ignore este email.',
  ].join('\n');
  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:24px;background:#f6f6f4;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1a1a1a">
<div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px">
<p style="margin:0 0 16px;font-size:16px;line-height:1.5">Olá,</p>
<p style="margin:0 0 16px;font-size:16px;line-height:1.5">Alguém logado na conta <strong>${esc(principal)}</strong> em <code>guifav.dev</code> pediu para adicionar <strong>${esc(destino)}</strong> à mesma conta.</p>
<p style="margin:0 0 20px;font-size:16px;line-height:1.5">Ao abrir o link, você verá os dois emails e precisará clicar em <strong>Unir contas</strong> com a sessão aberta na conta que fez o pedido. Abrir o link sozinho não altera nada.</p>
<p style="margin:0 0 24px"><a href="${esc(link)}" style="display:inline-block;background:#1a1a1a;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;font-size:16px">Ver pedido de união</a></p>
<p style="margin:0 0 16px;font-size:14px;line-height:1.5;color:#555555">Este link é de uso único e vale por 1 hora.</p>
<p style="margin:0;font-size:14px;line-height:1.5;color:#555555">Se não foi você, ignore este email.</p>
</div>
</body></html>`;
  return { subject, text, html };
}

export async function handleGetVinculos(
  principal: string,
  loginEmail: string,
  conta: string,
  db: D1Like,
  h: Record<string, string>,
): Promise<Response> {
  try {
    const adicionais = await listarAdicionais(db, principal);
    return json(200, { ok: true, conta, principal, login: loginEmail, adicionais }, h);
  } catch (e) {
    console.error(`conta/vinculos não lido: ${motivo(e)}`);
    return errJson(500, 'Falha ao carregar os emails da conta.', 'erro_interno', h);
  }
}

export async function handlePostVinculos(
  req: Request,
  rawBody: Uint8Array,
  principal: string,
  trava: Trava,
  env: ContaEnv,
  deps: ContaDeps,
  h: Record<string, string>,
): Promise<Response> {
  const parsed = parseJsonObject(req, rawBody, h);
  if (!parsed.ok) {
    return errJson(400, 'Informe um endereço de email válido.', 'email_invalido', h);
  }
  const rawEmail = parsed.obj.email;
  const targetEmail = typeof rawEmail === 'string' ? normalizeEmail(rawEmail) : null;
  if (!targetEmail) {
    return errJson(400, 'Informe um endereço de email válido.', 'email_invalido', h);
  }

  if (targetEmail === principal) {
    return errJson(409, 'Este email já faz parte desta conta.', 'ja_na_conta', h);
  }

  const from = (env.CONTA_FROM ?? DEFAULT_CONTA_FROM).trim();
  const siteOrigin = (env.SITE_ORIGIN ?? '').replace(/\/+$/, '');
  if (!env.FORGET_HMAC_KEY || env.FORGET_HMAC_KEY.length < MIN_SECRET || !env.RESEND_API_KEY || !from || !siteOrigin) {
    console.error('conta/vinculos sem configuração');
    return errJson(500, 'Serviço temporariamente indisponível.', 'erro_interno', h);
  }

  const nowMs = deps.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiraIso = new Date(nowMs + VINCULO_TTL_MS).toISOString();
  const cleanupCutoffIso = new Date(nowMs - VINCULO_PEDIDO_RETENCAO_MS).toISOString();
  const windowStartIso = new Date(nowMs - VINCULO_PEDIDO_RETENCAO_MS).toISOString();

  try {
    const adicionais = await listarAdicionais(env.DB, principal);
    if (adicionais.some((a) => a.email === targetEmail)) {
      return errJson(409, 'Este email já faz parte desta conta.', 'ja_na_conta', h);
    }
    if (adicionais.length >= VINCULO_MAX_ADICIONAIS) {
      return errJson(409, `Você já atingiu o limite de ${VINCULO_MAX_ADICIONAIS} emails adicionais.`, 'limite', h);
    }

    const recent = await env.DB
      .prepare('SELECT count(*) AS n FROM conta_email_pedido WHERE principal = ? AND criado_em >= ?')
      .bind(principal, windowStartIso)
      .first<{ n: number }>();
    if ((recent?.n ?? 0) >= VINCULO_MAX_PEDIDOS_24H) {
      return errJson(429, 'Muitos pedidos nas últimas 24 horas. Aguarde antes de pedir outro.', 'muitos_pedidos', h);
    }
  } catch (e) {
    console.error(`conta/vinculos leitura falhou: ${motivo(e)}`);
    return errJson(500, 'Falha ao processar o pedido.', 'erro_interno', h);
  }

  // Sem enumeração: rate limit por destino e email_bloqueado respondem exatamente o mesmo 202 sem enviar nem gravar.
  // Nunca consulta se o email tem conta ou pertence a outra conta aqui.
  const rlOk = (await env.RL_EMAIL.limit({ key: `vinculo:${targetEmail}` })).success;
  if (!rlOk) {
    return json(202, { ok: true }, h);
  }
  const bloqueio = await checkBloqueado(env.DB, targetEmail, env.FORGET_HMAC_KEY, deps.forgetTimeoutMs);
  if (bloqueio !== 'ok') {
    return json(202, { ok: true }, h);
  }

  const token = randomBase64UrlToken();
  const tokenHash = await sha256Hex(token);
  const naConta = condicaoConta(trava);
  let alvoPrincipal = principal;
  try {
    for (let tentativa = 0; tentativa < 3; tentativa++) {
      if (tentativa > 0) {
        if (targetEmail === alvoPrincipal) {
          return errJson(409, 'Este email já faz parte desta conta.', 'ja_na_conta', h);
        }
        const adds = await listarAdicionais(env.DB, alvoPrincipal);
        if (adds.some((a) => a.email === targetEmail)) {
          return errJson(409, 'Este email já faz parte desta conta.', 'ja_na_conta', h);
        }
        if (adds.length >= VINCULO_MAX_ADICIONAIS) {
          return errJson(409, `Você já atingiu o limite de ${VINCULO_MAX_ADICIONAIS} emails adicionais.`, 'limite', h);
        }
        const rec = await env.DB
          .prepare('SELECT count(*) AS n FROM conta_email_pedido WHERE principal = ? AND criado_em >= ?')
          .bind(alvoPrincipal, windowStartIso)
          .first<{ n: number }>();
        if ((rec?.n ?? 0) >= VINCULO_MAX_PEDIDOS_24H) {
          return errJson(429, 'Muitos pedidos nas últimas 24 horas. Aguarde antes de pedir outro.', 'muitos_pedidos', h);
        }
      }
      const { recusada, res: [insRes] } = await gravarNaConta(env.DB, trava, [env.DB
        .prepare(
          `INSERT INTO conta_email_pedido (token_hash, principal, email, criado_em, expira_em, usado_em)
           SELECT ?, ?, ?, ?, ?, NULL
           WHERE (SELECT count(*) FROM conta_email_pedido WHERE principal = ? AND criado_em >= ?) < ?
             AND NOT EXISTS (SELECT 1 FROM conta_email WHERE principal = ? AND email = ?)
             AND (SELECT count(*) FROM conta_email WHERE principal = ?) < ?
             AND NOT EXISTS (SELECT 1 FROM conta_email WHERE email = ?)
             AND ${naConta.sql}`,
        )
        .bind(
          tokenHash,
          alvoPrincipal,
          targetEmail,
          nowIso,
          expiraIso,
          alvoPrincipal,
          windowStartIso,
          VINCULO_MAX_PEDIDOS_24H,
          alvoPrincipal,
          targetEmail,
          alvoPrincipal,
          VINCULO_MAX_ADICIONAIS,
          alvoPrincipal,
          ...naConta.args,
        )]);
      if (recusada) return respostaContaMudou(h);
      const changes = insRes?.meta?.changes;
      if (typeof changes !== 'number') {
        throw new Error('D1 sem contagem de linhas no INSERT de pedido');
      }
      if (changes > 0) break;
      const proxPrincipal = await resolverConta(env.DB, alvoPrincipal);
      if (trava && proxPrincipal !== alvoPrincipal) return respostaContaMudou(h);
      if (proxPrincipal !== alvoPrincipal && tentativa < 2) {
        alvoPrincipal = proxPrincipal;
        continue;
      }
      const atual = await listarAdicionais(env.DB, alvoPrincipal);
      if (atual.some((a) => a.email === targetEmail)) {
        return errJson(409, 'Este email já faz parte desta conta.', 'ja_na_conta', h);
      }
      if (atual.length >= VINCULO_MAX_ADICIONAIS) {
        return errJson(409, `Você já atingiu o limite de ${VINCULO_MAX_ADICIONAIS} emails adicionais.`, 'limite', h);
      }
      return errJson(429, 'Muitos pedidos nas últimas 24 horas. Aguarde antes de pedir outro.', 'muitos_pedidos', h);
    }
  } catch (e) {
    console.error(`conta/vinculos pedido não gravado: ${motivo(e)}`);
    return errJson(500, 'Falha ao registrar o pedido.', 'erro_interno', h);
  }

  // Limpeza dos pedidos vencidos, de qualquer conta. Vem depois do INSERT para que um pedido recusado não apague nada.
  try {
    await env.DB
      .prepare('DELETE FROM conta_email_pedido WHERE expira_em < ?')
      .bind(cleanupCutoffIso)
      .run();
  } catch (e) {
    console.error(`conta/vinculos limpeza falhou: ${motivo(e)}`);
  }

  const link = `${siteOrigin}/conta/unir/#t=${token}`;
  const mail = vinculoConfirmacaoEmail(alvoPrincipal, targetEmail, link);
  let sent = false;
  try {
    const res = await deps.fetch(RESEND_EMAILS_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [targetEmail],
        ...(env.REPLY_TO ? { reply_to: env.REPLY_TO } : {}),
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
      }),
    });
    if (res.ok) {
      sent = true;
    } else {
      console.error(`conta/vinculos envio falhou: HTTP ${res.status}`);
    }
  } catch (e) {
    console.error(`conta/vinculos envio falhou: ${motivo(e)}`);
  }

  if (!sent) {
    try {
      await env.DB.prepare('DELETE FROM conta_email_pedido WHERE token_hash = ?').bind(tokenHash).run();
    } catch (e) {
      console.error(`conta/vinculos limpeza de pedido falhou: ${motivo(e)}`);
    }
    return errJson(502, 'Não foi possível enviar o email de confirmação agora. Tente novamente em instantes.', 'envio', h);
  }

  return json(202, { ok: true }, h);
}

export async function handleDeleteVinculos(
  req: Request,
  rawBody: Uint8Array,
  principal: string,
  trava: Trava,
  db: D1Like,
  nowIso: string,
  h: Record<string, string>,
): Promise<Response> {
  const url = new URL(req.url);
  let rawEmail: unknown = null;
  if (rawBody.byteLength > 0) {
    const parsed = parseJsonObject(req, rawBody, h);
    if (!parsed.ok) {
      return errJson(400, 'Informe o email em JSON.', 'email_invalido', h);
    }
    rawEmail = parsed.obj.email;
  } else {
    rawEmail = url.searchParams.get('email');
  }

  const targetEmail = typeof rawEmail === 'string' ? normalizeEmail(rawEmail) : null;
  if (!targetEmail || targetEmail === principal) {
    return errJson(404, 'Email adicional não encontrado nesta conta.', 'nao_encontrado', h);
  }

  const naConta = condicaoConta(trava);
  try {
    let alvoPrincipal = principal;
    for (let tentativa = 0; tentativa < 3; tentativa++) {
      if (targetEmail === alvoPrincipal) {
        return errJson(404, 'Email adicional não encontrado nesta conta.', 'nao_encontrado', h);
      }
      let changes: number | undefined;
      if (trava || typeof db.batch === 'function') {
        const { recusada, res } = await gravarNaConta(db, trava, [
          db
            .prepare(
              `UPDATE conta_email_pedido
               SET usado_em = ?
               WHERE principal = ? AND email = ? AND usado_em IS NULL
                 AND EXISTS (SELECT 1 FROM conta_email WHERE email = ? AND principal = ?)
                 AND ${naConta.sql}`,
            )
            .bind(nowIso, alvoPrincipal, targetEmail, targetEmail, alvoPrincipal, ...naConta.args),
          db
            .prepare(`DELETE FROM conta_email WHERE email = ? AND principal = ? AND ${naConta.sql}`)
            .bind(targetEmail, alvoPrincipal, ...naConta.args),
        ]);
        if (recusada) return respostaContaMudou(h);
        changes = res?.[1]?.meta?.changes;
      } else {
        const res = await db
          .prepare('DELETE FROM conta_email WHERE email = ? AND principal = ?')
          .bind(targetEmail, alvoPrincipal)
          .run();
        changes = res?.meta?.changes;
        if (typeof changes === 'number' && changes > 0) {
          await db
            .prepare('UPDATE conta_email_pedido SET usado_em = ? WHERE principal = ? AND email = ? AND usado_em IS NULL')
            .bind(nowIso, alvoPrincipal, targetEmail)
            .run();
        }
      }
      if (typeof changes !== 'number') {
        throw new Error('D1 sem contagem de linhas no DELETE');
      }
      if (changes > 0) {
        return json(200, { ok: true }, h);
      }
      const proxPrincipal = trava ? alvoPrincipal : await resolverConta(db, alvoPrincipal);
      if (proxPrincipal !== alvoPrincipal && tentativa < 2) {
        alvoPrincipal = proxPrincipal;
        continue;
      }
      return errJson(404, 'Email adicional não encontrado nesta conta.', 'nao_encontrado', h);
    }
    return errJson(404, 'Email adicional não encontrado nesta conta.', 'nao_encontrado', h);
  } catch (e) {
    console.error(`conta/vinculos remoção falhou: ${motivo(e)}`);
    return errJson(500, 'Falha ao remover o email adicional.', 'erro_interno', h);
  }
}

interface RestricaoHmacs {
  bloqueado: string[];
  heatingOptout: string[];
  cursoEsquecido: Array<{ context: string; hmacs: string[] }>;
}

type AvaliacaoPedido =
  | { ok: false; res: Response }
  | { ok: true; jaNaConta: true; tokenHash: string; pedido: PedidoRow; nowIso: string }
  | {
      ok: true;
      jaNaConta: false;
      tokenHash: string;
      pedido: PedidoRow;
      adicionaisP: AdicionalItem[];
      outrosA: AdicionalItem[];
      restricaoHmacs: RestricaoHmacs;
      nowIso: string;
    };

async function calcularHmacsRestricao(secret: string, emails: string[]): Promise<RestricaoHmacs> {
  if (!secret || secret.length < MIN_SECRET) {
    throw new Error('FORGET_HMAC_KEY ausente ou curta demais');
  }
  const cursos = Object.keys(CURSOS_PROGRESSO);
  const bloqueado: string[] = [];
  const heatingOptout: string[] = [];
  const cursoMap = new Map<string, string[]>(cursos.map((c) => [`curso:${c}`, []]));
  for (const em of emails) {
    bloqueado.push(await bloqueadoHmac(em, secret));
    heatingOptout.push(await heatingOptoutHmac(em, secret));
    for (const slug of cursos) {
      cursoMap.get(`curso:${slug}`)!.push(await cursoEsquecidoHmac(slug, em, secret));
    }
  }
  return {
    bloqueado,
    heatingOptout,
    cursoEsquecido: cursos.map((slug) => ({ context: `curso:${slug}`, hmacs: cursoMap.get(`curso:${slug}`)! })),
  };
}

async function temRestricaoNosDoisLados(
  db: D1Like,
  secret: string,
  emails: string[],
): Promise<{ restrito: boolean; hmacs: RestricaoHmacs }> {
  const hmacs = await calcularHmacsRestricao(secret, emails);
  for (const bHmac of hmacs.bloqueado) {
    const bloq = await db
      .prepare('SELECT 1 AS ok FROM email_bloqueado WHERE email_hmac = ?')
      .bind(bHmac)
      .first<{ ok: number }>();
    if (bloq) return { restrito: true, hmacs };
  }
  for (const hHmac of hmacs.heatingOptout) {
    const optout = await db
      .prepare('SELECT 1 AS ok FROM heating_optout WHERE email_hmac = ?')
      .bind(hHmac)
      .first<{ ok: number }>();
    if (optout) return { restrito: true, hmacs };
  }
  for (const { context, hmacs: cHmacs } of hmacs.cursoEsquecido) {
    for (const cHmac of cHmacs) {
      const escRow = await db
        .prepare('SELECT 1 AS ok FROM curso_esquecido WHERE context = ? AND email_hmac = ?')
        .bind(context, cHmac)
        .first<{ ok: number }>();
      if (escRow) return { restrito: true, hmacs };
    }
  }
  return { restrito: false, hmacs };
}

async function avaliarPedido(
  req: Request,
  rawBody: Uint8Array,
  principal: string,
  mode: 'pedido' | 'confirmar',
  env: ContaEnv,
  deps: ContaDeps,
  h: Record<string, string>,
): Promise<AvaliacaoPedido> {
  const parsed = parseJsonObject(req, rawBody, h);
  if (!parsed.ok) {
    return { ok: false, res: errJson(404, 'Pedido não encontrado ou link inválido.', 'pedido_invalido', h) };
  }
  const rawToken = parsed.obj.token;
  if (typeof rawToken !== 'string' || !TOKEN_RE.test(rawToken)) {
    return { ok: false, res: errJson(404, 'Pedido não encontrado ou link inválido.', 'pedido_invalido', h) };
  }

  const tokenHash = await sha256Hex(rawToken);
  const nowIso = new Date(deps.now()).toISOString();

  try {
    // 1. Token desconhecido -> 404 pedido_invalido
    const pedido = await env.DB
      .prepare('SELECT principal, email, criado_em, expira_em, usado_em FROM conta_email_pedido WHERE token_hash = ?')
      .bind(tokenHash)
      .first<PedidoRow>();
    if (!pedido) {
      return { ok: false, res: errJson(404, 'Pedido não encontrado ou link inválido.', 'pedido_invalido', h) };
    }

    // 2. Conta logada diferente da que pediu -> 403 outra_conta_logada
    if (pedido.principal !== principal) {
      return {
        ok: false,
        res: errJson(
          403,
          'Você está logado em outra conta. Saia e entre com a conta que fez o pedido para continuar.',
          'outra_conta_logada',
          h,
        ),
      };
    }

    // 3. O email já é adicional desta conta
    const existing = await env.DB
      .prepare('SELECT principal FROM conta_email WHERE email = ?')
      .bind(pedido.email)
      .first<{ principal: string }>();
    if (existing && existing.principal === principal) {
      if (mode === 'confirmar') {
        return { ok: true, jaNaConta: true, tokenHash, pedido, nowIso };
      }
      return { ok: false, res: errJson(409, 'Este email já faz parte desta conta.', 'ja_na_conta', h) };
    }

    // 4. Vencido ou já usado -> 410 pedido_expirado
    if (pedido.usado_em !== null || pedido.expira_em <= nowIso) {
      return { ok: false, res: errJson(410, 'Este link expirou ou já foi usado. Peça um novo na sua conta.', 'pedido_expirado', h) };
    }

    // 5. O email é adicional de outra conta -> 409 outra_conta
    if (existing && existing.principal !== principal) {
      return { ok: false, res: errJson(409, 'Este email já está unido a outra conta.', 'outra_conta', h) };
    }

    // 6. Adicionais dos dois lados mais 1 passam de 3 -> 409 limite
    const adicionaisP = await listarAdicionais(env.DB, principal);
    const outrosA = await listarAdicionais(env.DB, pedido.email);
    if (adicionaisP.length + outrosA.length + 1 > VINCULO_MAX_ADICIONAIS) {
      return {
        ok: false,
        res: errJson(409, `A união ultrapassa o limite de ${VINCULO_MAX_ADICIONAIS} emails adicionais.`, 'limite', h),
      };
    }

    // 7. Restrição em email_bloqueado, heating_optout ou curso_esquecido em qualquer dos lados -> 409 restricao
    const todos = [...new Set([principal, ...adicionaisP.map((x) => x.email), pedido.email, ...outrosA.map((x) => x.email)])];
    const { restrito, hmacs: restricaoHmacs } = await temRestricaoNosDoisLados(env.DB, env.FORGET_HMAC_KEY, todos);
    if (restrito) {
      return {
        ok: false,
        res: errJson(
          409,
          'Não é possível unir estes emails por uma restrição de histórico ou remoção em uma das contas. Escreva para contact@guifav.dev.',
          'restricao',
          h,
        ),
      };
    }

    return { ok: true, jaNaConta: false, tokenHash, pedido, adicionaisP, outrosA, restricaoHmacs, nowIso };
  } catch (e) {
    console.error(`conta/vinculos avaliação falhou: ${motivo(e)}`);
    return { ok: false, res: errJson(500, 'Falha ao verificar o pedido de união.', 'erro_interno', h) };
  }
}

export async function handlePostVinculosPedido(
  req: Request,
  rawBody: Uint8Array,
  principal: string,
  env: ContaEnv,
  deps: ContaDeps,
  h: Record<string, string>,
): Promise<Response> {
  const av = await avaliarPedido(req, rawBody, principal, 'pedido', env, deps, h);
  if (!av.ok) return av.res;
  if (av.jaNaConta) {
    return errJson(409, 'Este email já faz parte desta conta.', 'ja_na_conta', h);
  }

  const emailA = av.pedido.email;
  try {
    const aulasRow = await env.DB
      .prepare('SELECT count(*) AS n FROM curso_progresso WHERE email = ? AND aula > 0')
      .bind(emailA)
      .first<{ n: number }>();
    const salvosRow = await env.DB
      .prepare('SELECT count(*) AS n FROM saved_articles WHERE email = ?')
      .bind(emailA)
      .first<{ n: number }>();
    const perfilRow = await env.DB
      .prepare(
        `SELECT 1 AS tem FROM user_profiles
         WHERE email = ?
           AND (
             (name IS NOT NULL AND trim(name) <> '')
             OR (role IS NOT NULL AND trim(role) <> '')
             OR (company IS NOT NULL AND trim(company) <> '')
             OR (company_website IS NOT NULL AND trim(company_website) <> '')
           )`,
      )
      .bind(emailA)
      .first<{ tem: number }>();

    return json(
      200,
      {
        ok: true,
        principal,
        email: emailA,
        outros: av.outrosA.map((x) => x.email),
        resumo: {
          aulas: aulasRow?.n ?? 0,
          salvos: salvosRow?.n ?? 0,
          perfil: Boolean(perfilRow?.tem),
        },
      },
      h,
    );
  } catch (e) {
    console.error(`conta/vinculos/pedido resumo falhou: ${motivo(e)}`);
    return errJson(500, 'Falha ao carregar os dados do pedido.', 'erro_interno', h);
  }
}

function buildUniaoStatements(
  db: D1Like,
  P: string,
  A: string,
  trava: Trava,
  tokenHash: string,
  nowIso: string,
  adicionaisSnapshot: string[],
  restricaoHmacs: RestricaoHmacs,
  chatgptHmacA: string,
): D1Stmt[] {
  const stmts: D1Stmt[] = [];

  // Guardas transacionais: se o estado mudar entre avaliarPedido e db.batch, falham CHECK em conta_email_pedido
  // e abortam o lote inteiro antes de qualquer gravação.
  stmts.push(
    db
      .prepare(
        `INSERT INTO conta_email_pedido (token_hash, principal, email, criado_em, expira_em, usado_em)
         SELECT 'guard:pedido', 'x', 'y', 'x', 'x', NULL
         WHERE NOT EXISTS (
           SELECT 1 FROM conta_email_pedido
           WHERE token_hash = ? AND principal = ? AND email = ? AND usado_em IS NULL AND expira_em > ?
         )`,
      )
      .bind(tokenHash, P, A, nowIso),
  );

  // O login saiu da conta que informou (#350): a retirada pode ser anterior à leitura dos adicionais, e o retrato
  // abaixo não a perceberia.
  if (trava) {
    const naConta = condicaoConta(trava);
    stmts.push(
      db
        .prepare(
          `INSERT INTO conta_email_pedido (token_hash, principal, email, criado_em, expira_em, usado_em)
           SELECT 'guard:conta', 'x', 'y', 'x', 'x', NULL WHERE NOT (${naConta.sql})`,
        )
        .bind(...naConta.args),
    );
  }

  if (adicionaisSnapshot.length === 0) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO conta_email_pedido (token_hash, principal, email, criado_em, expira_em, usado_em)
           SELECT 'guard:snapshot', 'x', 'y', 'x', 'x', NULL
           WHERE EXISTS (SELECT 1 FROM conta_email WHERE principal IN (?, ?))`,
        )
        .bind(P, A),
    );
  } else {
    const ph = adicionaisSnapshot.map(() => '?').join(', ');
    stmts.push(
      db
        .prepare(
          `INSERT INTO conta_email_pedido (token_hash, principal, email, criado_em, expira_em, usado_em)
           SELECT 'guard:snapshot', 'x', 'y', 'x', 'x', NULL
           WHERE (SELECT count(*) FROM conta_email WHERE principal IN (?, ?)) <> ?
              OR EXISTS (SELECT 1 FROM conta_email WHERE principal IN (?, ?) AND email NOT IN (${ph}))`,
        )
        .bind(P, A, adicionaisSnapshot.length, P, A, ...adicionaisSnapshot),
    );
  }

  const bPh = restricaoHmacs.bloqueado.map(() => '?').join(', ');
  const hPh = restricaoHmacs.heatingOptout.map(() => '?').join(', ');
  const cClauses = restricaoHmacs.cursoEsquecido
    .map((c) => `(context = ? AND email_hmac IN (${c.hmacs.map(() => '?').join(', ')}))`)
    .join(' OR ');
  const cBinds: string[] = [];
  for (const c of restricaoHmacs.cursoEsquecido) {
    cBinds.push(c.context, ...c.hmacs);
  }
  stmts.push(
    db
      .prepare(
        `INSERT INTO conta_email_pedido (token_hash, principal, email, criado_em, expira_em, usado_em)
         SELECT 'guard:restricao', 'x', 'y', 'x', 'x', NULL
         WHERE EXISTS (SELECT 1 FROM email_bloqueado WHERE email_hmac IN (${bPh}))
            OR EXISTS (SELECT 1 FROM heating_optout WHERE email_hmac IN (${hPh}))
            OR EXISTS (SELECT 1 FROM curso_esquecido WHERE ${cClauses})`,
      )
      .bind(...restricaoHmacs.bloqueado, ...restricaoHmacs.heatingOptout, ...cBinds),
  );

  // 1. curso_inscricao: copiar linhas de A para P resolvendo conflitos conforme regras #304.
  stmts.push(
    db
      .prepare(
        `INSERT INTO curso_inscricao (
           curso, email, status, emails, fonte, nome, uid, uid_importado,
           criada_em, aulas_locais, sem_praticar, proxima_aula, ultimo_email_em,
           origin_channel, origin_source, utm_source, utm_medium, utm_campaign, landing_path,
           opcao_em, opcao_versao
         )
         SELECT
           curso, ?, CASE WHEN status = 'bounced' THEN 'unsubscribed' ELSE status END,
           CASE WHEN status = 'bounced' THEN 0 ELSE emails END, fonte, nome, uid, uid_importado,
           criada_em, aulas_locais, sem_praticar, proxima_aula, ultimo_email_em,
           origin_channel, origin_source, utm_source, utm_medium, utm_campaign, landing_path,
           opcao_em, opcao_versao
         FROM curso_inscricao
         WHERE email = ?
         ON CONFLICT (curso, email) DO UPDATE SET
           status = CASE
             WHEN curso_inscricao.status = 'bounced' THEN 'bounced'
             WHEN curso_inscricao.status = 'unsubscribed' OR excluded.status = 'unsubscribed' THEN 'unsubscribed'
             WHEN curso_inscricao.status = 'completed' OR excluded.status = 'completed' THEN 'completed'
             WHEN curso_inscricao.status = 'active' OR excluded.status = 'active' THEN 'active'
             ELSE curso_inscricao.status
           END,
           emails = CASE
             WHEN curso_inscricao.status IN ('unsubscribed', 'bounced', 'completed')
               OR excluded.status IN ('unsubscribed', 'bounced', 'completed') THEN 0
             ELSE max(curso_inscricao.emails, excluded.emails)
           END,
           criada_em = min(curso_inscricao.criada_em, excluded.criada_em),
           sem_praticar = min(curso_inscricao.sem_praticar, excluded.sem_praticar),
           ultimo_email_em = CASE
             WHEN curso_inscricao.ultimo_email_em IS NULL THEN excluded.ultimo_email_em
             WHEN excluded.ultimo_email_em IS NULL THEN curso_inscricao.ultimo_email_em
             ELSE max(curso_inscricao.ultimo_email_em, excluded.ultimo_email_em)
           END,
           aulas_locais = curso_inscricao.aulas_locais | excluded.aulas_locais,
           nome = CASE
             WHEN curso_inscricao.nome IS NOT NULL AND trim(curso_inscricao.nome) <> '' THEN curso_inscricao.nome
             ELSE excluded.nome
           END,
           uid = coalesce(curso_inscricao.uid, excluded.uid),
           uid_importado = CASE
             WHEN curso_inscricao.uid IS NOT NULL THEN curso_inscricao.uid_importado
             ELSE excluded.uid_importado
           END,
           proxima_aula = CASE
             WHEN coalesce(curso_inscricao.uid, excluded.uid) IS NOT NULL THEN NULL
             WHEN curso_inscricao.proxima_aula IS NULL THEN excluded.proxima_aula
             WHEN excluded.proxima_aula IS NULL THEN curso_inscricao.proxima_aula
             ELSE max(curso_inscricao.proxima_aula, excluded.proxima_aula)
           END,
           opcao_em = CASE
             WHEN curso_inscricao.opcao_em IS NULL THEN excluded.opcao_em
             WHEN excluded.opcao_em IS NULL THEN curso_inscricao.opcao_em
             ELSE max(curso_inscricao.opcao_em, excluded.opcao_em)
           END,
           opcao_versao = max(curso_inscricao.opcao_versao, excluded.opcao_versao) + 1`,
      )
      .bind(P, A),
  );

  // 2. curso_email_envio: copiar para P (enviado prevalece; evitar colisão do índice único curso_diario_dia),
  //    apagar os de A e só então apagar curso_inscricao de A (FK sem ON UPDATE CASCADE).
  stmts.push(
    db
      .prepare(
        `INSERT INTO curso_email_envio (
           curso, email, chave, estado, tentativas, atualizado_em,
           modelo, aula, feitas, iniciado_em, dia_envio, opcao_versao
         )
         SELECT
           src.curso, ?, src.chave, src.estado, src.tentativas, src.atualizado_em,
           src.modelo, src.aula, src.feitas,
           -- #321. A chave do Resend inclui o endereço. A reserva de A protege
           -- contra duplicatas em P, mas nunca autoriza transporte para P.
           CASE WHEN src.curso='${CHATGPT}' AND src.estado<>'enviado' THEN NULL ELSE src.iniciado_em END,
           CASE
             WHEN src.dia_envio IS NOT NULL AND EXISTS (
               SELECT 1 FROM curso_email_envio AS p
               WHERE p.curso = src.curso AND p.email = ? AND p.dia_envio = src.dia_envio AND p.chave <> src.chave
             ) THEN NULL
             ELSE src.dia_envio
           END,
           src.opcao_versao
         FROM curso_email_envio AS src
         WHERE src.email = ?
         ON CONFLICT (curso, email, chave) DO UPDATE SET
           estado = CASE
             WHEN curso_email_envio.estado = 'enviado' OR excluded.estado = 'enviado' THEN 'enviado'
             WHEN curso_email_envio.estado = 'reservado' OR excluded.estado = 'reservado' THEN 'reservado'
             ELSE curso_email_envio.estado
           END,
           tentativas = max(curso_email_envio.tentativas, excluded.tentativas),
           atualizado_em = max(curso_email_envio.atualizado_em, excluded.atualizado_em),
           modelo = coalesce(curso_email_envio.modelo, excluded.modelo),
           aula = coalesce(curso_email_envio.aula, excluded.aula),
           feitas = coalesce(curso_email_envio.feitas, excluded.feitas),
           iniciado_em = coalesce(curso_email_envio.iniciado_em, excluded.iniciado_em),
           dia_envio = CASE
             WHEN curso_email_envio.dia_envio IS NULL THEN excluded.dia_envio
             WHEN excluded.dia_envio IS NULL THEN curso_email_envio.dia_envio
             ELSE max(curso_email_envio.dia_envio, excluded.dia_envio)
           END,
           opcao_versao = max(curso_email_envio.opcao_versao, excluded.opcao_versao)`,
      )
      .bind(P, P, A),
  );
  stmts.push(db.prepare('DELETE FROM curso_email_envio WHERE email = ?').bind(A));
  // Preserva a trava de confirmação cancelada de A caso A tivesse inscrição com descadastro/saída
  // e volte a se separar depois via DELETE /conta/vinculos.
  stmts.push(
    db
      .prepare(
        `INSERT INTO curso_confirmacao_cancelada (email_hmac, cancelada_em)
         SELECT ?, coalesce(opcao_em, criada_em)
         FROM curso_inscricao
         WHERE curso = ? AND email = ?
           AND (opcao_em IS NOT NULL OR status IN ('unsubscribed', 'bounced'))
           AND NOT EXISTS (SELECT 1 FROM curso_esquecido WHERE context = ? AND email_hmac = ?)
         ON CONFLICT (email_hmac) DO UPDATE SET cancelada_em = max(cancelada_em, excluded.cancelada_em)`,
      )
      .bind(chatgptHmacA, CHATGPT, A, `curso:${CHATGPT}`, chatgptHmacA),
  );
  stmts.push(db.prepare('DELETE FROM curso_inscricao WHERE email = ?').bind(A));

  // 3. curso_progresso: copiar mantendo min(assistida_em), apagar de A, igualar uid de cada curso.
  stmts.push(
    db
      .prepare(
        `INSERT INTO curso_progresso (curso, email, aula, uid, assistida_em)
         SELECT curso, ?, aula, uid, assistida_em
         FROM curso_progresso
         WHERE email = ?
         ON CONFLICT (curso, email, aula) DO UPDATE SET
           assistida_em = min(curso_progresso.assistida_em, excluded.assistida_em)`,
      )
      .bind(P, A),
  );
  stmts.push(db.prepare('DELETE FROM curso_progresso WHERE email = ?').bind(A));
  stmts.push(
    db
      .prepare(
        `UPDATE curso_progresso
         SET uid = coalesce(
           (SELECT ci.uid FROM curso_inscricao AS ci WHERE ci.curso = curso_progresso.curso AND ci.email = curso_progresso.email),
           (SELECT p0.uid FROM curso_progresso AS p0 WHERE p0.curso = curso_progresso.curso AND p0.email = curso_progresso.email AND p0.aula = 0),
           uid
         )
         WHERE email = ?`,
      )
      .bind(P),
  );

  // 3b. certificado (#305): passa para P com os mesmos códigos e endereços. Se as duas contas
  //     tiverem certificado do mesmo curso, os dois continuam válidos (índice não único).
  stmts.push(db.prepare('UPDATE certificado SET email = ? WHERE email = ?').bind(P, A));

  // 4. Curso completo: marcar como completed (sem disparar email) para cada curso de CURSOS_PROGRESSO.
  for (const [curso, total] of Object.entries(CURSOS_PROGRESSO)) {
    stmts.push(
      db
        .prepare(
          `UPDATE curso_inscricao
           SET status = 'completed', emails = 0, proxima_aula = NULL
           WHERE curso = ? AND email = ?
             AND status IN ('active', 'churned', 'lead')
             AND (SELECT count(*) FROM curso_progresso WHERE curso = ? AND email = ? AND aula BETWEEN 1 AND ?) = ?`,
        )
        .bind(curso, P, curso, P, total, total),
    );
  }

  // 5. saved_articles: copiar com max(read), min(saved_at), max(updated_at), depois apagar de A.
  stmts.push(
    db
      .prepare(
        `INSERT INTO saved_articles (email, slug, read, saved_at, updated_at)
         SELECT ?, slug, read, saved_at, updated_at
         FROM saved_articles
         WHERE email = ?
         ON CONFLICT (email, slug) DO UPDATE SET
           read = max(saved_articles.read, excluded.read),
           saved_at = min(saved_articles.saved_at, excluded.saved_at),
           updated_at = max(saved_articles.updated_at, excluded.updated_at)`,
      )
      .bind(P, A),
  );
  stmts.push(db.prepare('DELETE FROM saved_articles WHERE email = ?').bind(A));

  // 6. user_profiles: vale P; campo nulo ou vazio recebe o de A; crm_* de P não mudam.
  stmts.push(
    db
      .prepare(
        `INSERT INTO user_profiles (email, name, role, company, company_website, updated_at)
         SELECT ?, name, role, company, company_website, ?
         FROM user_profiles
         WHERE email = ?
         ON CONFLICT (email) DO UPDATE SET
           name = CASE WHEN user_profiles.name IS NOT NULL AND trim(user_profiles.name) <> '' THEN user_profiles.name ELSE excluded.name END,
           role = CASE WHEN user_profiles.role IS NOT NULL AND trim(user_profiles.role) <> '' THEN user_profiles.role ELSE excluded.role END,
           company = CASE WHEN user_profiles.company IS NOT NULL AND trim(user_profiles.company) <> '' THEN user_profiles.company ELSE excluded.company END,
           company_website = CASE WHEN user_profiles.company_website IS NOT NULL AND trim(user_profiles.company_website) <> '' THEN user_profiles.company_website ELSE excluded.company_website END,
           updated_at = excluded.updated_at`,
      )
      .bind(P, nowIso, A),
  );
  stmts.push(db.prepare('DELETE FROM user_profiles WHERE email = ?').bind(A));

  // 7. engagement_events: apagar de A só curso_aula e curso_cadastro.
  stmts.push(
    db
      .prepare("DELETE FROM engagement_events WHERE email = ? AND signal IN ('curso_aula', 'curso_cadastro')")
      .bind(A),
  );

  // 8. conta_email: primeiro move adicionais de A para P, depois insere (A, P) sem ON CONFLICT.
  stmts.push(db.prepare('UPDATE conta_email SET principal = ? WHERE principal = ?').bind(P, A));
  stmts.push(
    db
      .prepare('INSERT INTO conta_email (email, principal, confirmado_em) VALUES (?, ?, ?)')
      .bind(A, P, nowIso),
  );

  // 9. conta_email_pedido: registra usado_em para este pedido e quaisquer outros pendentes do mesmo par.
  stmts.push(
    db
      .prepare('UPDATE conta_email_pedido SET usado_em = ? WHERE principal = ? AND email = ? AND usado_em IS NULL')
      .bind(nowIso, P, A),
  );

  return stmts;
}

/** O email do pedido já está nesta conta: marca o pedido como usado e devolve a lista. */
async function responderJaUnido(
  av: { tokenHash: string; pedido: PedidoRow; nowIso: string },
  principal: string,
  trava: Trava,
  db: D1Like,
  h: Record<string, string>,
): Promise<Response> {
  if (av.pedido.usado_em === null) {
    const naConta = condicaoConta(trava);
    const { recusada } = await gravarNaConta(db, trava, [db
      .prepare(`UPDATE conta_email_pedido SET usado_em = ? WHERE token_hash = ? AND usado_em IS NULL AND ${naConta.sql}`)
      .bind(av.nowIso, av.tokenHash, ...naConta.args)]);
    if (recusada) return respostaContaMudou(h);
  } else if (await contaMudou(db, trava)) {
    return respostaContaMudou(h);
  }
  const adicionais = await listarAdicionais(db, principal);
  return json(200, { ok: true, principal, adicionais }, h);
}

export async function handlePostVinculosConfirmar(
  req: Request,
  rawBody: Uint8Array,
  principal: string,
  trava: Trava,
  env: ContaEnv,
  deps: ContaDeps,
  h: Record<string, string>,
): Promise<Response> {
  const av = await avaliarPedido(req, rawBody, principal, 'confirmar', env, deps, h);
  if (!av.ok) return av.res;
  if (av.jaNaConta) {
    try {
      return await responderJaUnido(av, principal, trava, env.DB, h);
    } catch (e) {
      console.error(`conta/vinculos/confirmar releitura falhou: ${motivo(e)}`);
      return errJson(500, 'Falha ao confirmar a união.', 'erro_interno', h);
    }
  }

  if (typeof env.DB.batch !== 'function') {
    console.error('conta/vinculos/confirmar DB sem batch');
    return errJson(500, 'Falha ao confirmar a união.', 'erro_interno', h);
  }

  const emailA = av.pedido.email;
  const adicionaisSnapshot = [...av.adicionaisP.map((x) => x.email), ...av.outrosA.map((x) => x.email)];
  const chatgptHmacA = await cursoEsquecidoHmac(CHATGPT, emailA, env.FORGET_HMAC_KEY);
  const stmts = buildUniaoStatements(
    env.DB,
    principal,
    emailA,
    trava,
    av.tokenHash,
    av.nowIso,
    adicionaisSnapshot,
    av.restricaoHmacs,
    chatgptHmacA,
  );

  try {
    await env.DB.batch(stmts);
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    try {
      if (await contaMudou(env.DB, trava)) return respostaContaMudou(h);
      const check = await env.DB
        .prepare('SELECT principal FROM conta_email WHERE email = ?')
        .bind(emailA)
        .first<{ principal: string }>();
      if (check?.principal === principal) return await responderJaUnido(av, principal, trava, env.DB, h);
      if (check) {
        return errJson(409, 'Este email já está unido a outra conta.', 'outra_conta', h);
      }
      if (msg.includes('conta_email:limite')) {
        return errJson(409, `A união ultrapassa o limite de ${VINCULO_MAX_ADICIONAIS} emails adicionais.`, 'limite', h);
      }
      if (msg.includes('conta_email:cadeia')) {
        return errJson(409, 'Este email já está unido a outra conta.', 'outra_conta', h);
      }
      const ped = await env.DB
        .prepare('SELECT usado_em, expira_em FROM conta_email_pedido WHERE token_hash = ?')
        .bind(av.tokenHash)
        .first<{ usado_em: string | null; expira_em: string }>();
      if (!ped) {
        return errJson(404, 'Pedido não encontrado ou link inválido.', 'pedido_invalido', h);
      }
      if (ped.usado_em !== null || ped.expira_em <= av.nowIso) {
        return errJson(410, 'Este link expirou ou já foi usado. Peça um novo na sua conta.', 'pedido_expirado', h);
      }
      const addsP = await listarAdicionais(env.DB, principal);
      const addsA = await listarAdicionais(env.DB, emailA);
      if (addsP.length + addsA.length + 1 > VINCULO_MAX_ADICIONAIS) {
        return errJson(409, `A união ultrapassa o limite de ${VINCULO_MAX_ADICIONAIS} emails adicionais.`, 'limite', h);
      }
      const todosAtual = [...new Set([principal, ...addsP.map((x) => x.email), emailA, ...addsA.map((x) => x.email)])];
      const { restrito } = await temRestricaoNosDoisLados(env.DB, env.FORGET_HMAC_KEY, todosAtual);
      if (restrito) {
        return errJson(
          409,
          'Não é possível unir estes emails por uma restrição de histórico ou remoção em uma das contas. Escreva para contact@guifav.dev.',
          'restricao',
          h,
        );
      }
    } catch (reErr) {
      console.error(`conta/vinculos/confirmar releitura pós-erro falhou: ${motivo(reErr)}`);
      return errJson(500, 'Falha ao confirmar a união.', 'erro_interno', h);
    }
    console.error(`conta/vinculos/confirmar batch falhou: ${motivo(e)}`);
    return errJson(500, 'Falha ao confirmar a união.', 'erro_interno', h);
  }

  try {
    const adicionais = await listarAdicionais(env.DB, principal);
    return json(200, { ok: true, principal, adicionais }, h);
  } catch (e) {
    console.error(`conta/vinculos/confirmar listagem pós-união falhou: ${motivo(e)}`);
    return errJson(500, 'Falha ao carregar os emails da conta.', 'erro_interno', h);
  }
}
