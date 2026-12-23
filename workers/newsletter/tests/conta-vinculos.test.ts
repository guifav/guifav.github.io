// Testes da Entrega 2 (#304): migração 0028, resolverConta, /conta/vinculos* e união atômica em D1.
// Rodar em workers/newsletter/: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handle, type Env } from '../src/index.ts';
import { rodadaCurso, VERSAO } from '../src/curso-envio.ts';
import { FIREBASE_ISSUER, FIREBASE_PROJECT_ID, FIREBASE_TENANT_ID, JWKS_URL, resetJwksCache } from '../src/identidade.ts';
import {
  CURSO_INSCRICAO_COLUNAS,
  VINCULO_TTL_MS,
  emailsDaConta,
  resolverConta,
} from '../src/conta-vinculos.ts';
import { CURSOS_PROGRESSO, cursoEsquecidoHmac, pararCurso } from '../src/curso-estado.ts';
import { contaId } from '../src/conta-esperada.ts';
import { bloqueadoHmac } from '../src/bloqueio.ts';
import { heatingOptoutHmac } from '../src/forget.ts';
import { entradaCurso, saidaCurso } from '../src/curso-links.ts';
import { parseOrigem } from '../src/origem.ts';
import type { D1Like } from '../src/conversoes.ts';
import { d1, rows, capturaErros } from './d1.ts';

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const NOW_SEC = Math.floor(NOW / 1000);
const NOW_ISO = new Date(NOW).toISOString();
const FORGET_KEY = 'chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789';
const TOML = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf-8');
const tomlVar = (k: string) => TOML.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, 'm'))![1];
const enc = new TextEncoder();
const b64urlJson = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf-8').toString('base64url');

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
const JWK = { kty: pub.kty, n: pub.n, e: pub.e, alg: 'RS256', use: 'sig', kid: 'kid-vinculos' };

async function token(email = 'principal@exemplo.com', over: Record<string, unknown> = {}): Promise<string> {
  const payload = {
    iss: FIREBASE_ISSUER,
    aud: FIREBASE_PROJECT_ID,
    sub: `Uid${email.split('@')[0].replace(/[^0-9A-Za-z]/g, '')}`,
    iat: NOW_SEC - 60,
    exp: NOW_SEC + 3600,
    email,
    email_verified: true,
    firebase: { tenant: FIREBASE_TENANT_ID, sign_in_provider: 'google.com' },
    ...over,
  };
  const input = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: JWK.kid })}.${b64urlJson(payload)}`;
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, enc.encode(input)));
  return `${input}.${Buffer.from(sig).toString('base64url')}`;
}

interface SentMail {
  from: string;
  to: string[];
  subject: string;
  html: string;
  text: string;
}

function setup(opts: {
  rlEmail?: (key: string) => boolean;
  rlConta?: boolean;
  resendStatus?: number;
  resendThrows?: boolean;
  d1FalhaFn?: (sql: string) => boolean;
  now?: () => number;
  runHook?: (sql: string, base: D1Like) => Promise<void>;
  batchHook?: (base: D1Like, stmts: ReturnType<D1Like['prepare']>[]) => Promise<void>;
} = {}) {
  resetJwksCache();
  const base = d1();
  const raw = base.raw;
  let nowVal = NOW;
  const nowFn = opts.now ?? (() => nowVal);
  const sent: SentMail[] = [];
  const rlKeys: string[] = [];

  const dbBinding: D1Like = {
    prepare: (sql: string) => {
      const wrap = (st: ReturnType<D1Like['prepare']>): ReturnType<D1Like['prepare']> & { sql: string } => ({
        sql,
        bind: (...args: unknown[]) => wrap(st.bind(...args)),
        run: async () => {
          if (opts.runHook) await opts.runHook(sql, base);
          if (opts.d1FalhaFn?.(sql)) throw new Error('D1_ERROR: falha para principal@exemplo.com');
          return st.run();
        },
        first: async <T>() => {
          if (opts.d1FalhaFn?.(sql)) throw new Error('D1_ERROR: falha para principal@exemplo.com');
          return st.first<T>();
        },
        all: async <T>() => {
          if (opts.d1FalhaFn?.(sql)) throw new Error('D1_ERROR: falha para principal@exemplo.com');
          return st.all!<T>();
        },
      });
      return wrap(base.prepare(sql));
    },
    batch: async (stmts) => {
      if (opts.batchHook) await opts.batchHook(base, stmts);
      return base.batch!(stmts);
    },
  };

  const fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === JWKS_URL) {
      return new Response(JSON.stringify({ keys: [JWK] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'max-age=3600' },
      });
    }
    if (url === 'https://api.resend.com/emails') {
      if (opts.resendThrows) throw new Error('network error');
      const body = JSON.parse(String(init?.body ?? '{}')) as SentMail;
      if ((opts.resendStatus ?? 200) >= 400) {
        return new Response(JSON.stringify({ message: 'erro' }), { status: opts.resendStatus });
      }
      sent.push(body);
      return new Response(JSON.stringify({ id: `em_${sent.length}` }), { status: 200 });
    }
    return new Response('inesperado', { status: 500 });
  };

  const env: Env = {
    RESEND_API_KEY: 're_teste',
    TURNSTILE_SECRET: 'ts_teste',
    CONFIRM_SECRET: FORGET_KEY,
    FORGET_HMAC_KEY: FORGET_KEY,
    CURSO_EMAILS_ATIVO: '1',
    CONTACT_FORWARD_TO: 'destino-lgpd@guifav.dev',
    FROM: tomlVar('FROM'),
    MATERIAL_FROM: tomlVar('MATERIAL_FROM'),
    REPLY_TO: tomlVar('REPLY_TO'),
    CONTA_FROM: tomlVar('CONTA_FROM'),
    SEGMENT_ID: 'seg-1',
    TOPIC_ID: 'topic-1',
    SITE_ORIGIN: tomlVar('SITE_ORIGIN'),
    BLOG_URL: tomlVar('BLOG_URL'),
    WORKER_URL: tomlVar('WORKER_URL'),
    TURNSTILE_HOSTNAME: tomlVar('TURNSTILE_HOSTNAME'),
    HEATING_REMETENTES_SITE: tomlVar('HEATING_REMETENTES_SITE'),
    HEATING_CURSOS: tomlVar('HEATING_CURSOS'),
    RL_EMAIL: { limit: async ({ key }) => (rlKeys.push(key), { success: opts.rlEmail ? opts.rlEmail(key) : true }) },
    RL_IP: { limit: async () => ({ success: true }) },
    RL_CURSO: { limit: async () => ({ success: true }) },
    RL_CONTA: { limit: async () => ({ success: opts.rlConta ?? true }) },
    DB: dbBinding,
    GA4_MEASUREMENT_ID: tomlVar('GA4_MEASUREMENT_ID'),
  };

  const deps = { fetch: fetchFn as typeof fetch, now: nowFn, waitUntil: () => {} };
  const run = (req: Request) => handle(req, env, deps);
  return {
    run,
    env,
    deps,
    db: raw,
    dbBinding,
    sent,
    rlKeys,
    setNow: (ms: number) => { nowVal = ms; },
  };
}

function reqJson(path: string, method: string, tok: string | null, body?: unknown, origin: string | null = 'https://guifav.dev') {
  const headers: Record<string, string> = {};
  if (origin !== null) headers.origin = origin;
  if (tok !== null) headers.authorization = `Bearer ${tok}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`https://insights.guifav.dev${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
}

function extractLinkToken(mail: SentMail): string {
  const m = mail.text.match(/https:\/\/guifav\.dev\/conta\/unir\/#t=([A-Za-z0-9_-]+)/);
  assert.ok(m, `link de união não encontrado em:\n${mail.text}`);
  assert.ok(mail.html.includes(`/conta/unir/#t=${m[1]}`), 'HTML deve conter o mesmo link');
  return m[1];
}

