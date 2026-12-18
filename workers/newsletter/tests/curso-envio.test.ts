import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d1, rows, capturaErros } from './d1.ts';
import { handle, type Env, type Deps } from '../src/index.ts';
import { rodadaCurso, boasVindas } from '../src/curso-envio.ts';
import { gravarAulaTexto } from '../src/curso-progresso.ts';
import { CHATGPT, guardaCurso, pararCurso, vincularCurso } from '../src/curso-estado.ts';
import { createHmac } from 'node:crypto';
import { bloqueadoHmac } from '../src/bloqueio.ts';
import { saidaCurso } from '../src/curso-links.ts';

const DIA = 86400000;
const START = Date.UTC(2026, 11, 16, 12);
const um = 'um@example.org';
const dois = 'dois@example.org';
const site = 'https://guifav.dev';
const worker = 'https://insights.guifav.dev';
const secret = 'simulacao-curso-sem-chave-real-12345678';

function montar(falha?: RegExp) {
  const db = d1(falha);
  const raw = db.raw;
  const mensagens: { id: string; body: any }[] = [];
  const fila: Promise<unknown>[] = [];
  const limite = { limit: async () => ({ success: true }) };
  let ms = START;
  let resposta: () => Response | Promise<Response> = () => new Response('{}');
  const env = {
    DB: db, FORGET_HMAC_KEY: secret, CONFIRM_SECRET: secret, CURSO_EMAILS_ATIVO: '1',
    RESEND_API_KEY: 'teste', WORKER_URL: worker, SITE_ORIGIN: site, TURNSTILE_HOSTNAME: 'guifav.dev',
    TURNSTILE_SECRET: 'teste', RL_IP: limite, RL_EMAIL: limite, RL_CURSO: limite,
  } as Env;
  const deps: Deps = {
    now: () => ms, waitUntil: p => fila.push(p),
    fetch: async (url, init) => {
      if (String(url).includes('siteverify')) return Response.json({ success: true, hostname: 'guifav.dev' });
      assert.equal(url, 'https://api.resend.com/emails');
      mensagens.push({ id: new Headers(init!.headers).get('Idempotency-Key')!, body: JSON.parse(String(init!.body)) });
      return resposta();
    },
  };
  const inscrever = (email = um, uid: string | null = 'Conta1') => raw.prepare(`INSERT INTO curso_inscricao
    (curso,email,uid,criada_em,fonte,status,emails,proxima_aula) VALUES (?,?,?,?,'site','active',1,?)`)
    .run(CHATGPT, email, uid, new Date(START-DIA).toISOString(), uid ? null : 1);
  const aula = async (n: number, sync = false) => {
    const form = new URLSearchParams(sync ? 'sincronizar=1' : '');
    const resultado = await gravarAulaTexto(env, deps, { alvo: um, uid: 'Conta1', aula: n, form, when: new Date(ms).toISOString() });
    await Promise.all(fila.splice(0));
    return resultado;
  };
  const rota = async (nome: string, body?: string) => {
    const r = await handle(new Request(worker + '/curso/' + nome, { method: body === undefined ? 'GET' : 'POST',
      headers: { origin: site }, body }), env, deps);
    await Promise.all(fila.splice(0));
    return r;
  };
  return { env, deps, raw, mensagens, inscrever, aula, rota,
    rodada: () => rodadaCurso(env, deps), avancar: (n = DIA) => ms += n,
    responder: (fn: typeof resposta) => resposta = fn,
    inscricoes: () => rows(raw, 'curso_inscricao'), envios: () => rows(raw, 'curso_email_envio') };
}

type Cenario = ReturnType<typeof montar>;
const LEASE = 5 * 60000;
const falha = () => new Response(null, { status: 503 });

async function sincronizar(s: Cenario, ate = 31) {
  for (let n = 1; n <= ate; n++) await s.aula(n, true);
}

async function bloquear(s: Cenario, email = um) {
  s.raw.prepare('INSERT INTO email_bloqueado(email_hmac,incluido_em) VALUES (?,?)')
    .run(await bloqueadoHmac(email, secret), new Date(START).toISOString());
}

function duranteConsulta(s: Cenario, fn: () => void) {
  const prepare = s.env.DB.prepare.bind(s.env.DB);
  s.env.DB.prepare = sql => {
    if (sql.includes('FROM email_bloqueado')) {
      s.env.DB.prepare = prepare;
      fn();
    }
    return prepare(sql);
  };
}

test('31 aulas, imediatas ou sincronizadas, encerram mesmo com quatro falhas, sem simular sucesso', async () => {
  for (const sync of [false, true]) {
    const s = montar();
    s.inscrever();
    await sincronizar(s, 30);
    s.responder(falha);
    await capturaErros(async () => {
      const marcacoes = await Promise.all([s.aula(31, sync), s.aula(31, sync)]);
      assert.equal(marcacoes.filter(m => m.gravou).length, 1);
      assert.deepEqual(rows(s.raw, 'curso_progresso').map(p => p.aula), Array.from({ length: 32 }, (_, n) => n));
      assert.equal(s.mensagens.length, sync ? 0 : 1);
      assert.deepEqual(s.envios().map(e => e.chave), sync ? [] : ['conclusao']);
      await s.rodada();
      for (let tentativa = 1; tentativa <= 3; tentativa++) {
        s.avancar(LEASE);
        await s.rodada();
        assert.equal(s.mensagens.length, tentativa);
        assert.equal(s.inscricoes()[0].status, 'active');
        s.avancar(1);
        await Promise.all([s.rodada(), s.rodada()]);
      }
    });
    const [i] = s.inscricoes();
    assert.deepEqual([i.status, i.emails, i.ultimo_email_em], ['completed', 0, null]);
    assert.deepEqual(s.envios().map(e => [e.chave, e.estado, e.tentativas]), [['conclusao', 'falhou', 4]]);
    s.avancar(DIA);
    await s.rodada();
    assert.equal(s.mensagens.length, 4);
    assert.ok(s.mensagens.every(m => m.id === s.mensagens[0].id));
  }
});

