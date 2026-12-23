// #306. Aviso único sobre a mudança do curso para o site. Fica desligado
// (`CURSO_AVISO` vazio) até o Gui liberar o envio. Ver "Aviso único" no README.
import { CHATGPT, guardaCurso, PERMITIDO } from './curso-estado.ts';
import { avisoCurso, CURSO_URL, payloadCurso } from './curso-email.ts';
import { enviarResend, VERSAO, type Clock } from './curso-envio.ts';
import { saidaCurso } from './curso-links.ts';
import { normalizeEmail } from './email.ts';
import type { Env } from './index.ts';

export const AVISO = 'aviso:2026-12';
const LIMITE = 20;
const DIA = 86400000;
const LEASE = 300000;
const iso = (ms: number) => new Date(ms).toISOString();

// Quem entrou depois já conheceu o curso no site. O bloqueio do CRM é
// conferido pelo HMAC em enviarResend, antes da reserva. Até a versão 3 dos
// emails, concluir apagava a saída. Na dúvida, fica fora quem concluiu com
// opção registrada e sem o email de conclusão enviado nessa mesma opção.
const ELEGIVEL = `i.curso='${CHATGPT}' AND i.criada_em<'2026-12-17T00:00:00.000Z'
  AND i.status NOT IN ('unsubscribed','bounced')
  AND (i.status!='completed' OR i.opcao_em IS NULL OR EXISTS (SELECT 1 FROM curso_email_envio f
    WHERE f.curso=i.curso AND f.email=i.email AND f.chave='conclusao' AND f.estado='enviado' AND f.opcao_versao=i.opcao_versao))
  AND NOT EXISTS (SELECT 1 FROM conta_email c WHERE c.email=i.email)`;
// O Resend guarda a chave de idempotência por 24 horas. Depois disso, repetir
// uma chamada sem resposta poderia entregar o aviso duas vezes.
const REPETIR = `e.estado!='enviado' AND e.tentativas<4 AND e.iniciado_em>? AND e.atualizado_em<?`;

async function mensagem(env: Env, email: string) {
  const sair = await saidaCurso(email, env.CONFIRM_SECRET);
  return payloadCurso(email, 'aviso', avisoCurso(CURSO_URL + 'unsubscribe/?' + sair), sair);
}

async function avisar(env: Env, deps: Clock, email: string) {
  const guard = await guardaCurso(email, env);
  const body = await mensagem(env, email);
  let when = '';
  // Uma só escrita confere a inscrição e reserva a tentativa. Sem ela, nada sai.
  // O aviso não depende do progresso: com os 31 bits ligados, marcar uma aula não
  // cancela a repetição. Mudar a opção de emails ainda cancela (0029).
  const resultado = await enviarResend(env, deps, email, AVISO, body, async () => {
    const now = deps.now();
    when = iso(now);
    const r = await env.DB.prepare(`INSERT INTO curso_email_envio AS e
      (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,opcao_versao,versao_email,aulas_marcadas)
      SELECT i.curso,i.email,?,'reservado',1,?,?,i.opcao_versao,${VERSAO},2147483647 FROM curso_inscricao i
      WHERE i.email=? AND ${ELEGIVEL} AND ${PERMITIDO}
      ON CONFLICT(curso,email,chave) DO UPDATE SET
        estado='reservado', tentativas=e.tentativas+1, atualizado_em=excluded.atualizado_em
      WHERE ${REPETIR}`)
      .bind(AVISO, when, when, email, ...guard, iso(now - DIA), iso(now - LEASE)).run();
    return r.meta?.changes === 1;
  });
  if (resultado !== 'enviado' && resultado !== 'falhou' && resultado !== 'conflito') return false;
  // O conflito é terminal: a mesma chave já saiu com outro conteúdo.
  await env.DB.prepare(`UPDATE curso_email_envio SET estado=?, atualizado_em=?
      ${resultado === 'conflito' ? ', iniciado_em=NULL' : ''}
    WHERE curso=? AND email=? AND chave=? AND estado='reservado' AND atualizado_em=?`)
    .bind(resultado === 'enviado' ? 'enviado' : 'falhou', iso(deps.now()), CHATGPT, email, AVISO, when).run();
  if (resultado !== 'enviado') console.error('curso: aviso não enviado');
  return true;
}

export async function rodadaAviso(env: Env, deps: Clock) {
  if (env.CURSO_EMAILS_ATIVO !== '1' || !env.CURSO_AVISO) return;
  if (env.CURSO_AVISO === 'teste') {
    // Só para o Gui. Sem reserva, a chave vem do conteúdo: as rodadas do mesmo
    // dia não repetem o email, e um texto corrigido sai de novo.
    const email = normalizeEmail(env.CONTACT_FORWARD_TO ?? '');
    const resultado = email && await enviarResend(env, deps, email, null, await mensagem(env, email), async () => true);
    if (resultado !== 'enviado') console.error('curso: teste do aviso não enviado');
    return;
  }
  if (env.CURSO_AVISO !== 'inscritos') return console.error('curso: CURSO_AVISO inválido');
  const now = deps.now();
  const sql = env.DB.prepare(`SELECT i.email FROM curso_inscricao i WHERE ${ELEGIVEL}
    AND NOT EXISTS (SELECT 1 FROM curso_email_envio e
      WHERE e.curso=i.curso AND e.email=i.email AND e.chave=? AND NOT coalesce(${REPETIR},0))
    ORDER BY i.email`).bind(AVISO, iso(now - DIA), iso(now - LEASE));
  if (!sql.all) throw new Error('consulta indisponível');
  const { results } = await sql.all<{ email: string }>();
  let atendidos = 0;
  let erros = 0;
  // Os bloqueados voltam na consulta de cada rodada, mas não ocupam vaga.
  for (const { email } of results ?? []) {
    try {
      if (!await avisar(env, deps, email)) continue;
    } catch {
      erros++;
    }
    if (++atendidos === LIMITE) break;
    await deps.pausa?.();
  }
  if (erros) console.error('curso: falhas na rodada do aviso', erros);
}
