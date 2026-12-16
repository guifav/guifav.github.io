// #306. Reserva por pessoa e chave, revalidação antes do envio e confirmação
// transacional. O relógio do cron é UTC, a chave do diário é de São Paulo.
import { TTL_MS } from './token.ts';
import { checkBloqueado } from './bloqueio.ts';
import { sha256Hex } from './conversoes.ts';
import { CHATGPT, guardaCurso, PERMITIDO } from './curso-estado.ts';
import { AULAS, cursoEmail, CURSO_URL, type Modelo } from './curso-email.ts';
import { saidaCurso } from './curso-links.ts';
import type { Env, Deps } from './index.ts';

const DIA = 86400000;
const LEASE = 300000;
const TOTAL = AULAS.length;
const LIMITE = 20;
export const REMETENTE = 'ChatGPT no dia a dia <chatgpt-no-dia-a-dia@guifav.dev>';
const ATIVO = "status='active' AND emails=1";
const CADASTRO = 'curso=? AND email=?';
const ENTREGA = CADASTRO + ' AND chave=?';
const iso = (ms: number) => new Date(ms).toISOString();
const calendario = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' });
const dataSP = (ms: number) => calendario.format(ms);
export type Clock = Pick<Deps, 'fetch' | 'now' | 'forgetTimeoutMs'> & { pausa?: () => Promise<void> };
type Inscricao = {
  email: string; uid: string | null; emails: number; status: string; opcao_versao: number;
  ultimo_email_em: string | null; proxima_aula: number | null; sem_praticar: number;
  aulas: string | null; ultima: string | null;
};
type Plano = { chave: string; modelo: Modelo; aula: number; feitas: number };
type Reserva = Plano & { atualizado_em: string; iniciado_em: string; tentativas: number; estado: string };

const LEITURA = `SELECT i.*,
  (SELECT group_concat(aula) FROM curso_progresso p WHERE p.curso=i.curso AND p.email=i.email AND aula>0) AS aulas,
  (SELECT max(assistida_em) FROM curso_progresso p WHERE p.curso=i.curso AND p.email=i.email AND aula>0) AS ultima
  FROM curso_inscricao i`;

function proxima(i: Inscricao) {
  const feitas = new Set(i.aulas ? i.aulas.split(',').map(Number) : []);
  return { feitas: feitas.size, aula: i.uid ? AULAS.find(d => !feitas.has(d.aula))?.aula ?? TOTAL : i.proxima_aula ?? 1 };
}

export function diario(i: Inscricao, now: number): Plano | null {
  const { feitas, aula } = proxima(i);
  if (feitas === TOTAL) return { chave: 'conclusao', modelo: 'conclusao', aula, feitas };
  if (i.emails !== 1 || i.status !== 'active' || aula > TOTAL) return null;
  if (i.uid && i.ultima && i.ultima > iso(now - DIA) && (!i.ultimo_email_em || i.ultima > i.ultimo_email_em)) return null;
  if (!i.uid && i.ultimo_email_em && dataSP(Date.parse(i.ultimo_email_em)) === dataSP(now)) return null;
  const passos = ['nudge', 'urgency', 'fomo', 'self-investment', 'farewell'] as const;
  const modelo = i.uid ? passos[Math.min(i.sem_praticar, 4)] : 'nudge';
  return { chave: 'diario:' + dataSP(now), modelo, feitas, aula };
}

async function ler(env: Env, email: string, guard: string[]) {
  return env.DB.prepare(`${LEITURA} WHERE i.curso=? AND i.email=? AND ${PERMITIDO}`)
    .bind(CHATGPT, email, ...guard).first<Inscricao>();
}

