import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d1, rows, capturaErros } from './d1.ts';
import { entrypoint, handle, type Env } from '../src/index.ts';
import { AVISO, rodadaAviso } from '../src/curso-aviso.ts';
import { CURSO_URL } from '../src/curso-email.ts';
import { prepararAula, rodadaCurso } from '../src/curso-envio.ts';
import { CHATGPT, cursoEsquecidoHmac, guardaCurso, pararCurso } from '../src/curso-estado.ts';
import { bloqueadoHmac } from '../src/bloqueio.ts';

const START = Date.UTC(2026, 11, 28, 12);
const RODADA = 10 * 60000;
const secret = 'simulacao-curso-sem-chave-real-12345678';
const gui = 'gui@example.org';

function montar(modo?: string) {
  const db = d1();
  const raw = db.raw;
  const mensagens: { id: string; bytes: string; para: string }[] = [];
  let ms = START;
  let resposta: () => Response | Promise<Response> = () => new Response('{}');
  const env = {
    DB: db, FORGET_HMAC_KEY: secret, CONFIRM_SECRET: secret, CURSO_EMAILS_ATIVO: '1', CURSO_AVISO: modo,
    RESEND_API_KEY: 'teste', CONTACT_FORWARD_TO: gui, SITE_ORIGIN: 'https://guifav.dev',
  } as unknown as Env;
  const deps = {
    now: () => ms,
    fetch: (async (url: unknown, init: RequestInit) => {
      assert.equal(url, 'https://api.resend.com/emails');
      const bytes = String(init.body);
      const [para] = JSON.parse(bytes).to;
      mensagens.push({ bytes, para, id: new Headers(init.headers).get('Idempotency-Key')! });
      return resposta();
    }) as typeof fetch,
  };
  const inscrever = (email: string, status = 'churned', emails = 0, criada = '2026-05-18T10:00:00.000Z') =>
    raw.prepare(`INSERT INTO curso_inscricao(curso,email,uid,criada_em,fonte,status,emails) VALUES (?,?,?,?,'site',?,?)`)
      .run(CHATGPT, email, 'Conta' + email.replace(/\W/g, ''), criada, status, emails);
  const marcar = (email: string, aula: number) =>
    raw.prepare('INSERT INTO curso_progresso(curso,email,aula,uid,assistida_em) VALUES (?,?,?,?,?)')
      .run(CHATGPT, email, aula, 'Conta' + email.replace(/\W/g, ''), new Date(ms).toISOString());
  return { env, deps, raw, mensagens, inscrever, marcar,
    rodada: () => rodadaAviso(env, deps), avancar: (n = RODADA) => ms += n,
    responder: (fn: typeof resposta) => resposta = fn,
    para: () => mensagens.map(m => m.para).sort(),
    envios: () => rows(raw, 'curso_email_envio') as any[] };
}

test('desligado por padrão, com valor desconhecido ou com os emails do curso parados, o aviso não sai', async () => {
  for (const modo of [undefined, '', 'sim']) {
    const s = montar(modo);
    s.inscrever('a@example.org');
    await capturaErros(s.rodada);
    assert.deepEqual([s.mensagens.length, s.envios().length], [0, 0]);
  }
  const s = montar('inscritos');
  s.env.CURSO_EMAILS_ATIVO = '0';
  s.inscrever('a@example.org');
  await s.rodada();
  assert.equal(s.mensagens.length, 0);
});

test('teste vai só para o Gui e usa a mesma chave enquanto o texto não muda', async () => {
  const s = montar('teste');
  s.inscrever('a@example.org');
  await s.rodada();
  s.avancar();
  await s.rodada();
  assert.deepEqual(s.para(), [gui, gui]);
  assert.equal(s.mensagens[0].id, s.mensagens[1].id);
  assert.equal(s.mensagens[0].bytes, s.mensagens[1].bytes);
  assert.equal(s.envios().length, 0);
});

