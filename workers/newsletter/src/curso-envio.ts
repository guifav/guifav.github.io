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
const PRINCIPAL = 'NOT EXISTS (SELECT 1 FROM conta_email WHERE email=?)';
const RESERVA = `${ENTREGA} AND atualizado_em=? AND opcao_versao=? AND estado='reservado'`;
const iso = (ms: number) => new Date(ms).toISOString();
const calendario = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' });
const dataSP = (ms: number) => calendario.format(ms);
export type Clock = Pick<Deps, 'fetch' | 'now' | 'forgetTimeoutMs'> & { pausa?: () => Promise<void> };
type Inscricao = {
  email: string; uid: string | null; emails: number; status: string; opcao_versao: number;
  ultimo_email_em: string | null; proxima_aula: number | null; sem_praticar: number;
  aulas: string | null; ultima: string | null;
};
type Opcao = Pick<Inscricao, 'email' | 'opcao_versao'>;
type Plano = { chave: string; modelo: Modelo; aula: number; feitas: number };
type Reserva = Plano & { atualizado_em: string; iniciado_em: string; tentativas: number; estado: string; opcao_versao: number };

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
  return env.DB.prepare(`${LEITURA} WHERE i.curso=? AND i.email=? AND ${PERMITIDO} AND ${PRINCIPAL}`)
    .bind(CHATGPT, email, ...guard, email).first<Inscricao>();
}

type Resultado = 'enviado' | 'falhou' | 'bloqueado' | 'cancelado';

export async function enviarResend(env: Env, deps: Clock, email: string, chave: string,
  msg: { subject: string; html: string; text: string }, sair: string,
  confirmarPermissao: () => Promise<unknown>): Promise<Resultado> {
  if (env.CURSO_EMAILS_ATIVO !== '1' || !env.RESEND_API_KEY) return 'falhou';
  const id = await sha256Hex([CHATGPT, email, chave].join('\n'));
  const bloqueio = await checkBloqueado(env.DB, email, env.FORGET_HMAC_KEY, deps.forgetTimeoutMs);
  if (bloqueio === 'bloqueado') return 'bloqueado';
  if (bloqueio === 'error') return 'falhou';
  try {
    // Última leitura antes do Resend. O bloqueio pode ter demorado o
    // suficiente para a pessoa sair, revogar a opção ou pedir remoção.
    if (!await confirmarPermissao()) return 'cancelado';
    const r = await deps.fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(12000),
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json', 'Idempotency-Key': id },
      body: JSON.stringify({
        from: REMETENTE, to: [email], reply_to: env.REPLY_TO, ...msg,
        headers: { 'List-Unsubscribe': '<' + env.WORKER_URL + '/curso/descadastro?' + sair + '>',
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      }),
    });
    if (r.ok) return 'enviado';
    if (r.status !== 409) return 'falhou';
    const error = await r.json() as { name?: string };
    return error.name === 'invalid_idempotent_request' ? 'enviado' : 'falhou';
  } catch {
    return 'falhou';
  }
}

// No batch do POST, antes de marcar o bit e inserir a aula. Assim, nem
// mesmo um cron logo após uma remarcação vê 31 aulas com uma opção aberta.
export function prepararAula(env: Env, email: string, aula: number, when: string, guard: string[], sincronizar: boolean) {
  const bit = 2 ** (aula - 1);
  const ativa = env.CURSO_EMAILS_ATIVO === '1';
  const nova = `${CADASTRO} AND ${PERMITIDO} AND ${PRINCIPAL}
    AND NOT EXISTS (SELECT 1 FROM curso_progresso WHERE ${CADASTRO} AND aula=?)`;
  const args = [CHATGPT, email, ...guard, email, CHATGPT, email, aula];
  const feitas = `(SELECT count(*)+1 FROM curso_progresso WHERE ${CADASTRO} AND aula>0)`;
  const encerrar = env.DB.prepare(`UPDATE curso_inscricao SET status='completed',emails=0
    WHERE ${nova} AND status!='completed' AND (emails=0 OR ?=0 OR (aulas_locais & ?)!=0)
      AND ${feitas}=?`).bind(...args, Number(ativa), bit, CHATGPT, email, TOTAL);
  if (!ativa || sincronizar) return [encerrar];

  // A PK protege a mesma chave em POSTs concorrentes. A aula 31 avulsa
  // não tem notificação própria, só a conclusão das 31 aulas.
  const reservar = env.DB.prepare(`INSERT INTO curso_email_envio
    (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,modelo,aula,feitas,opcao_versao)
    SELECT curso,email,CASE WHEN feitas=? THEN 'conclusao' ELSE ? END,'reservado',1,?,?,
      CASE WHEN feitas=? THEN 'conclusao' ELSE 'aula' END,?,feitas,opcao_versao
    FROM (SELECT curso,email,opcao_versao,${feitas} AS feitas FROM curso_inscricao
      WHERE ${nova} AND ${ATIVO} AND (aulas_locais & ?)=0)
    WHERE feitas=? OR ?
    ON CONFLICT DO NOTHING`)
    .bind(TOTAL, 'aula:' + aula, when, when, TOTAL, aula, CHATGPT, email, ...args, bit, TOTAL, Number(aula !== TOTAL));
  return [encerrar, reservar];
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
  return despachar(env, deps, i, plano, guard, iso(now));
}