export async function enviarResend(env: Env, deps: Clock, email: string, chave: string,
  msg: { subject: string; html: string; text: string }, sair: string,
  confirmarPermissao: () => Promise<unknown>): Promise<boolean> {
  if (env.CURSO_EMAILS_ATIVO !== '1' || !env.RESEND_API_KEY) return false;
  const id = await sha256Hex([CHATGPT, email, chave].join('\n'));
  if (await checkBloqueado(env.DB, email, env.FORGET_HMAC_KEY, deps.forgetTimeoutMs) !== 'ok') return false;
  try {
    // Última leitura antes do Resend. O bloqueio pode ter demorado o
    // suficiente para a pessoa sair, revogar a opção ou pedir remoção.
    if (!await confirmarPermissao()) return false;
    const r = await deps.fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(12000),
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json', 'Idempotency-Key': id },
      body: JSON.stringify({
        from: REMETENTE, to: [email], reply_to: env.REPLY_TO, ...msg,
        headers: { 'List-Unsubscribe': '<' + env.WORKER_URL + '/curso/descadastro?' + sair + '>',
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      }),
    });
    if (r.ok) return true;
    if (r.status !== 409) return false;
    const error = await r.json() as { name?: string };
    return error.name === 'invalid_idempotent_request';
  } catch {
    return false;
  }
}

async function reservar(env: Env, email: string, plano: Plano, guard: string[], now: number, retry: boolean, opcao: number) {
  const when = iso(now);
  const dia = plano.chave.startsWith('diario:') ? dataSP(now) : null;
  const ativo = `EXISTS (SELECT 1 FROM curso_inscricao WHERE ${CADASTRO} AND ${ATIVO} AND opcao_versao IS ?)`;
  const key = [CHATGPT, email, plano.chave];
  const r = retry
    ? await env.DB.prepare(`UPDATE OR IGNORE curso_email_envio SET dia_envio=?, estado='reservado', atualizado_em=?, tentativas=tentativas+1
        WHERE ${ENTREGA} AND estado IN ('reservado','falhou') AND atualizado_em<? AND iniciado_em>?
          AND tentativas<4 AND opcao_versao=? AND ${PERMITIDO} AND ${ativo}`)
        .bind(dia, when, ...key, iso(now - LEASE), iso(now - DIA), opcao, ...guard, CHATGPT, email, opcao).run()
    : await env.DB.prepare(`INSERT INTO curso_email_envio
        (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,modelo,aula,feitas,dia_envio,opcao_versao)
        SELECT ?,?,?,'reservado',1,?,?,?,?,?,?,? WHERE ${PERMITIDO} AND ${ativo}
        ON CONFLICT DO NOTHING`)
        .bind(...key, when, when, plano.modelo, plano.aula, plano.feitas, dia, opcao, ...guard, CHATGPT, email, opcao).run();
  return r.meta?.changes === 1;
}