test('migração 0028 + deriva de esquema: triggers bloqueiam cadeia e >3 adicionais; colunas de curso_inscricao conferem', () => {
  const s = setup();
  // Schema drift test (#304): garante que nenhuma coluna de curso_inscricao ficou sem regra na união.
  const cols = (s.db.prepare('PRAGMA table_info(curso_inscricao)').all() as Array<{ name: string }>).map((c) => c.name);
  assert.deepEqual([...cols].sort(), [...CURSO_INSCRICAO_COLUNAS].sort());

  // Triggers bloqueiam cadeia e limite direto no SQLite.
  s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run('a@ex.com', 'b@ex.com', NOW_ISO);
  assert.throws(
    () => s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run('b@ex.com', 'c@ex.com', NOW_ISO),
    /conta_email:cadeia/,
  );
  assert.throws(
    () => s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run('x@ex.com', 'a@ex.com', NOW_ISO),
    /conta_email:cadeia/,
  );
  s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run('a2@ex.com', 'b@ex.com', NOW_ISO);
  s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run('a3@ex.com', 'b@ex.com', NOW_ISO);
  assert.throws(
    () => s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run('a4@ex.com', 'b@ex.com', NOW_ISO),
    /conta_email:limite/,
  );

  // Regressão Kimi #8: trigger conta_email_muda bloqueia cadeia reversa e permite atualizar metadados quando já há 3 adicionais.
  s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run('b2@ex.com', 'q@ex.com', NOW_ISO);
  assert.throws(
    () => s.db.prepare('UPDATE conta_email SET email = ? WHERE email = ?').run('q@ex.com', 'a@ex.com'),
    /conta_email:cadeia/,
  );
  s.db.prepare('UPDATE conta_email SET confirmado_em = ? WHERE email = ?').run('2026-12-18T12:00:00.000Z', 'a@ex.com');
  assert.throws(
    () => s.db.prepare('UPDATE conta_email SET principal = ? WHERE email = ?').run('b@ex.com', 'b2@ex.com'),
    /conta_email:limite/,
  );
});

