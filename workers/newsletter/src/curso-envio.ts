// #306. Reserva por pessoa e chave, revalidação antes do envio e confirmação
// transacional. O relógio do cron é UTC, a chave do diário é de São Paulo.
import { TTL_MS } from './token.ts';
import { checkBloqueado } from './bloqueio.ts';
import { condicaoConta, type Trava } from './conta-esperada.ts';
import { sha256Hex } from './conversoes.ts';
import { CHATGPT, CURSOS_PROGRESSO, guardaCurso, PERMITIDO } from './curso-estado.ts';
import { cursoEmail, CURSO_URL, payloadCurso, referenciaAula, type Modelo } from './curso-email.ts';
import { saidaCurso } from './curso-links.ts';
import type { Env, Deps } from './index.ts';
export { REMETENTE } from './curso-email.ts';

const DIA = 86400000;
const LEASE = 300000;
const TOTAL = CURSOS_PROGRESSO[CHATGPT];
const LIMITE = 20;
// A versão abrange os modelos, as URLs públicas e a serialização do Resend.
// Uma nova versão precisa manter a anterior enquanto houver retries possíveis.
export const VERSAO = 3;
// Cada versão só recebe de volta a referência que ela mesma gravou.
type Guardada = { id: string; dados: any };
type Formato = {
  CURSO_URL: string; payloadCurso: typeof payloadCurso; saidaCurso: typeof saidaCurso;
  referenciaAula: (modelo: Modelo, aula: number, proxima: number) => Guardada;
  cursoEmail: (modelo: Modelo, aula: number, feitas: number | null, sair: string, proxima: number, referencia?: Guardada) => ReturnType<typeof cursoEmail>;
};
const formatos = new Map<number, Formato>([
  [3, { cursoEmail, CURSO_URL, payloadCurso, referenciaAula, saidaCurso }],
]);
const VERSOES = [...formatos.keys()].join(',');
const ATIVO = "status='active' AND emails=1";
const CADASTRO = 'curso=? AND email=?';
const ENTREGA = CADASTRO + ' AND chave=?';
const PRINCIPAL = 'NOT EXISTS (SELECT 1 FROM conta_email WHERE email=?)';
const RESERVA = `${ENTREGA} AND atualizado_em=? AND opcao_versao=? AND tentativas=? AND estado=?`;
// O esquema exige tentativas >= 1. Só quando sabemos que a primeira chamada
// não saiu, a própria linha passa a representar a autorização pendente.
// Uma reserva comum abandonada pode ter chegado ao Resend e conta no limite.
export const AUTORIZAR = ':autorizar';
const chaveEnvio = (chave: string) => chave.endsWith(AUTORIZAR) ? chave.slice(0, -AUTORIZAR.length) : chave;
const iso = (ms: number) => new Date(ms).toISOString();
const calendario = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' });
const dataSP = (ms: number) => calendario.format(ms);
export type Clock = Pick<Deps, 'fetch' | 'now' | 'forgetTimeoutMs'> & { pausa?: () => Promise<void> };
type Inscricao = {
  email: string; uid: string | null; emails: number; status: string; opcao_versao: number;
  ultimo_email_em: string | null; proxima_aula: number | null; sem_praticar: number;
  feitas: number; ultima: string | null; marcadas: number | null;
};
type Opcao = Pick<Inscricao, 'email' | 'opcao_versao'>;
type Plano = { chave: string; modelo: Modelo; aula: number; feitas: number };
type Reserva = Plano & {
  atualizado_em: string; iniciado_em: string; tentativas: number; estado: string; opcao_versao: number;
  versao_email: number | null; aulas_marcadas: number | null; dia_id: string | null;
  dados_aula: string | null; payload_sha256: string | null;
};

// O mesmo número de aulas pode representar marcações diferentes.
const MARCADAS = `(SELECT coalesce(sum(1 << (p.aula-1)),0) FROM curso_progresso p
  WHERE p.curso=i.curso AND p.email=i.email AND p.aula BETWEEN 1 AND ${TOTAL})`;