async function entregar(env: Env, deps: Clock, i: Inscricao, plano: Plano, retry = false) {
  const { email } = i;
  const now = deps.now();
  const guard = await guardaCurso(email, env);
  if (!env.DB.batch || env.CURSO_EMAILS_ATIVO !== '1' || !await reservar(env, email, plano, guard, now, retry, i.opcao_versao)) return;
  const atual = await ler(env, email, guard);
  if (!atual || atual.status !== 'active' || !atual.emails || atual.opcao_versao !== i.opcao_versao) return;
  if (atual.uid !== i.uid || atual.aulas !== i.aulas || atual.proxima_aula !== i.proxima_aula || atual.sem_praticar !== i.sem_praticar) return;
  const sair = await saidaCurso(email, env.CONFIRM_SECRET);
  const msg = cursoEmail(plano.modelo, plano.aula, plano.feitas, CURSO_URL + 'unsubscribe/?' + sair);
  const envio = [CHATGPT, email, plano.chave, iso(now)];
  const ok = await enviarResend(env, deps, email, plano.chave, msg, sair, () =>
    env.DB.prepare(`SELECT 1 AS ok FROM (${LEITURA} WHERE i.curso=? AND i.email=?)
      WHERE ${ATIVO} AND opcao_versao IS ? AND uid IS ? AND proxima_aula IS ? AND sem_praticar=?
      AND ultima IS ? AND aulas IS ? AND ${PERMITIDO}
      AND EXISTS (SELECT 1 FROM curso_email_envio WHERE ${ENTREGA} AND atualizado_em=? AND estado='reservado')`)
      .bind(CHATGPT, email, i.opcao_versao, i.uid, i.proxima_aula, i.sem_praticar, i.ultima, i.aulas, ...guard, ...envio).first());
  const confirmar = env.DB.prepare(`UPDATE curso_email_envio SET estado=?, atualizado_em=?
    WHERE ${ENTREGA} AND atualizado_em=? AND estado='reservado' AND ${PERMITIDO}`)
    .bind(ok ? 'enviado' : 'falhou', iso(deps.now()), ...envio, ...guard);
  if (!ok) {
    await confirmar.run();
    console.error('curso: envio falhou');
    return;
  }

  // Não sobrescrever uma desativação ou prática concorrente. A reserva só é
  // marcada enviada no mesmo lote que avança a sequência da inscrição.
  const fim = plano.modelo === 'conclusao' || plano.modelo === 'farewell';
  const avanca = !i.uid && (plano.chave === 'boas-vindas' || plano.chave.startsWith('diario:'));
  const passo = i.uid && plano.chave.startsWith('diario:') ? 1 : 0;
  const status = fim ? (plano.modelo === 'conclusao' ? 'completed' : 'churned') : 'active';
  // Registrar a entrega mesmo se houve prática ou saída durante a chamada.
  const registrar = env.DB.prepare(`UPDATE curso_inscricao SET ultimo_email_em=max(coalesce(ultimo_email_em,''),?)
    WHERE ${CADASTRO} AND ${PERMITIDO}
      AND EXISTS (SELECT 1 FROM curso_email_envio WHERE ${ENTREGA} AND atualizado_em=? AND estado='reservado')`)
    .bind(iso(deps.now()), CHATGPT, email, ...guard, ...envio);
  const atualizar = env.DB.prepare(`UPDATE curso_inscricao SET
      status=?, emails=?, sem_praticar=sem_praticar+?,
      proxima_aula=CASE WHEN ? AND uid IS NULL THEN ? ELSE proxima_aula END
    WHERE ${CADASTRO} AND ${ATIVO} AND opcao_versao IS ? AND uid IS ? AND ${PERMITIDO}
      AND EXISTS (SELECT 1 FROM curso_email_envio WHERE ${ENTREGA} AND atualizado_em=? AND estado='reservado')
      AND (SELECT max(assistida_em) FROM curso_progresso WHERE ${CADASTRO} AND aula>0) IS ?
      AND (SELECT count(*) FROM curso_progresso WHERE ${CADASTRO} AND aula>0)=?`)
    .bind(status, fim || (avanca && plano.aula === TOTAL) ? 0 : 1, passo, avanca ? 1 : 0,
      plano.aula + 1, CHATGPT, email, i.opcao_versao, i.uid, ...guard, ...envio, CHATGPT, email, i.ultima, CHATGPT, email, proxima(i).feitas);
  await env.DB.batch([registrar, atualizar, confirmar]);
}

async function concluir(env: Env, i: Inscricao) {
  const guard = await guardaCurso(i.email, env);
  await env.DB.prepare(`UPDATE curso_inscricao SET status='completed',emails=0
    WHERE ${CADASTRO} AND status!='completed' AND ${PERMITIDO}
    AND (?=0 OR emails=0 OR EXISTS (SELECT 1 FROM curso_email_envio WHERE ${CADASTRO} AND chave='conclusao' AND estado='enviado'))
    AND (SELECT count(*) FROM curso_progresso WHERE ${CADASTRO} AND aula>0)=?`)
    .bind(CHATGPT, i.email, ...guard, Number(env.CURSO_EMAILS_ATIVO === '1'), CHATGPT, i.email, CHATGPT, i.email, TOTAL).run();
}

export async function aposAula(env: Env, deps: Clock, email: string, aula: number, sincronizar: boolean, primeira = true) {
  const i = await ler(env, email, await guardaCurso(email, env));
  if (!i || i.status === 'completed') return;
  const { feitas } = proxima(i);
  if (feitas === TOTAL) {
    await concluir(env, i);
    if (!i.emails) return;
  }
  if (sincronizar || !i.emails || env.CURSO_EMAILS_ATIVO !== '1') return;
  if (feitas === TOTAL) return entregar(env, deps, i, { chave: 'conclusao', modelo: 'conclusao', aula, feitas });
  if (primeira && aula !== TOTAL) await entregar(env, deps, i, { chave: 'aula:' + aula, modelo: 'aula', aula, feitas });
}