// Só a opção verificada. Uma adesão explícita posterior continua possível,
// mas não pode aproveitar as reservas antigas.
function suspender(env: Env, i: Opcao, guard: string[], now: number, envio?: (string | number)[]) {
  return env.DB.prepare(`UPDATE curso_inscricao SET emails=0, opcao_versao=opcao_versao+1,
    opcao_em=max(coalesce(opcao_em,''),?), status=CASE WHEN
      (SELECT count(*) FROM curso_progresso WHERE ${CADASTRO} AND aula>0)=? THEN 'completed' ELSE status END
    WHERE ${CADASTRO} AND ${ATIVO} AND opcao_versao=? AND ${PERMITIDO} AND ${PRINCIPAL}
      ${envio ? `AND EXISTS (SELECT 1 FROM curso_email_envio WHERE ${RESERVA})` : ''}`)
    .bind(iso(now), CHATGPT, i.email, TOTAL, CHATGPT, i.email, i.opcao_versao, ...guard, i.email, ...(envio ?? []));
}

async function despachar(env: Env, deps: Clock, i: Inscricao, plano: Plano, guard: string[], reservadoEm: string) {
  if (!env.DB.batch) throw new Error('lote indisponível');
  const { email } = i;
  const sair = await saidaCurso(email, env.CONFIRM_SECRET);
  const msg = cursoEmail(plano.modelo, plano.aula, plano.feitas, CURSO_URL + 'unsubscribe/?' + sair);
  const envio = [CHATGPT, email, plano.chave, reservadoEm, i.opcao_versao];
  const resultado = await enviarResend(env, deps, email, plano.chave, msg, sair, () =>
    env.DB.prepare(`SELECT 1 AS ok FROM (${LEITURA} WHERE i.curso=? AND i.email=?)
      WHERE ${ATIVO} AND opcao_versao IS ? AND uid IS ? AND proxima_aula IS ? AND sem_praticar=?
      AND ultima IS ? AND aulas IS ? AND ${PERMITIDO} AND ${PRINCIPAL}
      AND EXISTS (SELECT 1 FROM curso_email_envio WHERE ${RESERVA} AND atualizado_em>=? AND iniciado_em>?)`)
      .bind(CHATGPT, email, i.opcao_versao, i.uid, i.proxima_aula, i.sem_praticar, i.ultima, i.aulas, ...guard,
        email, ...envio, iso(deps.now() - LEASE), iso(deps.now() - DIA)).first());
  const now = deps.now();
  const confirmar = env.DB.prepare(`UPDATE curso_email_envio SET estado=?, atualizado_em=?
    WHERE ${RESERVA} AND ${PERMITIDO} AND ${PRINCIPAL}`)
    .bind(resultado === 'enviado' ? 'enviado' : 'falhou', iso(now), ...envio, ...guard, email);
  if (resultado === 'bloqueado') {
    await env.DB.batch([suspender(env, i, guard, now, envio), confirmar]);
    return resultado;
  }
  if (resultado !== 'enviado') {
    const lote = [confirmar];
    if (plano.modelo === 'conclusao') lote.push(concluir(env, i, guard, now));
    await env.DB.batch(lote);
    if (resultado === 'falhou') console.error('curso: envio falhou');
    return resultado;
  }

  // Não sobrescrever uma desativação ou prática concorrente. A reserva só é
  // marcada enviada no mesmo lote que avança a sequência da inscrição.
  const fim = plano.modelo === 'conclusao' || plano.modelo === 'farewell';
  const avanca = !i.uid && (plano.chave === 'boas-vindas' || plano.chave.startsWith('diario:'));
  const passo = i.uid && plano.chave.startsWith('diario:') ? 1 : 0;
  const status = fim ? (plano.modelo === 'conclusao' ? 'completed' : 'churned') : 'active';
  // Registrar a entrega mesmo se houve prática durante a chamada.
  const registrar = env.DB.prepare(`UPDATE curso_inscricao SET ultimo_email_em=max(coalesce(ultimo_email_em,''),?)
    WHERE ${CADASTRO} AND ${PERMITIDO} AND ${PRINCIPAL} AND opcao_versao=?
      AND EXISTS (SELECT 1 FROM curso_email_envio WHERE ${RESERVA})`)
    .bind(iso(now), CHATGPT, email, ...guard, email, i.opcao_versao, ...envio);
  const atualizar = env.DB.prepare(`UPDATE curso_inscricao SET
      status=?, emails=?, sem_praticar=sem_praticar+?,
      proxima_aula=CASE WHEN ? AND uid IS NULL THEN ? ELSE proxima_aula END
    WHERE ${CADASTRO} AND ${ATIVO} AND opcao_versao IS ? AND uid IS ? AND ${PERMITIDO} AND ${PRINCIPAL}
      AND EXISTS (SELECT 1 FROM curso_email_envio WHERE ${RESERVA})
      AND (SELECT max(assistida_em) FROM curso_progresso WHERE ${CADASTRO} AND aula>0) IS ?
      AND (SELECT count(*) FROM curso_progresso WHERE ${CADASTRO} AND aula>0)=?`)
    .bind(status, fim || (avanca && plano.aula === TOTAL) ? 0 : 1, passo, avanca ? 1 : 0,
      plano.aula + 1, CHATGPT, email, i.opcao_versao, i.uid, ...guard, email, ...envio, CHATGPT, email, i.ultima, CHATGPT, email, proxima(i).feitas);
  await env.DB.batch([registrar, atualizar, confirmar]);
  return resultado;
}

