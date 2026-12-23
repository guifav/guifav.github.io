// Certificados de conclusão dos cursos do site (issue #305):
//   GET   /conta/certificados           lista os certificados da pessoa e os cursos elegíveis
//   POST  /conta/certificados           confere no D1 todas as aulas (1..N) e emite o certificado
//   PATCH /conta/certificados/<codigo>  edita o nome ou alterna publico (0/1), só pelo dono (404 caso contrário)
//   GET   /certificados/<codigo>        página pública em HTML pronto do servidor (noindex, no-referrer, sem GA4/Clarity)
import { CURSOS_PROGRESSO, cursoEsquecidoHmac } from './curso-progresso.ts';
import { condicaoConta, gravarNaConta, respostaContaMudou, type Trava } from './conta-esperada.ts';
import { motivo, type D1Like } from './conversoes.ts';
import type { IdentidadeDeps } from './identidade.ts';
import { MIN_SECRET } from './token.ts';

export interface CursoCertificadoMeta {
  slug: string;
  titulo: string;
  subtitulo: string;
  aulas: number;
  url: string;
  ogImage: string;
}

export const CURSOS_CERTIFICADO: Readonly<Record<string, CursoCertificadoMeta>> = Object.freeze({
  'chatgpt-no-dia-a-dia': Object.freeze({
    slug: 'chatgpt-no-dia-a-dia',
    titulo: 'ChatGPT no dia a dia',
    subtitulo: 'Trinta e uma aulas em texto para usar o ChatGPT em reuniões, emails, documentos e na rotina de trabalho',
    aulas: CURSOS_PROGRESSO['chatgpt-no-dia-a-dia'],
    url: '/cursos/chatgpt-no-dia-a-dia/',
    ogImage: '/assets/certificados/chatgpt-no-dia-a-dia-og.png',
  }),
  'sutskever-30': Object.freeze({
    slug: 'sutskever-30',
    titulo: 'Sutskever 30',
    subtitulo: 'Os 30 artigos da lista de leitura atribuída a Ilya Sutskever, explicados em português',
    aulas: CURSOS_PROGRESSO['sutskever-30'],
    url: '/cursos/sutskever-30/',
    ogImage: '/assets/certificados/sutskever-30-og.png',
  }),
});

export const CERT_CODIGO_LEN = 22;
export const CERT_CODIGO_RE = /^[0-9A-Za-z]{22}$/;
export const CERT_NOME_MIN = 2;
export const CERT_NOME_MAX = 120;

const CERT_ALFABETO = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** Controle, formatação (inclusive as que invertem o texto) e caracteres invisíveis. O mesmo teste de assets/certificado.js. */
const CERT_NOME_INVALIDO_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const MESES_PT = [
  'janeiro',
  'fevereiro',
  'março',
  'abril',
  'maio',
  'junho',
  'julho',
  'agosto',
  'setembro',
  'outubro',
  'novembro',
  'dezembro',
];

export interface CertificadoEnv {
  DB: D1Like;
  SITE_ORIGIN: string;
  FORGET_HMAC_KEY?: string;
  LINKEDIN_CLIENT_ID?: string;
  LINKEDIN_CLIENT_SECRET?: string;
}

interface CertificadoRow {
  codigo: string;
  curso: string;
  nome: string;
  concluido_em: string;
  emitido_em: string;
  publico: number;
}

export interface CertificadoDTO {
  codigo: string;
  curso: string;
  curso_titulo: string;
  total_aulas: number;
  nome: string;
  concluido_em: string;
  concluido_em_sp: string;
  concluido_ano_sp: number;
  concluido_mes_sp: number;
  emitido_em: string;
  publico: boolean;
  url: string;
  curso_url: string;
}

export interface CursoElegivelDTO {
  curso: string;
  curso_titulo: string;
  total_aulas: number;
  concluido_em: string;
  concluido_em_sp: string;
  concluido_ano_sp: number;
  concluido_mes_sp: number;
  ja_emitido: boolean;
}