test('inscritos: sai uma vez para cada um, fora quem saiu, voltou como inválido, está bloqueado, pediu remoção, entrou depois ou é email adicional', async () => {
  const s = montar('inscritos');
  s.inscrever('parou@example.org');
  s.inscrever('concluiu@example.org', 'completed');
  s.inscrever('ativo@example.org', 'active', 1);
  s.inscrever('saiu@example.org', 'unsubscribed');
  s.inscrever('invalido@example.org', 'bounced');
  s.inscrever('bloqueado@example.org');
  s.inscrever('removido@example.org');
  s.inscrever('novo@example.org', 'active', 0, '2026-12-19T10:00:00.000Z');
  s.inscrever('adicional@example.org');
  s.raw.prepare('INSERT INTO email_bloqueado(email_hmac,incluido_em) VALUES (?,?)')
    .run(await bloqueadoHmac('bloqueado@example.org', secret), new Date(START).toISOString());
  s.raw.prepare('INSERT INTO curso_esquecido(context,email_hmac,forgotten_at) VALUES (?,?,?)')
    .run('curso:' + CHATGPT, await cursoEsquecidoHmac(CHATGPT, 'removido@example.org', secret), new Date(START).toISOString());
  s.raw.exec(`INSERT INTO conta_email(email,principal,confirmado_em)
    VALUES ('adicional@example.org','parou@example.org','2026-12-20T00:00:00.000Z')`);
  const antes = rows(s.raw, 'curso_inscricao');
  await s.rodada();
  s.avancar();
  await s.rodada();
  assert.deepEqual(s.para(), ['ativo@example.org', 'concluiu@example.org', 'parou@example.org']);
  assert.ok(s.envios().every(e => e.chave === AVISO && e.estado === 'enviado' && e.tentativas === 1));
  // O aviso não liga lembretes, não muda o status nem adianta a sequência.
  assert.deepEqual(rows(s.raw, 'curso_inscricao'), antes);
});

test('quem saiu ou tem email inválido continua fora depois de marcar as 31 aulas, no cron e no site', async () => {
  for (const status of ['unsubscribed', 'bounced']) for (const pelaConta of [false, true]) {
    const s = montar('inscritos');
    const email = 'a@example.org';
    s.inscrever(email, status);
    for (let aula = 1; aula <= 31; aula++) {
      if (aula === 31 && pelaConta) {
        const guard = await guardaCurso(email, s.env);
        await s.env.DB.batch!(prepararAula(s.env, email, 31, new Date(START).toISOString(), guard, false));
      }
      s.marcar(email, aula);
    }
    await rodadaCurso(s.env, s.deps);
    await s.rodada();
    assert.equal(s.mensagens.length, 0, status);
    assert.equal((rows(s.raw, 'curso_inscricao')[0] as any).status, status);
  }
});

test('cada rodada atende 20 pessoas, sem contar as bloqueadas', async () => {
  const s = montar('inscritos');
  for (let n = 10; n < 35; n++) s.inscrever(`p${n}@example.org`);
  for (let n = 10; n < 13; n++) s.raw.prepare('INSERT INTO email_bloqueado(email_hmac,incluido_em) VALUES (?,?)')
    .run(await bloqueadoHmac(`p${n}@example.org`, secret), new Date(START).toISOString());
  await s.rodada();
  assert.equal(s.mensagens.length, 20);
  s.avancar();
  await s.rodada();
  assert.equal(s.mensagens.length, 22);
  assert.equal(new Set(s.para()).size, 22);
});

test('falha repete com a mesma chave e o mesmo corpo, até quatro vezes e só nas 24 horas da primeira', async () => {
  const s = montar('inscritos');
  s.inscrever('a@example.org');
  s.responder(() => new Response(null, { status: 503 }));
  await capturaErros(async () => {
    await s.rodada();
    await s.rodada(); // Antes de cinco minutos, nada.
    assert.equal(s.mensagens.length, 1);
    for (let n = 0; n < 5; n++) { s.avancar(); await s.rodada(); }
  });
  assert.equal(s.mensagens.length, 4);
  assert.equal(new Set(s.mensagens.map(m => m.id + m.bytes)).size, 1);

  const t = montar('inscritos');
  t.inscrever('a@example.org');
  t.responder(() => new Response(null, { status: 503 }));
  await capturaErros(t.rodada);
  t.avancar(86400000);
  t.responder(() => new Response('{}'));
  await t.rodada();
  assert.equal(t.mensagens.length, 1);
});

test('concluída com opção registrada só recebe com o email de conclusão enviado naquela opção', async () => {
  // Até a versão 3, concluir apagava o descadastro e o email inválido.
  const s = montar('inscritos');
  for (const [nome, opcao, envio] of [['importou', null, null], ['terminou', 1, 1], ['saiu', 1, null], ['saiudepois', 2, 1], ['falhou', 1, 1]] as const) {
    const email = nome + '@example.org';
    s.inscrever(email, 'completed');
    if (opcao) s.raw.prepare("UPDATE curso_inscricao SET opcao_em='2026-12-20T10:00:00.000Z',opcao_versao=? WHERE email=?").run(opcao, email);
    if (envio) s.raw.prepare(`INSERT INTO curso_email_envio(curso,email,chave,estado,tentativas,atualizado_em,opcao_versao)
      VALUES (?,?,'conclusao',?,1,'2026-12-20T10:00:00.000Z',?)`).run(CHATGPT, email, nome === 'falhou' ? nome : 'enviado', envio);
  }
  await s.rodada();
  assert.deepEqual(s.para(), ['importou@example.org', 'terminou@example.org']);
});

