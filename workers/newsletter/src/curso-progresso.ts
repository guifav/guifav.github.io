// Inscrição e aulas assistidas dos cursos servidos pelo próprio site (issue #221, parte 2; épico #197):
//   POST /curso/progresso   grava a inscrição (aula=0) ou uma aula assistida (aula=1..N) do email do ID token
//   GET  /curso/progresso   devolve só o progresso do email do ID token: {"inscrito": bool, "aulas": [n, ...]}
// Decisões do Gui (29/11): inscrição = primeiro login feito dentro do curso; aula assistida = 80% do vídeo de fato
// assistido (medido na página); grava com ou sem o aceite dos cookies, como o /identidade, e respeita a oposição
// (heating_optout) e a remoção do curso (curso_esquecido), respondendo 409 sem gravar.
// Mesma verificação do ID token do /identidade (RS256, iss, aud, exp, iat, email_verified, tenant do site), CORS
// restrito a SITE_ORIGIN sem credenciais, limite por IP e corpo urlencoded de até CURSO_BODY_MAX bytes.
import { verifyIdToken, extractBearer, type IdentidadeEnv, type IdentidadeDeps } from './identidade.ts';

/** Limite próprio por IP (`RL_CURSO`, 60/min): cada página do curso lê o progresso, e o `RL_IP` (5/min) dos
 * formulários barraria quem folheia as aulas e, no mesmo IP, os formulários. */
export interface CursoProgressoEnv extends IdentidadeEnv {
  RL_CURSO: { limit(o: { key: string }): Promise<{ success: boolean }> };
}
import { emailHmac, heatingOptoutHmac } from './forget.ts';
import { motivo } from './conversoes.ts';
import { readBoundedBytes } from './resend-webhook.ts';
import { MIN_SECRET } from './token.ts';

/** Catálogo dos cursos do site com progresso: slug -> número de aulas (alinhar com CURSOS em heating_sync.py). */
export const CURSOS_PROGRESSO: Readonly<Record<string, number>> = Object.freeze({ 'sutskever-30': 30 });

/** `curso=<slug>&aula=<n>` cabe com folga; acima disso é 413. */
export const CURSO_BODY_MAX = 256;

/** Prefixo do HMAC de `curso_esquecido`, igual ao `curso_esquecido_hmac` do heating_sync.py. */
const CURSO_ESQUECIDO_PREFIX = 'curso-esquecido-v1\n';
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

export function cursoEsquecidoHmac(curso: string, email: string, secret: string): Promise<string> {
  return emailHmac(`${CURSO_ESQUECIDO_PREFIX}curso:${curso}\n`, email, secret);
}

export async function handleCursoProgresso(req: Request, env: CursoProgressoEnv, deps: IdentidadeDeps): Promise<Response> {
  const origin = req.headers.get('origin');
  if (req.method === 'OPTIONS') {
    if (origin !== env.SITE_ORIGIN) return plain(403, 'origem não permitida');
    return empty(204, {
      ...cors(env.SITE_ORIGIN),
      'access-control-allow-methods': 'GET, POST',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-max-age': '600',
    });
  }
  if (req.method !== 'POST' && req.method !== 'GET') {
    return plain(405, 'método não permitido', { allow: 'GET, POST, OPTIONS' });
  }
  if (origin !== env.SITE_ORIGIN) return plain(403, 'origem não permitida');
  const h = cors(env.SITE_ORIGIN);
  if (!env.FORGET_HMAC_KEY || env.FORGET_HMAC_KEY.length < MIN_SECRET) return plain(500, 'Worker sem configuração', h);

  const ip = req.headers.get('cf-connecting-ip') ?? 'desconhecido';
  if (!(await env.RL_CURSO.limit({ key: ip })).success) return plain(429, 'muitas requisições', h);

  let curso: string | null;
  let aula: number | null = null;
  if (req.method === 'GET') {
    curso = cursoValido(new URL(req.url).searchParams.get('curso'));
    if (!curso) return plain(400, 'curso inválido', h);
  } else {
    const raw = await readBoundedBytes(req, CURSO_BODY_MAX);
    if (raw === null) return plain(413, 'corpo grande demais', h);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      return plain(400, 'corpo inválido', h);
    }
    const form = new URLSearchParams(text);
    curso = cursoValido(form.get('curso'));
    if (!curso) return plain(400, 'curso inválido', h);
    aula = aulaValida(curso, form.get('aula'));
    if (aula === null) return plain(400, 'aula inválida', h);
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

  if (req.method === 'GET') {
    try {
      // Uma linha só (group_concat), para usar o mesmo first() das demais leituras do D1; a ordem é feita aqui.
      const row = await env.DB
        .prepare(`SELECT group_concat(aula, ',') AS a FROM
            (SELECT aula FROM curso_progresso WHERE curso = ? AND email = ? ORDER BY aula)`)
        .bind(curso, v.email)
        .first<{ a: string | null }>();
      const nums: number[] = row?.a ? row.a.split(',').map(Number).sort((x, y) => x - y) : [];
      const body = JSON.stringify({ inscrito: nums.includes(0), aulas: nums.filter((n) => n >= 1) });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...h } });
    } catch (e) {
      console.error(`curso/progresso não lido: ${motivo(e)}`);
      return plain(500, 'falha ao ler o progresso', h);
    }
  }

  const when = new Date(deps.now()).toISOString();
  // A aula grava também a inscrição (aula 0), para nunca existir aula sem inscrição; a repetição é ignorada.
  const aulas = aula === 0 ? [0] : [0, aula as number];
  let changes = -1;
  try {
    const optout = await heatingOptoutHmac(v.email, env.FORGET_HMAC_KEY);
    const esquecido = await cursoEsquecidoHmac(curso, v.email, env.FORGET_HMAC_KEY);
    for (const n of aulas) {
      // A guarda da oposição e da remoção do curso vai na mesma instrução do INSERT (sem corrida com --optout/--forget-curso).
      const res = await env.DB
        .prepare(`INSERT INTO curso_progresso (curso, email, aula, uid, assistida_em)
          SELECT ?, ?, ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM heating_optout WHERE email_hmac = ?)
            AND NOT EXISTS (SELECT 1 FROM curso_esquecido WHERE context = ? AND email_hmac = ?)
          ON CONFLICT(curso, email, aula) DO NOTHING`)
        .bind(curso, v.email, n, v.uid, when, optout, `curso:${curso}`, esquecido)
        .run();
      const c = res?.meta?.changes;
      if (typeof c !== 'number') {
        console.error('curso/progresso sem contagem de linhas do D1');
        return plain(500, 'falha ao gravar o progresso', h);
      }
      changes = c;
    }
    if (changes === 0) {
      // A aula pedida (a última instrução) não gravou: repetição ou guarda (que pode entrar entre a linha 0 e a aula).
      // Só a guarda responde 409.
      const barrado = await env.DB
        .prepare(`SELECT (EXISTS (SELECT 1 FROM heating_optout WHERE email_hmac = ?)
            OR EXISTS (SELECT 1 FROM curso_esquecido WHERE context = ? AND email_hmac = ?)) AS b`)
        .bind(optout, `curso:${curso}`, esquecido)
        .first<{ b: number }>();
      if (barrado?.b) {
        console.error('curso/progresso recusado: oposicao');
        return empty(409, h);
      }
    }
  } catch (e) {
    console.error(`curso/progresso não gravado: ${motivo(e)}`);
    return plain(500, 'falha ao gravar o progresso', h);
  }
  return empty(204, h);
}