const LEITURA = `SELECT i.*, CASE WHEN i.uid IS NOT NULL THEN ${MARCADAS} END AS marcadas,
  (SELECT count(*) FROM curso_progresso p WHERE p.curso=i.curso AND p.email=i.email AND aula BETWEEN 1 AND ${TOTAL}) AS feitas,
  (SELECT max(assistida_em) FROM curso_progresso p WHERE p.curso=i.curso AND p.email=i.email AND aula BETWEEN 1 AND ${TOTAL}) AS ultima
  FROM curso_inscricao i`;

function marcada(i: Inscricao, aula: number) {
  return i.marcadas !== null && (i.marcadas & (1 << (aula - 1))) !== 0;
}

function proxima(i: Inscricao) {
  if (!i.uid) return i.proxima_aula ?? 1;
  for (let aula = 1; aula < TOTAL; aula++) if (!marcada(i, aula)) return aula;
  return TOTAL;
}

export function diario(i: Inscricao, now: number): Plano | null {
  const { feitas } = i;
  const aula = proxima(i);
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

type Resultado = 'enviado' | 'falhou' | 'conflito' | 'bloqueado' | 'adiado' | 'cancelado';

export async function enviarResend(env: Env, deps: Clock, email: string, chave: string | null,
  body: string,
  confirmarPermissao: (digest: string) => Promise<unknown>): Promise<Resultado> {
  if (env.CURSO_EMAILS_ATIVO !== '1' || !env.RESEND_API_KEY) return 'adiado';
  const digest = await sha256Hex(body);
  // Sem reserva, o próprio pedido de confirmação distingue origens assinadas
  // no mesmo milissegundo. As chaves da fila continuam independentes do corpo.
  const id = await sha256Hex([CHATGPT, email, chave ?? 'confirmar:' + digest].join('\n'));
  const bloqueio = await checkBloqueado(env.DB, email, env.FORGET_HMAC_KEY, deps.forgetTimeoutMs);
  if (bloqueio === 'bloqueado') return 'bloqueado';
  if (bloqueio === 'error') return 'adiado';
  try {
    // Última guarda antes do Resend. O bloqueio pode ter demorado o
    // suficiente para a pessoa sair, revogar a opção ou pedir remoção.
    if (!await confirmarPermissao(digest)) return 'cancelado';
  } catch {
    console.error('curso: autorização indisponível');
    return 'adiado';
  }
  try {
    const r = await deps.fetch('https://api.resend.com/emails', {
      method: 'POST', signal: AbortSignal.timeout(12000),
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json', 'Idempotency-Key': id },
      body,
    });
    if (r.ok) return 'enviado';
    if (r.status !== 409) return 'falhou';
    const error = await r.json() as { name?: string };
    // concurrent_idempotent_requests pode repetir. Divergência é terminal.
    return error.name === 'invalid_idempotent_request' ? 'conflito' : 'falhou';
  } catch {
    return 'falhou';
  }
}

// Concluir não apaga a saída nem o email inválido, como na união de contas (#304).
const CONCLUI = `status NOT IN ('completed','unsubscribed','bounced')`;

// No batch do POST, antes de marcar o bit e inserir a aula. Assim, nem
// mesmo um cron logo após uma remarcação vê 31 aulas com uma opção aberta.
export function prepararAula(env: Env, email: string, aula: number, when: string, guard: string[], sincronizar: boolean,
  trava: Trava = null) {
  const bit = 2 ** (aula - 1);
  const ativa = env.CURSO_EMAILS_ATIVO === '1';
  const naConta = condicaoConta(trava);
  const nova = `${CADASTRO} AND ${PERMITIDO} AND ${PRINCIPAL} AND ${naConta.sql}
    AND NOT EXISTS (SELECT 1 FROM curso_progresso WHERE ${CADASTRO} AND aula=?)`;
  const args = [CHATGPT, email, ...guard, email, ...naConta.args, CHATGPT, email, aula];
  const feitas = `(SELECT count(*)+1 FROM curso_progresso WHERE ${CADASTRO} AND aula BETWEEN 1 AND ${TOTAL})`;
  const encerrar = env.DB.prepare(`UPDATE curso_inscricao SET status='completed',emails=0
    WHERE ${nova} AND ${CONCLUI} AND (emails=0 OR ?=0 OR (aulas_locais & ?)!=0)
      AND ${feitas}=?`).bind(...args, Number(ativa), bit, CHATGPT, email, TOTAL);
  if (!ativa || sincronizar) return [encerrar];

  // A PK protege a mesma chave em POSTs concorrentes. A aula 31 avulsa
  // não tem notificação própria, só a conclusão das 31 aulas.
  const reservar = env.DB.prepare(`WITH nova AS (
      SELECT curso,email,opcao_versao,${feitas} AS feitas, ${MARCADAS} | ? AS marcadas FROM curso_inscricao AS i
      WHERE ${nova} AND ${ATIVO} AND (aulas_locais & ?)=0
    ), plano AS (
      SELECT *, CASE WHEN feitas=? THEN 'conclusao' ELSE ? END AS chave FROM nova
    )
    INSERT INTO curso_email_envio
    (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,modelo,aula,feitas,opcao_versao,versao_email,aulas_marcadas)
    SELECT curso,email,chave,'reservado',1,?,?,CASE WHEN chave='conclusao' THEN 'conclusao' ELSE 'aula' END,
      ?,feitas,opcao_versao,${VERSAO},marcadas FROM plano
    WHERE (feitas=? OR ?) AND NOT EXISTS (SELECT 1 FROM curso_email_envio e
      WHERE e.curso=plano.curso AND e.email=plano.email AND e.chave=plano.chave || '${AUTORIZAR}')
    ON CONFLICT DO NOTHING`)
    .bind(CHATGPT, email, bit, ...args, bit, TOTAL, 'aula:' + aula, when, when, aula, TOTAL, Number(aula !== TOTAL));
  return [encerrar, reservar];
}

async function entregar(env: Env, deps: Clock, i: Inscricao, plano: Plano | Reserva) {
  if (!env.DB.batch || env.CURSO_EMAILS_ATIVO !== '1') return;
  const { email, opcao_versao: opcao } = i;
  const guard = await guardaCurso(email, env);
  const now = deps.now();
  const when = iso(now);
  const dia = plano.chave.startsWith('diario:') ? dataSP(now) : null;
  // Se a prática mudou desde a leitura, nem a reserva pode regravar o mapa antigo.
  const ativo = `EXISTS (SELECT 1 FROM curso_inscricao AS i WHERE ${CADASTRO} AND ${ATIVO}
    AND opcao_versao IS ? AND uid IS ? AND proxima_aula IS ? AND ${MARCADAS}=?)`;
  const cadastro = [CHATGPT, email, opcao, i.uid, i.proxima_aula, i.marcadas ?? 0];
  const key = [CHATGPT, email, plano.chave];
  // No retry, tomar o lease sem gastar a próxima tentativa de transporte.
  const anterior = 'tentativas' in plano ? plano : undefined;
  const r = anterior
    ? await env.DB.prepare(`UPDATE OR IGNORE curso_email_envio
        SET dia_envio=?, atualizado_em=?, versao_email=coalesce(versao_email,${VERSAO}), aulas_marcadas=?
        WHERE ${RESERVA} AND estado!='enviado' AND atualizado_em<? AND iniciado_em>?
          AND tentativas<4 AND versao_email IS ? AND aulas_marcadas IS ? AND ${PERMITIDO} AND ${ativo}`)
        .bind(dia, when, i.marcadas, ...key, anterior.atualizado_em, opcao, anterior.tentativas, anterior.estado,
          iso(now - LEASE), iso(now - DIA), anterior.versao_email, anterior.aulas_marcadas, ...guard, ...cadastro).run()
    : await env.DB.prepare(`INSERT INTO curso_email_envio
        (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,modelo,aula,feitas,dia_envio,opcao_versao,versao_email,aulas_marcadas)
        SELECT ?,?,?,'reservado',1,?,?,?,?,?,?,?,${VERSAO},? WHERE ${PERMITIDO} AND ${ativo}
          AND NOT EXISTS (SELECT 1 FROM curso_email_envio WHERE ${ENTREGA})
        ON CONFLICT DO NOTHING`)
        .bind(...key, when, when, plano.modelo, plano.aula, plano.feitas, dia, opcao, i.marcadas, ...guard, ...cadastro,
          CHATGPT, email, plano.chave + AUTORIZAR).run();
  if (r.meta?.changes === 1) return despachar(env, deps, i, plano, guard, when, anterior);
}

// Só a opção verificada. Uma adesão explícita posterior continua possível,
// mas não pode aproveitar as reservas antigas.
function suspender(env: Env, i: Opcao, guard: string[], now: number, envio?: (string | number)[]) {
  return env.DB.prepare(`UPDATE curso_inscricao SET emails=0, opcao_versao=opcao_versao+1,
    opcao_em=max(coalesce(opcao_em,''),?), status=CASE WHEN
      (SELECT count(*) FROM curso_progresso WHERE ${CADASTRO} AND aula BETWEEN 1 AND ${TOTAL})=? THEN 'completed' ELSE status END
    WHERE ${CADASTRO} AND ${ATIVO} AND opcao_versao=? AND ${PERMITIDO} AND ${PRINCIPAL}
      ${envio ? `AND EXISTS (SELECT 1 FROM curso_email_envio WHERE ${RESERVA})` : ''}`)
    .bind(iso(now), CHATGPT, i.email, TOTAL, CHATGPT, i.email, i.opcao_versao, ...guard, i.email, ...(envio ?? []));
}

async function despachar(env: Env, deps: Clock, i: Inscricao, plano: Plano, guard: string[], reservadoEm: string, anterior?: Reserva) {
  if (!env.DB.batch) throw new Error('lote indisponível');
  const { email } = i;
  const versao = anterior?.versao_email ?? VERSAO;
  const formato = formatos.get(versao);
  if (!formato) return 'cancelado';
  const sair = await formato.saidaCurso(email, env.CONFIRM_SECRET);
  const destino = plano.modelo === 'aula' ? proxima(i) : plano.aula;
  // Depois da primeira autorização, só os dados públicos daquela tentativa
  // podem determinar os bytes. A conclusão não consulta nenhuma aula.
  let referencia: Guardada | undefined;
  if (plano.modelo !== 'conclusao') {
    if (anterior?.payload_sha256) {
      if (!anterior.dia_id || !anterior.dados_aula) throw new Error('referência da aula indisponível');
      referencia = { id: anterior.dia_id, dados: JSON.parse(anterior.dados_aula) };
    } else {
      referencia = formato.referenciaAula(plano.modelo, plano.aula, destino);
    }
  }
  const msg = formato.cursoEmail(plano.modelo, plano.aula, i.uid ? plano.feitas : null,
    formato.CURSO_URL + 'unsubscribe/?' + sair, destino, referencia);
  const body = formato.payloadCurso(email, plano.modelo, msg, sair);
  const chave = chaveEnvio(plano.chave);
  const tentativas = anterior?.tentativas ?? 1;
  const lease = [CHATGPT, email, plano.chave, reservadoEm, i.opcao_versao, tentativas, anterior?.estado ?? 'reservado'];
  const tentativa = anterior && chave === plano.chave ? tentativas + 1 : tentativas;
  const resultado = await enviarResend(env, deps, email, chave, body, async digest => {
    if (anterior?.payload_sha256 && anterior.payload_sha256 !== digest) {
      console.error('curso: repetição com conteúdo divergente');
      return false;
    }
    const agora = deps.now();
    const permissao = `SELECT 1 FROM (${LEITURA} WHERE i.curso=? AND i.email=?)
      WHERE ${ATIVO} AND opcao_versao IS ? AND uid IS ? AND proxima_aula IS ? AND sem_praticar=?
      AND ultima IS ? AND marcadas IS ? AND ultimo_email_em IS ? AND ${PERMITIDO} AND ${PRINCIPAL}`;
    const args = [CHATGPT, email, i.opcao_versao, i.uid, i.proxima_aula, i.sem_praticar, i.ultima, i.marcadas, i.ultimo_email_em, ...guard, email];
    const validade = 'atualizado_em>=? AND iniciado_em>?';
    const cortes = [iso(agora - LEASE), iso(agora - DIA)];
    // A mesma escrita valida a inscrição, fixa os bytes da primeira chamada e
    // autoriza uma única tentativa. Um hash diferente nunca sai do Worker.
    const r = await env.DB.prepare(`UPDATE OR IGNORE curso_email_envio
      SET chave=?, estado='reservado', tentativas=?, dia_id=?, dados_aula=?, payload_sha256=?
      WHERE ${RESERVA} AND tentativas<4 AND ${validade}
        AND versao_email=? AND aulas_marcadas IS ? AND modelo=? AND aula=? AND feitas=?
        AND dia_id IS ? AND dados_aula IS ? AND payload_sha256 IS ? AND (payload_sha256 IS NULL OR payload_sha256=?)
        AND EXISTS (${permissao})`)
      .bind(chave, tentativa, referencia?.id ?? null, referencia ? JSON.stringify(referencia.dados) : null,
        digest, ...lease, ...cortes, versao, i.marcadas, plano.modelo, plano.aula, plano.feitas,
        anterior?.dia_id ?? null, anterior?.dados_aula ?? null, anterior?.payload_sha256 ?? null, digest, ...args).run();
    return r.meta?.changes === 1;
  });
  const now = deps.now();
  if (resultado === 'bloqueado') {
    await suspender(env, i, guard, now, lease).run();
    return resultado;
  }
  if (resultado === 'adiado' || resultado === 'cancelado') {
    if (!anterior) await env.DB.prepare(`UPDATE curso_email_envio SET chave=?
      WHERE ${RESERVA} AND payload_sha256 IS NULL AND iniciado_em=? AND ${PERMITIDO} AND ${PRINCIPAL}`)
      .bind(chave + AUTORIZAR, ...lease, reservadoEm, ...guard, email).run();
    return resultado;
  }
  const envio = [CHATGPT, email, chave, reservadoEm, i.opcao_versao, tentativa, 'reservado'];
  const conflito = resultado === 'conflito';
  // A 0029 descarta o retrato ao encerrar a tentativa e preserva a chave.
  const confirmar = env.DB.prepare(`UPDATE curso_email_envio SET estado=?, atualizado_em=?
      ${conflito ? ', iniciado_em=NULL' : ''}
    WHERE ${RESERVA} AND ${PERMITIDO} AND ${PRINCIPAL}`)
    .bind(conflito ? 'falhou' : resultado, iso(now), ...envio, ...guard, email);
  if (resultado === 'falhou' || conflito) {
    const lote = [confirmar];
    if (plano.modelo === 'conclusao') lote.push(concluir(env, i, guard, now));
    await env.DB.batch(lote);
    console.error(conflito ? 'curso: conflito de idempotência' : 'curso: envio falhou');
    return 'falhou';
  }

  // Não sobrescrever uma desativação ou prática concorrente. A reserva só é
  // marcada enviada no mesmo lote que avança a sequência da inscrição.
  const fim = plano.modelo === 'conclusao' || plano.modelo === 'farewell';
  const avanca = !i.uid && (chave === 'boas-vindas' || chave.startsWith('diario:'));
  const passo = i.uid && chave.startsWith('diario:') ? 1 : 0;
  const status = fim ? (plano.modelo === 'conclusao' ? 'completed' : 'churned') : 'active';
  // Registrar a entrega mesmo se houve prática durante a chamada.
  const registrar = env.DB.prepare(`UPDATE curso_inscricao SET ultimo_email_em=max(coalesce(ultimo_email_em,''),?)
    WHERE ${CADASTRO} AND ${PERMITIDO} AND ${PRINCIPAL} AND opcao_versao=?
      AND EXISTS (SELECT 1 FROM curso_email_envio WHERE ${RESERVA})`)
    .bind(iso(now), CHATGPT, email, ...guard, email, i.opcao_versao, ...envio);
  const atualizar = env.DB.prepare(`UPDATE curso_inscricao AS i SET
      status=?, emails=?, sem_praticar=sem_praticar+?,
      proxima_aula=CASE WHEN ? AND uid IS NULL THEN ? ELSE proxima_aula END
    WHERE ${CADASTRO} AND ${ATIVO} AND opcao_versao IS ? AND uid IS ? AND ${PERMITIDO} AND ${PRINCIPAL}
      AND EXISTS (SELECT 1 FROM curso_email_envio WHERE ${RESERVA})
      AND (SELECT max(assistida_em) FROM curso_progresso WHERE ${CADASTRO} AND aula BETWEEN 1 AND ${TOTAL}) IS ?
      AND ${MARCADAS}=? AND sem_praticar=? AND proxima_aula IS ?`)
    .bind(status, fim || (avanca && plano.aula === TOTAL) ? 0 : 1, passo, avanca ? 1 : 0,
      plano.aula + 1, CHATGPT, email, i.opcao_versao, i.uid, ...guard, email, ...envio,
      CHATGPT, email, i.ultima, i.marcadas ?? 0, i.sem_praticar, i.proxima_aula);
  await env.DB.batch([registrar, atualizar, confirmar]);
  return resultado;
}

// Uma união de contas pode trazer as duas etapas. A entrega prevalece.
const SEM_DUPLICATA = `(e.chave NOT LIKE '%${AUTORIZAR}' OR NOT EXISTS (
  SELECT 1 FROM curso_email_envio envio WHERE envio.curso=e.curso AND envio.email=e.email
    AND envio.chave=substr(e.chave,1,length(e.chave)-${AUTORIZAR.length})))`;
const CHAVES_CONCLUSAO = `e.chave IN ('conclusao','conclusao${AUTORIZAR}')`;
const CONCLUSAO = `e.curso=i.curso AND e.email=i.email AND ${CHAVES_CONCLUSAO} AND ${SEM_DUPLICATA}`;
// A conclusão só espera enquanto ainda há uma entrega possível. A quarta
// reserva pode estar em voo, ao contrário de uma quarta falha já confirmada.
const FINALIZAVEL = `i.${CONCLUI} AND
  (SELECT count(*) FROM curso_progresso p WHERE p.curso=i.curso AND p.email=i.email AND p.aula BETWEEN 1 AND ${TOTAL})=?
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
  if (!i || i.status === 'completed' || !i.emails || !marcada(i, aula)) return;
  const reserva = await env.DB.prepare(`SELECT * FROM curso_email_envio WHERE ${CADASTRO}
    AND aula=? AND chave IN (?,'conclusao') AND modelo IN ('aula','conclusao') AND estado='reservado' AND tentativas=1
    AND iniciado_em=? AND atualizado_em=? AND opcao_versao=? AND versao_email=${VERSAO} AND payload_sha256 IS NULL`)
    .bind(CHATGPT, email, aula, 'aula:' + aula, reservadoEm, reservadoEm, i.opcao_versao).first<Reserva>();
  if (!reserva || reserva.aulas_marcadas !== i.marcadas || reserva.feitas !== i.feitas
    || (reserva.feitas === TOTAL) !== (reserva.modelo === 'conclusao')) return;
  await despachar(env, deps, i, reserva, guard, reservadoEm);
}

export async function boasVindas(env: Env, deps: Clock, email: string) {
  const i = await ler(env, email, await guardaCurso(email, env));
  if (!i || !i.emails || i.status !== 'active') return;
  const { feitas } = i;
  const aula = proxima(i);
  if (feitas === TOTAL || aula > TOTAL) return;
  await entregar(env, deps, i, { chave: 'boas-vindas', modelo: 'boas-vindas', aula, feitas });
}

// Só entram na fila reservas da opção vigente. Um descadastro seguido de
// reinscrição não pode reabrir um lembrete ou despedida de outra sequência.
type Item = Opcao & { repetir: string | null; ultimo_email_em: string | null };
// Tratar todos os filtros antes do limite. Uma reserva obsoleta (por
// exemplo, um lembrete anterior à última prática) não ocupa vaga na fila.
// Só :autorizar comprova que o legado ainda não teve uma chamada. O
// restante preserva a chave antiga sem tentar adivinhar o corpo enviado.
const LEGADO_SEM_ENVIO = `e.versao_email IS NULL AND e.chave LIKE '%${AUTORIZAR}'
  AND e.estado='reservado' AND e.tentativas=1 AND e.payload_sha256 IS NULL`;
// Os bits abaixo da aula de destino precisam estar ligados e o dela, livre.
const DESTINO_ATUAL = `CASE WHEN i.uid IS NULL THEN coalesce(i.proxima_aula,1)=e.aula
  ELSE (i.marcadas & ((1 << e.aula)-1))=(1 << (e.aula-1))-1 END`;
const PENDENTE = `e.curso=i.curso AND e.email=i.email AND e.estado IN ('reservado','falhou')
  AND (limites.contar=1 OR e.tentativas<4) AND e.iniciado_em>limites.corte AND e.opcao_versao=i.opcao_versao
  AND ${SEM_DUPLICATA} AND e.feitas=i.feitas
  AND ((e.versao_email IN (${VERSOES}) AND (e.aulas_marcadas IS i.marcadas
    OR (limites.contar=1 AND e.tentativas>=4))) OR (${LEGADO_SEM_ENVIO}))
  AND CASE
    WHEN i.feitas=? THEN ${CHAVES_CONCLUSAO} AND e.modelo='conclusao'
    WHEN e.modelo='conclusao' THEN 0
    WHEN e.modelo='aula' THEN e.aula<${TOTAL} AND (i.marcadas & (1 << (e.aula-1)))!=0
    WHEN e.modelo='boas-vindas' THEN ${DESTINO_ATUAL}
    ELSE i.pode_diario AND (i.ultima IS NULL OR i.ultima<=e.iniciado_em)
      AND e.modelo=CASE WHEN i.uid IS NULL OR i.sem_praticar=0 THEN 'nudge'
        WHEN i.sem_praticar=1 THEN 'urgency' WHEN i.sem_praticar=2 THEN 'fomo'
        WHEN i.sem_praticar=3 THEN 'self-investment' ELSE 'farewell' END
      AND ${DESTINO_ATUAL}
      AND NOT EXISTS (SELECT 1 FROM curso_email_envio outro
        WHERE outro.curso=i.curso AND outro.email=i.email AND outro.dia_envio=limites.hoje AND outro.chave!=e.chave)
  END`;

async function fila(env: Env, now: number, contar = false, depois?: Item) {
  const hoje = dataSP(now);
  const query = env.DB.prepare(`WITH limites AS (SELECT ? AS hoje, ? AS inicio, ? AS corte, ? AS lease, ? AS contar),
  progresso AS (
    SELECT dados.*,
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
  if (!repetir) return plano ? entregar(env, deps, i, plano) : undefined;
  if (plano?.modelo === 'conclusao' && chaveEnvio(repetir) !== 'conclusao') return entregar(env, deps, i, plano);
  const reserva = await env.DB.prepare(`SELECT * FROM curso_email_envio e WHERE ${ENTREGA} AND ${PERMITIDO}
    AND e.feitas=? AND ((e.versao_email IN (${VERSOES}) AND e.aulas_marcadas IS ?) OR (${LEGADO_SEM_ENVIO}))`)
    .bind(CHATGPT, email, repetir, ...guard, i.feitas, i.marcadas).first<Reserva>();
  if (!reserva?.modelo || reserva.estado === 'enviado' || reserva.opcao_versao !== i.opcao_versao) return;
  // Não repetir uma despedida depois de a pessoa voltar a praticar.
  if (repetir.startsWith('diario:') && (!plano || plano.modelo !== reserva.modelo || plano.aula !== reserva.aula)) return;
  if (reserva.modelo === 'boas-vindas' && proxima(i) !== reserva.aula) return;
  if (reserva.modelo === 'conclusao' && plano?.modelo !== 'conclusao') return;
  if (reserva.modelo === 'aula' && !marcada(i, reserva.aula)) return;
  return entregar(env, deps, i, reserva);
}

export async function rodadaCurso(env: Env, deps: Clock, agendado = deps.now()) {
  const now = deps.now();
  await env.DB.prepare(`DELETE FROM curso_email_envio WHERE curso=? AND chave LIKE 'diario:%' AND atualizado_em<?`)
    .bind(CHATGPT, iso(now - 30 * DIA)).run();
  // Fechar a janela de forma irreversível antes de descartar o hash. Sem
  // conta, o mapa já era nulo e não impediria um replay se o relógio recuasse.
  await env.DB.prepare(`UPDATE curso_email_envio SET iniciado_em=NULL
    WHERE curso=? AND estado!='enviado' AND iniciado_em<=?`)
    .bind(CHATGPT, iso(now - DIA)).run();
  // O quarto transporte pode ter sido interrompido antes de gravar o resultado.
  await env.DB.prepare(`UPDATE curso_email_envio SET aulas_marcadas=NULL, dia_id=NULL, dados_aula=NULL, payload_sha256=NULL
    WHERE curso=? AND estado='reservado' AND tentativas>=4 AND atualizado_em<?
      AND (aulas_marcadas IS NOT NULL OR dia_id IS NOT NULL OR dados_aula IS NOT NULL OR payload_sha256 IS NOT NULL)`)
    .bind(CHATGPT, iso(now - LEASE)).run();
  await env.DB.prepare('DELETE FROM curso_confirmacao_cancelada WHERE cancelada_em<=?')
    .bind(iso(now - TTL_MS)).run();
  await reconciliar(env, now);
  if (env.CURSO_EMAILS_ATIVO !== '1') return;
  // Alerta de transição. Nunca transformar uma reserva sem renderizador
  // compatível numa tentativa com a versão corrente.
  const antigas = await env.DB.prepare(`SELECT count(*) AS total FROM curso_email_envio e
    JOIN curso_inscricao i ON i.curso=e.curso AND i.email=e.email AND i.opcao_versao=e.opcao_versao
    WHERE e.curso=? AND i.emails=1 AND e.estado!='enviado' AND e.iniciado_em>? AND e.tentativas<4
      AND (e.versao_email IS NULL OR e.versao_email NOT IN (${VERSOES})) AND NOT (${LEGADO_SEM_ENVIO})`)
    .bind(CHATGPT, iso(now - DIA)).first<{total: number}>();
  if (antigas?.total) console.error('curso: reservas sem formato compatível', antigas.total);
  const atendidos = new Set<string>();
  let erros = 0;
  for await (const item of candidatos(env, now)) {
    if (atendidos.has(item.email)) continue;
    if (atendidos.size) await deps.pausa?.();
    try {
      const resultado = await processar(env, deps, item);
      if (resultado !== 'enviado' && resultado !== 'falhou' && resultado !== 'adiado') continue;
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
