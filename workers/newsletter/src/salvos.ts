// Artigos salvos da área logada /conta/ (issue #284, corte 3):
//   GET    /conta/salvos                 lista até 500 artigos salvos do email do token (saved_at DESC, slug ASC)
//   PUT    /conta/salvos                 cria ou atualiza { slug, read?, saved_at?, only_existing? } impondo o teto de 500 itens atomicamente no SQL
//   DELETE /conta/salvos?slug=<slug>     remove o artigo salvo do email do token (idempotente; aceita JSON { slug } como fallback)
//
// Chamado exclusivamente por `handleConta` em `src/conta.ts`, depois de CORS, RL_CONTA, limite de corpo e verifyIdToken.
import { motivo, type D1Like } from './conversoes.ts';

export const SAVED_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,179}$/;
export const SAVED_AT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})Z$/;
export const SAVED_MAX_ITEMS = 500;
export const SAVED_LIST_MAX = 2000;

export interface SavedArticle {
  slug: string;
  read: boolean;
  saved_at: string;
  updated_at: string;
}

interface SavedRow {
  slug: string;
  read: number;
  saved_at: string;
  updated_at: string;
}

function json(status: number, data: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

export function isValidSavedSlug(raw: unknown): raw is string {
  return typeof raw === 'string' && SAVED_SLUG_RE.test(raw);
}

/**
 * Valida `saved_at` no formato exato ISO UTC exigido pelo CHECK de `0024_saved_articles.sql`
 * (`AAAA-MM-DDTHH:MM:SS.mmmZ`, ano >= 0001), garantindo data de calendário real (round-trip UTC) e não futura (`<= nowMs`).
 */
export function parseValidSavedAt(raw: unknown, nowMs: number): string | null {
  if (typeof raw !== 'string') return null;
  const m = SAVED_AT_RE.exec(raw);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6]);
  const ms = Number(m[7]);
  if (y < 1 || mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return null;
  const dt = new Date(0);
  dt.setUTCFullYear(y, mo - 1, d);
  dt.setUTCHours(hh, mm, ss, ms);
  const utcMs = dt.getTime();
  if (!Number.isFinite(utcMs)) return null;
  if (dt.toISOString() !== raw) return null;
  if (utcMs > nowMs) return null;
  return raw;
}

function toSavedArticle(row: SavedRow): SavedArticle {
  return {
    slug: row.slug,
    read: row.read === 1,
    saved_at: row.saved_at,
    updated_at: row.updated_at,
  };
}

