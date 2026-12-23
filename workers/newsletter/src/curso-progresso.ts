// Inscrição e aulas assistidas dos cursos servidos pelo próprio site (issue #221, parte 2; épico #197):
//   POST /curso/progresso   grava a inscrição (aula=0) ou uma aula assistida (aula=1..N) do email do ID token
//   GET  /curso/progresso   devolve só o progresso do email do ID token: {"inscrito": bool, "aulas": [n, ...]}
//   DELETE /curso/progresso desmarca uma aula do curso de texto (#306), nunca a inscrição.
// No ChatGPT, a primeira aula cria a inscrição sem emails. O cliente emite course_signup somente com created=true.
// Sutskever 30 (29/11): inscrição = primeiro login feito dentro do curso; aula assistida = 80% do vídeo de fato
// assistido (medido na página); grava com ou sem o aceite dos cookies, como o /identidade. A oposição ao heating
// (heating_optout) vale só para a nota do curso, que o heating_sync.py não calcula (decisão A do Gui, 30/11): o
// progresso segue gravado. Só a remoção do curso (curso_esquecido, --forget-curso) barra, com 409 sem gravar.
// Mesma verificação do ID token do /identidade (RS256, iss, aud, exp, iat, email_verified, tenant do site), CORS
// restrito a SITE_ORIGIN sem credenciais, limite por IP e corpo urlencoded de até 256 bytes no Sutskever e 1024 no ChatGPT.
import { verifyIdToken, extractBearer } from './identidade.ts';
import { CHATGPT, CURSOS_PROGRESSO, cursoEsquecidoHmac, guardaCurso } from './curso-estado.ts';
import {
  abrirTrava, condicaoConta, contaId, contaMudou, CORS_HEADERS_CONTA, respostaContaMudou, type Trava,
} from './conta-esperada.ts';
import { resolverConta } from './conta-vinculos.ts';
import { aposAula, prepararAula } from './curso-envio.ts';
import type { Env, Deps } from './index.ts';
export { CHATGPT, CURSOS_PROGRESSO, cursoEsquecidoHmac } from './curso-estado.ts';
import { motivo } from './conversoes.ts';
import { parseOrigem } from './origem.ts';
import { readBoundedBytes } from './resend-webhook.ts';
import { MIN_SECRET } from './token.ts';

/** Inclui a origem da visita e a indicação de sincronização no curso de texto. */
export const CURSO_BODY_MAX = 256;
const TEXTO_BODY_MAX = 1024;

const AULA_RE = /^(0|[1-9][0-9]{0,2})$/;

const plain = (status: number, body: string, extra: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...extra } });
const empty = (status: number, extra: Record<string, string> = {}) =>
  new Response(null, { status, headers: { 'cache-control': 'no-store', ...extra } });

function cors(origin: string): Record<string, string> {
  return { 'access-control-allow-origin': origin, vary: 'Origin' };
}

/** Curso do catálogo (slug exato) ou null. */
export function cursoValido(slug: string | null): string | null {
  if (slug === null || !Object.prototype.hasOwnProperty.call(CURSOS_PROGRESSO, slug)) return null;
  return slug;
}

/** Aula de 0 (inscrição) até o número de aulas do curso, em decimal sem zero à esquerda; fora disso, null. */
export function aulaValida(curso: string, raw: string | null): number | null {
  if (raw === null || !AULA_RE.test(raw)) return null;
  const n = Number(raw);
  return n <= CURSOS_PROGRESSO[curso] ? n : null;
}