test('Cenário 1: duas contas com curso_inscricao, curso_email_envio, curso_progresso, curso completo, saved_articles, user_profiles e engagement_events viram uma; regras 1-7 + 2 logins iguais', async () => {
  const s = setup();
  const P = 'p@exemplo.com';
  const A = 'a@exemplo.com';
  const t1 = '2026-12-01T10:00:00.000Z';
  const t2 = '2026-12-02T10:00:00.000Z';
  const t3 = '2026-12-03T10:00:00.000Z';

  // Regra 1 + 2: chatgpt-no-dia-a-dia presente nos dois (P active emails=1 sem nome; A unsubscribed com nome/uid/sem_praticar menor,
  // e envio com colisão de dia_envio + estado enviado vencendo reservado).
  s.db.prepare(`INSERT INTO curso_inscricao (
      curso, email, status, emails, fonte, nome, uid, uid_importado, criada_em, aulas_locais, sem_praticar,
      proxima_aula, ultimo_email_em, origin_channel, origin_source, utm_campaign, opcao_em, opcao_versao
    ) VALUES (?, ?, 'active', 1, 'google_login', NULL, 'UidP', 0, ?, 1, 3, NULL, ?, 'busca', 'google', 'campp', ?, 2)`)
    .run('chatgpt-no-dia-a-dia', P, t2, t2, t2);
  s.db.prepare(`INSERT INTO curso_inscricao (
      curso, email, status, emails, fonte, nome, uid, uid_importado, criada_em, aulas_locais, sem_praticar,
      proxima_aula, ultimo_email_em, origin_channel, origin_source, utm_campaign, opcao_em, opcao_versao
    ) VALUES (?, ?, 'unsubscribed', 0, 'web_email_form', 'Ana Silva', NULL, 0, ?, 2, 1, 5, ?, 'social', 'linkedin', 'campa', ?, 4)`)
    .run('chatgpt-no-dia-a-dia', A, t1, t3, t3);

  // Curso extra só em A, sem uid e com proxima_aula + status 'lead', além de curso completo via sutskever-30 (P tem 1..15, A tem 15..30).
  s.db.prepare(`INSERT INTO curso_inscricao (curso, email, status, emails, fonte, nome, uid, criada_em, sem_praticar, proxima_aula)
    VALUES ('sutskever-30', ?, 'active', 1, 'site', 'Ana P', NULL, ?, 0, 16)`).run(P, t1);
  s.db.prepare(`INSERT INTO curso_inscricao (curso, email, status, emails, fonte, nome, uid, criada_em, sem_praticar, proxima_aula)
    VALUES ('sutskever-30', ?, 'lead', 0, 'site', NULL, NULL, ?, 2, 30)`).run(A, t2);

  // Envio em chatgpt-no-dia-a-dia: chave compartilhada (reservado em P vs enviado em A -> enviado vence) e colisão de dia_envio!
  s.db.prepare(`INSERT INTO curso_email_envio (curso, email, chave, estado, tentativas, atualizado_em, modelo, aula, feitas, iniciado_em, dia_envio, opcao_versao)
    VALUES ('chatgpt-no-dia-a-dia', ?, 'diario:2026-12-02', 'reservado', 1, ?, 'nudge', 1, 0, ?, '2026-12-02', 1)`).run(P, t2, t2);
  s.db.prepare(`INSERT INTO curso_email_envio (curso, email, chave, estado, tentativas, atualizado_em, modelo, aula, feitas, iniciado_em, dia_envio, opcao_versao)
    VALUES ('chatgpt-no-dia-a-dia', ?, 'diario:2026-12-02', 'enviado', 2, ?, 'nudge', 1, 0, ?, NULL, 3)`).run(A, t3, t2);
  s.db.prepare(`INSERT INTO curso_email_envio (curso, email, chave, estado, tentativas, atualizado_em, modelo, aula, feitas, iniciado_em, dia_envio, opcao_versao)
    VALUES ('chatgpt-no-dia-a-dia', ?, 'diario:2026-12-02-b', 'enviado', 1, ?, 'urgency', 2, 1, ?, '2026-12-02', 2)`).run(A, t3, t2);

  // Regra 3 + 4: curso_progresso
  // P tem sutskever aulas 0 e 1..15 (com UidP); A tem aulas 15..30 (15 repetida mais antiga t1 em A!).
  s.db.prepare('INSERT INTO curso_progresso VALUES (?, ?, ?, ?, ?)').run('sutskever-30', P, 0, 'UidP', t1);
  for (let i = 1; i <= 15; i++) {
    s.db.prepare('INSERT INTO curso_progresso VALUES (?, ?, ?, ?, ?)').run('sutskever-30', P, i, 'UidP', t2);
  }
  s.db.prepare('INSERT INTO curso_progresso VALUES (?, ?, ?, ?, ?)').run('sutskever-30', A, 15, 'UidA', t1);
  for (let i = 16; i <= 30; i++) {
    s.db.prepare('INSERT INTO curso_progresso VALUES (?, ?, ?, ?, ?)').run('sutskever-30', A, i, 'UidA', t3);
  }

  // Regra 5: saved_articles (slug compartilhado com max(read), min(saved_at), max(updated_at)) + exclusivos
  s.db.prepare('INSERT INTO saved_articles VALUES (?, ?, 0, ?, ?)').run(P, 'artigo-comum', t2, t2);
  s.db.prepare('INSERT INTO saved_articles VALUES (?, ?, 1, ?, ?)').run(A, 'artigo-comum', t1, t3);
  s.db.prepare('INSERT INTO saved_articles VALUES (?, ?, 0, ?, ?)').run(A, 'artigo-so-a', t1, t1);

  // Regra 6: user_profiles (P tem name vazio e company preenchida + crm_name preservado; A tem name e role + crm_* diferente)
  s.db.prepare(`INSERT INTO user_profiles (email, name, role, company, company_website, updated_at, crm_name, crm_synced_at)
    VALUES (?, '', NULL, 'Empresa P', NULL, ?, 'CrmNameP', ?)`).run(P, t1, t1);
  s.db.prepare(`INSERT INTO user_profiles (email, name, role, company, company_website, updated_at, crm_name, crm_synced_at)
    VALUES (?, 'Ana P', 'CTO', 'Empresa A', 'a.com.br', ?, 'CrmNameA', ?)`).run(A, t2, t2);

  // Regra 7: engagement_events + conversions + site_identities
  s.db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at)
    VALUES ('ev-ca', 'curso:sutskever-30', ?, 'curso_aula', 'curso', NULL, ?, ?)`).run(A, t1, t1);
  s.db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at)
    VALUES ('ev-cc', 'curso:sutskever-30', ?, 'curso_cadastro', 'curso', NULL, ?, ?)`).run(A, t1, t1);
  s.db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at)
    VALUES ('ev-em', 'site', ?, 'email_aberto', 'resend', 'r1', ?, ?)`).run(A, t1, t1);
  s.db.prepare(`INSERT INTO conversions (id, email, action, material, interests, occurred_at, verified)
    VALUES ('conv-a', ?, 'material_download', 'guia', '[]', ?, 1)`).run(A, t1);
  s.db.prepare('INSERT INTO site_identities (uid, email, linked_at) VALUES (?, ?, ?)').run('UidA', A, t1);

  // Certificados (#305): um de cada lado para o mesmo curso.
  const insCert = s.db.prepare('INSERT INTO certificado (codigo, curso, email, nome, concluido_em, emitido_em, publico) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insCert.run('CertDaContaP0000000001', 'chatgpt-no-dia-a-dia', P, 'Ana P', t1, t2, 1);
  insCert.run('CertDaContaA0000000002', 'chatgpt-no-dia-a-dia', A, 'Ana Silva', t2, t3, 0);

  const tokP = await token(P);
  const tokA = await token(A);

  // P pede vínculo para A
  const rPost = await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: A }));
  assert.equal(rPost.status, 202);
  assert.deepEqual(await rPost.json(), { ok: true });
  assert.equal(s.sent.length, 1);
  const linkTok = extractLinkToken(s.sent[0]);

  // P consulta resumo (/pedido)
  const rPed = await s.run(reqJson('/conta/vinculos/pedido', 'POST', tokP, { token: linkTok }));
  assert.equal(rPed.status, 200);
  assert.deepEqual(await rPed.json(), {
    ok: true,
    principal: P,
    email: A,
    outros: [],
    resumo: { aulas: 16, salvos: 2, perfil: true },
  });

  // P confirma (/confirmar)
  const rConf = await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP, { token: linkTok }));
  assert.equal(rConf.status, 200);
  const bodyConf = await rConf.json() as { ok: boolean; principal: string; adicionais: Array<{ email: string }> };
  assert.equal(bodyConf.ok, true);
  assert.equal(bodyConf.principal, P);
  assert.deepEqual(bodyConf.adicionais, [{ email: A, confirmado_em: NOW_ISO }]);
  // Regra 4 nunca dispara email
  assert.equal(s.sent.length, 1);

  // Certificados: os dois ficam com P, sem mudar código, nome ou visibilidade.
  assert.deepEqual(
    rows(s.db, 'certificado').map((c) => [c.codigo, c.email, c.nome, c.publico]).sort(),
    [['CertDaContaA0000000002', P, 'Ana Silva', 0], ['CertDaContaP0000000001', P, 'Ana P', 1]],
  );

  // Conferir Regra 1: chatgpt-no-dia-a-dia
  const ciChat = s.db.prepare('SELECT * FROM curso_inscricao WHERE curso = ? AND email = ?').get('chatgpt-no-dia-a-dia', P) as Record<string, unknown>;
  assert.equal(ciChat.status, 'unsubscribed');
  assert.equal(ciChat.emails, 0);
  assert.equal(ciChat.criada_em, t1);
  assert.equal(ciChat.sem_praticar, 1);
  assert.equal(ciChat.ultimo_email_em, t3);
  assert.equal(ciChat.aulas_locais, 3);
  assert.equal(ciChat.nome, 'Ana Silva');
  assert.equal(ciChat.uid, 'UidP');
  assert.equal(ciChat.proxima_aula, null);
  assert.equal(ciChat.origin_channel, 'busca');
  assert.equal(ciChat.origin_source, 'google');
  assert.equal(ciChat.utm_campaign, 'campp');
  assert.equal(ciChat.opcao_em, t3);
  assert.equal(ciChat.opcao_versao, 5);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM curso_inscricao WHERE email = ?').get(A)?.n, 0);

  // Conferir Regra 2: curso_email_envio
  const envios = rows(s.db, 'curso_email_envio');
  assert.equal(envios.length, 2);
  assert.ok(envios.every((e) => e.email === P));
  assert.equal(envios.find((e) => e.chave === 'diario:2026-12-02')?.estado, 'enviado');
  assert.equal(envios.find((e) => e.chave === 'diario:2026-12-02-b')?.dia_envio, null);

  // Conferir Regra 3 e 4: sutskever-30 completo (30 aulas), uid equalizado (aula 0 tinha UidP) e aula 15 com min(assistida_em) = t1
  const ciSut = s.db.prepare('SELECT * FROM curso_inscricao WHERE curso = ? AND email = ?').get('sutskever-30', P) as Record<string, unknown>;
  assert.equal(ciSut.status, 'completed');
  assert.equal(ciSut.emails, 0);
  assert.equal(ciSut.proxima_aula, null);
  const progRows = rows(s.db, 'curso_progresso');
  assert.equal(progRows.length, 31); // aulas 0..30
  assert.ok(progRows.every((r) => r.email === P && r.uid === 'UidP'));
  assert.equal(progRows.find((r) => r.aula === 15)?.assistida_em, t1);

  // Conferir Regra 5: saved_articles
  const salvosRows = rows(s.db, 'saved_articles');
  assert.equal(salvosRows.length, 2);
  const comum = salvosRows.find((r) => r.slug === 'artigo-comum');
  assert.equal(comum?.email, P);
  assert.equal(comum?.read, 1);
  assert.equal(comum?.saved_at, t1);
  assert.equal(comum?.updated_at, t3);

  // Conferir Regra 6: user_profiles
  const profRows = rows(s.db, 'user_profiles');
  assert.equal(profRows.length, 1);
  assert.equal(profRows[0].email, P);
  assert.equal(profRows[0].name, 'Ana P');
  assert.equal(profRows[0].role, 'CTO');
  assert.equal(profRows[0].company, 'Empresa P');
  assert.equal(profRows[0].company_website, 'a.com.br');
  assert.equal(profRows[0].updated_at, NOW_ISO);
  assert.equal(profRows[0].crm_name, 'CrmNameP');

  // Conferir Regra 7 + preservados (conversions, site_identities, outros eventos)
  const evRows = rows(s.db, 'engagement_events');
  assert.deepEqual(evRows.map((e) => e.id), ['ev-em']);
  assert.equal(rows(s.db, 'conversions').length, 1);
  assert.equal(rows(s.db, 'site_identities').length, 1);

  // Os dois logins lêem o mesmo em perfil, salvos, progresso e vínculos!
  for (const [label, tok, loginExpected] of [['P', tokP, P], ['A', tokA, A]] as const) {
    const rVinc = await s.run(reqJson('/conta/vinculos', 'GET', tok));
    assert.equal(rVinc.status, 200, label);
    assert.deepEqual(await rVinc.json(), {
      ok: true,
      conta: await contaId(P, FORGET_KEY),
      principal: P,
      login: loginExpected,
      adicionais: [{ email: A, confirmado_em: NOW_ISO }],
    });
    const rProf = await s.run(reqJson('/conta/perfil', 'GET', tok));
    assert.equal(rProf.status, 200, label);
    assert.equal(((await rProf.json()) as { email: string; name: string }).email, P);

    const rSalv = await s.run(reqJson('/conta/salvos', 'GET', tok));
    assert.equal(rSalv.status, 200, label);
    assert.equal(((await rSalv.json()) as { salvos: unknown[] }).salvos.length, 2);

    const rProg = await s.run(new Request('https://insights.guifav.dev/curso/progresso?curso=sutskever-30', {
      headers: { origin: 'https://guifav.dev', authorization: `Bearer ${tok}` },
    }));
    assert.equal(rProg.status, 200, label);
    assert.equal(((await rProg.json()) as { aulas: number[] }).aulas.length, 30);
  }

  // DELETE /conta/vinculos: tentar apagar o principal -> 404 nao_encontrado; apagar o adicional -> 200
  const rDelPrinc = await s.run(reqJson('/conta/vinculos', 'DELETE', tokP, { email: P }));
  assert.equal(rDelPrinc.status, 404);
  assert.equal(((await rDelPrinc.json()) as { codigo: string }).codigo, 'nao_encontrado');

  const rDelAdd = await s.run(reqJson('/conta/vinculos', 'DELETE', tokP, { email: A }));
  assert.equal(rDelAdd.status, 200);
  assert.deepEqual(await rDelAdd.json(), { ok: true });
  assert.equal(rows(s.db, 'conta_email').length, 0);

  // Após remover o adicional, pedido já usado responde 410 pedido_expirado!
  const rReused = await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP, { token: linkTok }));
  assert.equal(rReused.status, 410);
  assert.equal(((await rReused.json()) as { codigo: string }).codigo, 'pedido_expirado');
});

test('Cenário 2: link vencido, já usado, malformado/desconhecido, sem login ou outra conta logada não une nada', async () => {
  const s = setup();
  const P = 'p@exemplo.com';
  const A = 'a@exemplo.com';
  const O = 'outro@exemplo.com';
  const tokP = await token(P);
  const tokO = await token(O);

  await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: A }));
  const linkTok = extractLinkToken(s.sent[0]);

  // Sem login -> 401
  assert.equal((await s.run(reqJson('/conta/vinculos/pedido', 'POST', null, { token: linkTok }))).status, 401);
  assert.equal((await s.run(reqJson('/conta/vinculos/confirmar', 'POST', null, { token: linkTok }))).status, 401);

  // Malformado ou desconhecido -> 404 pedido_invalido
  for (const path of ['/conta/vinculos/pedido', '/conta/vinculos/confirmar']) {
    for (const badTok of ['curto', 'x'.repeat(43)]) {
      const r = await s.run(reqJson(path, 'POST', tokP, { token: badTok }));
      assert.equal(r.status, 404);
      assert.equal(((await r.json()) as { codigo: string }).codigo, 'pedido_invalido');
    }
  }

  // Outra conta logada -> 403 outra_conta_logada
  for (const path of ['/conta/vinculos/pedido', '/conta/vinculos/confirmar']) {
    const r = await s.run(reqJson(path, 'POST', tokO, { token: linkTok }));
    assert.equal(r.status, 403);
    assert.equal(((await r.json()) as { codigo: string }).codigo, 'outra_conta_logada');
  }

  // Link vencido (após 1h) -> 410 pedido_expirado
  s.setNow(NOW + VINCULO_TTL_MS + 1);
  const tokPFresh = await token(P, { iat: NOW_SEC, exp: NOW_SEC + 7200 });
  for (const path of ['/conta/vinculos/pedido', '/conta/vinculos/confirmar']) {
    const r = await s.run(reqJson(path, 'POST', tokPFresh, { token: linkTok }));
    assert.equal(r.status, 410);
    assert.equal(((await r.json()) as { codigo: string }).codigo, 'pedido_expirado');
  }
  assert.equal(rows(s.db, 'conta_email').length, 0);
});

test('Cenário 3: POST /conta/vinculos tem mesmo status, corpo e cabeçalhos para com conta, sem conta, de outra conta, bloqueado e RL_EMAIL; mais erros próprios', async () => {
  const bloqueado = 'bloqueado@exemplo.com';
  const rld = 'rld@exemplo.com';
  const s = setup({
    rlEmail: (k) => k !== `vinculo:${rld}`,
  });
  const P = 'p@exemplo.com';
  const outroPrincipal = 'outro@exemplo.com';
  const comConta = 'comconta@exemplo.com';
  const semConta = 'semconta@exemplo.com';
  const deOutra = 'deoutra@exemplo.com';

  // Cria dados para simular "com conta" e "de outra conta" e "bloqueado".
  s.db.prepare('INSERT INTO user_profiles (email, name, updated_at) VALUES (?, ?, ?)').run(comConta, 'Com', NOW_ISO);
  s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run(deOutra, outroPrincipal, NOW_ISO);
  s.db.prepare('INSERT INTO email_bloqueado VALUES (?, ?)').run(await bloqueadoHmac(bloqueado, FORGET_KEY), NOW_ISO);

  const tokP = await token(P);
  const baseline = await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: semConta }));
  const baseBody = await baseline.text();
  const baseHeaders = [...baseline.headers.entries()].sort(([a], [b]) => a.localeCompare(b));
  assert.equal(baseline.status, 202);
  assert.equal(baseBody, '{"ok":true}');

  for (const em of [comConta, deOutra, bloqueado, rld]) {
    const res = await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: em }));
    assert.equal(res.status, baseline.status, em);
    assert.equal(await res.text(), baseBody, em);
    assert.deepEqual([...res.headers.entries()].sort(([a], [b]) => a.localeCompare(b)), baseHeaders, em);
  }
  // Apenas semConta, comConta e deOutra geram pedido e email; bloqueado e rld não gravam nem enviam!
  assert.equal(s.sent.length, 3);
  assert.equal(rows(s.db, 'conta_email_pedido').length, 3);

  // Erros próprios de POST /conta/vinculos
  const rInv = await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: 'invalido' }));
  assert.equal(rInv.status, 400);
  assert.equal(((await rInv.json()) as { codigo: string }).codigo, 'email_invalido');

  const rSelf = await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: P }));
  assert.equal(rSelf.status, 409);
  assert.equal(((await rSelf.json()) as { codigo: string }).codigo, 'ja_na_conta');

  // Limite de 5 pedidos por conta em 24h (já foram 3 gravados: comConta, deOutra, semConta)
  await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: 'q4@exemplo.com' }));
  await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: 'q5@exemplo.com' }));
  const r6 = await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: 'q6@exemplo.com' }));
  assert.equal(r6.status, 429);
  assert.equal(((await r6.json()) as { codigo: string }).codigo, 'muitos_pedidos');

  // Já na conta (adicional)
  s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run('ad1@exemplo.com', P, NOW_ISO);
  const rJa = await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: 'ad1@exemplo.com' }));
  assert.equal(rJa.status, 409);
  assert.equal(((await rJa.json()) as { codigo: string }).codigo, 'ja_na_conta');

  // Limite 3 adicionais já na conta -> 409 limite
  s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run('ad2@exemplo.com', P, NOW_ISO);
  s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run('ad3@exemplo.com', P, NOW_ISO);
  const rLim = await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: 'ad4@exemplo.com' }));
  assert.equal(rLim.status, 409);
  assert.equal(((await rLim.json()) as { codigo: string }).codigo, 'limite');

  // Falha do Resend apaga pedido gravado e responde 502 envio
  const s502 = setup({ resendStatus: 500 });
  const tokOutro = await token('novo@exemplo.com');
  const rFail = await s502.run(reqJson('/conta/vinculos', 'POST', tokOutro, { email: 'dest@exemplo.com' }));
  assert.equal(rFail.status, 502);
  assert.equal(((await rFail.json()) as { codigo: string }).codigo, 'envio');
  assert.equal(rows(s502.db, 'conta_email_pedido').length, 0);
});

test('Cenário 4: falha forçada na última instrução do batch deixa as duas contas intactas (rollback)', async () => {
  const s = setup({
    d1FalhaFn: (sql) => /UPDATE conta_email_pedido SET usado_em/.test(sql),
  });
  const P = 'p@exemplo.com';
  const A = 'a@exemplo.com';
  s.db.prepare('INSERT INTO saved_articles VALUES (?, ?, 0, ?, ?)').run(A, 'art-a', NOW_ISO, NOW_ISO);
  s.db.prepare('INSERT INTO user_profiles (email, name, updated_at) VALUES (?, ?, ?)').run(A, 'Nome A', NOW_ISO);

  const tokP = await token(P);
  await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: A }));
  const linkTok = extractLinkToken(s.sent[0]);

  const errs = await capturaErros(async () => {
    const r = await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP, { token: linkTok }));
    assert.equal(r.status, 500);
  });
  assert.ok(errs.length > 0);
  assert.ok(errs.every((l) => !l.includes('@')));

  // Tudo intacto após rollback!
  assert.equal(rows(s.db, 'conta_email').length, 0);
  assert.equal(rows(s.db, 'saved_articles')[0].email, A);
  assert.equal(rows(s.db, 'user_profiles')[0].email, A);
  assert.equal(rows(s.db, 'conta_email_pedido')[0].usado_em, null);
});

test('Cenário 5: unir A a B e depois B a C termina com A e B ligados a C; 4º adicional é recusado', async () => {
  const s = setup();
  const tokB = await token('b@exemplo.com');
  const tokC = await token('c@exemplo.com');

  // Passo 1: B une A (A vira adicional de B)
  await s.run(reqJson('/conta/vinculos', 'POST', tokB, { email: 'a@exemplo.com' }));
  const tokAB = extractLinkToken(s.sent[0]);
  assert.equal((await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokB, { token: tokAB }))).status, 200);

  // Passo 2: C une B (A e B devem ficar ambos ligados diretamente a C, sem cadeia!)
  await s.run(reqJson('/conta/vinculos', 'POST', tokC, { email: 'b@exemplo.com' }));
  const tokBC = extractLinkToken(s.sent[1]);
  const rPed = await s.run(reqJson('/conta/vinculos/pedido', 'POST', tokC, { token: tokBC }));
  assert.equal(rPed.status, 200);
  assert.deepEqual(((await rPed.json()) as { outros: string[] }).outros, ['a@exemplo.com']);

  const rConf = await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokC, { token: tokBC }));
  assert.equal(rConf.status, 200);
  assert.deepEqual(
    rows(s.db, 'conta_email').map((r) => [r.email, r.principal]),
    [['a@exemplo.com', 'c@exemplo.com'], ['b@exemplo.com', 'c@exemplo.com']],
  );
  assert.deepEqual(await emailsDaConta(s.dbBinding, 'c@exemplo.com'), ['c@exemplo.com', 'a@exemplo.com', 'b@exemplo.com']);

  // C já tem 2 adicionais (A, B). Se tentar unir D que tem 1 adicional (E) -> 2 + 1 + 1 = 4 > 3 -> 409 limite!
  const tokD = await token('d@exemplo.com');
  await s.run(reqJson('/conta/vinculos', 'POST', tokD, { email: 'e@exemplo.com' }));
  await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokD, { token: extractLinkToken(s.sent[2]) }));

  await s.run(reqJson('/conta/vinculos', 'POST', tokC, { email: 'd@exemplo.com' }));
  const tokCD = extractLinkToken(s.sent[3]);
  const rLim = await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokC, { token: tokCD }));
  assert.equal(rLim.status, 409);
  assert.equal(((await rLim.json()) as { codigo: string }).codigo, 'limite');

  // Unir apenas D1 (sem adicionais): passa para 3 adicionais e bloqueia o 4º no POST e no confirmar!
  await s.run(reqJson('/conta/vinculos', 'POST', tokC, { email: 'f@exemplo.com' }));
  assert.equal((await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokC, { token: extractLinkToken(s.sent[4]) }))).status, 200);
  const r4 = await s.run(reqJson('/conta/vinculos', 'POST', tokC, { email: 'g@exemplo.com' }));
  assert.equal(r4.status, 409);
  assert.equal(((await r4.json()) as { codigo: string }).codigo, 'limite');
});

test('Cenário 6: duas confirmações do mesmo link (sequencial e concorrente): uma une, outra responde 200 sem mudar nada', async () => {
  const s = setup();
  const tokP = await token('p@exemplo.com');
  await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: 'a@exemplo.com' }));
  const linkTok = extractLinkToken(s.sent[0]);

  const r1 = await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP, { token: linkTok }));
  assert.equal(r1.status, 200);
  const r2 = await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP, { token: linkTok }));
  assert.equal(r2.status, 200);
  assert.deepEqual(await r2.json(), await r1.json());
  assert.equal(rows(s.db, 'conta_email').length, 1);

  // Corrida real simulada: outro request grava (a2, p) antes do batch de rConc1 -> UNIQUE falha, releitura vê principal=P -> 200!
  let injected = false;
  const sRace = setup({
    batchHook: async (base) => {
      if (injected) return;
      injected = true;
      await base.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').bind('a2@exemplo.com', 'p@exemplo.com', NOW_ISO).run();
    },
  });
  const tokPR = await token('p@exemplo.com');
  await sRace.run(reqJson('/conta/vinculos', 'POST', tokPR, { email: 'a2@exemplo.com' }));
  const tokR = extractLinkToken(sRace.sent[0]);
  const rConc = await sRace.run(reqJson('/conta/vinculos/confirmar', 'POST', tokPR, { token: tokR }));
  assert.equal(rConc.status, 200);
  assert.equal(((await rConc.json()) as { principal: string }).principal, 'p@exemplo.com');
});

test('Cenário 8: restrição em email_bloqueado, heating_optout e curso_esquecido (cada curso), em qualquer lado, bloqueia; falha de leitura responde 500', async () => {
  const P = 'p@exemplo.com';
  const PAdd = 'padd@exemplo.com';
  const A = 'a@exemplo.com';
  const AAdd = 'aadd@exemplo.com';
  const lados = [P, PAdd, A, AAdd];

  const inserirRestricao = async (db: ReturnType<typeof setup>['db'], tipo: string, em: string) => {
    if (tipo === 'bloqueado') {
      db.prepare('INSERT INTO email_bloqueado VALUES (?, ?)').run(await bloqueadoHmac(em, FORGET_KEY), NOW_ISO);
    } else if (tipo === 'optout') {
      db.prepare('INSERT INTO heating_optout VALUES (?, ?)').run(await heatingOptoutHmac(em, FORGET_KEY), NOW_ISO);
    } else {
      const slug = tipo.replace('curso:', '');
      db.prepare('INSERT INTO curso_esquecido VALUES (?, ?, ?)').run(`curso:${slug}`, await cursoEsquecidoHmac(slug, em, FORGET_KEY), NOW_ISO);
    }
  };

  const tipos = ['bloqueado', 'optout', ...Object.keys(CURSOS_PROGRESSO).map((c) => `curso:${c}`)];
  for (const lado of lados) {
    for (const tipo of tipos) {
      const s = setup();
      s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run(PAdd, P, NOW_ISO);
      s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run(AAdd, A, NOW_ISO);

      const tokP = await token(P);
      await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: A }));
      const linkTok = extractLinkToken(s.sent[0]);
      await inserirRestricao(s.db, tipo, lado);

      for (const path of ['/conta/vinculos/pedido', '/conta/vinculos/confirmar']) {
        const res = await s.run(reqJson(path, 'POST', tokP, { token: linkTok }));
        assert.equal(res.status, 409, `${lado} / ${tipo} / ${path}`);
        const data = await res.json() as { codigo: string; erro: string };
        assert.equal(data.codigo, 'restricao');
        assert.match(data.erro, /contact@guifav\.dev/);
      }
      assert.equal(rows(s.db, 'conta_email').length, 2);
    }
  }

  // Falha de leitura em qualquer das três tabelas -> 500 (nunca "sem restrição")
  for (const pat of [/FROM email_bloqueado/, /FROM heating_optout/, /FROM curso_esquecido/]) {
    let failNow = false;
    const sErr = setup({ d1FalhaFn: (sql) => failNow && pat.test(sql) });
    const tokP = await token(P);
    await sErr.run(reqJson('/conta/vinculos', 'POST', tokP, { email: A }));
    const linkTok = extractLinkToken(sErr.sent[0]);
    failNow = true;
    const res = await sErr.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP, { token: linkTok }));
    assert.equal(res.status, 500, String(pat));
    assert.equal(rows(sErr.db, 'conta_email').length, 0);
  }
});

test('Cenário 10 (curso-emails): descadastro e confirmação no adicional atuam sobre o principal após a união', async () => {
  const s = setup();
  const P = 'p@exemplo.com';
  const A = 'a@exemplo.com';

  // Link de descadastro emitido para A ANTES da união.
  const sairA = await saidaCurso(A, FORGET_KEY);

  // Inscrição em P ativa com emails=1; A unido a P.
  s.db.prepare("INSERT INTO curso_inscricao (curso, email, status, emails, fonte, criada_em) VALUES ('chatgpt-no-dia-a-dia', ?, 'active', 1, 'site', ?)")
    .run(P, NOW_ISO);
  s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run(A, P, NOW_ISO);

  // Descadastro recebido no adicional após união interrompe envios do principal.
  const rSair = await s.run(new Request(`https://insights.guifav.dev/curso/descadastro?${sairA}`, { method: 'POST' }));
  assert.equal(rSair.status, 204);
  const ci = s.db.prepare('SELECT status, emails FROM curso_inscricao WHERE curso = ? AND email = ?').get('chatgpt-no-dia-a-dia', P) as { status: string; emails: number };
  assert.equal(ci.status, 'unsubscribed');
  assert.equal(ci.emails, 0);

  // Confirmação emitida depois da saída e recebida no adicional reativa no principal (nunca cria outra linha para A).
  s.setNow(NOW + 1000);
  const entradaA = await entradaCurso(A, FORGET_KEY, NOW + 1000, parseOrigem(new URLSearchParams()));
  s.setNow(NOW + 2000);
  const rConf = await s.run(new Request('https://insights.guifav.dev/curso/confirmar', { method: 'POST', body: entradaA }));
  assert.equal(rConf.status, 200);
  const allCi = rows(s.db, 'curso_inscricao');
  assert.equal(allCi.length, 1);
  assert.equal(allCi[0].email, P);
  assert.equal(allCi[0].emails, 1);
  assert.equal(allCi[0].status, 'active');

  // PUT /curso/emails logado no adicional também atua no principal.
  const tokA = await token(A);
  const rPut = await s.run(new Request('https://insights.guifav.dev/curso/emails', {
    method: 'PUT',
    headers: { origin: 'https://guifav.dev', authorization: `Bearer ${tokA}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: 'emails=0',
  }));
  assert.equal(rPut.status, 200);
  assert.equal(rows(s.db, 'curso_inscricao')[0].emails, 0);
});

test('resolverConta retorna o próprio email se não unido, retorna o principal se unido e lança erro se o D1 falhar', async () => {
  const s = setup();
  assert.equal(await resolverConta(s.dbBinding, 'Livre@Exemplo.COM'), 'livre@exemplo.com');
  s.db.prepare('INSERT INTO conta_email VALUES (?, ?, ?)').run('add@exemplo.com', 'p@exemplo.com', NOW_ISO);
  assert.equal(await resolverConta(s.dbBinding, 'ADD@Exemplo.com'), 'p@exemplo.com');

  const sErr = setup({ d1FalhaFn: (sql) => /FROM conta_email/.test(sql) });
  await assert.rejects(() => resolverConta(sErr.dbBinding, 'p@exemplo.com'));
});

test('Regressão Codex #1a e #1b: restrição e consumo de token concorrentes antes do db.batch abortam a união sem gravar nada', async () => {
  const P = 'p@exemplo.com';
  const A = 'a@exemplo.com';

  // 1a) curso_esquecido(A) inserido após avaliarPedido e imediatamente antes do db.batch -> 409 restricao, zero progresso movido.
  let hook1a = false;
  const esqA = await cursoEsquecidoHmac('sutskever-30', A, FORGET_KEY);
  const s1a = setup({
    batchHook: async (base) => {
      if (hook1a) return;
      hook1a = true;
      await base
        .prepare('INSERT INTO curso_esquecido (context, email_hmac, forgotten_at) VALUES (?, ?, ?)')
        .bind('curso:sutskever-30', esqA, NOW_ISO)
        .run();
    },
  });
  s1a.db.prepare('INSERT INTO curso_progresso VALUES (?, ?, ?, ?, ?)').run('sutskever-30', A, 1, 'UidA', NOW_ISO);
  const tokP1a = await token(P);
  await s1a.run(reqJson('/conta/vinculos', 'POST', tokP1a, { email: A }));
  const link1a = extractLinkToken(s1a.sent[0]);
  const r1a = await s1a.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP1a, { token: link1a }));
  assert.equal(r1a.status, 409);
  assert.equal(((await r1a.json()) as { codigo: string }).codigo, 'restricao');
  assert.equal(rows(s1a.db, 'conta_email').length, 0);
  assert.deepEqual(rows(s1a.db, 'curso_progresso').map((x) => x.email), [A]);

  // 1b) Outro pedido consome token e depois o adicional é removido imediatamente antes do db.batch -> 410 pedido_expirado, não recria vínculo.
  let hook1b = false;
  const s1b = setup({
    batchHook: async (base) => {
      if (hook1b) return;
      hook1b = true;
      await base.prepare('UPDATE conta_email_pedido SET usado_em = ?').bind(NOW_ISO).run();
    },
  });
  const tokP1b = await token(P);
  await s1b.run(reqJson('/conta/vinculos', 'POST', tokP1b, { email: A }));
  const link1b = extractLinkToken(s1b.sent[0]);
  const r1b = await s1b.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP1b, { token: link1b }));
  assert.equal(r1b.status, 410);
  assert.equal(((await r1b.json()) as { codigo: string }).codigo, 'pedido_expirado');
  assert.equal(rows(s1b.db, 'conta_email').length, 0);
});

test('Regressão Kimi #7: dois pedidos para o mesmo par não permitem reutilizar o segundo link após DELETE /conta/vinculos', async () => {
  const s = setup();
  const P = 'p@exemplo.com';
  const A = 'a@exemplo.com';
  const tokP = await token(P);

  await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: A }));
  await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: A }));
  const t1 = extractLinkToken(s.sent[0]);
  const t2 = extractLinkToken(s.sent[1]);
  assert.notEqual(t1, t2);

  assert.equal((await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP, { token: t1 }))).status, 200);
  assert.equal((await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP, { token: t2 }))).status, 200);
  assert.equal((await s.run(reqJson('/conta/vinculos', 'DELETE', tokP, { email: A }))).status, 200);
  assert.equal(rows(s.db, 'conta_email').length, 0);

  const reuse = await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP, { token: t2 }));
  assert.equal(reuse.status, 410);
  assert.equal(((await reuse.json()) as { codigo: string }).codigo, 'pedido_expirado');
  assert.equal(rows(s.db, 'conta_email').length, 0);
});

test('Regressão Codex #2: confirmação do curso cancelada no adicional antes da inscrição continua 409 após unir com o principal', async () => {
  const s = setup();
  const P = 'p@exemplo.com';
  const A = 'a@exemplo.com';

  const entradaA = await entradaCurso(A, FORGET_KEY, NOW, parseOrigem(new URLSearchParams()));
  s.setNow(NOW + 100);
  const sairA = await saidaCurso(A, FORGET_KEY);
  assert.equal((await s.run(new Request(`https://insights.guifav.dev/curso/descadastro?${sairA}`, { method: 'POST' }))).status, 204);
  assert.equal(rows(s.db, 'curso_confirmacao_cancelada').length, 1);

  s.setNow(NOW + 200);
  const tokP = await token(P);
  await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: A }));
  const linkTok = extractLinkToken(s.sent[0]);
  assert.equal((await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP, { token: linkTok }))).status, 200);

  s.setNow(NOW + 300);
  const rConf = await s.run(new Request('https://insights.guifav.dev/curso/confirmar', { method: 'POST', body: entradaA }));
  assert.equal(rConf.status, 409);
  assert.equal(rows(s.db, 'curso_inscricao').length, 0);
});