export function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function json(status: number, data: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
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

/**
 * Valida o nome impresso no certificado: rejeita caracteres de controle, de formatação e invisíveis antes de limpar
 * as pontas, e exige de 2 a 120 caracteres após o trim, com pelo menos uma letra.
 */
export function validarNomeCertificado(raw: unknown): { ok: true; nome: string } | { ok: false; erro: string } {
  if (typeof raw !== 'string') {
    return { ok: false, erro: 'Informe o nome completo como texto.' };
  }
  if (CERT_NOME_INVALIDO_RE.test(raw)) {
    return { ok: false, erro: 'O nome contém caracteres inválidos.' };
  }
  const nome = raw.trim();
  // Conta caracteres como o CHECK da tabela: um emoji vale 1, e não 2.
  const tamanho = [...nome].length;
  if (tamanho < CERT_NOME_MIN) {
    return { ok: false, erro: `O nome precisa ter pelo menos ${CERT_NOME_MIN} caracteres.` };
  }
  if (tamanho > CERT_NOME_MAX) {
    return { ok: false, erro: `O nome pode ter no máximo ${CERT_NOME_MAX} caracteres. Encurte antes de emitir.` };
  }
  if (!/\p{L}/u.test(nome)) {
    return { ok: false, erro: 'O nome precisa ter letras.' };
  }
  return { ok: true, nome };
}

/** Gera 22 caracteres alfanuméricos sem viés (rejection sampling com crypto.getRandomValues). */
export function gerarCodigoCertificado(): string {
  const limit = 248; // 62 * 4 = 248 <= 256
  let out = '';
  const buf = new Uint8Array(64);
  while (out.length < CERT_CODIGO_LEN) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && out.length < CERT_CODIGO_LEN; i += 1) {
      const b = buf[i];
      if (b < limit) {
        out += CERT_ALFABETO[b % CERT_ALFABETO.length];
      }
    }
  }
  return out;
}