test('descadastro após falhas nas 31 aulas impede novas tentativas e encerra sem registrar entrega', async () => {
  const s = montar();
  s.inscrever();
  s.responder(falha);
  await capturaErros(async () => {
    for (let n = 1; n <= 31; n++) await s.aula(n);
  });
  assert.equal(s.mensagens.length, 31);
  const falhas = s.envios();
  assert.deepEqual(falhas.map(e => e.chave), [...Array.from({ length: 30 }, (_, n) => 'aula:' + (n + 1)), 'conclusao']);
  assert.ok(falhas.every(e => e.estado === 'falhou' && e.tentativas === 1));
  assert.equal(s.inscricoes()[0].status, 'active');
  assert.equal((await s.rota('descadastro', await saidaCurso(um, secret))).status, 204);
  s.avancar(LEASE + 1);
  await s.rodada();
  const [i] = s.inscricoes();
  assert.deepEqual([i.status, i.emails, i.ultimo_email_em], ['completed', 0, null]);
  assert.equal(s.mensagens.length, 31);
  assert.deepEqual(s.envios(), falhas);
});

test('rodada reconcilia conclusões esgotadas, vencidas e de opção antiga sem ocupar o lote nem inflar pendentes', async () => {
  const s = montar();
  for (let n = 0; n < 24; n++) s.inscrever('a' + n + '@example.org', 'A' + n);
  const inserir = s.raw.prepare('INSERT INTO curso_progresso SELECT curso,email,?,uid,? FROM curso_inscricao');
  for (let n = 1; n <= 31; n++) inserir.run(n, new Date(START).toISOString());
  s.avancar(50 * 60000);
  const agora = s.deps.now();
  s.inscricoes().forEach((i, n) => {
    const tipo = n % 4;
    s.raw.prepare(`INSERT INTO curso_email_envio
      (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,modelo,aula,feitas,opcao_versao)
      VALUES (?,?,'conclusao',?,?,?,?,'conclusao',31,31,?)`)
      .run(CHATGPT, i.email, tipo === 1 ? 'reservado' : 'falhou', tipo < 2 ? 4 : 1,
        new Date(agora - LEASE - 1).toISOString(), new Date(agora - (tipo === 2 ? DIA : 600000)).toISOString(), 0);
    if (tipo === 3) s.raw.prepare('UPDATE curso_inscricao SET opcao_versao=1 WHERE email=?').run(i.email);
  });
  for (let n = 0; n < 21; n++) s.inscrever('z' + n + '@example.org', 'Z' + n);
  const logs = await capturaErros(s.rodada);
  assert.equal(s.inscricoes().filter(i => i.status === 'completed' && !i.emails).length, 24);
  assert.equal(s.mensagens.length, 20);
  assert.ok(!s.envios().some(e => e.modelo === 'conclusao' && e.estado === 'enviado'));
  assert.deepEqual(logs, ['curso: pendentes na última rodada 1']);
});

test('reserva de conclusão abandonada retoma uma vez, mas a quarta aguarda o lease e nunca vira enviada sozinha', async () => {
  for (const tentativas of [1, 4]) {
    const s = montar();
    s.inscrever();
    await sincronizar(s);
    const inicio = new Date(START).toISOString();
    s.raw.prepare(`INSERT INTO curso_email_envio
      (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,modelo,aula,feitas)
      VALUES (?,?,'conclusao','reservado',?,?,?,'conclusao',31,31)`).run(CHATGPT, um, tentativas, inicio, inicio);
    s.avancar(LEASE);
    await s.rodada();
    assert.equal(s.mensagens.length, 0);
    assert.equal(s.inscricoes()[0].status, 'active');
    s.avancar(1);
    await Promise.all([s.rodada(), s.rodada()]);
    assert.equal(s.mensagens.length, tentativas === 1 ? 1 : 0);
    assert.equal(s.envios()[0].estado === 'enviado', tentativas === 1);
    assert.equal(s.inscricoes()[0].status, 'completed');
    assert.equal(s.inscricoes()[0].emails, 0);
  }
});

test('bloqueios confirmados antes do limite deixam as vinte vagas e a contagem final para elegíveis', async () => {
  const s = montar();
  for (let n = 0; n < 20; n++) {
    const email = 'a' + n + '@example.org';
    s.inscrever(email, 'A' + n);
    await bloquear(s, email);
  }
  for (let n = 0; n < 21; n++) s.inscrever('z' + n + '@example.org', 'Z' + n);
  s.inscrever('zz@example.org', 'ZZ');
  await bloquear(s, 'zz@example.org');
  s.avancar(50 * 60000);
  const logs = await capturaErros(s.rodada);
  assert.equal(s.mensagens.length, 20);
  assert.equal(s.inscricoes().filter(i => !i.emails).length, 21);
  assert.deepEqual(logs, ['curso: pendentes na última rodada 1']);
  s.avancar(DIA - 50 * 60000);
  assert.deepEqual(await capturaErros(s.rodada), []);
  assert.equal(s.mensagens.length, 40);
  assert.ok(s.mensagens.every(m => m.body.to[0].startsWith('z')));
});

