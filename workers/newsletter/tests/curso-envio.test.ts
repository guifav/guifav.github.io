import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d1, rows, capturaErros } from './d1.ts';
import { handle, type Env, type Deps } from '../src/index.ts';
import { aposAula, rodadaCurso, boasVindas } from '../src/curso-envio.ts';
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
  let resposta = () => new Response('{}');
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
    raw.prepare('INSERT INTO curso_progresso VALUES (?,?,?,?,?)').run(CHATGPT, um, n, 'Conta1', new Date(ms).toISOString());
    raw.exec('UPDATE curso_inscricao SET sem_praticar=0');
    await aposAula(env, deps, um, n, sync);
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
  for (let n = 1; n < 31; n++) await s.aula(n, true);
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
  s.responder(() => {
    s.avancar(1000);
    s.raw.prepare('INSERT INTO curso_progresso VALUES (?,?,?,?,?)').run(CHATGPT,um,1,'Conta1',new Date(s.deps.now()).toISOString());
    s.raw.exec('UPDATE curso_inscricao SET sem_praticar=0');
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
    for (let n = 1; n <= 30; n++) await s.aula(n, true);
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