/** Converte um carimbo ISO UTC para a data de calendário no fuso America/Sao_Paulo. */
export function formatarDataSaoPaulo(iso: string): { texto: string; ano: number; mes: number; dia: number } {
  const dt = new Date(iso);
  if (!Number.isFinite(dt.getTime())) {
    throw new Error('data de conclusão inválida');
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(dt);
  const byType = new Map(parts.map((p) => [p.type, p.value]));
  const ano = Number(byType.get('year'));
  const mes = Number(byType.get('month'));
  const dia = Number(byType.get('day'));
  const nomeMes = MESES_PT[mes - 1];
  if (!Number.isInteger(ano) || !nomeMes || !Number.isInteger(dia)) {
    throw new Error('falha ao formatar data em São Paulo');
  }
  return {
    texto: `${dia} de ${nomeMes} de ${ano}`,
    ano,
    mes,
    dia,
  };
}

function cursoMeta(slug: unknown): CursoCertificadoMeta | null {
  if (typeof slug !== 'string' || !Object.prototype.hasOwnProperty.call(CURSOS_CERTIFICADO, slug)) {
    return null;
  }
  return CURSOS_CERTIFICADO[slug];
}

function serializarCertificado(row: CertificadoRow, siteOrigin: string): CertificadoDTO {
  const meta = cursoMeta(row.curso);
  if (!meta) {
    throw new Error(`curso sem catálogo de certificado: ${row.curso}`);
  }
  const sp = formatarDataSaoPaulo(row.concluido_em);
  const baseOrigin = siteOrigin.replace(/\/+$/, '');
  return {
    codigo: row.codigo,
    curso: row.curso,
    curso_titulo: meta.titulo,
    total_aulas: meta.aulas,
    nome: row.nome,
    concluido_em: row.concluido_em,
    concluido_em_sp: sp.texto,
    concluido_ano_sp: sp.ano,
    concluido_mes_sp: sp.mes,
    emitido_em: row.emitido_em,
    publico: row.publico === 1,
    url: `${baseOrigin}/certificados/${row.codigo}`,
    curso_url: `${baseOrigin}${meta.url}`,
  };
}

export async function handleGetContaCertificados(
  email: string,
  conta: string,
  env: CertificadoEnv,
  h: Record<string, string>,
): Promise<Response> {
  try {
    const certStmt = env.DB
      .prepare(
        `SELECT codigo, curso, nome, concluido_em, emitido_em, publico
         FROM certificado
         WHERE email = ?
         ORDER BY emitido_em ASC, codigo ASC`,
      )
      .bind(email);
    if (typeof certStmt.all !== 'function') {
      throw new Error('D1Stmt sem all()');
    }
    const certRes = await certStmt.all<CertificadoRow>();
    const certRows = Array.isArray(certRes?.results) ? certRes.results : [];
    const certificados = certRows
      .filter((r) => cursoMeta(r.curso) !== null)
      .map((r) => serializarCertificado(r, env.SITE_ORIGIN));

    const emitidosPorCurso = new Set(certificados.map((c) => c.curso));
    const elegiveis: CursoElegivelDTO[] = [];

    for (const meta of Object.values(CURSOS_CERTIFICADO)) {
      const prog = await env.DB
        .prepare(
          `SELECT COUNT(*) AS n, MAX(assistida_em) AS ultima
           FROM curso_progresso
           WHERE curso = ? AND email = ? AND aula BETWEEN 1 AND ?`,
        )
        .bind(meta.slug, email, meta.aulas)
        .first<{ n: number; ultima: string | null }>();
      if (prog && Number(prog.n) === meta.aulas && typeof prog.ultima === 'string' && prog.ultima) {
        let esquecido = false;
        if (env.FORGET_HMAC_KEY && env.FORGET_HMAC_KEY.length >= MIN_SECRET) {
          const hmac = await cursoEsquecidoHmac(meta.slug, email, env.FORGET_HMAC_KEY);
          const escRow = await env.DB
            .prepare('SELECT 1 AS ok FROM curso_esquecido WHERE context = ? AND email_hmac = ?')
            .bind(`curso:${meta.slug}`, hmac)
            .first<{ ok: number }>();
          esquecido = Boolean(escRow?.ok);
        }
        if (!esquecido) {
          const sp = formatarDataSaoPaulo(prog.ultima);
          elegiveis.push({
            curso: meta.slug,
            curso_titulo: meta.titulo,
            total_aulas: meta.aulas,
            concluido_em: prog.ultima,
            concluido_em_sp: sp.texto,
            concluido_ano_sp: sp.ano,
            concluido_mes_sp: sp.mes,
            ja_emitido: emitidosPorCurso.has(meta.slug),
          });
        }
      }
    }

    return json(
      200,
      {
        conta,
        certificados,
        elegiveis,
        linkedin_publicacao_ativa: Boolean(env.LINKEDIN_CLIENT_ID && env.LINKEDIN_CLIENT_SECRET),
      },
      h,
    );
  } catch (e) {
    console.error(`conta/certificados não lido: ${motivo(e)}`);
    return json(500, { ok: false, erro: 'Falha ao carregar os certificados.' }, h);
  }
}

export async function handlePostContaCertificados(
  req: Request,
  rawBody: Uint8Array,
  email: string,
  trava: Trava,
  env: CertificadoEnv,
  deps: Pick<IdentidadeDeps, 'now'>,
  h: Record<string, string>,
): Promise<Response> {
  const parsed = parseJsonObject(req, rawBody, h);
  if (!parsed.ok) return parsed.res;
  const obj = parsed.obj;

  const meta = cursoMeta(obj.curso);
  if (!meta) {
    return json(400, { ok: false, erro: 'Curso inválido.' }, h);
  }

  const nomeRes = validarNomeCertificado(obj.nome);
  if (!nomeRes.ok) {
    return json(400, { ok: false, erro: nomeRes.erro }, h);
  }

  if (!env.FORGET_HMAC_KEY || env.FORGET_HMAC_KEY.length < MIN_SECRET) {
    console.error('conta/certificados sem FORGET_HMAC_KEY');
    return json(500, { ok: false, erro: 'Serviço temporariamente indisponível.' }, h);
  }

  const codigo = gerarCodigoCertificado();
  const emitidoEm = new Date(deps.now()).toISOString();
  const naConta = condicaoConta(trava);

  try {
    const esquecido = await cursoEsquecidoHmac(meta.slug, email, env.FORGET_HMAC_KEY);
    // Uma única instrução verifica as N aulas concluídas, ausência de certificado prévio para (curso, email)
    // e ausência de remoção do curso (curso_esquecido), evitando corrida ou emissão parcial.
    // O certificado é lido no mesmo lote: uma união logo depois não o esconde de quem acabou de emitir.
    const { recusada, res: [ins, lido] } = await gravarNaConta(env.DB, trava, [env.DB
      .prepare(
        `INSERT INTO certificado (codigo, curso, email, nome, concluido_em, emitido_em, publico)
         SELECT ?, ?, ?, ?, p.ultima, ?, 1
         FROM (
           SELECT COUNT(*) AS n, MAX(assistida_em) AS ultima
           FROM curso_progresso
           WHERE curso = ? AND email = ? AND aula BETWEEN 1 AND ?
         ) p
         WHERE p.n = ?
           AND p.ultima IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM certificado WHERE curso = ? AND email = ?)
           AND NOT EXISTS (SELECT 1 FROM curso_esquecido WHERE context = ? AND email_hmac = ?)
           AND ${naConta.sql}`,
      )
      .bind(
        codigo,
        meta.slug,
        email,
        nomeRes.nome,
        emitidoEm,
        meta.slug,
        email,
        meta.aulas,
        meta.aulas,
        meta.slug,
        email,
        `curso:${meta.slug}`,
        esquecido,
        ...naConta.args,
      ), env.DB
      .prepare(
        `SELECT codigo, curso, nome, concluido_em, emitido_em, publico
         FROM certificado
         WHERE curso = ? AND email = ?
         ORDER BY emitido_em ASC, codigo ASC
         LIMIT 1`,
      )
      .bind(meta.slug, email)]);
    if (recusada) return respostaContaMudou(h);

    const changes = ins?.meta?.changes;
    if (typeof changes !== 'number') {
      console.error('conta/certificados sem contagem de linhas do D1');
      return json(500, { ok: false, erro: 'Falha ao emitir o certificado.' }, h);
    }

    const existing = lido?.results?.[0] as CertificadoRow | undefined;
    if (!existing) {
      return json(409, { ok: false, erro: 'Conclua todas as aulas do curso para emitir o certificado.' }, h);
    }

    const status = changes > 0 ? 201 : 200;
    return json(status, { ok: true, certificado: serializarCertificado(existing, env.SITE_ORIGIN) }, h);
  } catch (e) {
    console.error(`conta/certificados não gravado: ${motivo(e)}`);
    return json(500, { ok: false, erro: 'Falha ao emitir o certificado.' }, h);
  }
}

export async function handlePatchContaCertificado(
  req: Request,
  rawBody: Uint8Array,
  codigo: string,
  email: string,
  trava: Trava,
  env: CertificadoEnv,
  h: Record<string, string>,
): Promise<Response> {
  if (!CERT_CODIGO_RE.test(codigo)) {
    return json(404, { ok: false, erro: 'Certificado não encontrado.' }, h);
  }

  const parsed = parseJsonObject(req, rawBody, h);
  if (!parsed.ok) return parsed.res;
  const obj = parsed.obj;

  const hasNome = Object.prototype.hasOwnProperty.call(obj, 'nome');
  const hasPublico = Object.prototype.hasOwnProperty.call(obj, 'publico');
  if (!hasNome && !hasPublico) {
    return json(400, { ok: false, erro: 'Informe ao menos nome ou publico para atualizar.' }, h);
  }

  const sets: string[] = [];
  const binds: unknown[] = [];

  if (hasNome) {
    const nomeRes = validarNomeCertificado(obj.nome);
    if (!nomeRes.ok) {
      return json(400, { ok: false, erro: nomeRes.erro }, h);
    }
    sets.push('nome = ?');
    binds.push(nomeRes.nome);
  }

  if (hasPublico) {
    if (typeof obj.publico !== 'boolean') {
      return json(400, { ok: false, erro: 'O campo publico precisa ser booleano.' }, h);
    }
    sets.push('publico = ?');
    binds.push(obj.publico ? 1 : 0);
  }

  const naConta = condicaoConta(trava);
  try {
    const { recusada, res: [res, lido] } = await gravarNaConta(env.DB, trava, [env.DB
      .prepare(`UPDATE certificado SET ${sets.join(', ')} WHERE codigo = ? AND email = ? AND ${naConta.sql}`)
      .bind(...binds, codigo, email, ...naConta.args), env.DB
      .prepare(
        `SELECT codigo, curso, nome, concluido_em, emitido_em, publico
         FROM certificado
         WHERE codigo = ? AND email = ?`,
      )
      .bind(codigo, email)]);
    if (recusada) return respostaContaMudou(h);
    const changes = res?.meta?.changes;
    if (typeof changes !== 'number') {
      console.error('conta/certificados PATCH sem contagem de linhas do D1');
      return json(500, { ok: false, erro: 'Falha ao atualizar o certificado.' }, h);
    }
    if (changes === 0) {
      return json(404, { ok: false, erro: 'Certificado não encontrado.' }, h);
    }

    const updated = lido?.results?.[0] as CertificadoRow | undefined;
    if (!updated) {
      return json(404, { ok: false, erro: 'Certificado não encontrado.' }, h);
    }
    return json(200, { ok: true, certificado: serializarCertificado(updated, env.SITE_ORIGIN) }, h);
  } catch (e) {
    console.error(`conta/certificados PATCH falhou: ${motivo(e)}`);
    return json(500, { ok: false, erro: 'Falha ao atualizar o certificado.' }, h);
  }
}

const PUBLIC_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
});