export async function handleCursoProgresso(req: Request, env: Env, deps: Deps): Promise<Response> {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    if (origin !== env.SITE_ORIGIN) return plain(403, 'origem não permitida');
    return empty(204, {
      ...cors(env.SITE_ORIGIN),
      'access-control-allow-methods': 'GET, POST, DELETE',
      'access-control-allow-headers': CORS_HEADERS_CONTA,
      'access-control-max-age': '600',
    });
  }
  if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') {
    return plain(405, 'método não permitido', { allow: 'GET, POST, DELETE, OPTIONS' });
  }
  if (origin !== env.SITE_ORIGIN) return plain(403, 'origem não permitida');
  const h = cors(env.SITE_ORIGIN);
  if (!env.FORGET_HMAC_KEY || env.FORGET_HMAC_KEY.length < MIN_SECRET) return plain(500, 'Worker sem configuração', h);

  const ip = req.headers.get('cf-connecting-ip') ?? 'desconhecido';
  if (!(await env.RL_CURSO.limit({ key: ip })).success) return plain(429, 'muitas requisições', h);

  let curso: string | null;
  let aula: number | null = null;
  let form = new URLSearchParams();
  if (req.method === 'GET') {
    curso = cursoValido(new URL(req.url).searchParams.get('curso'));
    if (!curso) return plain(400, 'curso inválido', h);
  } else {
    const raw = await readBoundedBytes(req, TEXTO_BODY_MAX);
    if (raw === null) return plain(413, 'corpo grande demais', h);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      return plain(400, 'corpo inválido', h);
    }
    form = new URLSearchParams(text);
    curso = cursoValido(form.get('curso'));
    if (curso !== CHATGPT && raw.byteLength > CURSO_BODY_MAX) return plain(413, 'corpo grande demais', h);
    if (!curso) return plain(400, 'curso inválido', h);
    aula = aulaValida(curso, form.get('aula'));
    if (req.method === 'DELETE' && curso !== CHATGPT) {
      return plain(405, 'método não permitido', { ...h, allow: 'GET, POST, OPTIONS' });
    }
    if (aula === null || (curso === CHATGPT && aula === 0)) return plain(400, 'aula inválida', h);
    if (form.has('sincronizar') && (req.method !== 'POST' || curso !== CHATGPT || form.get('sincronizar') !== '1')) {
      return plain(400, 'sincronização inválida', h);
    }
  }

  const token = extractBearer(req.headers.get('authorization'));
  if (!token) {
    console.error('curso/progresso recusado: authorization_ausente');
    return empty(401, h);
  }
  const v = await verifyIdToken(token, deps);
  if (!v.ok) {
    console.error(`curso/progresso recusado: ${v.reason}`);
    return empty(401, h);
  }

  let email: string;
  let conta = '';
  let trava: Trava = null;
  try {
    email = await resolverConta(env.DB, v.email);
    if (req.method === 'GET') {
      conta = await contaId(email, env.FORGET_HMAC_KEY);
    } else {
      const aberta = await abrirTrava(req, v.email, email, env.FORGET_HMAC_KEY);
      if (aberta === false) return respostaContaMudou(h);
      trava = aberta;
    }
  } catch (e) {
    console.error(`curso/progresso resolverConta falhou: ${motivo(e)}`);
    return plain(500, 'falha ao ler o progresso', h);
  }

  if (curso === CHATGPT) {
    try {
      return await progressoTexto(req.method, env, deps, { email, conta, trava }, v.uid, aula, form, new Date(deps.now()).toISOString(), h);
    } catch (e) {
      console.error('curso/progresso: falha no curso de texto', (e as Error)?.name);
      return plain(500, 'falha no progresso', h);
    }
  }

  if (req.method === 'GET') {
    try {
      // Uma linha só (group_concat), para usar o mesmo first() das demais leituras do D1; a ordem é feita aqui.
      const row = await env.DB
        .prepare(`SELECT group_concat(aula, ',') AS a FROM
            (SELECT aula FROM curso_progresso WHERE curso = ? AND email = ? ORDER BY aula)`)
        .bind(curso, email)
        .first<{ a: string | null }>();
      const nums: number[] = row?.a ? row.a.split(',').map(Number).sort((x, y) => x - y) : [];
      const body = JSON.stringify({ inscrito: nums.includes(0), aulas: nums.filter((n) => n >= 1), conta });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...h } });
    } catch (e) {
      console.error(`curso/progresso não lido: ${motivo(e)}`);
      return plain(500, 'falha ao ler o progresso', h);
    }
  }

  const when = new Date(deps.now()).toISOString();
  // A aula grava também a inscrição (aula 0), para nunca existir aula sem inscrição; a repetição é ignorada.
  const aulas = aula === 0 ? [0] : [0, aula as number];
  const naConta = condicaoConta(trava);
  let alvo = email;
  try {
    if (!env.DB.batch) throw new Error('lote inválido');
    for (let tentativa = 0; tentativa < 3; tentativa++) {
      const esquecido = await cursoEsquecidoHmac(curso, alvo, env.FORGET_HMAC_KEY);
      // Um lote só: a linha 0 nunca fica gravada quando a aula é recusada. A guarda da remoção do curso, da união e da
      // conta informada (#350) vai na mesma instrução de cada INSERT.
      const res = await env.DB.batch(aulas.map((n) => env.DB
        .prepare(`INSERT INTO curso_progresso (curso, email, aula, uid, assistida_em)
          SELECT ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM curso_esquecido WHERE context = ? AND email_hmac = ?)
            AND NOT EXISTS (SELECT 1 FROM conta_email WHERE email = ?) AND ${naConta.sql}
          ON CONFLICT(curso, email, aula) DO NOTHING`)
        .bind(curso, alvo, n, v.uid, when, `curso:${curso}`, esquecido, alvo, ...naConta.args)));
      if (res.length !== aulas.length || res.some((r) => typeof r.meta?.changes !== 'number')) {
        console.error('curso/progresso sem contagem de linhas do D1');
        return plain(500, 'falha ao gravar o progresso', h);
      }
      if (res.at(-1)!.meta!.changes === 0) {
        if (await contaMudou(env.DB, trava)) return respostaContaMudou(h);
        const atual = await resolverConta(env.DB, alvo);
        if (atual !== alvo && tentativa < 2) {
          alvo = atual;
          continue;
        }
        // A aula pedida (a última instrução) não gravou: repetição ou guarda.
        // Só a guarda responde 409.
        const barrado = await env.DB
          .prepare(`SELECT EXISTS (SELECT 1 FROM curso_esquecido WHERE context = ? AND email_hmac = ?) AS b`)
          .bind(`curso:${curso}`, esquecido)
          .first<{ b: number }>();
        if (barrado?.b) {
          console.error('curso/progresso recusado: curso removido');
          return empty(409, h);
        }
      }
      return empty(204, h);
    }
    return plain(500, 'falha ao gravar o progresso', h);
  } catch (e) {
    console.error(`curso/progresso não gravado: ${motivo(e)}`);
    return plain(500, 'falha ao gravar o progresso', h);
  }
}