// A conclusão só espera enquanto ainda há uma entrega possível. A quarta
// reserva pode estar em voo, ao contrário de uma quarta falha já confirmada.
const CONCLUSAO = "e.curso=i.curso AND e.email=i.email AND e.chave='conclusao'";
const FINALIZAVEL = `i.status!='completed' AND
  (SELECT count(*) FROM curso_progresso p WHERE p.curso=i.curso AND p.email=i.email AND p.aula>0)=?
  AND (i.emails=0 OR ?=0 OR EXISTS (SELECT 1 FROM curso_email_envio e WHERE ${CONCLUSAO} AND
    (e.estado='enviado' OR e.opcao_versao!=i.opcao_versao OR e.modelo IS NOT 'conclusao'
     OR e.iniciado_em IS NULL OR e.iniciado_em<=? OR e.aula IS NULL OR e.feitas IS NOT ?
     OR (e.tentativas>=4 AND (e.estado='falhou' OR e.atualizado_em<?)))))`;

function limitesConclusao(env: Env, now: number) {
  return [TOTAL, Number(env.CURSO_EMAILS_ATIVO === '1'), iso(now - DIA), TOTAL, iso(now - LEASE)];
}

function concluir(env: Env, i: Opcao, guard: string[], now: number) {
  return env.DB.prepare(`UPDATE curso_inscricao AS i SET status='completed',emails=0
    WHERE ${CADASTRO} AND opcao_versao=? AND ${PERMITIDO} AND ${PRINCIPAL} AND ${FINALIZAVEL}`)
    .bind(CHATGPT, i.email, i.opcao_versao, ...guard, i.email, ...limitesConclusao(env, now));
}