test('Regressão Codex #3: conciliação de curso_email_envio preserva o maior dia_envio e impede segundo diário no mesmo dia', async () => {
  const day16Ms = Date.UTC(2026, 11, 16, 15, 0, 0);
  const day17Ms = Date.UTC(2026, 11, 17, 15, 0, 0);
  const s = setup();
  s.setNow(day17Ms);
  const P = 'p@exemplo.com';
  const A = 'a@exemplo.com';

  s.db.prepare(
    `INSERT INTO curso_inscricao (curso, email, status, emails, fonte, uid, criada_em, ultimo_email_em)
     VALUES ('chatgpt-no-dia-a-dia', ?, 'active', 1, 'google_login', 'UidP', '2026-12-10T10:00:00.000Z', '2026-12-16T15:00:00.000Z')`,
  ).run(P);
  s.db.prepare(
    `INSERT INTO curso_inscricao (curso, email, status, emails, fonte, uid, criada_em, ultimo_email_em)
     VALUES ('chatgpt-no-dia-a-dia', ?, 'active', 1, 'google_login', 'UidA', '2026-12-10T10:00:00.000Z', '2026-12-17T15:00:00.000Z')`,
  ).run(A);
  s.db.prepare(
    `INSERT INTO curso_email_envio (curso, email, chave, estado, tentativas, atualizado_em, modelo, aula, feitas, iniciado_em, dia_envio, opcao_versao)
     VALUES ('chatgpt-no-dia-a-dia', ?, 'diario:2026-12-16', 'enviado', 1, '2026-12-16T15:00:00.000Z', 'nudge', 1, 0, '2026-12-16T15:00:00.000Z', '2026-12-16', 0)`,
  ).run(P);
  s.db.prepare(
    `INSERT INTO curso_email_envio (curso, email, chave, estado, tentativas, atualizado_em, modelo, aula, feitas, iniciado_em, dia_envio, opcao_versao)
     VALUES ('chatgpt-no-dia-a-dia', ?, 'diario:2026-12-16', 'enviado', 1, '2026-12-17T15:00:00.000Z', 'nudge', 1, 0, '2026-12-16T15:00:00.000Z', '2026-12-17', 0)`,
  ).run(A);
  assert.ok(day16Ms < day17Ms);

  const tokP = await token(P, { iat: Math.floor(day17Ms / 1000) - 60, exp: Math.floor(day17Ms / 1000) + 3600 });
  await s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: A }));
  const linkTok = extractLinkToken(s.sent[0]);
  assert.equal((await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP, { token: linkTok }))).status, 200);

  const envios = rows(s.db, 'curso_email_envio');
  assert.equal(envios.length, 1);
  assert.equal(envios[0].dia_envio, '2026-12-17');

  const sentBefore = s.sent.length;
  await rodadaCurso(s.env, s.deps);
  assert.equal(s.sent.length, sentBefore);
});

