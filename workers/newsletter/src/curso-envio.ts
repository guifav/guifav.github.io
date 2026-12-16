// #306. Reserva por pessoa e chave, revalidação antes do envio e confirmação
// transacional. O relógio do cron é UTC, a chave do diário é de São Paulo.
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
  email: string; uid: string | null; emails: number; status: string; opcao_em: string | null;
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
  msg: { subject: string; html: string; text: string }, sair: string): Promise<boolean> {
  if (env.CURSO_EMAILS_ATIVO !== '1' || !env.RESEND_API_KEY) return false;
  const id = await sha256Hex([CHATGPT, email, chave].join('\n'));
  if (await checkBloqueado(env.DB, email, env.FORGET_HMAC_KEY, deps.forgetTimeoutMs) !== 'ok') return false;
  try {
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

async function reservar(env: Env, email: string, plano: Plano, guard: string[], now: number, retry: boolean) {
  const when = iso(now);
  const ativo = `EXISTS (SELECT 1 FROM curso_inscricao WHERE ${CADASTRO} AND ${ATIVO})`;
  const key = [CHATGPT, email, plano.chave];
  const r = retry
    ? await env.DB.prepare(`UPDATE curso_email_envio SET estado='reservado', atualizado_em=?, tentativas=tentativas+1
        WHERE ${ENTREGA} AND estado IN ('reservado','falhou') AND atualizado_em<? AND iniciado_em>?
          AND tentativas<4 AND ${PERMITIDO} AND ${ativo}`)
        .bind(when, ...key, iso(now - LEASE), iso(now - DIA), ...guard, CHATGPT, email).run()
    : await env.DB.prepare(`INSERT INTO curso_email_envio
        (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,modelo,aula,feitas)
        SELECT ?,?,?,'reservado',1,?,?,?,?,? WHERE ${PERMITIDO} AND ${ativo}
        ON CONFLICT(curso,email,chave) DO NOTHING`)
        .bind(...key, when, when, plano.modelo, plano.aula, plano.feitas, ...guard, CHATGPT, email).run();
  return r.meta?.changes === 1;
}

async function entregar(env: Env, deps: Clock, i: Inscricao, plano: Plano, retry = false) {
  const { email } = i;
  const now = deps.now();
  const guard = await guardaCurso(email, env);
  if (!env.DB.batch || env.CURSO_EMAILS_ATIVO !== '1' || !await reservar(env, email, plano, guard, now, retry)) return;
  const atual = await ler(env, email, guard);
  if (!atual || atual.status !== 'active' || !atual.emails || atual.opcao_em !== i.opcao_em) return;
  if (atual.uid !== i.uid || atual.aulas !== i.aulas || atual.sem_praticar !== i.sem_praticar) return;
  const sair = await saidaCurso(email, env.CONFIRM_SECRET);
  const msg = cursoEmail(plano.modelo, plano.aula, plano.feitas, CURSO_URL + 'unsubscribe/?' + sair);
  const ok = await enviarResend(env, deps, email, plano.chave, msg, sair);
  const envio = [CHATGPT, email, plano.chave, iso(now)];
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
  const atualizar = env.DB.prepare(`UPDATE curso_inscricao SET ultimo_email_em=?,
      status=?, emails=?, sem_praticar=sem_praticar+?,
      proxima_aula=CASE WHEN ? AND uid IS NULL THEN ? ELSE proxima_aula END
    WHERE ${CADASTRO} AND ${ATIVO} AND opcao_em IS ? AND ${PERMITIDO}
      AND EXISTS (SELECT 1 FROM curso_email_envio WHERE ${ENTREGA} AND atualizado_em=? AND estado='reservado')
      AND (SELECT max(assistida_em) FROM curso_progresso WHERE ${CADASTRO} AND aula>0) IS ?`)
    .bind(iso(deps.now()), status, fim || (avanca && plano.aula === TOTAL) ? 0 : 1, passo, avanca ? 1 : 0,
      plano.aula + 1, CHATGPT, email, i.opcao_em, ...guard, ...envio, CHATGPT, email, i.ultima);
  await env.DB.batch([atualizar, confirmar]);
}

async function concluir(env: Env, i: Inscricao) {
  const guard = await guardaCurso(i.email, env);
  await env.DB.prepare(`UPDATE curso_inscricao SET status='completed',emails=0
    WHERE ${CADASTRO} AND emails=0 AND status='active' AND ${PERMITIDO}
    AND (SELECT count(*) FROM curso_progresso WHERE ${CADASTRO} AND aula>0)=?`)
    .bind(CHATGPT, i.email, ...guard, CHATGPT, i.email, TOTAL).run();
}

export async function aposAula(env: Env, deps: Clock, email: string, aula: number, sincronizar: boolean, primeira = true) {
  const i = await ler(env, email, await guardaCurso(email, env));
  if (!i || i.status !== 'active') return;
  const { feitas } = proxima(i);
  if (feitas === TOTAL && !i.emails) return concluir(env, i);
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
type Item = Pick<Inscricao, 'email' | 'opcao_em'> & { repetir: string | null };
const PENDENTE = `e.curso=i.curso AND e.email=i.email AND e.estado IN ('reservado','falhou')
  AND e.tentativas<4 AND e.iniciado_em>? AND (i.opcao_em IS NULL OR e.iniciado_em>=i.opcao_em)`;

async function fila(env: Env, now: number, contar = false) {
  // Não aplicar LIMIT antes dos filtros de prática e de email do dia.
  const inicio = dataSP(now) + 'T03:00:00.000Z';
  const chave = 'diario:' + dataSP(now);
  const corte = iso(now - DIA);
  const query = env.DB.prepare(`SELECT email,opcao_em,repetir,count(*) OVER () AS total FROM (
    SELECT i.*, (SELECT e.chave FROM curso_email_envio e WHERE ${PENDENTE}
      AND e.atualizado_em<? ORDER BY e.iniciado_em,e.chave LIMIT 1) AS repetir
    FROM (${LEITURA} WHERE i.curso=? AND i.status='active') i
  ) fila WHERE
    (length(aulas)-length(replace(aulas,',',''))+1=? AND (emails=0 OR repetir='conclusao'
      OR NOT EXISTS (SELECT 1 FROM curso_email_envio e WHERE e.curso=fila.curso AND e.email=fila.email AND e.chave='conclusao')))
    OR (emails=1 AND (repetir IS NOT NULL OR (
      (uid IS NOT NULL OR (coalesce(proxima_aula,1)<=? AND coalesce(ultimo_email_em,'')<?))
      AND (ultima IS NULL OR ultima<=? OR ultima<=ultimo_email_em)
      AND NOT EXISTS (SELECT 1 FROM curso_email_envio e WHERE e.curso=fila.curso AND e.email=fila.email
        AND (e.chave IN (?, 'conclusao') OR (e.estado!='enviado' AND e.iniciado_em>? AND e.tentativas<4
          AND (fila.opcao_em IS NULL OR e.iniciado_em>=fila.opcao_em))))
    ))) ORDER BY repetir IS NULL, ultimo_email_em,email LIMIT ?`)
    .bind(corte, iso(now - LEASE), CHATGPT, TOTAL, TOTAL, inicio, corte, chave, corte, contar ? 1 : LIMITE);
  if (!query.all) throw new Error('consulta indisponível');
  const { results } = await query.all<Item & { total: number }>();
  if (!results) throw new Error('fila indisponível');
  return results;
}

async function processar(env: Env, deps: Clock, item: Item) {
  const { email, repetir } = item;
  const guard = await guardaCurso(email, env);
  const i = await ler(env, email, guard);
  if (!i || i.status !== 'active' || i.opcao_em !== item.opcao_em) return;
  const plano = diario(i, deps.now());
  if (!i.emails) {
    if (plano?.modelo === 'conclusao') await concluir(env, i);
    return;
  }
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
  if (env.CURSO_EMAILS_ATIVO !== '1') return;
  const now = deps.now();
  await env.DB.prepare(`DELETE FROM curso_email_envio WHERE curso=? AND chave LIKE 'diario:%' AND atualizado_em<?`)
    .bind(CHATGPT, iso(now - 30 * DIA)).run();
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