const REMOVIDO = 'EXISTS (SELECT 1 FROM curso_esquecido WHERE context = ? AND email_hmac = ?)';
const NAO_ADICIONAL = 'NOT EXISTS (SELECT 1 FROM conta_email WHERE email = ?)';

async function progressoTexto(
  method: string, env: Env, deps: Deps, { email, conta, trava }: { email: string; conta: string; trava: Trava }, uid: string, aula: number | null,
  form: URLSearchParams, when: string, h: Record<string, string>,
): Promise<Response> {
  const db = env.DB;
  const json = (body: object) => new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...h },
  });

  if (method === 'GET') {
    const guard = await guardaCurso(email, env);
    const key = [CHATGPT, email];
    const row = await db.prepare(`SELECT ${REMOVIDO} AS bloqueado,
      (SELECT emails FROM curso_inscricao WHERE curso = ? AND email = ?) AS emails,
      (SELECT group_concat(aula) FROM curso_progresso WHERE curso = ? AND email = ? AND aula > 0) AS aulas`)
      .bind(...guard, ...key, ...key).first<{ bloqueado: number; emails: number | null; aulas: string | null }>();
    if (!row) throw new Error('leitura incompleta');
    if (row.bloqueado) return empty(409, h);
    const aulas = row.aulas ? row.aulas.split(',').map(Number).sort((a, b) => a - b) : [];
    return json({ inscrito: row.emails !== null, aulas, emails: row.emails === 1, conta });
  }

  if (!aula) throw new Error('lote inválido');
  const naConta = condicaoConta(trava);
  const naoAdicional = `${NAO_ADICIONAL} AND ${naConta.sql}`;
  let alvo = email;

  for (let tentativa = 0; tentativa < 3; tentativa++) {
    const removido = async () => {
      const guard = await guardaCurso(alvo, env);
      const row = await db.prepare(`SELECT ${REMOVIDO} AS b`).bind(...guard).first<{ b: number }>();
      if (!row) throw new Error('guarda indisponível');
      return row.b === 1;
    };

    if (method === 'DELETE') {
      if (!db.batch) throw new Error('lote inválido');
      const guard = await guardaCurso(alvo, env);
      const key = [CHATGPT, alvo];
      const bit = 2 ** (aula - 1);
      const result = await db.batch([
        db.prepare(`UPDATE curso_inscricao SET aulas_locais = aulas_locais | ?
          WHERE curso = ? AND email = ? AND NOT ${REMOVIDO} AND ${naoAdicional}`).bind(bit, ...key, ...guard, alvo, ...naConta.args),
        // O destino de qualquer mensagem pode mudar. Mesmo que a pessoa
        // volte ao conjunto anterior de aulas, a janela de retry fica fechada.
        // Preservar as chaves e a confirmação de envios já em voo. O aviso
        // único (curso-aviso.ts) não depende do progresso.
        db.prepare(`UPDATE curso_email_envio SET iniciado_em=NULL
          WHERE curso=? AND email=? AND iniciado_em IS NOT NULL AND estado!='enviado' AND chave NOT LIKE 'aviso:%'
            AND NOT ${REMOVIDO} AND ${naoAdicional}
            AND EXISTS (SELECT 1 FROM curso_progresso WHERE curso=? AND email=? AND aula=?)`)
          .bind(...key, ...guard, alvo, ...naConta.args, ...key, aula),
        db.prepare(`DELETE FROM curso_progresso WHERE curso = ? AND email = ? AND aula = ? AND aula > 0 AND NOT ${REMOVIDO} AND ${naoAdicional}`)
          .bind(...key, aula, ...guard, alvo, ...naConta.args),
      ]);
      if (result.length !== 3 || result.some(r => typeof r.meta?.changes !== 'number')) throw new Error('exclusão incompleta');
      if (!result[2].meta!.changes) {
        if (await contaMudou(db, trava)) return respostaContaMudou(h);
        const atual = await resolverConta(db, alvo);
        if (atual !== alvo && tentativa < 2) {
          alvo = atual;
          continue;
        }
        if (await removido()) return empty(409, h);
      }
      return empty(204, h);
    }

    const { gravou, created } = await gravarAulaTexto(env, deps, { alvo, uid, aula, form, when, trava });
    if (!gravou) {
      if (await contaMudou(db, trava)) return respostaContaMudou(h);
      const atual = await resolverConta(db, alvo);
      if (atual !== alvo && tentativa < 2) {
        alvo = atual;
        continue;
      }
      if (await removido()) return empty(409, h);
    }
    return json({ created });
  }
  throw new Error('principal alterado repetidamente no progresso');
}