test('Regressão Codex #4: absorver adicional bounced pausa como unsubscribed e permite religar; principal bounced permanece bounced', async () => {
  const s1 = setup();
  const P = 'p@exemplo.com';
  const A = 'a@exemplo.com';
  s1.db.prepare("INSERT INTO curso_inscricao (curso, email, status, emails, fonte, uid, criada_em) VALUES ('chatgpt-no-dia-a-dia', ?, 'active', 1, 'google_login', 'UidP', ?)")
    .run(P, NOW_ISO);
  s1.db.prepare("INSERT INTO curso_inscricao (curso, email, status, emails, fonte, uid, criada_em) VALUES ('chatgpt-no-dia-a-dia', ?, 'bounced', 0, 'site', 'UidA', ?)")
    .run(A, NOW_ISO);

  const tokP = await token(P);
  await s1.run(reqJson('/conta/vinculos', 'POST', tokP, { email: A }));
  const linkTok = extractLinkToken(s1.sent[0]);
  assert.equal((await s1.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP, { token: linkTok }))).status, 200);

  const afterMerge = rows(s1.db, 'curso_inscricao');
  assert.equal(afterMerge.length, 1);
  assert.equal(afterMerge[0].status, 'unsubscribed');
  assert.equal(afterMerge[0].emails, 0);

  const rReact = await s1.run(new Request('https://insights.guifav.dev/curso/emails', {
    method: 'PUT',
    headers: { origin: 'https://guifav.dev', authorization: `Bearer ${tokP}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: 'emails=1',
  }));
  assert.equal(rReact.status, 200);
  const afterReact = rows(s1.db, 'curso_inscricao');
  assert.equal(afterReact[0].status, 'active');
  assert.equal(afterReact[0].emails, 1);

  // Principal já bounced absorvendo adicional active continua bounced e bloqueia reativação.
  const s2 = setup();
  s2.db.prepare("INSERT INTO curso_inscricao (curso, email, status, emails, fonte, uid, criada_em) VALUES ('chatgpt-no-dia-a-dia', ?, 'bounced', 0, 'site', 'UidP', ?)")
    .run(P, NOW_ISO);
  s2.db.prepare("INSERT INTO curso_inscricao (curso, email, status, emails, fonte, uid, criada_em) VALUES ('chatgpt-no-dia-a-dia', ?, 'active', 1, 'google_login', 'UidA', ?)")
    .run(A, NOW_ISO);
  await s2.run(reqJson('/conta/vinculos', 'POST', tokP, { email: A }));
  const linkTok2 = extractLinkToken(s2.sent[0]);
  assert.equal((await s2.run(reqJson('/conta/vinculos/confirmar', 'POST', tokP, { token: linkTok2 }))).status, 200);
  assert.equal(rows(s2.db, 'curso_inscricao')[0].status, 'bounced');
  const rBlocked = await s2.run(new Request('https://insights.guifav.dev/curso/emails', {
    method: 'PUT',
    headers: { origin: 'https://guifav.dev', authorization: `Bearer ${tokP}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: 'emails=1',
  }));
  assert.equal(rBlocked.status, 409);
});