test('bloqueio na aula e na conclusão preserva progresso, invalida a opção e permite adesão futura quando cabível', async () => {
  for (const n of [1, 31]) {
    const s = montar();
    s.inscrever();
    await sincronizar(s, n - 1);
    await bloquear(s);
    const logs = await capturaErros(async () => {
      await s.aula(n);
      s.avancar(DIA);
      await s.rodada();
    });
    assert.deepEqual(logs, []);
    const [i] = s.inscricoes();
    assert.equal(i.emails, 0);
    assert.equal(i.opcao_versao, 1);
    if (n === 31) assert.equal(i.status, 'completed');
    assert.deepEqual(rows(s.raw, 'curso_progresso').map(p => p.aula), Array.from({ length: n + 1 }, (_, k) => k));
    assert.equal(s.mensagens.length, 0);
    assert.ok(!s.envios().some(e => e.estado === 'enviado'));
    s.raw.exec('DELETE FROM email_bloqueado');
    await s.rodada();
    assert.equal(s.mensagens.length, 0);
    if (n === 1) {
      await s.rota('emails', new URLSearchParams({ email: um, 'cf-turnstile-response': 'ok' }).toString());
      const link = s.mensagens[0].body.text.match(/confirmar\/#(\S+)/)[1];
      assert.equal((await s.rota('confirmar', link)).status, 200);
      assert.equal(s.inscricoes()[0].emails, 1);
    }
  }
});

const RODADA = 10 * 60000;

function indisponivel(s: Cenario, timeout = false) {
  const consulta = /FROM email_bloqueado/;
  const erro = timeout ? d1(undefined, undefined, consulta) : d1(consulta);
  const prepare = s.env.DB.prepare.bind(s.env.DB);
  s.deps.forgetTimeoutMs = 10;
  s.env.DB.prepare = sql => consulta.test(sql) ? erro.prepare(sql) : prepare(sql);
  return () => { s.env.DB.prepare = prepare; erro.raw.close(); };
}

for (const tipo of ['erro D1', 'timeout']) {
  test(`quatro rodadas com ${tipo} na consulta conservam a conclusão sincronizada para a quinta`, async () => {
    const s = montar();
    s.inscrever();
    await sincronizar(s);
    const recuperar = indisponivel(s, tipo === 'timeout');
    const logs = await capturaErros(async () => {
      for (let n = 0; n < 4; n++) {
        await s.rodada();
        s.avancar(RODADA);
      }
    });
    recuperar();
    const [i] = s.inscricoes();
    const [pendente] = s.envios();
    assert.equal(s.mensagens.length, 0);
    await Promise.all([s.rodada(), s.rodada()]);
    assert.deepEqual([i.status, i.emails, i.opcao_versao, i.ultimo_email_em], ['active', 1, 0, null]);
    assert.deepEqual([pendente.estado, pendente.tentativas], ['reservado', 1]);
    assert.equal(s.mensagens.length, 1);
    assert.equal(logs.length, 4);
    assert.ok(logs.every(l => l.includes('lista de emails bloqueados não lida') && !l.includes('@')));
    assert.equal(pendente.iniciado_em, new Date(START).toISOString());
    assert.deepEqual(s.envios().map(e => [e.chave, e.iniciado_em, e.estado, e.tentativas]),
      [['conclusao', pendente.iniciado_em, 'enviado', 1]]);
    assert.equal(s.inscricoes()[0].status, 'completed');
  });
}

test('erros de consulta entre chamadas ao Resend preservam até a quarta tentativa, inclusive no POST', async () => {
  for (const sync of [true, false]) {
    const s = montar();
    s.inscrever();
    await sincronizar(s, 30);
    s.responder(falha);
    await capturaErros(async () => {
      await s.aula(31, sync);
      if (sync) await s.rodada();
      for (let n = 1; n <= 3; n++) {
        if (n !== 2) {
          s.avancar(RODADA);
          duranteConsulta(s, () => { throw new Error('consulta indisponível'); });
          await s.rodada();
          assert.equal(s.mensagens.length, n);
          assert.equal(s.envios()[0].tentativas, n);
          assert.equal(s.inscricoes()[0].emails, 1);
        }
        s.avancar(RODADA);
        if (!sync && n === 3) s.responder(() => new Response('{}'));
        await Promise.all([s.rodada(), s.rodada()]);
      }
      assert.equal(s.deps.now(), START + 50 * 60000);
      await s.rodada();
    });
    assert.equal(s.mensagens.length, 4);
    assert.ok(s.mensagens.every(m => m.id === s.mensagens[0].id));
    assert.deepEqual(s.envios().map(e => [e.estado, e.tentativas]), [[sync ? 'falhou' : 'enviado', 4]]);
    const [i] = s.inscricoes();
    assert.deepEqual([i.status, i.emails, i.ultimo_email_em],
      ['completed', 0, sync ? null : new Date(s.deps.now()).toISOString()]);
  }
});

test('diário adiado usa a chave original e esgota quatro chamadas reais, mesmo com falha de rede', async () => {
  const s = montar();
  s.inscrever();
  const recuperar = indisponivel(s);
  await capturaErros(s.rodada);
  recuperar();
  s.responder(() => { throw new Error('conexão interrompida'); });
  await capturaErros(async () => {
    for (let n = 1; n <= 5; n++) {
      s.avancar(RODADA);
      await s.rodada();
      assert.equal(s.mensagens.length, Math.min(n, 4));
    }
  });
  assert.deepEqual(s.envios().map(e => [e.chave, e.estado, e.tentativas]), [['diario:2026-12-16', 'falhou', 4]]);
  const normal = montar();
  normal.inscrever();
  await normal.rodada();
  assert.ok(s.mensagens.every(m => m.id === normal.mensagens[0].id));
});

test('indisponibilidade da consulta não estende a validade de 24 horas da conclusão', async () => {
  const s = montar();
  s.inscrever();
  await sincronizar(s);
  const recuperar = indisponivel(s);
  await capturaErros(async () => {
    await s.rodada();
    s.avancar(DIA - RODADA);
    await s.rodada();
  });
  recuperar();
  assert.equal(s.inscricoes()[0].emails, 1);
  s.avancar(RODADA);
  await s.rodada();
  assert.equal(s.mensagens.length, 0);
  assert.equal(s.envios()[0].iniciado_em, new Date(START).toISOString());
  assert.equal(s.inscricoes()[0].status, 'completed');
});

test('revalida a reserva após a recuperação da consulta, junto à chamada ao Resend', async () => {
  for (const mudanca of ['opcao', 'reserva', 'lease', 'validade', 'bloqueio']) {
    const s = montar();
    s.inscrever();
    await sincronizar(s);
    duranteConsulta(s, () => { throw new Error('consulta indisponível'); });
    await capturaErros(s.rodada);
    s.avancar(mudanca === 'validade' ? DIA - 1 : LEASE + 1);
    if (mudanca === 'bloqueio') await bloquear(s);
    duranteConsulta(s, () => {
      if (mudanca === 'opcao') s.raw.exec('UPDATE curso_inscricao SET opcao_versao=1');
      if (mudanca === 'reserva') s.raw.exec("UPDATE curso_email_envio SET estado='falhou'");
      if (mudanca === 'lease') s.avancar(LEASE + 1);
      if (mudanca === 'validade') s.avancar(1);
    });
    await s.rodada();
    assert.equal(s.mensagens.length, 0, mudanca);
    assert.equal(s.envios()[0].tentativas, 1);
    const [i] = s.inscricoes();
    assert.equal(i.emails, mudanca === 'bloqueio' ? 0 : 1);
    if (mudanca === 'bloqueio') assert.equal(i.opcao_versao, 1);
  }
});

test('revalida a conclusão e a supressão diante de mudança concorrente durante a consulta do CRM', async () => {
  for (const bloqueado of [false, true]) {
    for (const mudanca of ['nova', 'saida', 'removeu', 'esqueceu', 'progresso']) {
      const s = montar();
      s.inscrever();
      await sincronizar(s);
      const guard = await guardaCurso(um, s.env);
      if (bloqueado) await bloquear(s);
      duranteConsulta(s, () => {
        if (mudanca === 'nova') s.raw.exec('UPDATE curso_inscricao SET opcao_versao=2');
        if (mudanca === 'saida') s.raw.exec("UPDATE curso_inscricao SET emails=0,status='unsubscribed',opcao_versao=1");
        if (mudanca === 'removeu') s.raw.exec('DELETE FROM curso_inscricao');
        if (mudanca === 'esqueceu') s.raw.prepare('INSERT INTO curso_esquecido(context,email_hmac,forgotten_at) VALUES (?,?,?)')
          .run(...guard, new Date(START).toISOString());
        if (mudanca === 'progresso') s.raw.exec('DELETE FROM curso_progresso WHERE aula=1');
      });
      await capturaErros(s.rodada);
      assert.equal(s.mensagens.length, 0);
      assert.ok(!s.envios().some(e => e.estado === 'enviado'));
      const [i] = s.inscricoes();
      if (mudanca === 'removeu') assert.equal(i, undefined);
      else if (mudanca === 'saida') assert.deepEqual([i.status, i.emails, i.opcao_versao], ['unsubscribed', 0, 1]);
      else if (mudanca === 'progresso') assert.notEqual(i.status, 'completed');
      else assert.deepEqual([i.status, i.emails, i.opcao_versao], ['active', 1, mudanca === 'nova' ? 2 : 0]);
    }
  }
});

test('aula às 8h55 mantém a regra do diário das 9h com envio imediato e com sincronização', async () => {
  for (const sync of [true, false]) {
    const s = montar();
    s.inscrever();
    s.avancar(-LEASE);
    await s.aula(1, sync);
    s.avancar(LEASE);
    await s.rodada();
    assert.deepEqual(s.envios().map(e => e.modelo), sync ? [] : ['aula', 'nudge']);
  }
});

test('boas-vindas às 8h55 permitem o nudge das 9h só para quem tem conta', async () => {
  for (const uid of ['Conta1', null]) {
    const s = montar();
    s.inscrever(um, uid);
    s.avancar(-5 * 60000);
    await boasVindas(s.env, s.deps, um);
    assert.equal(s.mensagens.length, 1);
    assert.deepEqual(s.envios().map(e => e.modelo), ['boas-vindas']);
    s.avancar(5 * 60000);
    await s.rodada();
    assert.equal(s.mensagens.length, uid ? 2 : 1);
    assert.deepEqual(s.envios().map(e => e.modelo), uid ? ['boas-vindas', 'nudge'] : ['boas-vindas']);
    assert.ok(s.envios().every(e => e.estado === 'enviado'));
  }
});

test('falha tardia não desfaz confirmação concorrente nem encerra uma opção mais nova', async () => {
  for (const nova of [false, true]) {
    const s = montar();
    s.inscrever();
    await sincronizar(s);
    s.responder(() => {
      s.raw.exec("UPDATE curso_email_envio SET estado='enviado'");
      if (nova) s.raw.exec('UPDATE curso_inscricao SET opcao_versao=1');
      return falha();
    });
    await capturaErros(s.rodada);
    assert.equal(s.envios()[0].estado, 'enviado');
    const [i] = s.inscricoes();
    assert.deepEqual([i.status, i.emails], nova ? ['active', 1] : ['completed', 0]);
    await s.rodada();
    assert.equal(s.inscricoes()[0].status, 'completed');
    assert.equal(s.mensagens.length, 1);
  }
});

test('a leitura de uma reserva terminal não autoriza finalizar sobre nova opção, mudança de progresso ou remoção', async () => {
  for (const mudanca of ['opcao', 'aula', 'remocao', 'reserva']) {
    const s = montar();
    s.inscrever();
    await sincronizar(s);
    s.responder(falha);
    await capturaErros(s.rodada);
    s.raw.exec('UPDATE curso_email_envio SET tentativas=4');
    const guard = await guardaCurso(um, s.env);
    const batch = s.env.DB.batch!.bind(s.env.DB);
    s.env.DB.batch = async stmts => {
      if (mudanca === 'opcao') s.raw.exec('UPDATE curso_inscricao SET opcao_versao=1');
      if (mudanca === 'aula') s.raw.exec('DELETE FROM curso_progresso WHERE aula=1');
      if (mudanca === 'remocao') s.raw.prepare('INSERT INTO curso_esquecido(context,email_hmac,forgotten_at) VALUES (?,?,?)')
        .run(...guard, new Date(START).toISOString());
      if (mudanca === 'reserva') s.raw.exec("UPDATE curso_email_envio SET estado='reservado'");
      return batch(stmts);
    };
    await s.rodada();
    assert.equal(s.inscricoes()[0].status, 'active');
    assert.equal(s.mensagens.length, 1);
  }
});

test('4. Duas rodadas simultâneas, duas pessoas, uma reserva de cada e chaves distintas', async () => {
  const s = montar();
  s.inscrever(); s.inscrever(dois, 'Conta2');
  await Promise.all([s.rodada(), s.rodada()]);
  assert.equal(s.mensagens.length, 2);
  assert.equal(new Set(s.mensagens.map(m => m.id)).size, 2);
  for (const m of s.mensagens) {
    assert.match(m.id, /^[0-9a-f]{64}$/);
    assert.match(m.body.headers['List-Unsubscribe'], /^<https:\/\/insights\.guifav\.dev\/curso\/descadastro\?/);
    assert.equal(m.body.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  }
  assert.deepEqual(s.envios().map(r => [r.chave,r.estado,r.tentativas]), Array(2).fill(['diario:2026-12-16','enviado',1]));
});

test('5. Cinco dias sem praticar, encerramento e silêncio no sexto', async () => {
  const s = montar();
  s.inscrever();
  for (let n=0;n<6;n++) { await s.rodada(); s.avancar(); }
  assert.deepEqual(s.envios().map(e => e.modelo), ['nudge','urgency','fomo','self-investment','farewell']);
  assert.equal(s.inscricoes()[0].status,'churned');
  assert.equal(s.inscricoes()[0].emails,0);
  assert.equal(s.mensagens.length,5);
});

test('6. Dez aulas sincronizadas reiniciam a sequência e dão 24 horas sem lembrete', async () => {
  const s = montar();
  s.inscrever();
  await s.rodada();
  s.avancar(300000);
  for (let n=1;n<=10;n++) await s.aula(n,true);
  assert.equal(s.mensagens.length,1);
  assert.equal(s.inscricoes()[0].sem_praticar,0);
  s.avancar(DIA-1); await s.rodada();
  assert.equal(s.mensagens.length,1);
  s.avancar(1); await s.rodada();
  assert.deepEqual(s.envios().map(e => e.modelo), ['nudge','nudge']);
  assert.equal(s.envios()[1].aula,11);
});

test('7. Só envia para ativos com opção, sem bloqueio nem remoção e com consulta bem-sucedida', async () => {
  for (const tipo of ['off','churned','unsubscribed','bounced','lead','completed','sem','bloqueado','erro','removido']) {
    const s = montar(tipo === 'erro' ? /FROM email_bloqueado/ : undefined);
    s.inscrever();
    if (tipo === 'off') s.env.CURSO_EMAILS_ATIVO='0';
    else if (tipo === 'bloqueado') s.raw.prepare('INSERT INTO email_bloqueado(email_hmac,incluido_em) VALUES (?,?)').run(await bloqueadoHmac(um,secret),new Date(START).toISOString());
    else if (tipo === 'removido') s.raw.prepare('INSERT INTO curso_esquecido(context,email_hmac,forgotten_at) VALUES (?,?,?)')
      .run(...await guardaCurso(um,s.env),new Date(START).toISOString());
    else if (tipo !== 'erro') s.raw.prepare('UPDATE curso_inscricao SET emails=0,status=?').run(tipo === 'sem' ? 'active' : tipo);
    await capturaErros(async () => { await s.rodada(); await boasVindas(s.env,s.deps,um); await s.aula(1); });
    assert.equal(s.mensagens.length,0,tipo);
  }
});

test('8. POST de um clique, GET inócuo e propósito separado', async () => {
  const s = montar();
  s.inscrever();
  const qs = await saidaCurso(um,secret);
  assert.equal((await s.rota('descadastro?' + qs)).status,405);
  assert.equal((await s.rota('confirmar',qs)).status,400);
  assert.equal(s.inscricoes()[0].emails,1);
  assert.equal((await s.rota('descadastro?' + qs,'List-Unsubscribe=One-Click')).status,204);
  assert.equal(s.inscricoes()[0].status,'unsubscribed');
  await s.rodada();
  assert.equal(s.mensagens.length,0);
});

test('Formulário, confirmação explícita, boas-vindas uma vez e passagem para a conta', async () => {
  const s = montar();
  const body = new URLSearchParams({email:um,'cf-turnstile-response':'ok'}).toString();
  assert.equal((await s.rota('emails','')).status,202);
  assert.equal((await s.rota('emails',body)).status,202);
  assert.equal(s.inscricoes().length,0);
  assert.equal(s.mensagens.length,1);
  const confirmar = s.mensagens[0].body.text.match(/confirmar\/#(\S+)/)[1];
  assert.equal((await s.rota('descadastro',confirmar)).status,400);
  assert.deepEqual(await (await s.rota('confirmar',confirmar)).json(),{created:true,emails:true});
  assert.equal((await s.rota('confirmar',confirmar)).status,200);
  await s.rodada();
  assert.equal(s.mensagens.length,2);
  assert.equal(s.inscricoes()[0].proxima_aula,2);
  s.avancar(); await s.rodada();
  assert.equal(s.envios()[1].aula,2);
  assert.equal(s.inscricoes()[0].proxima_aula,3);
  await vincularCurso(s.env,um,'Conta2');
  assert.equal(s.inscricoes()[0].uid,'Conta2');
  assert.equal(s.inscricoes()[0].proxima_aula,null);
  assert.equal(rows(s.raw,'curso_progresso')[0].aula,0);
  await s.rota('descadastro',await saidaCurso(um,secret));
  assert.equal((await s.rota('confirmar',confirmar)).status,409);
  assert.equal(s.inscricoes()[0].emails,0);
});

test('Uma reserva falha é repetida com o mesmo corpo e chave, 409 de idempotência confirma', async () => {
  const s = montar();
  s.inscrever();
  s.responder(() => new Response('{}',{status:503}));
  await capturaErros(s.rodada);
  assert.equal(s.envios()[0].estado,'falhou');
  s.avancar(300000); await s.rodada();
  assert.equal(s.mensagens.length,1);
  s.responder(() => Response.json({name:'invalid_idempotent_request'},{status:409}));
  s.avancar(1); await s.rodada(); await s.rodada();
  assert.equal(s.mensagens.length,2);
  assert.deepEqual(s.mensagens[1],s.mensagens[0]);
  assert.equal(s.envios()[0].estado,'enviado');
  assert.equal(s.inscricoes()[0].sem_praticar,1);
});

test('Conclusão imediata, na rodada depois de sincronizar ou em silêncio', async () => {
  for (const modo of ['imediata','sincronizada','silenciosa']) {
    const s = montar();
    s.inscrever();
    if (modo === 'silenciosa') s.raw.exec('UPDATE curso_inscricao SET emails=0');
    for (let n=1;n<=31;n++) await s.aula(n,n<31 || modo==='sincronizada');
    assert.equal(s.mensagens.length,modo==='imediata'?1:0);
    assert.equal(s.inscricoes()[0].status, modo === 'sincronizada' ? 'active' : 'completed');
    await s.rodada();
    assert.equal(s.inscricoes()[0].status,'completed');
    assert.equal(s.inscricoes()[0].emails,0);
    assert.deepEqual(s.envios().map(e=>e.modelo),modo==='silenciosa'?[]:['conclusao']);
  }
});

test('8. Link legado é aceito no POST e nunca descadastra no GET', async () => {
  const s = montar();
  s.inscrever();
  s.env.DRIP_HMAC_SECRET = secret;
  const token = createHmac('sha256',secret).update('unsub:' + um).digest('hex');
  const q = new URLSearchParams({email:um,token}).toString();
  assert.equal((await s.rota('descadastro?' + q)).status,405);
  assert.equal(s.inscricoes()[0].emails,1);
  assert.equal((await s.rota('descadastro',q)).status,204);
  assert.equal(s.inscricoes()[0].emails,0);
});

test('Reserva abandonada, três repetições no máximo, limpeza somente do diário antigo', async () => {
  const s = montar();
  s.inscrever();
  s.responder(() => new Response('{}',{status:503}));
  await capturaErros(async () => {
    await s.rodada();
    s.raw.exec("UPDATE curso_email_envio SET estado='reservado'");
    for (let n=0;n<5;n++) { s.avancar(600000); await s.rodada(); }
  });
  assert.equal(s.mensagens.length,4);
  assert.equal(s.envios()[0].tentativas,4);
  s.responder(() => new Response('{}'));
  await s.aula(2);
  s.avancar(31*DIA);
  await s.rodada();
  assert.deepEqual(s.envios().map(e=>e.chave),['aula:2','diario:2027-01-16']);
});

test('A última rodada avisa a contagem excedente e atende no máximo vinte por vez', async () => {
  const s = montar();
  for (let i=0;i<22;i++) s.inscrever('teste'+i+'@example.org','U'+i);
  s.avancar(3000000);
  const logs = await capturaErros(s.rodada);
  assert.equal(s.mensagens.length,20);
  assert.deepEqual(logs,['curso: pendentes na última rodada 2']);
  await s.rodada();
  assert.equal(s.mensagens.length,22);
});

test('o retry do diário anterior consome o dia efetivo até a próxima meia-noite de São Paulo', async () => {
  const s = montar();
  s.inscrever();
  s.avancar(50 * 60000);
  s.responder(() => new Response('{}', {status: 503}));
  await capturaErros(s.rodada);
  s.avancar(DIA - 50 * 60000);
  s.responder(() => new Response('{}'));
  await Promise.all([s.rodada(), s.rodada()]);
  s.avancar(600000);
  await s.rodada();
  assert.equal(s.mensagens.length, 2);
  assert.equal(s.envios().length, 1);
  assert.equal(s.envios()[0].dia_envio, '2026-12-17');
  assert.equal(s.inscricoes()[0].sem_praticar, 1);
  s.avancar(DIA);
  await s.rodada();
  assert.equal(s.mensagens.length, 3);
});

test('vinte diários obsoletos após sincronização não impedem a 21ª pessoa de receber', async () => {
  const s = montar();
  for (let n = 0; n < 20; n++) s.inscrever('teste'+n+'@example.org', 'U'+n);
  s.responder(() => new Response('{}', {status: 503}));
  await capturaErros(s.rodada);
  s.avancar(600000);
  s.raw.prepare(`INSERT INTO curso_progresso SELECT curso,email,1,uid,? FROM curso_inscricao`)
    .run(new Date(s.deps.now()).toISOString());
  s.inscrever();
  s.responder(() => new Response('{}'));
  await s.rodada();
  assert.equal(s.mensagens.length, 21);
  assert.deepEqual(s.mensagens[20].body.to, [um]);
});

test('conclusão enviada durante desmarcação encerra o curso ao remarcar sem repetir o email', async () => {
  const s = montar();
  s.inscrever();
  await sincronizar(s, 30);
  s.avancar(500);
  s.responder(() => {
    s.raw.exec('DELETE FROM curso_progresso WHERE aula=31');
    return new Response('{}');
  });
  await s.aula(31);
  assert.equal(s.inscricoes()[0].status, 'active');
  s.avancar(500);
  await s.aula(31);
  await s.rodada();
  assert.equal(s.mensagens.length, 1);
  assert.equal(s.inscricoes()[0].status, 'completed');
  assert.equal(s.inscricoes()[0].emails, 0);
});

test('uma prática durante o envio preserva a data de entrega sem avançar a sequência', async () => {
  const s = montar();
  s.inscrever();
  s.raw.exec('UPDATE curso_inscricao SET sem_praticar=4');
  s.responder(async () => {
    s.avancar(1000);
    await s.aula(1, true);
    return new Response('{}');
  });
  await s.rodada();
  const i = s.inscricoes()[0];
  assert.equal(i.ultimo_email_em, new Date(s.deps.now()).toISOString());
  assert.equal(i.sem_praticar, 0);
  assert.equal(i.status, 'active');
});

test('conclusão silenciosa após saída, inclusive se só a rodada detectar as 31 aulas', async () => {
  for (const cron of [false, true]) {
    const s = montar();
    s.inscrever();
    await s.rota('descadastro', await saidaCurso(um, secret));
    await sincronizar(s, 30);
    if (cron) {
      s.raw.prepare('INSERT INTO curso_progresso VALUES (?,?,?,?,?)').run(CHATGPT,um,31,'Conta1',new Date(START).toISOString());
      await s.rodada();
    } else await s.aula(31);
    assert.equal(s.inscricoes()[0].status, 'completed');
    assert.equal(s.inscricoes()[0].emails, 0);
    assert.equal(s.mensagens.length, 0);
  }
});

test('saída durante a consulta de bloqueio impede entrega e remoção impede confirmação', async () => {
  for (const confirmar of [false,true]) {
    const s=montar();
    if (!confirmar) s.inscrever();
    const guard=await guardaCurso(um,s.env);
    const prepare=s.env.DB.prepare.bind(s.env.DB);
    let passou=false;
    s.env.DB.prepare=(sql:string)=>{
      if (sql.includes('FROM email_bloqueado')) {
        passou=true;
        if (confirmar) {
          s.raw.prepare('INSERT INTO curso_esquecido(context,email_hmac,forgotten_at) VALUES (?,?,?)')
            .run(...guard,new Date(START).toISOString());
        } else s.raw.exec("UPDATE curso_inscricao SET emails=0, status='unsubscribed'");
      }
      return prepare(sql);
    };
    await capturaErros(async()=>{
      if (confirmar) await s.rota('emails',new URLSearchParams({email:um,'cf-turnstile-response':'ok'}).toString());
      else await s.rodada();
    });
    assert.equal(passou,true);
    assert.equal(s.mensagens.length,0);
    assert.ok(!s.envios().some(e=>e.estado==='enviado'));
  }
});

test('envio desligado conserva a limpeza de 30 dias e permite finalizar as 31 aulas', async()=>{
  const s=montar();
  s.inscrever();
  await s.rodada();
  s.env.CURSO_EMAILS_ATIVO='0';
  s.avancar(31*DIA);
  await s.rodada();
  assert.equal(s.envios().length,0);
  for(let n=1;n<=31;n++) await s.aula(n,true);
  assert.equal(s.inscricoes()[0].status,'completed');
  assert.equal(s.inscricoes()[0].emails,0);
  assert.equal(s.mensagens.length,1);
});

test('última rodada conta tanto falhas recentes quanto tentativas esgotadas', async()=>{
  for (const repeticoes of [0,3]) {
    const s=montar();
    s.inscrever();
    s.responder(()=>new Response('{}',{status:503}));
    s.avancar((50-10*repeticoes)*60000);
    await capturaErros(async()=>{
      for(let n=0;n<repeticoes;n++){ await s.rodada(); s.avancar(600000); }
    });
    const logs=await capturaErros(s.rodada);
    assert.ok(logs.includes('curso: pendentes na última rodada 1'));
    assert.equal(s.mensagens.length,1+repeticoes);
  }
});

test('a rodada desligada reconcilia 31 aulas que já estavam no banco',async()=>{
  const s=montar();
  s.inscrever();
  s.env.CURSO_EMAILS_ATIVO='0';
  const insert=s.raw.prepare('INSERT INTO curso_progresso VALUES (?,?,?,?,?)');
  for (let n=1;n<=31;n++) insert.run(CHATGPT, um,n,'Conta1',new Date(START).toISOString());
  await s.rodada();
  assert.equal(s.inscricoes()[0].status,'completed');
  assert.equal(s.inscricoes()[0].emails,0);
  assert.equal(s.mensagens.length,0);
});

test('duas saídas no mesmo milissegundo invalidam a confirmação durante a consulta de bloqueio',async()=>{
  for (const delta of [0,1]) {
    const s=montar();
    s.inscrever();
    await s.rota('descadastro',await saidaCurso(um,secret));
    const prepare=s.env.DB.prepare.bind(s.env.DB);
    s.env.DB.prepare=(sql:string)=>{
      const stmt=prepare(sql);
      if (!sql.includes('FROM email_bloqueado')) return stmt;
      const bind=stmt.bind;
      stmt.bind=(...args:unknown[])=>{
        const query=bind(...args);
        const first=query.first;
        query.first=async <T>()=>{
          await pararCurso(s.env,um,new Date(START+delta).toISOString(),'unsubscribed');
          return first<T>();
        };
        return query;
      };
      return stmt;
    };
    await s.rota('emails',new URLSearchParams({email:um,'cf-turnstile-response':'ok'}).toString());
    assert.equal(s.inscricoes()[0].opcao_versao,2);
    assert.equal(s.mensagens.length,0);
  }
});

test('sair antes da primeira confirmação invalida o link sem criar inscrição',async()=>{
  const s=montar();
  const body=new URLSearchParams({email:um,'cf-turnstile-response':'ok'}).toString();
  await s.rota('emails',body);
  const link=s.mensagens[0].body.text.match(/confirmar\/#(\S+)/)[1];
  s.avancar(100);
  await s.rota('descadastro',await saidaCurso(um,secret));
  assert.equal((await s.rota('confirmar',link)).status,409);
  assert.equal(s.inscricoes().length,0);
  const marca=rows(s.raw,'curso_confirmacao_cancelada')[0];
  assert.equal(marca.email_hmac,(await guardaCurso(um,s.env))[1]);
  assert.deepEqual(Object.keys(marca).sort(),['cancelada_em','email_hmac']);
  s.avancar(100);
  await s.rota('emails',body);
  const novo=s.mensagens[1].body.text.match(/confirmar\/#(\S+)/)[1];
  assert.equal((await s.rota('confirmar',novo)).status,200);
  s.avancar(2*DIA);
  await s.rodada();
  assert.equal(rows(s.raw,'curso_confirmacao_cancelada').length,0);
});

test('esquecer o curso remove também a trava de confirmação anterior à inscrição',async()=>{
  const s=montar();
  await s.rota('descadastro',await saidaCurso(um,secret));
  assert.equal(rows(s.raw,'curso_confirmacao_cancelada').length,1);
  s.raw.prepare('INSERT INTO curso_esquecido(context,email_hmac,forgotten_at) VALUES (?,?,?)')
    .run(...await guardaCurso(um,s.env),new Date(START).toISOString());
  assert.equal(rows(s.raw,'curso_confirmacao_cancelada').length,0);
  await s.rota('descadastro',await saidaCurso(um,secret));
  assert.equal(rows(s.raw,'curso_confirmacao_cancelada').length,0);
});

test('uma nova opção no mesmo instante não repete reserva da anterior', async () => {
  const s=montar();
  s.inscrever();
  s.responder(()=>new Response(null,{status:503}));
  await s.rodada();
  assert.equal(s.envios()[0].estado,'falhou');
  await s.rota('descadastro',await saidaCurso(um,secret));
  s.raw.exec("UPDATE curso_inscricao SET status='active',emails=1,opcao_versao=opcao_versao+1");
  s.avancar(600000);
  await s.rodada();
  assert.equal(s.envios()[0].tentativas,1);
  assert.equal(s.mensagens.length,1);
});
