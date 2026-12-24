// Confirmação e saída têm finalidades diferentes e só POST altera uma opção
// a partir de um link. A resposta do formulário não revela se há uma conta.
import type { Env, Deps } from './index.ts';
import { CHATGPT, cursoEsquecidoHmac, guardaCurso, PERMITIDO, linhaZero, pararCurso } from './curso-estado.ts';
import { entradaCurso, saidaCurso, validarEntrada, validarSaida } from './curso-links.ts';
import { boasVindas, enviarResend } from './curso-envio.ts';
import { confirmacaoCurso, CURSO_URL, payloadCurso } from './curso-email.ts';
import { extractBearer, verifyIdToken } from './identidade.ts';
import { normalizeEmail } from './email.ts';
import { parseOrigem, type Origem } from './origem.ts';
import { readBoundedBytes } from './resend-webhook.ts';
import { checkBloqueado } from './bloqueio.ts';
import { abrirTrava, condicaoConta, CORS_HEADERS_CONTA, gravarNaConta, respostaContaMudou, type Trava } from './conta-esperada.ts';
import { resolverConta } from './conta-vinculos.ts';

const VIGENTE = 'NOT EXISTS (SELECT 1 FROM curso_confirmacao_cancelada WHERE email_hmac=? AND cancelada_em>=?)';
const PROXIMO_MS = "strftime('%Y-%m-%dT%H:%M:%fZ', opcao_em, '+0.001 seconds')";

type Verificar = (token: string, ip: string, env: Env, deps: Deps) => Promise<boolean>;

async function solicitar(env: Env, deps: Deps, ip: string, form: URLSearchParams, verificar: Verificar) {
  if (env.CURSO_EMAILS_ATIVO !== '1' || !(await env.RL_IP.limit({ key: ip })).success) return;
  const token = form.get('cf-turnstile-response');
  const email = normalizeEmail(form.get('email') || '');
  if (!email || !token || !await verificar(token, ip, env, deps)) return;
  if (!(await env.RL_EMAIL.limit({ key: email })).success) return;
  const principal = await resolverConta(env.DB, email);
  const guard = await guardaCurso(principal, env);
  const now = deps.now();
  const opcao = () => env.DB.prepare(`SELECT (SELECT opcao_versao FROM curso_inscricao WHERE curso=? AND email=?) AS versao
    WHERE ${PERMITIDO} AND ${VIGENTE}
      AND coalesce((SELECT principal FROM conta_email WHERE email=?),?)=? AND NOT EXISTS (
        SELECT 1 FROM curso_inscricao WHERE curso=? AND email=? AND (emails=1 OR status IN ('completed','bounced')))`)
    .bind(CHATGPT, principal, ...guard, guard[1], new Date(now).toISOString(), email, email, principal, CHATGPT, principal)
    .first<{ versao: number | null }>();
  const antes = await opcao();
  if (!antes) return;
  const link = CURSO_URL + 'confirmar/#' + await entradaCurso(email, env.CONFIRM_SECRET, now, parseOrigem(form));
  const sair = await saidaCurso(email, env.CONFIRM_SECRET);
  const msg = confirmacaoCurso(link, CURSO_URL + 'unsubscribe/?' + sair);
  const resultado = await enviarResend(env, deps, email, null, payloadCurso(email, 'confirmacao', msg, sair),
    async () => (await opcao())?.versao === antes.versao);
  if (resultado === 'conflito' || resultado === 'falhou') console.error('curso: confirmação indisponível');
}