export async function boasVindas(env: Env, deps: Clock, email: string) {
  const i = await ler(env, email, await guardaCurso(email, env));
  if (!i || !i.emails || i.status !== 'active') return;
  const { feitas, aula } = proxima(i);
  if (feitas === TOTAL || aula > TOTAL) return;
  await entregar(env, deps, i, { chave: 'boas-vindas', modelo: 'boas-vindas', aula, feitas });
}

// Só entram na fila reservas da opção vigente. Um descadastro seguido de
// reinscrição não pode reabrir um lembrete ou despedida de outra sequência.
type Item = Pick<Inscricao, 'email' | 'opcao_versao'> & { repetir: string | null };
// Tratar todos os filtros antes do limite. Uma reserva obsoleta (por
// exemplo, um lembrete anterior à última prática) não ocupa vaga na fila.
const PENDENTE = `e.curso=i.curso AND e.email=i.email AND e.estado IN ('reservado','falhou')
  AND (limites.contar=1 OR e.tentativas<4) AND e.iniciado_em>limites.corte AND e.opcao_versao=i.opcao_versao
  AND CASE
    WHEN i.feitas=? THEN e.modelo='conclusao'
    WHEN e.modelo='conclusao' THEN 0
    WHEN e.modelo='aula' THEN instr(','||i.aulas||',', ','||e.aula||',')>0
    WHEN e.modelo='boas-vindas' THEN 1
    ELSE i.pode_diario AND e.feitas=i.feitas AND (i.ultima IS NULL OR i.ultima<=e.iniciado_em)
      AND e.modelo=CASE WHEN i.uid IS NULL OR i.sem_praticar=0 THEN 'nudge'
        WHEN i.sem_praticar=1 THEN 'urgency' WHEN i.sem_praticar=2 THEN 'fomo'
        WHEN i.sem_praticar=3 THEN 'self-investment' ELSE 'farewell' END
      AND CASE WHEN i.uid IS NULL THEN i.proxima_aula=e.aula ELSE
        (SELECT count(*) FROM curso_progresso p WHERE p.curso=i.curso AND p.email=i.email
          AND p.aula>0 AND p.aula<e.aula)=e.aula-1
        AND instr(','||coalesce(i.aulas,'')||',', ','||e.aula||',')=0 END
      AND NOT EXISTS (SELECT 1 FROM curso_email_envio outro
        WHERE outro.curso=i.curso AND outro.email=i.email AND outro.dia_envio=limites.hoje AND outro.chave!=e.chave)
  END`;

async function fila(env: Env, now: number, contar = false) {
  const hoje = dataSP(now);
  const query = env.DB.prepare(`WITH limites AS (SELECT ? AS hoje, ? AS inicio, ? AS corte, ? AS lease, ? AS contar),
  progresso AS (
    SELECT dados.*, coalesce(length(aulas)-length(replace(aulas,',',''))+1,0) AS feitas,
      (uid IS NOT NULL OR (coalesce(proxima_aula,1)<=? AND coalesce(ultimo_email_em,'')<inicio))
      AND (ultima IS NULL OR ultima<=corte OR ultima<=ultimo_email_em) AS pode_diario
    FROM (${LEITURA} WHERE i.curso=? AND i.status!='completed') dados, limites
  ), fila AS (
    SELECT i.*, limites.lease, limites.hoje, limites.contar, (SELECT e.chave FROM curso_email_envio e WHERE ${PENDENTE}
      ORDER BY e.atualizado_em,e.chave LIMIT 1) AS pendente,
      (SELECT e.estado FROM curso_email_envio e
        WHERE e.curso=i.curso AND e.email=i.email AND e.chave='conclusao') AS conclusao
    FROM progresso i, limites
  )
  SELECT email,opcao_versao,pendente AS repetir,count(*) OVER () AS total FROM fila
  WHERE (feitas=? AND (emails=0 OR conclusao IS NULL OR conclusao='enviado'))
    OR (emails=1 AND (
      EXISTS (SELECT 1 FROM curso_email_envio e WHERE e.curso=fila.curso AND e.email=fila.email
        AND e.chave=fila.pendente AND (contar=1 OR e.atualizado_em<lease))
      OR (feitas<? AND pendente IS NULL AND pode_diario
        AND NOT EXISTS (SELECT 1 FROM curso_email_envio e WHERE e.curso=fila.curso AND e.email=fila.email
          AND (e.dia_envio=hoje OR e.chave='diario:'||hoje)))
    )) ORDER BY repetir IS NULL, ultimo_email_em,email LIMIT ?`)
    .bind(hoje, hoje+'T03:00:00.000Z', iso(now-DIA), iso(now-LEASE), Number(contar), TOTAL, CHATGPT, TOTAL, TOTAL, TOTAL, contar ? 1 : LIMITE);
  if (!query.all) throw new Error('consulta indisponível');
  const { results } = await query.all<Item & { total: number }>();
  if (!results) throw new Error('fila indisponível');
  return results;
}