const NOT_FOUND_HTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <meta name="robots" content="noindex, nofollow"/>
  <meta name="referrer" content="no-referrer"/>
  <title>Certificado não encontrado | Guilherme Favaron</title>
  <style>
    :root{--bg:#fafafa;--card:#fff;--text:#171717;--muted:#525252;--border:#e5e5e5;--hl:#FFBE00}
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:var(--bg);color:var(--text);line-height:1.6;padding:32px 16px}
    .wrap{max-width:680px;margin:48px auto;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:36px 28px;text-align:center}
    .tag{display:inline-block;font-size:11px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:var(--muted);margin-bottom:10px}
    h1{font-size:26px;font-weight:800;letter-spacing:-.6px;margin-bottom:10px}
    p{font-size:15px;color:var(--muted);margin-bottom:24px}
    .btn{display:inline-block;background:var(--hl);color:#171717;font-weight:600;font-size:14px;padding:10px 18px;border-radius:8px;text-decoration:none}
  </style>
</head>
<body>
  <main class="wrap">
    <p class="tag">guifav.dev</p>
    <h1>Certificado não encontrado</h1>
    <p>Este código não corresponde a um certificado público ativo.</p>
    <a class="btn" href="https://guifav.dev/cursos/">Ver cursos</a>
  </main>
</body>
</html>`;

function respostaNaoEncontrado(isHead: boolean): Response {
  return new Response(isHead ? null : NOT_FOUND_HTML, {
    status: 404,
    headers: PUBLIC_HEADERS,
  });
}

function renderCertificadoPublicoHtml(cert: CertificadoDTO, meta: CursoCertificadoMeta, siteOrigin: string): string {
  const baseOrigin = siteOrigin.replace(/\/+$/, '');
  const title = `${cert.nome} concluiu ${meta.titulo} | Guilherme Favaron`;
  const description = `Certificado de conclusão registrado em guifav.dev para ${cert.nome}, referente às ${meta.aulas} aulas do curso ${meta.titulo}, concluído em ${cert.concluido_em_sp}.`;
  const ogImage = `${baseOrigin}${meta.ogImage}`;
  const nomeEsc = escHtml(cert.nome);
  const cursoEsc = escHtml(meta.titulo);
  const subEsc = escHtml(meta.subtitulo);
  const dataEsc = escHtml(cert.concluido_em_sp);
  const codigoEsc = escHtml(cert.codigo);
  const certUrlEsc = escHtml(cert.url);
  const cursoUrlEsc = escHtml(cert.curso_url);
  const titleEsc = escHtml(title);
  const descEsc = escHtml(description);
  const ogImgEsc = escHtml(ogImage);

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <meta name="robots" content="noindex, nofollow"/>
  <meta name="referrer" content="no-referrer"/>
  <meta name="description" content="${descEsc}"/>
  <title>${titleEsc}</title>
  <meta name="author" content="Guilherme Favaron"/>
  <meta property="og:title" content="${titleEsc}"/>
  <meta property="og:description" content="${descEsc}"/>
  <meta property="og:url" content="${certUrlEsc}"/>
  <meta property="og:image" content="${ogImgEsc}"/>
  <meta property="og:image:width" content="1200"/>
  <meta property="og:image:height" content="630"/>
  <meta property="og:type" content="website"/>
  <meta property="og:locale" content="pt_BR"/>
  <meta name="twitter:card" content="summary_large_image"/>
  <meta name="twitter:title" content="${titleEsc}"/>
  <meta name="twitter:description" content="${descEsc}"/>
  <meta name="twitter:image" content="${ogImgEsc}"/>
  <style>
    :root{--bg:#fafafa;--card:#fff;--text:#171717;--muted:#525252;--border:#e5e5e5;--hl:#FFBE00;--hl-hover:#e6ab00;--tag:#f5f5f5}
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:var(--bg);color:var(--text);line-height:1.6;-webkit-font-smoothing:antialiased}
    .container{max-width:920px;margin:0 auto;padding:24px 20px 56px}
    .topbar{display:flex;justify-content:space-between;align-items:center;gap:12px;padding-bottom:20px;border-bottom:1px solid var(--border);margin-bottom:32px;flex-wrap:wrap}
    .brand{font-size:16px;font-weight:700;color:var(--text);text-decoration:none;letter-spacing:-.3px}
    .top-link{font-size:14px;color:var(--muted);text-decoration:none}
    .top-link:hover{color:var(--text)}
    .cert{background:var(--card);border:1px solid var(--border);border-radius:14px;overflow:hidden;box-shadow:0 1px 2px rgba(0,0,0,.04),0 16px 36px -16px rgba(0,0,0,.12)}
    .cert-bar{height:8px;background:var(--hl)}
    .cert-inner{padding:44px 48px 40px}
    .cert-head{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:34px;flex-wrap:wrap}
    .cert-eyebrow{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1.6px;color:var(--muted)}
    .cert-site{font-size:13px;font-weight:600;color:var(--text);background:var(--tag);border:1px solid var(--border);padding:4px 10px;border-radius:999px}
    .cert-lead{font-size:15px;color:var(--muted);margin-bottom:8px}
    .cert-name{font-size:38px;font-weight:800;letter-spacing:-1px;line-height:1.15;color:var(--text);margin-bottom:16px;overflow-wrap:anywhere}
    .cert-stmt{font-size:18px;color:var(--text);line-height:1.55;margin-bottom:8px}
    .cert-stmt strong{font-weight:700}
    .cert-sub{font-size:14.5px;color:var(--muted);margin-bottom:36px;max-width:660px}
    .cert-foot{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:20px;padding-top:24px;border-top:1px solid var(--border)}
    .meta-k{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--muted);margin-bottom:4px}
    .meta-v{font-size:14px;font-weight:600;color:var(--text);overflow-wrap:anywhere}
    .meta-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
    .actions{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-top:24px;flex-wrap:wrap}
    .btns{display:flex;gap:10px;flex-wrap:wrap}
    .btn{display:inline-flex;align-items:center;gap:6px;font:inherit;font-size:14px;font-weight:600;padding:10px 18px;border-radius:8px;border:1px solid var(--border);background:var(--card);color:var(--text);text-decoration:none;cursor:pointer}
    .btn:hover{border-color:var(--muted)}
    .btn-primary{background:var(--hl);border-color:var(--hl);color:#171717}
    .btn-primary:hover{background:var(--hl-hover);border-color:var(--hl-hover)}
    .note{font-size:13px;color:var(--muted);margin-top:16px}
    @media(max-width:700px){
      .cert-inner{padding:28px 20px}
      .cert-name{font-size:28px}
      .cert-stmt{font-size:16px}
      .cert-foot{grid-template-columns:1fr;gap:14px}
    }
    @page{size:A4 landscape;margin:12mm}
    @media print{
      body{background:#fff}
      .container{max-width:none;padding:0}
      .topbar,.actions,.note{display:none!important}
      .cert{box-shadow:none;border-color:#d4d4d4;border-radius:10px}
    }
  </style>
</head>
<body>
  <div class="container">
    <header class="topbar">
      <a class="brand" href="${escHtml(baseOrigin)}/">Guilherme Favaron</a>
      <a class="top-link" href="${cursoUrlEsc}">Página do curso</a>
    </header>
    <main>
      <article class="cert" aria-labelledby="cert-title">
        <div class="cert-bar"></div>
        <div class="cert-inner">
          <div class="cert-head">
            <span class="cert-eyebrow">Certificado de conclusão</span>
            <span class="cert-site">guifav.dev</span>
          </div>
          <p class="cert-lead">Certifico que</p>
          <h1 class="cert-name" id="cert-title">${nomeEsc}</h1>
          <p class="cert-stmt">concluiu o curso <strong>${cursoEsc}</strong> com 100% das ${meta.aulas} aulas registradas na plataforma guifav.dev.</p>
          <p class="cert-sub">${subEsc}</p>
          <div class="cert-foot">
            <div>
              <div class="meta-k">Instrutor</div>
              <div class="meta-v">Guilherme Favaron</div>
            </div>
            <div>
              <div class="meta-k">Conclusão</div>
              <div class="meta-v">${dataEsc}</div>
            </div>
            <div>
              <div class="meta-k">Código de verificação</div>
              <div class="meta-v meta-code">${codigoEsc}</div>
            </div>
          </div>
        </div>
      </article>
      <div class="actions">
        <div class="btns">
          <a class="btn btn-primary" href="${cursoUrlEsc}">Conhecer o curso ${cursoEsc}</a>
          <button class="btn" id="cert-print" type="button">Imprimir / salvar em PDF</button>
        </div>
      </div>
      <p class="note">Este certificado atesta a conclusão das ${meta.aulas} aulas acompanhadas na plataforma guifav.dev, sem avaliação ou prova de conhecimento.</p>
    </main>
  </div>
  <script>document.getElementById('cert-print')?.addEventListener('click',function(){window.print();});</script>
</body>
</html>`;
}