async function ativar(env: Env, deps: Deps, email: string, uid: string | null, o: Origem, issued: number, emailOrigem = email,
  trava: Trava = null) {
  const db = env.DB;
  if (env.CURSO_EMAILS_ATIVO !== '1' || !db.batch) return null;
  if (emailOrigem !== email && await checkBloqueado(db, emailOrigem, env.FORGET_HMAC_KEY, deps.forgetTimeoutMs) !== 'ok') return null;
  const when = new Date(deps.now()).toISOString();
  const issuedIso = new Date(issued).toISOString();
  const naConta = condicaoConta(trava);
  const naoAdicional = `NOT EXISTS (SELECT 1 FROM conta_email WHERE email=?) AND ${naConta.sql}`;
  let alvo = email;

  for (let tentativa = 0; tentativa < 3; tentativa++) {
    if (await checkBloqueado(db, alvo, env.FORGET_HMAC_KEY, deps.forgetTimeoutMs) !== 'ok') return null;
    const guard = await guardaCurso(alvo, env);
    const key = [CHATGPT, alvo];
    const origemHmac = !uid && emailOrigem !== alvo ? await cursoEsquecidoHmac(CHATGPT, emailOrigem, env.FORGET_HMAC_KEY) : null;
    const vigente = origemHmac ? `${VIGENTE} AND ${VIGENTE}` : VIGENTE;
    const entrada = uid ? `${PERMITIDO} AND ${naoAdicional}` : `${PERMITIDO} AND ${vigente} AND ${naoAdicional}`;
    const prova = uid
      ? [...guard, alvo, ...naConta.args]
      : origemHmac
        ? [...guard, guard[1], issuedIso, origemHmac, issuedIso, alvo, ...naConta.args]
        : [...guard, guard[1], issuedIso, alvo, ...naConta.args];
    const { recusada, res: result } = await gravarNaConta(db, trava, [
      db.prepare(`INSERT INTO curso_inscricao(curso,email,uid,criada_em,status,emails,fonte,proxima_aula,opcao_em,
          origin_channel,origin_source,utm_source,utm_medium,utm_campaign,landing_path)
        SELECT ?,?,?,?,'active',1,?,?,?,?,?,?,?,?,? WHERE ${entrada}
        ON CONFLICT(curso,email) DO NOTHING`)
        .bind(...key, uid, when, uid ? 'site' : 'web_email_form', uid ? null : 1, when,
          o.canal, o.fonte, o.utmSource, o.utmMedium, o.utmCampaign, o.entrada, ...prova),
      // Separar primeira adesão de reativação, inclusive para quem saiu
      // no app antigo e ainda não tem histórico de envios no D1.
      // Na reativação, opcao_em deve superar a saída mesmo com o relógio
      // parado ou atrasado. Sem próximo ms representável, manter a saída.
      ...["status IN ('lead','active') AND opcao_em IS NULL", "status NOT IN ('completed','bounced')"].map(elegivel =>
        db.prepare(`UPDATE curso_inscricao SET emails=1, status='active', sem_praticar=0,
          opcao_em=max(?,coalesce(${PROXIMO_MS},'')), opcao_versao=opcao_versao+1,
          uid=coalesce(uid,?), proxima_aula=CASE WHEN coalesce(uid,?) IS NULL THEN
            CASE WHEN proxima_aula>31 THEN 1 ELSE coalesce(proxima_aula,1) END END
        WHERE curso=? AND email=? AND emails=0 AND ${elegivel}
          AND (opcao_em IS NULL OR ${PROXIMO_MS}>opcao_em)
          AND (opcao_em IS NULL OR opcao_em<? OR ? IS NOT NULL) AND ${entrada}`)
        .bind(when, uid, uid, ...key, issuedIso, uid, ...prova)),
      linhaZero(env, alvo, guard, trava),
      db.prepare(`SELECT emails FROM curso_inscricao WHERE curso=? AND email=? AND ${PERMITIDO}`).bind(...key, ...guard),
    ]);
    if (recusada) return 'conta_mudou' as const;
    const created = result[0].meta?.changes === 1;
    if (result[2].meta?.changes === 1) return { created: false, emails: true };
    if (!created && !result[1].meta?.changes) {
      if (!trava && tentativa < 2) {
        const atual = await resolverConta(db, alvo);
        if (atual !== alvo) {
          alvo = atual;
          continue;
        }
      }
      return result[4].results?.[0]?.emails === 1 ? { created: false, emails: true } : null;
    }
    // O consentimento já está persistido. Uma falha no envio não o desfaz.
    try { await boasVindas(env, deps, alvo); } catch { console.error('curso: boas-vindas indisponíveis'); }
    return { created, emails: true };
  }
  return null;
}