test('Regressão Codex #6: 6 pedidos concorrentes para destinos distintos respeitam teto atômico de 5 em 24h', async () => {
  const s = setup();
  const tokP = await token('p@exemplo.com');
  const results = await Promise.all(
    [1, 2, 3, 4, 5, 6].map((i) => s.run(reqJson('/conta/vinculos', 'POST', tokP, { email: `dest${i}@exemplo.com` }))),
  );
  const statuses = results.map((r) => r.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [202, 202, 202, 202, 202, 429]);
  assert.equal(rows(s.db, 'conta_email_pedido').length, 5);
  assert.equal(s.sent.length, 5);
});

test('Regressão Codex #2 (rodada 2): confirmação cancelada em adicional ligado permanece 409 após unir principal a outra conta e após DELETE /conta/vinculos', async () => {
  // Caso 1: A é adicional de B; cancelamento pelo link de A; B une-se a C; link de A continua 409.
  const s1 = setup();
  const A = 'a@exemplo.com';
  const B = 'b@exemplo.com';
  const C = 'c@exemplo.com';
  const tokB1 = await token(B);
  const tokC1 = await token(C);

  await s1.run(reqJson('/conta/vinculos', 'POST', tokB1, { email: A }));
  const tAB = extractLinkToken(s1.sent[0]);
  assert.equal((await s1.run(reqJson('/conta/vinculos/confirmar', 'POST', tokB1, { token: tAB }))).status, 200);

  const entradaA1 = await entradaCurso(A, FORGET_KEY, NOW, parseOrigem(new URLSearchParams()));
  s1.setNow(NOW + 100);
  const sairA1 = await saidaCurso(A, FORGET_KEY);
  assert.equal((await s1.run(new Request(`https://insights.guifav.dev/curso/descadastro?${sairA1}`, { method: 'POST' }))).status, 204);
  assert.equal((await s1.run(new Request('https://insights.guifav.dev/curso/confirmar', { method: 'POST', body: entradaA1 }))).status, 409);

  s1.setNow(NOW + 200);
  await s1.run(reqJson('/conta/vinculos', 'POST', tokC1, { email: B }));
  const tBC = extractLinkToken(s1.sent[1]);
  assert.equal((await s1.run(reqJson('/conta/vinculos/confirmar', 'POST', tokC1, { token: tBC }))).status, 200);

  s1.setNow(NOW + 300);
  assert.equal((await s1.run(new Request('https://insights.guifav.dev/curso/confirmar', { method: 'POST', body: entradaA1 }))).status, 409);
  assert.equal(rows(s1.db, 'curso_inscricao').length, 0);

  // Caso 2: A é adicional de B; cancelamento pelo link de A; DELETE /conta/vinculos remove A; link de A continua 409.
  const s2 = setup();
  const tokB2 = await token(B);
  await s2.run(reqJson('/conta/vinculos', 'POST', tokB2, { email: A }));
  const tAB2 = extractLinkToken(s2.sent[0]);
  assert.equal((await s2.run(reqJson('/conta/vinculos/confirmar', 'POST', tokB2, { token: tAB2 }))).status, 200);

  const entradaA2 = await entradaCurso(A, FORGET_KEY, NOW, parseOrigem(new URLSearchParams()));
  s2.setNow(NOW + 100);
  const sairA2 = await saidaCurso(A, FORGET_KEY);
  assert.equal((await s2.run(new Request(`https://insights.guifav.dev/curso/descadastro?${sairA2}`, { method: 'POST' }))).status, 204);
  assert.equal((await s2.run(new Request('https://insights.guifav.dev/curso/confirmar', { method: 'POST', body: entradaA2 }))).status, 409);

  s2.setNow(NOW + 200);
  assert.equal((await s2.run(reqJson('/conta/vinculos', 'DELETE', tokB2, { email: A }))).status, 200);
  s2.setNow(NOW + 300);
  assert.equal((await s2.run(new Request('https://insights.guifav.dev/curso/confirmar', { method: 'POST', body: entradaA2 }))).status, 409);
  assert.equal(rows(s2.db, 'curso_inscricao').length, 0);
});