test('aula marcada depois de uma falha não cancela a repetição, mas a saída cancela', async () => {
  for (const saiu of [false, true]) {
    const s = montar('inscritos');
    s.inscrever('a@example.org');
    s.responder(() => new Response(null, { status: 503 }));
    await capturaErros(s.rodada);
    s.marcar('a@example.org', 5);
    if (saiu) await pararCurso(s.env, 'a@example.org', new Date(START + 1000).toISOString(), 'unsubscribed');
    s.responder(() => new Response('{}'));
    s.avancar();
    await s.rodada();
    assert.equal(s.mensagens.length, saiu ? 1 : 2);
    assert.equal(new Set(s.mensagens.map(m => m.id + m.bytes)).size, 1);
  }
});

test('conflito de idempotência encerra a tentativa sem repetir', async () => {
  const s = montar('inscritos');
  s.inscrever('a@example.org');
  s.responder(() => Response.json({ name: 'invalid_idempotent_request' }, { status: 409 }));
  await capturaErros(s.rodada);
  s.avancar();
  await s.rodada();
  assert.equal(s.mensagens.length, 1);
  assert.deepEqual(s.envios().map(e => [e.estado, e.iniciado_em]), [['falhou', null]]);
});

test('rodadas simultâneas não duplicam, e quem sai durante a checagem não recebe', async () => {
  const s = montar('inscritos');
  s.inscrever('a@example.org');
  await Promise.all([s.rodada(), s.rodada()]);
  assert.equal(s.mensagens.length, 1);

  const t = montar('inscritos');
  t.inscrever('a@example.org');
  const prepare = t.env.DB.prepare.bind(t.env.DB);
  t.env.DB.prepare = sql => {
    if (sql.includes('FROM email_bloqueado')) t.raw.exec(`UPDATE curso_inscricao SET status='unsubscribed'`);
    return prepare(sql);
  };
  await t.rodada();
  assert.deepEqual([t.mensagens.length, t.envios().length], [0, 0]);
});

test('sem conseguir ler a lista de bloqueados, nada sai', async () => {
  const s = montar('inscritos');
  s.inscrever('a@example.org');
  const prepare = s.env.DB.prepare.bind(s.env.DB);
  s.env.DB.prepare = sql => { if (sql.includes('FROM email_bloqueado')) throw new Error('fora'); return prepare(sql); };
  await capturaErros(s.rodada);
  assert.deepEqual([s.mensagens.length, s.envios().length], [0, 0]);
});

test('o descadastro do aviso funciona para quem já não recebia lembretes e encerra uma repetição', async () => {
  const s = montar('inscritos');
  s.inscrever('a@example.org');
  s.responder(() => new Response(null, { status: 503 }));
  await capturaErros(s.rodada);
  const { headers } = JSON.parse(s.mensagens[0].bytes);
  const url = headers['List-Unsubscribe'].slice(1, -1);
  const r = await handle(new Request(url, { method: 'POST', body: 'List-Unsubscribe=One-Click' }), s.env, { ...s.deps, waitUntil: () => {} } as any);
  assert.equal(r.status, 204);
  assert.equal((rows(s.raw, 'curso_inscricao')[0] as any).status, 'unsubscribed');
  s.avancar();
  await s.rodada();
  assert.equal(s.mensagens.length, 1);
  assert.ok(JSON.parse(s.mensagens[0].bytes).text.includes(CURSO_URL + 'unsubscribe/?'));
});

test('uma falha do aviso não entra na fila das aulas nem gera alerta de versão', async () => {
  const s = montar('inscritos');
  s.inscrever('a@example.org', 'active', 1);
  s.responder(() => new Response(null, { status: 503 }));
  await capturaErros(s.rodada);
  s.responder(() => new Response('{}'));
  s.avancar();
  const erros = await capturaErros(async () => { await rodadaCurso(s.env, s.deps); });
  assert.doesNotMatch(JSON.stringify(erros ?? ''), /formato compatível/);
  assert.deepEqual(s.envios().filter(e => e.chave === AVISO).map(e => [e.estado, e.tentativas]), [['falhou', 1]]);
  assert.equal(s.mensagens.length, 2);
});

test('o cron roda o aviso depois das aulas', async () => {
  const s = montar('inscritos');
  s.inscrever('a@example.org');
  const original = globalThis.fetch;
  const espera: Promise<unknown>[] = [];
  globalThis.fetch = s.deps.fetch;
  try {
    entrypoint().scheduled({ scheduledTime: Date.now() }, s.env, { waitUntil: (p: Promise<unknown>) => espera.push(p) } as any);
    await Promise.all(espera);
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(s.para(), ['a@example.org']);
  assert.equal(s.envios()[0].estado, 'enviado');
});