export async function handleGetCertificadoPublico(req: Request, env: CertificadoEnv): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response('método não permitido', {
      status: 405,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', allow: 'GET, HEAD' },
    });
  }
  const isHead = req.method === 'HEAD';
  const pathname = new URL(req.url).pathname;
  if (!pathname.startsWith('/certificados/')) {
    return respostaNaoEncontrado(isHead);
  }
  const codigo = pathname.slice('/certificados/'.length);
  if (!CERT_CODIGO_RE.test(codigo)) {
    return respostaNaoEncontrado(isHead);
  }

  try {
    const row = await env.DB
      .prepare(
        `SELECT codigo, curso, nome, concluido_em, emitido_em, publico
         FROM certificado
         WHERE codigo = ? AND publico = 1`,
      )
      .bind(codigo)
      .first<CertificadoRow>();
    if (!row) {
      return respostaNaoEncontrado(isHead);
    }
    const meta = cursoMeta(row.curso);
    if (!meta) {
      return respostaNaoEncontrado(isHead);
    }
    const dto = serializarCertificado(row, env.SITE_ORIGIN);
    const html = renderCertificadoPublicoHtml(dto, meta, env.SITE_ORIGIN);
    return new Response(isHead ? null : html, { status: 200, headers: PUBLIC_HEADERS });
  } catch (e) {
    console.error(`certificados público falhou: ${motivo(e)}`);
    return new Response(isHead ? null : 'Serviço temporariamente indisponível.', {
      status: 500,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' },
    });
  }
}