test('Regressão Codex P2 #1 (rodada 3): confirmação revogada após inscrição prévia continua 409 depois de unir A->B e remover A', async () => {
  const s = setup();
  const A = 'a@exemplo.com';
  const B = 'b@exemplo.com';
  const tokB = await token(B);

  const entradaA = await entradaCurso(A, FORGET_KEY, NOW, parseOrigem(new URLSearchParams()));
  s.setNow(NOW + 100);
  assert.equal((await s.run(new Request('https://insights.guifav.dev/curso/confirmar', { method: 'POST', body: entradaA }))).status, 200);
  assert.equal(rows(s.db, 'curso_inscricao').length, 1);

  s.setNow(NOW + 200);
  const sairA = await saidaCurso(A, FORGET_KEY);
  assert.equal((await s.run(new Request(`https://insights.guifav.dev/curso/descadastro?${sairA}`, { method: 'POST' }))).status, 204);
  assert.equal((await s.run(new Request('https://insights.guifav.dev/curso/confirmar', { method: 'POST', body: entradaA }))).status, 409);

  s.setNow(NOW + 300);
  await s.run(reqJson('/conta/vinculos', 'POST', tokB, { email: A }));
  const tAB = extractLinkToken(s.sent[s.sent.length - 1]);
  assert.equal((await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tokB, { token: tAB }))).status, 200);

  s.setNow(NOW + 400);
  assert.equal((await s.run(reqJson('/conta/vinculos', 'DELETE', tokB, { email: A }))).status, 200);

  const sentBefore = s.sent.length;
  s.setNow(NOW + 500);
  const rReplay = await s.run(new Request('https://insights.guifav.dev/curso/confirmar', { method: 'POST', body: entradaA }));
  assert.equal(rReplay.status, 409);
  assert.equal(rows(s.db, 'curso_inscricao').filter((r) => r.email === A).length, 0);
  assert.equal(s.sent.length, sentBefore);
});

