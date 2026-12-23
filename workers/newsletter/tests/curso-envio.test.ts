import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d1, rows, capturaErros } from './d1.ts';
import { handle, type Env, type Deps } from '../src/index.ts';
import { AULAS, MODELOS } from '../src/curso-email.ts';
import { rodadaCurso, boasVindas } from '../src/curso-envio.ts';
import { gravarAulaTexto } from '../src/curso-progresso.ts';
import { CHATGPT, guardaCurso, pararCurso, vincularCurso } from '../src/curso-estado.ts';
import { createHash, createHmac } from 'node:crypto';
import { bloqueadoHmac } from '../src/bloqueio.ts';
import { saidaCurso, validarEntrada } from '../src/curso-links.ts';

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
  const mensagens: { id: string; bytes: string; body: any }[] = [];
  const fila: Promise<unknown>[] = [];
  const limite = { limit: async () => ({ success: true }) };
  let ms = START;
  let resposta: () => Response | Promise<Response> = () => new Response('{}');
  const env: Env = {
    DB: db, FORGET_HMAC_KEY: secret, CONFIRM_SECRET: secret, CURSO_EMAILS_ATIVO: '1',
    RESEND_API_KEY: 'teste', WORKER_URL: worker, SITE_ORIGIN: site, TURNSTILE_HOSTNAME: 'guifav.dev',
    FROM: 'envio@example.org', MATERIAL_FROM: 'material@example.org', REPLY_TO: 'resposta@example.org',
    SEGMENT_ID: 'segmento-teste', TOPIC_ID: 'topico-teste', BLOG_URL: 'https://example.org/blog/',
    GA4_MEASUREMENT_ID: '', TURNSTILE_SECRET: 'teste',
    RL_IP: limite, RL_EMAIL: limite, RL_CURSO: limite, RL_CONTA: limite,
  };
  const deps: Deps = {
    now: () => ms, waitUntil: p => fila.push(p),
    fetch: async (url, init) => {
      if (String(url).includes('siteverify')) return Response.json({ success: true, hostname: 'guifav.dev' });
      assert.equal(url, 'https://api.resend.com/emails');
      mensagens.push({ bytes: String(init!.body), id: new Headers(init!.headers).get('Idempotency-Key')!, body: JSON.parse(String(init!.body)) });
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
function mesmosBytes(a: Cenario['mensagens'][number], b: Cenario['mensagens'][number]) {
  assert.ok(a.id === b.id && a.bytes === b.bytes, 'chave ou corpo divergente na repetição');
}
function semRenderizacao(e: Record<string, unknown>) {
  for (const campo of ['aulas_marcadas', 'dia_id', 'dados_aula', 'payload_sha256']) assert.ok(e[campo] === null, campo);
}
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
  assert.deepEqual(s.envios(), falhas.map(e => ({
    ...e, iniciado_em: null, aulas_marcadas: null, dia_id: null, dados_aula: null, payload_sha256: null,
  })));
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
      (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,modelo,aula,feitas,versao_email,aulas_marcadas)
      VALUES (?,?,'conclusao','reservado',?,?,?,'conclusao',31,31,1,2147483647)`).run(CHATGPT, um, tentativas, inicio, inicio);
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
  assert.equal(s.envios()[0].iniciado_em, new Date(START).toISOString());
  s.avancar(RODADA);
  await s.rodada();
  assert.equal(s.mensagens.length, 0);
  assert.equal(s.envios()[0].iniciado_em, null);
  semRenderizacao(s.envios()[0]);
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

test('#321 409 invalid_idempotent_request é conflito terminal, sem registrar sucesso nem trocar a chave', async () => {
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
  mesmosBytes(s.mensagens[1], s.mensagens[0]);
  semRenderizacao(s.envios()[0]);
  assert.equal(s.envios()[0].estado,'falhou');
  assert.equal(s.inscricoes()[0].sem_praticar,0);
  assert.equal(s.inscricoes()[0].ultimo_email_em,null);
  s.avancar(RODADA);
  await s.rodada();
  assert.equal(s.mensagens.length,2);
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

test('#321 sem conta recebe os 31 diários sem alegação de progresso em nenhum formato', async () => {
  const s = montar();
  s.inscrever(um, null);
  for (let n = 0; n < 32; n++) { await s.rodada(); s.avancar(); }
  assert.equal(s.mensagens.length, 31);
  assert.equal(new Set(s.mensagens.map(m => m.body.subject)).size, 31);
  assert.equal(new Set(s.mensagens.map(m => m.body.text.split('\n\n').slice(2, -7).join(' '))).size, 31);
  for (const parte of ['text', 'html', 'subject']) {
    // O texto da aula pode falar em "data marcada". A alegação só conta no texto do próprio email.
    const alegam = s.mensagens.filter(({body}, n) => /\b0 de 31|progresso|completou|concluí|marcad|praticou|sem praticar/i
      .test([AULAS[n].titulo, AULAS[n].orientacao, AULAS[n].regra].reduce((t, trecho) => t.replaceAll(trecho, ''), body[parte])));
    assert.deepEqual(alegam.map(m => m.body.subject), [], parte);
  }
  for (const [n, {body}] of s.mensagens.entries()) {
    assert.ok(body.html.includes(AULAS[n].url) && body.text.includes(AULAS[n].url));
  }
  assert.equal(s.inscricoes()[0].proxima_aula, 32);
  assert.equal(s.inscricoes()[0].emails, 0);
});

test('#321 nove payloads do fluxo real com remetente, resposta, tags e saída próprios do curso', async () => {
  const s = montar();
  s.env.REPLY_TO = 'site@example.org';
  await s.rota('emails', new URLSearchParams({email:um, 'cf-turnstile-response':'ok'}).toString());
  const pedido = s.mensagens[0].body.text.match(/confirmar\/#(\S+)/)[1];
  assert.equal((await s.rota('confirmar?' + pedido)).status, 405);
  assert.equal((await s.rota('confirmar', pedido)).status, 200);
  await vincularCurso(s.env, um, 'Conta1');
  await s.aula(3);
  for (let n = 0; n < 5; n++) { s.avancar(); await s.rodada(); }
  const fim = montar();
  fim.inscrever();
  await sincronizar(fim);
  await fim.rodada();
  const todos = [...s.mensagens, ...fim.mensagens];
  const tipos = ['confirmacao', 'boas-vindas', 'aula', 'nudge', 'urgency', 'fomo', 'self-investment', 'farewell', 'conclusao'];
  assert.deepEqual(MODELOS, tipos.slice(1));
  assert.equal(todos.length, 9);
  assert.equal(s.env.REPLY_TO, 'site@example.org');
  for (const [n, {body}] of todos.entries()) {
    assert.equal(body.from, 'Guilherme Favaron | ChatGPT no dia a dia <cursos@guifav.dev>');
    assert.equal(body.reply_to, 'cursos@guifav.dev');
    assert.deepEqual(body.tags, [{name:'curso', value:CHATGPT}, {name:'tipo', value:tipos[n]}]);
    assert.deepEqual(body.to, [um]);
    const qs = await saidaCurso(um, secret);
    assert.ok(body.headers['List-Unsubscribe'] === '<' + worker + '/curso/descadastro?' + qs + '>');
    assert.equal(body.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    assert.ok(body.html.includes(qs.replace('&', '&amp;')) && body.text.includes(qs));
    if (n === 1) assert.ok(!/progresso|concluí|marcad|0 de 31/i.test(body.html + body.text));
  }
});

test('#321 a aula recém-marcada e a primeira pendente podem estar fora de ordem, inclusive com a 31 avulsa', async () => {
  const s = montar();
  s.inscrever();
  await s.aula(31);
  assert.equal(s.mensagens.length, 0);
  await s.aula(3);
  await s.aula(1);
  await s.aula(2);
  for (const [n, aula, proxima] of [[0,3,1], [1,1,2], [2,2,4]]) {
    const {body} = s.mensagens[n];
    const marcada = AULAS[aula-1], destino = AULAS[proxima-1];
    assert.ok(body.subject.includes('Dia ' + (aula-1)) && body.subject.includes(marcada.titulo));
    for (const parte of [body.text, body.html]) {
      const texto = parte.replaceAll('&quot;', '"');
      assert.ok(texto.includes(marcada.titulo) && texto.includes(destino.titulo));
      assert.ok(texto.includes((n+2) + ' de 31') && /A próxima é Dia/.test(texto));
      assert.ok(texto.includes('Abrir a aula do Dia ' + (proxima-1)) && texto.includes(destino.url));
      assert.ok(!/feira de livros|peça ao ChatGPT|\baula \d+\b/i.test(texto));
    }
  }
  await sincronizar(s, 29);
  await s.aula(30);
  assert.deepEqual(s.envios().map(e => e.chave), ['aula:3','aula:1','aula:2','conclusao']);
  assert.equal(s.inscricoes()[0].status, 'completed');
});

for (const alteracao of ['titulo', 'url', 'WORKER_URL', 'REPLY_TO', 'concorrencia']) {
  test('#321 retry idêntico após ' + alteracao, async () => {
    const s = montar();
    s.inscrever();
    s.responder(alteracao === 'concorrencia'
      ? () => Response.json({name:'concurrent_idempotent_requests'}, {status:409}) : falha);
    await capturaErros(s.rodada);
    const antes = {...AULAS[0]};
    try {
      if (alteracao === 'titulo') AULAS[0].titulo = 'Título novo';
      if (alteracao === 'url') {
        AULAS[0].id = 'outro-dia';
        AULAS[0].url = 'https://example.org/outro/';
      }
      if (alteracao === 'WORKER_URL') s.env.WORKER_URL = 'https://outro.example.org';
      if (alteracao === 'REPLY_TO') s.env.REPLY_TO = 'outro@example.org';
      s.avancar(RODADA);
      s.responder(() => new Response('{}'));
      await Promise.all([s.rodada(), s.rodada()]);
    } finally {
      Object.assign(AULAS[0], antes);
    }
    assert.equal(s.mensagens.length, 2);
    assert.equal(s.mensagens[0].id, s.mensagens[1].id);
    assert.ok(s.mensagens[0].bytes === s.mensagens[1].bytes, 'corpo divergente sob a mesma chave');
    assert.deepEqual(s.envios().map(e => [e.estado,e.tentativas]), [['enviado',2]]);
  });
}

for (const tipo of ['boas-vindas', 'aula', 'diario']) {
  test('#321 ignora retry com progresso diferente para ' + tipo, async () => {
    const s = montar();
    s.inscrever();
    s.responder(falha);
    await capturaErros(async () => {
      if (tipo === 'boas-vindas') await boasVindas(s.env, s.deps, um);
      if (tipo === 'aula') await s.aula(5);
      if (tipo === 'diario') await s.rodada();
    });
    s.avancar(1);
    await s.aula(1, true);
    s.avancar(RODADA);
    await s.rodada();
    assert.equal(s.mensagens.length, 1);
  });
}

test('#321 reserva do remetente antigo que pode ter saído não é reescrita com o novo', async () => {
  for (const estado of ['falhou','reservado']) {
    const s = montar();
    s.inscrever();
    const inicio = new Date(START).toISOString();
    s.raw.prepare(`INSERT INTO curso_email_envio
      (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,modelo,aula,feitas,dia_envio)
      VALUES (?,?,'diario:2026-12-16',?,1,?,?,'nudge',1,0,'2026-12-16')`).run(CHATGPT, um, estado, inicio, inicio);
    s.avancar(RODADA);
    await s.rodada();
    assert.equal(s.mensagens.length, 0);
    assert.equal(s.envios()[0].estado, estado);
    s.avancar(DIA);
    await s.rodada();
    assert.equal(s.mensagens.length, 1);
  }
});

test('#321 troca de destinatário, de conta ou de assinatura impede replay divergente', async () => {
  for (const caso of ['endereco', 'login', 'assinatura']) {
    const s = montar();
    s.inscrever(um, null);
    s.responder(falha);
    await capturaErros(s.rodada);
    if (caso === 'endereco') {
      s.raw.exec('BEGIN; PRAGMA defer_foreign_keys=ON;');
      s.raw.prepare('UPDATE curso_inscricao SET email=?').run(dois);
      s.raw.prepare('UPDATE curso_email_envio SET email=?').run(dois);
      s.raw.exec('COMMIT');
    } else if (caso === 'login') await vincularCurso(s.env, um, 'Conta1');
    else s.env.CONFIRM_SECRET = secret + 'teste';
    s.avancar(RODADA);
    s.responder(() => new Response('{}'));
    await s.rodada();
    assert.equal(s.mensagens.length, 1, caso);
    assert.equal(s.envios()[0].estado, 'falhou');
    assert.equal(s.inscricoes()[0].ultimo_email_em, null);
  }
});

test('#321 autorização legada sem transporte usa o formato atual uma única vez a 1 ms do vencimento', async () => {
  const s = montar();
  s.inscrever(um, null);
  const inicio = new Date(START).toISOString();
  s.raw.prepare(`INSERT INTO curso_email_envio
    (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,modelo,aula,feitas)
    VALUES (?,?,'boas-vindas:autorizar','reservado',1,?,?,'boas-vindas',1,0)`).run(CHATGPT, um, inicio, inicio);
  s.avancar(DIA - 1);
  await Promise.all([s.rodada(), s.rodada()]);
  assert.equal(s.mensagens.length, 1);
  assert.equal(s.mensagens[0].id, createHash('sha256').update([CHATGPT, um, 'boas-vindas'].join('\n')).digest('hex'));
  assert.deepEqual(s.envios().map(e => [e.chave, e.versao_email, e.estado, e.tentativas]), [['boas-vindas', 2, 'enviado', 1]]);
  assert.equal(s.inscricoes()[0].proxima_aula, 2);
});

test('#321 autorização legada expira às 24 horas mesmo com envios desligados e não revive se o relógio recuar', async () => {
  const s = montar();
  s.inscrever(um, null);
  const inicio = new Date(START).toISOString();
  // O diário já enviado impede que a rodada após o recuo gere um lembrete independente.
  s.raw.prepare(`INSERT INTO curso_email_envio
    (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,modelo,aula,feitas,dia_envio)
    VALUES (?,?,'boas-vindas:autorizar','reservado',1,?,?,'boas-vindas',1,0,NULL),
           (?,?,'diario:2026-12-16','enviado',1,?,?,'nudge',1,0,'2026-12-16')`)
    .run(CHATGPT, um, inicio, inicio, CHATGPT, um, inicio, inicio);
  const [reserva, enviado] = s.envios();
  assert.equal(reserva.versao_email, null);
  s.env.CURSO_EMAILS_ATIVO = '0';
  s.avancar(DIA);
  await s.rodada();
  const vencidos = s.envios();
  s.avancar(RODADA - DIA);
  s.env.CURSO_EMAILS_ATIVO = '1';
  await s.rodada();
  assert.equal(s.mensagens.length, 0);
  assert.deepEqual(vencidos, [{ ...reserva, iniciado_em: null }, enviado]);
  assert.deepEqual(s.envios(), vencidos);
});

test('reserva da versão 1 ainda aberta no deploy sai e repete com o modelo antigo', async () => {
  const s = montar();
  s.inscrever(um, null);
  const inicio = new Date(START).toISOString();
  s.raw.prepare(`INSERT INTO curso_email_envio
    (curso,email,chave,estado,tentativas,atualizado_em,iniciado_em,modelo,aula,feitas,versao_email)
    VALUES (?,?,'boas-vindas:autorizar','reservado',1,?,?,'boas-vindas',1,0,1)`).run(CHATGPT, um, inicio, inicio);
  s.avancar(RODADA);
  s.responder(falha);
  await capturaErros(s.rodada);
  const [primeira] = s.mensagens;
  assert.match(primeira.body.text, /Prática principal · \d+ min no teste em voz alta/);
  assert.doesNotMatch(primeira.body.text, /A regra de hoje/);
  s.avancar(RODADA);
  s.responder(() => new Response('{}'));
  await s.rodada();
  assert.equal(s.mensagens.length, 2);
  mesmosBytes(primeira, s.mensagens[1]);
  assert.deepEqual(s.envios().map(e => [e.versao_email, e.estado]), [[1, 'enviado']]);
});

test('#321 retry preserva a duração da primeira pendência após mudança e remoção', async () => {
  const s = montar();
  s.inscrever();
  await s.aula(1, true);
  const pendente = AULAS[1], marcada = AULAS[5];
  try {
    AULAS[1] = { ...pendente, durationMinutes: 7 };
    AULAS[5] = { ...marcada, durationMinutes: 15 };
    s.responder(falha);
    await capturaErros(async () => { await s.aula(6); });
    const [primeira] = s.mensagens;
    const [reserva] = s.envios();
    assert.equal(reserva.dia_id, pendente.id);
    assert.deepEqual(JSON.parse(reserva.dados_aula), {
      dia: pendente.dia, titulo: pendente.titulo, durationMinutes: 7,
      concluida: { dia: marcada.dia, titulo: marcada.titulo },
    });
    assert.doesNotMatch(primeira.body.subject, /\d+\s*min/i);
    for (const parte of [primeira.body.text, primeira.body.html]) {
      assert.ok(parte.includes(pendente.url));
      assert.match(parte, /A próxima é Dia 1\b.*?A aula leva 7 min\..*?Abrir a aula do Dia 1\b/s);
      assert.doesNotMatch(parte, /15 min/);
    }
    AULAS[1].durationMinutes = 11;
    s.avancar(RODADA);
    await capturaErros(s.rodada);
    assert.equal(s.mensagens.length, 2);
    mesmosBytes(primeira, s.mensagens[1]);
    assert.equal(s.envios()[0].dados_aula, reserva.dados_aula);
    delete AULAS[1].durationMinutes;
    s.avancar(RODADA);
    s.responder(() => new Response('{}'));
    await s.rodada();
    assert.equal(s.mensagens.length, 3);
    mesmosBytes(primeira, s.mensagens[2]);
    semRenderizacao(s.envios()[0]);
  } finally {
    AULAS[1] = pendente;
    AULAS[5] = marcada;
  }
});

test('#321 retry em outra instância do módulo usa a versão, o dia e os bytes originais, sem guardar a mensagem', async () => {
  const s = montar();
  s.inscrever();
  await s.aula(1, true);
  s.responder(falha);
  await capturaErros(async () => { await s.aula(6); });
  const [reserva] = s.envios();
  const [primeira] = s.mensagens;
  assert.equal(reserva.versao_email, 2);
  assert.equal(reserva.aulas_marcadas, 33);
  assert.equal(reserva.dia_id, AULAS[1].id);
  assert.equal(reserva.payload_sha256, createHash('sha256').update(primeira.bytes).digest('hex'));
  assert.doesNotMatch(JSON.stringify(reserva), /https?:|token|assunto|subject|<html|email=|Você marcou/);
  assert.equal(JSON.stringify(reserva).split('@').length, 2);
  s.avancar(RODADA);
  s.responder(() => new Response('{}'));
  const proximo = await import(new URL('../src/curso-envio.ts?nova-instancia', import.meta.url).href);
  await proximo.rodadaCurso({...s.env, REPLY_TO:'outro@example.org'}, s.deps);
  assert.equal(s.mensagens.length, 2);
  mesmosBytes(s.mensagens[1], primeira);
  const [entregue] = s.envios();
  assert.equal(entregue.estado, 'enviado');
  semRenderizacao(entregue);
  s.raw.exec('DELETE FROM curso_inscricao');
  assert.deepEqual(s.envios(), []);
});

test('#321 mudar só as marcações, com a mesma contagem, hora e próximo destino, invalida a notificação', async () => {
  const s = montar();
  s.inscrever();
  await s.aula(4, true);
  s.responder(falha);
  await capturaErros(async () => { await s.aula(5); });
  s.raw.exec('UPDATE curso_progresso SET aula=3 WHERE aula=4');
  s.avancar(RODADA);
  await s.rodada();
  assert.equal(s.mensagens.length, 1);
  assert.equal(s.envios()[0].tentativas, 1);
});

test('#321 autorização final verifica destino, progresso e versão mesmo durante a consulta', async () => {
  for (const mudanca of ['destino', 'progresso', 'versao', 'digest', 'editorial']) {
    const s = montar();
    s.inscrever(um, mudanca === 'destino' ? null : 'Conta1');
    s.responder(falha);
    await capturaErros(async () => { await boasVindas(s.env, s.deps, um); });
    s.avancar(RODADA);
    duranteConsulta(s, () => {
      if (mudanca === 'destino') s.raw.exec('UPDATE curso_inscricao SET proxima_aula=4');
      if (mudanca === 'progresso') s.raw.exec('INSERT INTO curso_progresso SELECT curso,email,2,uid,criada_em FROM curso_inscricao');
      if (mudanca === 'versao') s.raw.exec('UPDATE curso_email_envio SET versao_email=99');
      if (mudanca === 'digest') s.raw.prepare('UPDATE curso_email_envio SET payload_sha256=?').run('a'.repeat(64));
      if (mudanca === 'editorial') s.raw.exec("UPDATE curso_email_envio SET dados_aula='{}'");
    });
    await s.rodada();
    assert.equal(s.mensagens.length, 1, mudanca);
    assert.equal(s.envios()[0].tentativas, 1);
  }
});

test('#321 confirmação não sai se o endereço vira adicional durante a autorização', async () => {
  const s = montar();
  duranteConsulta(s, () => {
    s.raw.prepare('INSERT INTO conta_email VALUES (?,?,?)').run(um, dois, new Date(START).toISOString());
  });
  const r = await s.rota('emails', new URLSearchParams({ email: um, 'cf-turnstile-response': 'ok' }).toString());
  assert.equal(r.status, 202);
  assert.equal(s.mensagens.length, 0);
});

test('#321 falha de transporte de cada modelo recupera os mesmos bytes e a mesma chave', async () => {
  for (const [indice, tipo] of MODELOS.entries()) {
    const s = montar();
    s.inscrever();
    s.responder(falha);
    await capturaErros(async () => {
      if (tipo === 'boas-vindas') await boasVindas(s.env, s.deps, um);
      else if (tipo === 'aula') await s.aula(7);
      else {
        if (tipo === 'conclusao') await sincronizar(s);
        else s.raw.prepare('UPDATE curso_inscricao SET sem_praticar=?').run(indice - 2);
        await s.rodada();
      }
    });
    assert.equal(s.envios()[0].modelo, tipo);
    s.avancar(RODADA);
    s.responder(() => new Response('{}'));
    await Promise.all([s.rodada(), s.rodada()]);
    assert.equal(s.mensagens.length, 2, tipo);
    mesmosBytes(s.mensagens[0], s.mensagens[1]);
    assert.equal(s.envios()[0].estado, 'enviado');
    semRenderizacao(s.envios()[0]);
  }
});

test('#321 conflito na conclusão encerra o curso sem confirmar entrega, contar sucesso ou reabrir a chave', async () => {
  const s = montar();
  s.inscrever();
  await sincronizar(s);
  s.responder(() => Response.json({name:'invalid_idempotent_request'}, {status:409}));
  await capturaErros(s.rodada);
  s.avancar(RODADA);
  await s.rodada();
  assert.equal(s.mensagens.length, 1);
  assert.deepEqual(s.envios().map(e => [e.estado, e.tentativas]), [['falhou', 1]]);
  const [i] = s.inscricoes();
  assert.deepEqual([i.status, i.emails, i.ultimo_email_em], ['completed',0,null]);
});

test('#321 vencimento descarta os dados de renderização, preserva a chave e não depende dos envios ativos', async () => {
  const s = montar();
  s.inscrever();
  s.responder(falha);
  await capturaErros(async () => { await s.aula(8); });
  const [antes] = s.envios();
  assert.equal(antes.aulas_marcadas, 128);
  assert.ok(antes.dia_id && antes.payload_sha256);
  s.env.CURSO_EMAILS_ATIVO = '0';
  s.avancar(DIA - 1);
  await s.rodada();
  assert.deepEqual(s.envios(), [antes]);
  s.avancar(1);
  await s.rodada();
  assert.deepEqual(s.envios(), [{...antes, iniciado_em: null, aulas_marcadas: null, dia_id: null, dados_aula: null, payload_sha256: null}]);
  assert.equal(s.mensagens.length, 1);
});

test('#321 confirmação no mesmo milissegundo só reutiliza a chave para o mesmo pedido assinado', async () => {
  const s = montar();
  const logs = await capturaErros(async () => {
    for (const origem of ['google','google','bing']) {
      const form = new URLSearchParams({email: um, 'cf-turnstile-response':'ok', origem_canal:'busca', origem_fonte:origem});
      assert.equal((await s.rota('emails', form.toString())).status, 202);
    }
  });
  assert.equal(s.mensagens.length, 3);
  const [a,b,c] = s.mensagens;
  mesmosBytes(a,b);
  const params = (m: typeof a) => new URLSearchParams(m.body.text.match(/confirmar\/#(\S+)/)[1]);
  assert.equal((await validarEntrada(params(a), secret, START))?.origem.fonte, 'google');
  assert.equal((await validarEntrada(params(c), secret, START))?.origem.fonte, 'bing');
  assert.ok(params(a).get('s') !== params(c).get('s') && a.bytes !== c.bytes);
  assert.ok(a.id !== c.id, 'atribuições distintas não podem colidir no Resend');
  assert.equal(logs.length, 0);
  assert.equal(s.envios().length, 0);
});

test('#321 409 na confirmação não cria inscrição nem registra o pedido assinado no log', async () => {
  const s = montar();
  s.responder(() => Response.json({name:'invalid_idempotent_request'}, {status:409}));
  const logs = await capturaErros(async () => {
    const form = new URLSearchParams({email: um, 'cf-turnstile-response':'ok'});
    assert.equal((await s.rota('emails', form.toString())).status, 202);
  });
  assert.ok(logs.length === 1 && logs[0] === 'curso: confirmação indisponível');
  assert.equal(s.inscricoes().length + s.envios().length, 0);
});

test('#321 uma desmarcação entre leitura e reserva do diário não grava de volta o mapa anterior', async () => {
  const s = montar();
  s.inscrever();
  await s.aula(6, true);
  s.avancar();
  const prepare = s.env.DB.prepare.bind(s.env.DB);
  let mudou = false;
  s.env.DB.prepare = sql => {
    if (sql.includes('INSERT INTO curso_email_envio')) {
      s.raw.exec('DELETE FROM curso_progresso WHERE aula=6');
      mudou = true;
    }
    return prepare(sql);
  };
  await s.rodada();
  assert.ok(mudou);
  assert.equal(s.mensagens.length, 0);
  assert.equal(s.envios().length, 0);
});

test('#321 expirar um diário sem conta não permite replay se o relógio recuar', async () => {
  const s = montar();
  s.inscrever(um, null);
  // Começar às 00h05 de São Paulo. Após a expiração, voltar a 23h55
  // do mesmo dia da primeira tentativa, ainda sob a mesma chave diária.
  s.avancar(-9 * 3600000 + LEASE);
  s.responder(falha);
  await capturaErros(s.rodada);
  s.env.CURSO_EMAILS_ATIVO = '0';
  s.avancar();
  await s.rodada();
  semRenderizacao(s.envios()[0]);
  s.env.CURSO_EMAILS_ATIVO = '1';
  s.avancar(-RODADA);
  s.responder(() => new Response('{}'));
  await s.rodada();
  assert.equal(s.mensagens.length, 1);
  assert.equal(s.inscricoes()[0].proxima_aula, 1);
});

test('#321 alerta agregado sobre versões incompatíveis, sem reenviar nem expor identificadores', async () => {
  const s = montar();
  s.inscrever();
  s.inscrever(dois, 'Conta2');
  s.responder(falha);
  await capturaErros(s.rodada);
  s.raw.prepare('UPDATE curso_email_envio SET versao_email=CASE WHEN email=? THEN NULL ELSE 99 END').run(um);
  s.avancar(RODADA);
  const logs = await capturaErros(s.rodada);
  assert.equal(s.mensagens.length, 2);
  assert.ok(logs.length === 1 && logs[0] === 'curso: reservas sem formato compatível 2');
});

for (const tipo of ['aula','nudge'] as const) {
  test('#321 nova instância após mudança de catálogo repete dia, títulos, orientação e regra de ' + tipo, async () => {
    const s = montar();
    s.inscrever();
    await sincronizar(s, 15);
    s.avancar();
    const dias = [AULAS[15], AULAS[23]];
    const antes = structuredClone(dias);
    try {
      const anterior = {
        titulo: 'Título anterior', durationMinutes: 99,
        orientacao: 'Chamada anterior da aula.', regra: 'Regra anterior da aula.',
      };
      Object.assign(dias[0], anterior);
      s.responder(falha);
      await capturaErros(async () => {
        if (tipo === 'aula') await s.aula(24);
        else await s.rodada();
      });
      const [primeira] = s.mensagens;
      for (const parte of [primeira.body.text, primeira.body.html]) {
        assert.ok(parte.includes(anterior.titulo) && parte.includes('A aula leva 99 min.'));
        if (tipo === 'nudge') assert.ok(parte.includes(anterior.orientacao) && parte.includes(anterior.regra));
      }
      if (tipo === 'aula') assert.ok(primeira.body.subject.includes(dias[1].titulo));
      const e = s.envios()[0];
      assert.ok(e.dados_aula && !/https?:|@|token|<html|assunto|subject|email=|Você marcou/i.test(e.dados_aula));
      Object.assign(dias[0], antes[0]);
      assert.notEqual(dias[0].titulo, anterior.titulo);
      assert.notEqual(dias[0].orientacao, anterior.orientacao);
      for (const d of dias) Object.assign(d, {id:'novo-id', dia:'Outro dia', url:'https://example.org/outra/'});
      dias[1].titulo = 'Outro título';
      s.avancar(DIA - 1);
      s.responder(() => new Response('{}'));
      const novo = await import(new URL('../src/curso-envio.ts?catalogo-' + tipo, import.meta.url).href);
      await novo.rodadaCurso(s.env, s.deps);
      assert.equal(s.mensagens.length, 2);
      mesmosBytes(primeira, s.mensagens[1]);
      semRenderizacao(s.envios()[0]);
    } finally {
      dias.forEach((d, n) => Object.assign(d, antes[n]));
    }
  });
}

for (const caso of ['esgotou', 'saiu', 'avançou', 'bloqueou']) {
  test('#321 elimina os dados transitórios assim que a tentativa perde a utilidade, caso ' + caso, async () => {
    const s = montar();
    s.inscrever();
    s.responder(falha);
    await capturaErros(async () => {
      await s.aula(4);
      if (caso === 'esgotou') {
        for (let n = 1; n < 4; n++) { s.avancar(RODADA); await s.rodada(); }
      }
      if (caso === 'saiu') await s.rota('descadastro', await saidaCurso(um, secret));
      if (caso === 'avançou') await s.aula(2, true);
      if (caso === 'bloqueou') { await bloquear(s); s.avancar(RODADA); await s.rodada(); }
    });
    const [e] = s.envios();
    assert.equal(e.chave, 'aula:4');
    assert.equal(e.estado, 'falhou');
    semRenderizacao(e);
    s.avancar(RODADA);
    await s.rodada();
    assert.equal(s.mensagens.length, caso === 'esgotou' ? 4 : 1);
  });
}