export async function handleCursoEmails(req: Request, env: Env, deps: Deps, verificar: Verificar) {
  const url = new URL(req.url);
  const origem = req.headers.get('origin');
  const sair = url.pathname === '/curso/descadastro';
  const confirmar = url.pathname === '/curso/confirmar';
  const metodos = sair || confirmar ? ['POST'] : ['PUT', 'POST'];
  const headers = {
    'access-control-allow-origin': sair || confirmar ? '*' : env.SITE_ORIGIN,
    'access-control-allow-methods': metodos.join(', '),
    'access-control-allow-headers': CORS_HEADERS_CONTA,
    'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
  };
  const vazio = (status: number) => new Response(null, { status, headers });
  if (!sair && !confirmar && origem !== env.SITE_ORIGIN) return vazio(403);
  if (req.method === 'OPTIONS') return vazio(204);
  if (!metodos.includes(req.method)) return vazio(405);
  const anonimo = !sair && !confirmar && req.method === 'POST';
  try {
    const raw = await readBoundedBytes(req, 4096);
    if (raw === null) return vazio(anonimo ? 202 : 413);
    const form = new URLSearchParams(new TextDecoder().decode(raw));
    const ip = req.headers.get('cf-connecting-ip') ?? 'desconhecido';
    if (sair) {
      const email = await validarSaida(url.search ? url.searchParams : form, env);
      if (!email) return vazio(400);
      const principal = await resolverConta(env.DB, email);
      await pararCurso(env, principal, new Date(deps.now()).toISOString(), 'unsubscribed', email);
      return vazio(204);
    }
    if (anonimo) {
      deps.waitUntil(solicitar(env, deps, ip, form, verificar).catch(() => console.error('curso: confirmação indisponível')));
      return vazio(202);
    }
    if (!(await env.RL_CURSO.limit({ key: ip })).success) return vazio(429);
    if (confirmar) {
      const v = await validarEntrada(form, env.CONFIRM_SECRET, deps.now());
      if (!v) return vazio(400);
      const principal = await resolverConta(env.DB, v.email);
      const r = await ativar(env, deps, principal, null, v.origem, v.issued, v.email);
      return r ? Response.json(r, { headers }) : vazio(409);
    }
    const token = extractBearer(req.headers.get('authorization'));
    if (!token) return vazio(401);
    const v = await verifyIdToken(token, deps);
    if (!v.ok) return vazio(401);
    const principal = await resolverConta(env.DB, v.email);
    // Só esta rota tem uma conta aberta na página (#350). Os links assinados dos emails valem para o endereço.
    const trava = await abrirTrava(req, v.email, principal, env.FORGET_HMAC_KEY, deps.now(), headers);
    if (trava instanceof Response) return trava;
    if (form.get('emails') === '0') {
      const quando = new Date(deps.now()).toISOString();
      if (!await pararCurso(env, principal, quando, 'unsubscribed', v.email, 'pedido', trava)) return respostaContaMudou(headers);
      return Response.json({ created: false, emails: false }, { headers });
    }
    if (form.get('emails') !== '1') return vazio(400);
    if (env.CURSO_EMAILS_ATIVO !== '1') return vazio(503);
    const r = await ativar(env, deps, principal, v.uid, parseOrigem(form), deps.now(), principal, trava);
    if (r === 'conta_mudou') return respostaContaMudou(headers);
    return r ? Response.json(r, { headers }) : vazio(409);
  } catch {
    console.error('curso: opção de email indisponível');
    return vazio(anonimo ? 202 : 500);
  }
}