type Marcacao = {
  alvo: string; uid: string; aula: number; form: URLSearchParams; when: string; trava?: Trava;
};

export async function gravarAulaTexto(env: Env, deps: Deps, { alvo, uid, aula, form, when, trava = null }: Marcacao) {
  const db = env.DB;
  if (!db.batch) throw new Error('lote inválido');
  const guard = await guardaCurso(alvo, env);
  const key = [CHATGPT, alvo];
  const bit = 2 ** (aula - 1);
  const naConta = condicaoConta(trava);
  const naoAdicional = `${NAO_ADICIONAL} AND ${naConta.sql}`;
  const adicional = [alvo, ...naConta.args];

  // Um único batch transacional. Só o primeiro INSERT vencedor sinaliza
  // course_signup ao navegador. Um login no tenant pode ter um uid diferente
  // do original, que continua sendo a chave dos eventos históricos.
  const o = parseOrigem(form);
  const notificacao = prepararAula(env, alvo, aula, when, guard, form.has('sincronizar'), trava);
  const lote = [
    db.prepare(`INSERT INTO curso_inscricao
      (curso, email, uid, criada_em, status, fonte, origin_channel, origin_source, utm_source, utm_medium, utm_campaign, landing_path)
      SELECT ?, ?, ?, ?, 'active', 'site', ?, ?, ?, ?, ?, ? WHERE NOT ${REMOVIDO} AND ${naoAdicional}
      ON CONFLICT(curso, email) DO NOTHING`)
      .bind(...key, uid, when, o.canal, o.fonte, o.utmSource, o.utmMedium, o.utmCampaign, o.entrada, ...guard, ...adicional),
    ...notificacao,
    // Uma aula já sincronizada, apagada ou marcada antes da opção de email
    // não deve gerar uma notificação quando for marcada novamente.
    db.prepare(`UPDATE curso_inscricao SET aulas_locais = aulas_locais | ?
      WHERE curso = ? AND email = ? AND (aulas_locais & ?) = 0 AND NOT ${REMOVIDO} AND ${naoAdicional}`)
      .bind(bit, ...key, bit, ...guard, ...adicional),
    db.prepare(`UPDATE curso_inscricao SET uid = coalesce(uid, ?), proxima_aula = NULL,
      sem_praticar = CASE WHEN NOT EXISTS (SELECT 1 FROM curso_progresso WHERE curso = ? AND email = ? AND aula = ?)
        THEN 0 ELSE sem_praticar END
      WHERE curso = ? AND email = ? AND NOT ${REMOVIDO} AND ${naoAdicional}`)
      .bind(uid, ...key, aula, ...key, ...guard, ...adicional),
    ...[0, aula].map(n => db.prepare(`INSERT INTO curso_progresso (curso, email, aula, uid, assistida_em)
      SELECT curso, email, ?, uid, CASE WHEN ? = 0 THEN criada_em ELSE ? END
      FROM curso_inscricao WHERE curso = ? AND email = ? AND NOT ${REMOVIDO} AND ${naoAdicional}
      ON CONFLICT(curso, email, aula) DO NOTHING`).bind(n, n, when, ...key, ...guard, ...adicional)),
  ];
  const results = await db.batch(lote);
  if (results.length !== lote.length || results.some(r => typeof r.meta?.changes !== 'number')) throw new Error('lote incompleto');
  const gravou = Boolean(results.at(-1)!.meta!.changes);
  if (gravou && notificacao.length === 2 && results[2].meta!.changes === 1) {
    const tarefa = aposAula(env, deps, alvo, aula, when)
      .catch(() => console.error('curso: falha na notificação da aula'));
    if (deps.waitUntil) deps.waitUntil(tarefa);
    else await tarefa;
  }
  return { gravou, created: results[0].meta!.changes === 1 };
}