function parseJsonObject(
  req: Request,
  rawBody: Uint8Array,
  h: Record<string, string>,
): { ok: true; obj: Record<string, unknown> } | { ok: false; res: Response } {
  const ct = (req.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
  if (ct !== 'application/json') {
    return { ok: false, res: json(400, { ok: false, erro: 'Envie os dados em JSON.' }, h) };
  }
  let bodyText: string;
  try {
    bodyText = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
  } catch {
    return { ok: false, res: json(400, { ok: false, erro: 'Corpo da requisição inválido.' }, h) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { ok: false, res: json(400, { ok: false, erro: 'JSON inválido.' }, h) };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, res: json(400, { ok: false, erro: 'JSON inválido.' }, h) };
  }
  return { ok: true, obj: parsed as Record<string, unknown> };
}

export async function handleGetSalvos(
  email: string,
  db: D1Like,
  h: Record<string, string>,
): Promise<Response> {
  try {
    const stmt = db
      .prepare(
        `SELECT slug, read, saved_at, updated_at
         FROM saved_articles
         WHERE email = ?
         ORDER BY saved_at DESC, slug ASC
         LIMIT ?`,
      )
      .bind(email, SAVED_LIST_MAX);
    if (typeof stmt.all !== 'function') {
      throw new Error('D1Stmt sem all()');
    }
    const res = await stmt.all<SavedRow>();
    const rows = Array.isArray(res?.results) ? res.results : [];
    return json(200, { salvos: rows.map(toSavedArticle) }, h);
  } catch (e) {
    console.error(`conta/salvos não lidos: ${motivo(e)}`);
    return json(500, { ok: false, erro: 'Falha ao carregar artigos salvos.' }, h);
  }
}

export async function handlePutSalvos(
  req: Request,
  rawBody: Uint8Array,
  email: string,
  db: D1Like,
  nowMs: number,
  h: Record<string, string>,
): Promise<Response> {
  const parsed = parseJsonObject(req, rawBody, h);
  if (!parsed.ok) return parsed.res;
  const obj = parsed.obj;

  if (!isValidSavedSlug(obj.slug)) {
    return json(400, { ok: false, erro: 'Slug de artigo inválido.' }, h);
  }
  const slug = obj.slug;

  let hasRead = false;
  let readVal = false;
  if (Object.prototype.hasOwnProperty.call(obj, 'read') && obj.read !== undefined) {
    if (typeof obj.read !== 'boolean') {
      return json(400, { ok: false, erro: 'O campo read precisa ser booleano.' }, h);
    }
    hasRead = true;
    readVal = obj.read;
  }

  let onlyExisting = false;
  if (Object.prototype.hasOwnProperty.call(obj, 'only_existing') && obj.only_existing !== undefined) {
    if (typeof obj.only_existing !== 'boolean') {
      return json(400, { ok: false, erro: 'O campo only_existing precisa ser booleano.' }, h);
    }
    onlyExisting = obj.only_existing;
  }

  const nowIso = new Date(nowMs).toISOString();
  let insertSavedAt = nowIso;
  if (Object.prototype.hasOwnProperty.call(obj, 'saved_at') && obj.saved_at !== undefined) {
    const validSavedAt = parseValidSavedAt(obj.saved_at, nowMs);
    if (validSavedAt === null) {
      return json(400, { ok: false, erro: 'O campo saved_at precisa ser uma data ISO UTC válida e não futura.' }, h);
    }
    insertSavedAt = validSavedAt;
  }

  const readFlag = hasRead ? 1 : 0;
  const readInt = readVal ? 1 : 0;

  try {
    // 1) Se o artigo já está salvo, atualiza mantendo saved_at (não é bloqueado mesmo se a conta já tem 500 itens).
    const upd = await db
      .prepare(
        `UPDATE saved_articles
         SET read = CASE WHEN ? = 1 THEN ? ELSE read END,
             updated_at = ?
         WHERE email = ? AND slug = ?`,
      )
      .bind(readFlag, readInt, nowIso, email, slug)
      .run();
    const updatedChanges = upd?.meta?.changes;
    if (typeof updatedChanges !== 'number') {
      throw new Error('D1 sem contagem de linhas no UPDATE');
    }

    // 2) Se o cliente pediu apenas atualização de item existente e a linha não existe mais, responde 404 sem inserir.
    if (updatedChanges === 0 && onlyExisting) {
      return json(404, { ok: false, erro: 'Artigo não encontrado nos salvos.' }, h);
    }

    // 3) Se ainda não existe, insere atomicamente impondo o teto de SAVED_MAX_ITEMS na mesma instrução SQL.
    if (updatedChanges === 0) {
      const ins = await db
        .prepare(
          `INSERT INTO saved_articles (email, slug, read, saved_at, updated_at)
           SELECT ?, ?, ?, ?, ?
           WHERE (SELECT count(*) FROM saved_articles WHERE email = ?) < ?
           ON CONFLICT(email, slug) DO UPDATE SET
             read = CASE WHEN ? = 1 THEN excluded.read ELSE saved_articles.read END,
             updated_at = excluded.updated_at`,
        )
        .bind(email, slug, readInt, insertSavedAt, nowIso, email, SAVED_MAX_ITEMS, readFlag)
        .run();
      const insertedChanges = ins?.meta?.changes;
      if (typeof insertedChanges !== 'number') {
        throw new Error('D1 sem contagem de linhas no INSERT');
      }
      // Corrida rara: outro request inseriu o mesmo slug e lotou a cota entre (1) e (3). Tenta atualizar mais uma vez.
      if (insertedChanges === 0 && hasRead) {
        await db
          .prepare('UPDATE saved_articles SET read = ?, updated_at = ? WHERE email = ? AND slug = ?')
          .bind(readInt, nowIso, email, slug)
          .run();
      }
    }

    const row = await db
      .prepare('SELECT slug, read, saved_at, updated_at FROM saved_articles WHERE email = ? AND slug = ?')
      .bind(email, slug)
      .first<SavedRow>();
    if (!row) {
      if (onlyExisting) {
        return json(404, { ok: false, erro: 'Artigo não encontrado nos salvos.' }, h);
      }
      return json(409, { ok: false, erro: `Limite de ${SAVED_MAX_ITEMS} artigos salvos atingido.` }, h);
    }
    return json(200, { ok: true, salvo: toSavedArticle(row) }, h);
  } catch (e) {
    console.error(`conta/salvos não gravado: ${motivo(e)}`);
    return json(500, { ok: false, erro: 'Falha ao salvar o artigo.' }, h);
  }
}

export async function handleDeleteSalvos(
  req: Request,
  rawBody: Uint8Array,
  email: string,
  db: D1Like,
  h: Record<string, string>,
): Promise<Response> {
  const url = new URL(req.url);
  let slug: unknown = url.searchParams.get('slug');

  if (slug === null && rawBody.byteLength > 0) {
    const parsed = parseJsonObject(req, rawBody, h);
    if (!parsed.ok) return parsed.res;
    slug = parsed.obj.slug;
  }

  if (!isValidSavedSlug(slug)) {
    return json(400, { ok: false, erro: 'Slug de artigo inválido.' }, h);
  }

  try {
    await db
      .prepare('DELETE FROM saved_articles WHERE email = ? AND slug = ?')
      .bind(email, slug)
      .run();
    return json(200, { ok: true, slug }, h);
  } catch (e) {
    console.error(`conta/salvos não removido: ${motivo(e)}`);
    return json(500, { ok: false, erro: 'Falha ao remover o artigo salvo.' }, h);
  }
}