async function processar(env: Env, deps: Clock, item: Item) {
  const { email, repetir } = item;
  const guard = await guardaCurso(email, env);
  const i = await ler(env, email, guard);
  if (!i || i.status === 'completed' || i.opcao_versao !== item.opcao_versao) return;
  const plano = diario(i, deps.now());
  if (plano?.modelo === 'conclusao') await concluir(env, i);
  if (!i.emails) return;
  if (plano?.modelo === 'conclusao' && repetir !== 'conclusao') return entregar(env, deps, i, plano);
  if (!repetir) {
    if (plano) await entregar(env, deps, i, plano);
    return;
  }
  const reserva = await env.DB.prepare(`SELECT * FROM curso_email_envio WHERE ${ENTREGA} AND ${PERMITIDO}`)
    .bind(CHATGPT, email, repetir, ...guard).first<Reserva>();
  if (!reserva?.modelo || reserva.estado === 'enviado') return;
  // Não repetir uma despedida depois de a pessoa voltar a praticar.
  if (repetir.startsWith('diario:') && (!plano || plano.modelo !== reserva.modelo || plano.aula !== reserva.aula)) return;
  if (reserva.modelo === 'conclusao' && plano?.modelo !== 'conclusao') return;
  if (reserva.modelo === 'aula' && !i.aulas?.split(',').includes(String(reserva.aula))) return;
  await entregar(env, deps, i, reserva, true);
}

export async function rodadaCurso(env: Env, deps: Clock, agendado = deps.now()) {
  const now = deps.now();
  await env.DB.prepare(`DELETE FROM curso_email_envio WHERE curso=? AND chave LIKE 'diario:%' AND atualizado_em<?`)
    .bind(CHATGPT, iso(now - 30 * DIA)).run();
  await env.DB.prepare('DELETE FROM curso_confirmacao_cancelada WHERE cancelada_em<=?')
    .bind(iso(now - TTL_MS)).run();
  if (env.CURSO_EMAILS_ATIVO !== '1') {
    const sql = env.DB.prepare(`${LEITURA} WHERE i.curso=? AND i.status!='completed'
      AND (SELECT count(*) FROM curso_progresso p WHERE p.curso=i.curso AND p.email=i.email AND p.aula>0)=?
      ORDER BY i.email LIMIT ?`).bind(CHATGPT, TOTAL, LIMITE);
    if (!sql.all) throw new Error('consulta indisponível');
    const { results } = await sql.all<Inscricao>();
    if (!results) throw new Error('fila indisponível');
    for (const i of results) await concluir(env, i);
    return;
  }
  const lote = await fila(env, now);
  let erros = 0;
  for (const item of lote) {
    if (item !== lote[0]) await deps.pausa?.();
    try {
      await processar(env, deps, item);
    } catch {
      erros++;
    }
  }
  if (erros) console.error('curso: falhas na rodada', erros);
  if (new Date(agendado).getUTCMinutes() === 50) {
    const restam = (await fila(env, deps.now(), true))[0]?.total ?? 0;
    if (restam) console.error('curso: pendentes na última rodada', restam);
  }
}