// Reconciliação separada do lote de envios. Reavaliar a condição na escrita
// protege contra uma opção, prática ou confirmação entre a seleção e o UPDATE.
async function reconciliar(env: Env, now: number) {
  let depois = '';
  for (;;) {
    const sql = env.DB.prepare(`SELECT i.email,i.opcao_versao FROM curso_inscricao i
      WHERE i.curso=? AND i.email>? AND ${FINALIZAVEL} ORDER BY i.email LIMIT ?`)
      .bind(CHATGPT, depois, ...limitesConclusao(env, now), LIMITE);
    if (!sql.all) throw new Error('consulta indisponível');
    const { results } = await sql.all<Opcao>();
    if (!results) throw new Error('fila indisponível');
    if (!results.length) return;
    if (!env.DB.batch) throw new Error('lote indisponível');
    await env.DB.batch(await Promise.all(results.map(async i => concluir(env, i, await guardaCurso(i.email, env), now))));
    if (results.length < LIMITE) return;
    depois = results[results.length - 1].email;
  }
}

export async function aposAula(env: Env, deps: Clock, email: string, aula: number, reservadoEm: string) {
  const guard = await guardaCurso(email, env);
  const i = await ler(env, email, guard);
  if (!i || i.status === 'completed' || !i.emails || !i.aulas?.split(',').includes(String(aula))) return;
  const reserva = await env.DB.prepare(`SELECT * FROM curso_email_envio WHERE ${CADASTRO}
    AND aula=? AND modelo IN ('aula','conclusao') AND estado='reservado' AND tentativas=1
    AND iniciado_em=? AND atualizado_em=? AND opcao_versao=?`)
    .bind(CHATGPT, email, aula, reservadoEm, reservadoEm, i.opcao_versao).first<Reserva>();
  if (!reserva || (proxima(i).feitas === TOTAL) !== (reserva.modelo === 'conclusao')) return;
  await despachar(env, deps, i, reserva, guard, reservadoEm);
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
type Item = Opcao & { repetir: string | null; ultimo_email_em: string | null };
// Tratar todos os filtros antes do limite. Uma reserva obsoleta (por
// exemplo, um lembrete anterior à última prática) não ocupa vaga na fila.
const PENDENTE = `e.curso=i.curso AND e.email=i.email AND e.estado IN ('reservado','falhou')
  AND (limites.contar=1 OR e.tentativas<4) AND e.iniciado_em>limites.corte AND e.opcao_versao=i.opcao_versao
  AND CASE
    WHEN i.feitas=? THEN e.chave='conclusao' AND e.modelo='conclusao'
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

async function fila(env: Env, now: number, contar = false, depois?: Item) {
  const hoje = dataSP(now);
  const query = env.DB.prepare(`WITH limites AS (SELECT ? AS hoje, ? AS inicio, ? AS corte, ? AS lease, ? AS contar),
  progresso AS (
    SELECT dados.*, coalesce(length(aulas)-length(replace(aulas,',',''))+1,0) AS feitas,
      (uid IS NOT NULL OR (coalesce(proxima_aula,1)<=? AND coalesce(ultimo_email_em,'')<inicio))
      AND (ultima IS NULL OR ultima<=corte OR ultima<=ultimo_email_em) AS pode_diario
    FROM (${LEITURA} WHERE i.curso=? AND ${ATIVO}) dados, limites
  ), fila AS (
    SELECT i.*, limites.lease, limites.hoje, limites.contar, (SELECT e.chave FROM curso_email_envio e WHERE ${PENDENTE}
      ORDER BY e.atualizado_em,e.chave LIMIT 1) AS pendente,
      (SELECT e.estado FROM curso_email_envio e
        WHERE ${CONCLUSAO}) AS conclusao
    FROM progresso i, limites
  )
  SELECT email,opcao_versao,ultimo_email_em,pendente AS repetir FROM fila
  WHERE (pendente IS NULL,coalesce(ultimo_email_em,''),email) > (?,?,?)
    AND ((feitas=? AND conclusao IS NULL) OR
      EXISTS (SELECT 1 FROM curso_email_envio e WHERE e.curso=fila.curso AND e.email=fila.email
        AND e.chave=fila.pendente AND (contar=1 OR e.atualizado_em<lease))
      OR (feitas<? AND pendente IS NULL AND pode_diario
        AND NOT EXISTS (SELECT 1 FROM curso_email_envio e WHERE e.curso=fila.curso AND e.email=fila.email
          AND (e.dia_envio=hoje OR e.chave='diario:'||hoje)))
    ) ORDER BY repetir IS NULL, coalesce(ultimo_email_em,''),email LIMIT ?`)
    .bind(hoje, hoje+'T03:00:00.000Z', iso(now-DIA), iso(now-LEASE), Number(contar), TOTAL, CHATGPT, TOTAL,
      Number(depois?.repetir === null), depois?.ultimo_email_em ?? '', depois?.email ?? '', TOTAL, TOTAL, LIMITE);
  if (!query.all) throw new Error('consulta indisponível');
  const { results } = await query.all<Item>();
  if (!results) throw new Error('fila indisponível');
  return results;
}

// O HMAC de bloqueio é calculado no Worker. Avançar por cursor (não
// OFFSET) porque os bloqueados saem da consulta durante a própria rodada.
async function* candidatos(env: Env, now: number, contar = false) {
  let depois: Item | undefined;
  for (;;) {
    const lote = await fila(env, now, contar, depois);
    yield* lote;
    if (lote.length < LIMITE) return;
    depois = lote.at(-1);
  }
}

async function contarPendentes(env: Env, deps: Clock) {
  let total = 0;
  for await (const item of candidatos(env, deps.now(), true)) {
    const guard = await guardaCurso(item.email, env);
    const i = await ler(env, item.email, guard);
    if (!i?.emails || i.opcao_versao !== item.opcao_versao) continue;
    const bloqueio = await checkBloqueado(env.DB, item.email, env.FORGET_HMAC_KEY, deps.forgetTimeoutMs);
    if (bloqueio === 'bloqueado') await suspender(env, i, guard, deps.now()).run();
    else total++;
  }
  return total;
}

async function processar(env: Env, deps: Clock, item: Item) {
  const { email, repetir } = item;
  const guard = await guardaCurso(email, env);
  const i = await ler(env, email, guard);
  if (!i || !i.emails || i.status !== 'active' || i.opcao_versao !== item.opcao_versao) return;
  const plano = diario(i, deps.now());
  if (plano?.modelo === 'conclusao' && repetir !== 'conclusao') return entregar(env, deps, i, plano);
  if (!repetir) return plano ? entregar(env, deps, i, plano) : undefined;
  const reserva = await env.DB.prepare(`SELECT * FROM curso_email_envio WHERE ${ENTREGA} AND ${PERMITIDO}`)
    .bind(CHATGPT, email, repetir, ...guard).first<Reserva>();
  if (!reserva?.modelo || reserva.estado === 'enviado' || reserva.opcao_versao !== i.opcao_versao) return;
  // Não repetir uma despedida depois de a pessoa voltar a praticar.
  if (repetir.startsWith('diario:') && (!plano || plano.modelo !== reserva.modelo || plano.aula !== reserva.aula)) return;
  if (reserva.modelo === 'conclusao' && plano?.modelo !== 'conclusao') return;
  if (reserva.modelo === 'aula' && !i.aulas?.split(',').includes(String(reserva.aula))) return;
  return entregar(env, deps, i, reserva, true);
}

export async function rodadaCurso(env: Env, deps: Clock, agendado = deps.now()) {
  const now = deps.now();
  await env.DB.prepare(`DELETE FROM curso_email_envio WHERE curso=? AND chave LIKE 'diario:%' AND atualizado_em<?`)
    .bind(CHATGPT, iso(now - 30 * DIA)).run();
  await env.DB.prepare('DELETE FROM curso_confirmacao_cancelada WHERE cancelada_em<=?')
    .bind(iso(now - TTL_MS)).run();
  await reconciliar(env, now);
  if (env.CURSO_EMAILS_ATIVO !== '1') return;
  const atendidos = new Set<string>();
  let erros = 0;
  for await (const item of candidatos(env, now)) {
    if (atendidos.has(item.email)) continue;
    if (atendidos.size) await deps.pausa?.();
    try {
      const resultado = await processar(env, deps, item);
      if (resultado !== 'enviado' && resultado !== 'falhou') continue;
    } catch {
      erros++;
    }
    atendidos.add(item.email);
    if (atendidos.size === LIMITE) break;
  }
  if (erros) console.error('curso: falhas na rodada', erros);
  if (new Date(agendado).getUTCMinutes() === 50) {
    const restam = await contarPendentes(env, deps);
    if (restam) console.error('curso: pendentes na última rodada', restam);
  }
}