test('Regressão Kimi P2 #3: pararCurso interrompido por união P->C entre resolverConta e db.batch refaz no novo principal C; bounce em A não segue para P', async () => {
  const P = 'p@exemplo.com';
  const A = 'a@exemplo.com';
  const C = 'c@exemplo.com';

  let armarInterleaving = false;
  let disparou = false;
  const s = setup({
    batchHook: async (base) => {
      if (!armarInterleaving || disparou) return;
      disparou = true;
      await base.prepare('UPDATE curso_inscricao SET email = ? WHERE email = ?').bind(C, P).run();
      await base.prepare('UPDATE conta_email SET principal = ? WHERE principal = ?').bind(C, P).run();
      await base.prepare('INSERT INTO conta_email (email, principal, confirmado_em) VALUES (?, ?, ?)').bind(P, C, NOW_ISO).run();
    },
  });

  s.db.prepare("INSERT INTO curso_inscricao (curso, email, status, emails, fonte, uid, criada_em) VALUES ('chatgpt-no-dia-a-dia', ?, 'active', 1, 'google_login', 'UidP', ?)")
    .run(P, NOW_ISO);
  s.db.prepare('INSERT INTO conta_email (email, principal, confirmado_em) VALUES (?, ?, ?)').run(A, P, NOW_ISO);

  const sairA = await saidaCurso(A, FORGET_KEY);
  s.setNow(NOW + 500);
  armarInterleaving = true;
  const rSair = await s.run(new Request(`https://insights.guifav.dev/curso/descadastro?${sairA}`, { method: 'POST' }));
  assert.equal(rSair.status, 204);
  assert.equal(disparou, true);

  const ci = rows(s.db, 'curso_inscricao');
  assert.equal(ci.length, 1);
  assert.equal(ci[0].email, C);
  assert.equal(ci[0].status, 'unsubscribed');
  assert.equal(ci[0].emails, 0);

  // bounce em adicional NÃO deve seguir conta_email até o principal.
  const sBounce = setup();
  sBounce.db.prepare("INSERT INTO curso_inscricao (curso, email, status, emails, fonte, uid, criada_em) VALUES ('chatgpt-no-dia-a-dia', ?, 'active', 1, 'google_login', 'UidP', ?)")
    .run(P, NOW_ISO);
  sBounce.db.prepare('INSERT INTO conta_email (email, principal, confirmado_em) VALUES (?, ?, ?)').run(A, P, NOW_ISO);
  await pararCurso({ DB: sBounce.dbBinding, FORGET_HMAC_KEY: FORGET_KEY }, A, NOW_ISO, 'bounced');
  const ciBounce = rows(sBounce.db, 'curso_inscricao');
  assert.equal(ciBounce[0].email, P);
  assert.equal(ciBounce[0].status, 'active');
  assert.equal(ciBounce[0].emails, 1);
});

test('Regressão Codex P2 #2 (rodada 4): escrita concorrente com união P->C em /conta/salvos, /conta/perfil e /curso/progresso grava no novo principal C', async () => {
  const P = 'p@exemplo.com';
  const C = 'c@exemplo.com';
  const tokP = await token(P);
  const tokC = await token(C);

  // 1) PUT /conta/salvos com união P->C entre resolverConta e UPDATE saved_articles.
  let raceSalvos = false;
  const sSalvos = setup({
    runHook: async (sql, base) => {
      if (!raceSalvos && /^UPDATE saved_articles/i.test(sql.trim())) {
        raceSalvos = true;
        await base.prepare('INSERT INTO conta_email (email, principal, confirmado_em) VALUES (?, ?, ?)').bind(P, C, NOW_ISO).run();
      }
    },
  });
  const rPutSalvo = await sSalvos.run(reqJson('/conta/salvos', 'PUT', tokP, { slug: 'artigo-corrida' }));
  assert.equal(rPutSalvo.status, 200);
  assert.equal(raceSalvos, true);
  assert.deepEqual(rows(sSalvos.db, 'saved_articles').map((x) => [x.email, x.slug]), [[C, 'artigo-corrida']]);
  const rGetSalvo = await sSalvos.run(reqJson('/conta/salvos', 'GET', tokP));
  assert.equal(((await rGetSalvo.json()) as { salvos: Array<{ slug: string }> }).salvos.map((x) => x.slug).join(','), 'artigo-corrida');

  // 2) PUT /conta/perfil com união P->C entre resolverConta e INSERT INTO user_profiles.
  let racePerfil = false;
  const sPerfil = setup({
    runHook: async (sql, base) => {
      if (!racePerfil && /INSERT INTO user_profiles/i.test(sql)) {
        racePerfil = true;
        await base.prepare('INSERT INTO conta_email (email, principal, confirmado_em) VALUES (?, ?, ?)').bind(P, C, NOW_ISO).run();
      }
    },
  });
  const rPutPerfil = await sPerfil.run(reqJson('/conta/perfil', 'PUT', tokP, { name: 'Novo Nome' }));
  assert.equal(rPutPerfil.status, 200);
  assert.equal(racePerfil, true);
  assert.deepEqual(rows(sPerfil.db, 'user_profiles').map((x) => [x.email, x.name]), [[C, 'Novo Nome']]);
  const rGetPerfil = await sPerfil.run(reqJson('/conta/perfil', 'GET', tokC));
  assert.equal(((await rGetPerfil.json()) as { name: string }).name, 'Novo Nome');

  // 3) POST /curso/progresso (ChatGPT) com união P->C entre resolverConta e db.batch.
  let raceCurso = false;
  const sCurso = setup({
    batchHook: async (base) => {
      if (!raceCurso) {
        raceCurso = true;
        await base.prepare('INSERT INTO conta_email (email, principal, confirmado_em) VALUES (?, ?, ?)').bind(P, C, NOW_ISO).run();
      }
    },
  });
  const rProg = await sCurso.run(new Request('https://insights.guifav.dev/curso/progresso', {
    method: 'POST',
    headers: { origin: 'https://guifav.dev', authorization: `Bearer ${tokP}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: 'curso=chatgpt-no-dia-a-dia&aula=1',
  }));
  assert.equal(rProg.status, 200);
  assert.deepEqual(await rProg.json(), { created: true });
  assert.equal(raceCurso, true);
  assert.deepEqual(rows(sCurso.db, 'curso_inscricao').map((x) => x.email), [C]);
  assert.deepEqual(rows(sCurso.db, 'curso_progresso').map((x) => [x.email, x.aula]), [[C, 0], [C, 1]]);
});

test('#321 unir o único cadastro ao principal não transfere tentativas nem libera um segundo diário', async () => {
  for (const etapa of ['autorizacao', 'transporte']) {
    const s = setup();
    const principal = 'principal@example.org';
    const adicional = 'adicional@example.org';
    s.db.prepare(`INSERT INTO curso_inscricao (curso,email,status,emails,fonte,criada_em,proxima_aula)
      VALUES ('chatgpt-no-dia-a-dia',?,'active',1,'web_email_form',?,1)`).run(adicional, NOW_ISO);
    if (etapa === 'autorizacao') s.env.RESEND_API_KEY = '';
    await capturaErros(() => rodadaCurso(s.env, { ...s.deps, fetch: async () => new Response(null, { status: 503 }) }));
    const [origem] = rows(s.db, 'curso_email_envio');
    assert.equal(origem.chave.endsWith(':autorizar'), etapa === 'autorizacao');
    assert.equal(origem.versao_email, VERSAO);
    assert.equal(origem.payload_sha256 === null, etapa === 'autorizacao');
    s.env.RESEND_API_KEY = 're_teste';
    const tok = await token(principal);
    await s.run(reqJson('/conta/vinculos', 'POST', tok, { email: adicional }));
    const link = extractLinkToken(s.sent[0]);
    assert.equal((await s.run(reqJson('/conta/vinculos/confirmar', 'POST', tok, { token: link }))).status, 200);
    const [reserva] = rows(s.db, 'curso_email_envio');
    assert.equal(reserva.email, principal);
    assert.equal(reserva.chave, origem.chave);
    assert.equal(reserva.dia_envio, origem.dia_envio);
    assert.equal(reserva.iniciado_em, null);
    assert.equal(reserva.payload_sha256, null);
    const antes = s.sent.length;
    s.setNow(NOW + 600000);
    await rodadaCurso(s.env, s.deps);
    assert.equal(s.sent.length, antes);
    s.setNow(NOW + 86400000);
    await rodadaCurso(s.env, s.deps);
    assert.equal(s.sent.length, antes + 1);
    assert.deepEqual(s.sent[antes].to, [principal]);
  }
});
