// Testes do Email Worker de respostas (#253). Rodar: npm test (node --test 'tests/*.test.ts').
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { d1 } from './d1.ts';
import { heatingOptoutHmac } from '../src/forget.ts';
import { CHATGPT, guardaCurso } from '../src/curso-estado.ts';
import { entrypoint } from '../src/index.ts';
import {
  handleEmail,
  idsRespondidos,
  registrarResposta,
  remetenteDe,
  respostaAutomatica,
  type EmailMensagem,
} from '../src/resposta.ts';

const FORGET_KEY = 'chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789';
const DESTINO = 'gui@exemplo.com';
const AGORA = Date.parse('2026-12-03T15:00:00.000Z');
const ENVIO = '<010301a2-envio-1@sa-east-1.amazonses.com>';
const ENVIO2 = '<010301a2-envio-2@sa-east-1.amazonses.com>';
const CAMP = '92aa9b2d-198c-423b-a15e-e59f3d0bb79d';

function banco(falha?: RegExp) {
  const db = d1(falha);
  const ins = db.raw.prepare(
    `INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at, campanha, mensagem)
     VALUES (?, ?, ?, ?, 'resend', ?, ?, ?, ?, ?)`,
  );
  ins.run('rs:1', 'site', 'leitor@corp.com', 'email_entregue', 'em-1', '2026-12-01T17:47:00.000Z', '2026-12-01T17:47:01.000Z', CAMP, ENVIO);
  ins.run('rs:2', 'site', 'leitor@corp.com', 'email_aberto', 'em-1', '2026-12-01T18:00:00.000Z', '2026-12-01T18:00:01.000Z', null, ENVIO);
  ins.run('rs:3', 'site', 'outro@corp.com', 'email_entregue', 'em-2', '2026-11-30T10:00:00.000Z', '2026-11-30T10:00:01.000Z', null, ENVIO2);
  db.raw.prepare(
    `INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at, campanha, mensagem)
     VALUES ('rp:0', 'site', 'x@corp.com', 'email_respondido', 'resposta', NULL, '2026-12-02T10:00:00.000Z',
     '2026-12-02T10:00:00.000Z', ?, '<so-em-resposta@x.com>')`,
  ).run(CAMP);
  ins.run('rs:4', 'curso:chatgpt-no-dia-a-dia', 'aluno@corp.com', 'email_entregue', 'em-3', '2026-11-30T10:00:00.000Z',
    '2026-11-30T10:00:01.000Z', null, '<curso-1@ses>');
  return db;
}

function mensagem(headers: Record<string, string>, opts: { falhaForward?: boolean } = {}) {
  const enviados: string[] = [];
  const msg: EmailMensagem = {
    from: 'bounce+srs=abc@corp.com',
    to: 'contact@guifav.dev',
    headers: new Headers(headers),
    forward: async (to: string) => {
      if (opts.falhaForward) throw new Error('forward falhou');
      enviados.push(to);
    },
  };
  return { msg, enviados };
}

const RESPOSTA = {
  from: 'Leitor Atento <Leitor@Corp.com>',
  'in-reply-to': ENVIO,
  references: ENVIO,
  'message-id': '<resposta-1@mail.corp.com>',
  subject: 'Re: Juntei tudo num lugar só (assunto que nunca é gravado)',
  date: 'Wed, 03 Dec 2026 11:59:00 -0300',
};

function respostas(db: ReturnType<typeof d1>) {
  return db.raw.prepare("SELECT * FROM engagement_events WHERE signal = 'email_respondido' AND id <> 'rp:0'").all() as Record<string, unknown>[];
}

test('encaminha primeiro e grava só os metadados da resposta, ligada ao disparo', async () => {
  const db = banco();
  const { msg, enviados } = mensagem(RESPOSTA);
  const r = await handleEmail(msg, { CONTACT_FORWARD_TO: DESTINO, FORGET_HMAC_KEY: FORGET_KEY, DB: db }, () => AGORA);
  assert.equal(r, 'gravado');
  assert.deepEqual(enviados, [DESTINO]);
  const rows = respostas(db);
  assert.equal(rows.length, 1);
  const row = rows[0];
  const id = `rp:${createHash('sha256').update(`<resposta-1@mail.corp.com>\nleitor@corp.com`).digest('hex')}`;
  assert.deepEqual(
    { ...row },
    {
      id, context: 'site', email: 'leitor@corp.com', signal: 'email_respondido', source: 'resposta', ref: null, link: null,
      occurred_at: '2026-12-03T15:00:00.000Z', recorded_at: '2026-12-03T15:00:00.000Z', campanha: CAMP, mensagem: ENVIO,
      ua_classe: null,
    },
  );
  assert.ok(!JSON.stringify(rows).includes('assunto'));
});

test('sem destino configurado ou com falha no encaminhamento: lança e não grava', async () => {
  for (const destino of [undefined, '', 'não é email']) {
    const db = banco();
    const { msg, enviados } = mensagem(RESPOSTA);
    await assert.rejects(handleEmail(msg, { CONTACT_FORWARD_TO: destino, FORGET_HMAC_KEY: FORGET_KEY, DB: db }, () => AGORA));
    assert.deepEqual(enviados, []);
    assert.equal(respostas(db).length, 0);
  }
  const db = banco();
  const { msg } = mensagem(RESPOSTA, { falhaForward: true });
  await assert.rejects(handleEmail(msg, { CONTACT_FORWARD_TO: DESTINO, FORGET_HMAC_KEY: FORGET_KEY, DB: db }, () => AGORA));
  assert.equal(respostas(db).length, 0);
});

test('falha no registro não impede o encaminhamento nem lança, e o log não leva o email', async () => {
  for (const re of [/SELECT mensagem/, /INSERT INTO engagement_events/, /heating_optout|SELECT 1 AS n/]) {
    const db = banco(re);
    const { msg, enviados } = mensagem(RESPOSTA);
    const erros: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { erros.push(a.join(' ')); };
    try {
      const r = await handleEmail(msg, { CONTACT_FORWARD_TO: DESTINO, FORGET_HMAC_KEY: FORGET_KEY, DB: db }, () => AGORA);
      assert.equal(r, 'falha_registro', String(re));
    } finally {
      console.error = orig;
    }
    assert.deepEqual(enviados, [DESTINO]);
    assert.ok(erros.length > 0 && !erros.join(' ').includes('@'), String(re));
  }
});

test('resposta automática ou de lista não conta (mas é encaminhada)', async () => {
  const casos: Array<[Record<string, string>, boolean]> = [
    [{ 'auto-submitted': 'auto-replied' }, true],
    [{ 'auto-submitted': 'Auto-Generated' }, true],
    [{ 'auto-submitted': 'no' }, false],
    [{ 'auto-submitted': ' NO ' }, false],
    [{ precedence: 'bulk' }, true],
    [{ precedence: 'auto_reply' }, true],
    [{ precedence: 'list' }, true],
    [{ precedence: 'junk' }, true],
    [{ precedence: 'first-class' }, false],
    [{ 'x-autoreply': 'yes' }, true],
    [{ 'x-autorespond': 'x' }, true],
    [{ 'list-id': '<lista.corp.com>' }, true],
    [{}, false],
  ];
  for (const [h, auto] of casos) {
    assert.equal(respostaAutomatica(new Headers(h)), auto, JSON.stringify(h));
    const db = banco();
    const { msg, enviados } = mensagem({ ...RESPOSTA, ...h });
    const r = await handleEmail(msg, { CONTACT_FORWARD_TO: DESTINO, FORGET_HMAC_KEY: FORGET_KEY, DB: db }, () => AGORA);
    assert.equal(r, auto ? 'resposta_automatica' : 'gravado', JSON.stringify(h));
    assert.deepEqual(enviados, [DESTINO]);
  }
});

test('exige envio registrado pelo webhook e recusa curso destinado a outro remetente', async () => {
  const env = (db: ReturnType<typeof d1>) => ({ CONTACT_FORWARD_TO: DESTINO, FORGET_HMAC_KEY: FORGET_KEY, DB: db });
  const casos: Array<[Record<string, string>, string]> = [
    [{ 'in-reply-to': '', references: '' }, 'nao_responde_envio'],                       // email novo para o contato
    [{ 'in-reply-to': '<desconhecido@x.com>', references: '<desconhecido@x.com>' }, 'nao_responde_envio'],
    [{ 'in-reply-to': '<curso-1@ses>', references: '<curso-1@ses>' }, 'nao_responde_envio'], // outro destinatário
    [{ 'in-reply-to': 'sem colchetes@x.com', references: '' }, 'nao_responde_envio'],
    [{ 'in-reply-to': '<so-em-resposta@x.com>', references: '' }, 'nao_responde_envio'],  // só numa linha de outra origem
  ];
  for (const [h, esperado] of casos) {
    const db = banco();
    const { msg } = mensagem({ ...RESPOSTA, ...h });
    assert.equal(await handleEmail(msg, env(db), () => AGORA), esperado, JSON.stringify(h));
    assert.equal(respostas(db).length, 0);
  }
  // Só em References (cliente que não manda In-Reply-To), depois de outros ids: casa; sem campanha conhecida grava nulo.
  const db = banco();
  const { msg } = mensagem({ ...RESPOSTA, 'in-reply-to': '', references: `<a@x.com> <b@y.com> ${ENVIO2}` });
  assert.equal(await handleEmail(msg, env(db), () => AGORA), 'gravado');
  assert.deepEqual([respostas(db)[0].mensagem, respostas(db)[0].campanha], [ENVIO2, null]);
  // Entre linhas do mesmo envio, prefere a que tem campanha.
  const db2 = banco();
  const { msg: m2 } = mensagem(RESPOSTA);
  await handleEmail(m2, env(db2), () => AGORA);
  assert.equal(respostas(db2)[0].campanha, CAMP);
});

test('remetente inválido não grava; oposição não grava; mesma resposta duas vezes grava uma', async () => {
  const env = (db: ReturnType<typeof d1>) => ({ CONTACT_FORWARD_TO: DESTINO, FORGET_HMAC_KEY: FORGET_KEY, DB: db });
  for (const from of ['', 'a@x.com, b@y.com', 'a@x.com,b@y.com', 'Nome <a@x.com> extra', 'Nome <<a@x.com>>', 'Nome <a@x.com>>',
    'Nome <a@x.com> <b@y.com>', 'sem arroba']) {
    const db = banco();
    const { msg } = mensagem({ ...RESPOSTA, from });
    assert.equal(await handleEmail(msg, env(db), () => AGORA), 'sem_remetente', from);
  }
  const db = banco();
  db.raw.prepare("INSERT INTO heating_optout (email_hmac, opted_out_at) VALUES (?, '2026-12-01T00:00:00.000Z')")
    .run(await heatingOptoutHmac('leitor@corp.com', FORGET_KEY));
  assert.equal(await handleEmail(mensagem(RESPOSTA).msg, env(db), () => AGORA), 'com_oposicao');
  assert.equal(respostas(db).length, 0);
  const db2 = banco();
  assert.equal(await handleEmail(mensagem(RESPOSTA).msg, env(db2), () => AGORA), 'gravado');
  assert.equal(await handleEmail(mensagem(RESPOSTA).msg, env(db2), () => AGORA + 1000), 'ja_gravado');
  // Sem Message-ID próprio: a chave usa Date + primeiro Message-ID citado (mesma resposta reentregue = mesma chave).
  const semId = { ...RESPOSTA, 'message-id': '' };
  const db3 = banco();
  assert.equal(await handleEmail(mensagem(semId).msg, env(db3), () => AGORA), 'gravado');
  assert.equal(await handleEmail(mensagem(semId).msg, env(db3), () => AGORA), 'ja_gravado');
  assert.equal(await handleEmail(mensagem({ ...semId, date: 'Thu, 04 Dec 2026 09:00:00 -0300' }).msg, env(db3), () => AGORA), 'gravado');
  assert.equal(respostas(db3).length, 2);
});

test('site: In-Reply-To precede References mesmo sem campanha e com resposta de outro endereço', async () => {
  const db = banco();
  const { msg } = mensagem({ ...RESPOSTA, 'in-reply-to': ENVIO2, references: `${ENVIO} ${ENVIO2}` });
  assert.equal(await handleEmail(msg, { CONTACT_FORWARD_TO: DESTINO, FORGET_HMAC_KEY: FORGET_KEY, DB: db }, () => AGORA), 'gravado');
  const [r] = respostas(db);
  assert.deepEqual([r.mensagem, r.campanha, r.email], [ENVIO2, null, 'leitor@corp.com']);
});

test('instante gravado é o da chegada, lido antes do encaminhamento', async () => {
  const db = banco();
  let t = AGORA;
  const { msg } = mensagem(RESPOSTA);
  const lento = { ...msg, forward: async () => { t += 5000; } } as EmailMensagem; // o relógio anda durante o encaminhamento
  await handleEmail(lento, { CONTACT_FORWARD_TO: DESTINO, FORGET_HMAC_KEY: FORGET_KEY, DB: db }, () => t);
  assert.equal(respostas(db)[0].occurred_at, '2026-12-03T15:00:00.000Z');
});

test('remetente nulo, aviso de entrega e cabeçalhos repetidos contam como automáticos', async () => {
  assert.equal(respostaAutomatica(new Headers({}), ''), true);
  assert.equal(respostaAutomatica(new Headers({}), '<>'), true);
  assert.equal(respostaAutomatica(new Headers({}), ' <> '), true);
  assert.equal(respostaAutomatica(new Headers({}), 'leitor@corp.com'), false);
  assert.equal(respostaAutomatica(new Headers({ 'content-type': 'multipart/report; report-type=disposition-notification' })), true);
  assert.equal(respostaAutomatica(new Headers({ 'content-type': 'multipart/alternative; boundary=x' })), false);
  const h = new Headers();
  h.append('precedence', 'first-class');
  h.append('precedence', 'bulk');
  assert.equal(respostaAutomatica(h), true);
  const a = new Headers();
  a.append('auto-submitted', 'no');
  a.append('auto-submitted', 'auto-replied');
  assert.equal(respostaAutomatica(a), true);
  assert.equal(respostaAutomatica(new Headers({ precedence: 'auto-reply' })), true);
  const nn = new Headers();
  nn.append('auto-submitted', 'no');
  nn.append('auto-submitted', 'no');
  assert.equal(respostaAutomatica(nn), false);
  // Pelo Worker: envelope nulo não grava, mas encaminha.
  const db = banco();
  const { msg, enviados } = mensagem(RESPOSTA);
  const nulo = { ...msg, from: '<>' } as EmailMensagem;
  assert.equal(await handleEmail(nulo, { CONTACT_FORWARD_TO: DESTINO, FORGET_HMAC_KEY: FORGET_KEY, DB: db }, () => AGORA), 'resposta_automatica');
  assert.deepEqual(enviados, [DESTINO]);
});

test('parsers de cabeçalho', () => {
  for (const ruim of ['a@x.com, Nome <b@y.com>', 'a@x.com <b@y.com>', 'a@x.com; Nome <b@y.com>', 'a@x.com, <b@y.com>',
    'Grupo; Nome <b@y.com>', 'Nome <> <b@y.com>']) {
    assert.equal(remetenteDe(ruim), null, ruim);
  }
  assert.equal(remetenteDe('<b@y.com>'), 'b@y.com');
  assert.equal(remetenteDe('"Leitor, Atento" <b@y.com>'), null); // vírgula no nome: recusado (conservador)
  assert.equal(remetenteDe('Leitor Atento <b@y.com>'), 'b@y.com');
  assert.deepEqual(idsRespondidos(new Headers({ references: '<@> <a@> <@a> <<a@b>> <a@b> <ab@cd.e>' })), ['<a@b>', '<ab@cd.e>']);
  assert.equal(remetenteDe('Leitor <Leitor@Corp.com>'), 'leitor@corp.com');
  assert.equal(remetenteDe(' leitor@corp.com '), 'leitor@corp.com');
  assert.equal(remetenteDe(null), null);
  const muitos = Array.from({ length: 25 }, (_, i) => `<id${i}@x.com>`).join(' ');
  assert.equal(idsRespondidos(new Headers({ references: muitos })).length, 20);
  assert.deepEqual(idsRespondidos(new Headers({ 'in-reply-to': '<b@x.com>', references: '<a@x.com> <b@x.com>' })),
    ['<b@x.com>', '<a@x.com>']);
  assert.deepEqual(idsRespondidos(new Headers({ references: '<semarroba> <a@x.com>' })), ['<a@x.com>']);
  const id300 = `<${'a'.repeat(292)}@x.com>`;
  assert.equal(id300.length, 300);
  assert.deepEqual(idsRespondidos(new Headers({ references: id300 })), [id300]);
  assert.deepEqual(idsRespondidos(new Headers({ references: `<${'a'.repeat(293)}@x.com>` })), []);
});

test('Message-ID próprio fora do formato cai na chave de Date + envio citado', async () => {
  const env = (db: ReturnType<typeof d1>) => ({ CONTACT_FORWARD_TO: DESTINO, FORGET_HMAC_KEY: FORGET_KEY, DB: db });
  const longo = (n: number) => `<${'a'.repeat(n - 8)}@x.com>`;
  assert.equal(longo(301).length, 301);
  for (const [ruim1, ruim2] of [[longo(301), longo(302)], ['<a<b@x.com>', '<a<c@x.com>'], ['<@a.com>', '<@b.com>'], ['<a@>', '<b@>']]) {
    const db = banco();
    assert.equal(await handleEmail(mensagem({ ...RESPOSTA, 'message-id': ruim1 }).msg, env(db), () => AGORA), 'gravado', ruim1);
    assert.equal(await handleEmail(mensagem({ ...RESPOSTA, 'message-id': ruim2 }).msg, env(db), () => AGORA), 'ja_gravado', ruim2);
  }
  // No limite (300) o próprio id vale: dois ids diferentes, duas linhas.
  const db = banco();
  assert.equal(await handleEmail(mensagem({ ...RESPOSTA, 'message-id': longo(300) }).msg, env(db), () => AGORA), 'gravado');
  assert.equal(await handleEmail(mensagem({ ...RESPOSTA, 'message-id': `<${'b'.repeat(292)}@x.com>` }).msg, env(db), () => AGORA), 'gravado');
});

test('registrarResposta isolado e entrada `email` do Worker ligada ao handleEmail', async () => {
  const db = banco();
  assert.equal(await registrarResposta(mensagem(RESPOSTA).msg, { FORGET_HMAC_KEY: FORGET_KEY, DB: db }, AGORA), 'gravado');
  const db2 = banco();
  const { msg, enviados } = mensagem(RESPOSTA);
  const env = { CONTACT_FORWARD_TO: DESTINO, FORGET_HMAC_KEY: FORGET_KEY, DB: db2 } as never;
  await entrypoint().email(msg, env);
  assert.deepEqual(enviados, [DESTINO]);
  assert.equal(respostas(db2).length, 1);
});

const CURSO = '<curso-1@ses>';
const ALUNO = 'aluno@corp.com';
const respostaCurso = { ...RESPOSTA, from: 'Aluno <Aluno@Corp.com>', 'in-reply-to': CURSO, references: CURSO };
const config = (db: ReturnType<typeof banco>) => ({ CONTACT_FORWARD_TO: DESTINO, FORGET_HMAC_KEY: FORGET_KEY, DB: db });

for (const [colisao, email, ref, campanha] of [
  ['destinatário', 'outro@corp.com', 'em-1', null],
  ['ref', 'leitor@corp.com', 'em-2', null],
  ['campanha', 'leitor@corp.com', 'em-1', '92aa9b2d-198c-423b-a15e-e59f3d0bb79e'],
] as const) {
  test(`#321: site encaminha sem gravar quando há colisão de ${colisao} no Message-ID escolhido`, async () => {
    const db = banco();
    // O conflito aparece logo antes do INSERT, depois de qualquer consulta prévia.
    const prepare = db.prepare;
    db.prepare = sql => {
      if (/INSERT INTO engagement_events/.test(sql)) {
        db.raw.prepare("UPDATE engagement_events SET email=?, ref=?, campanha=? WHERE id='rs:2'").run(email, ref, campanha);
      }
      return prepare(sql);
    };
    // Mesmo com outro envio válido em References, não há substituição do envio ambíguo.
    for (const headers of [RESPOSTA, { ...RESPOSTA, references: ENVIO2 }, { ...RESPOSTA, 'in-reply-to': '' }]) {
      const { msg, enviados } = mensagem(headers);
      const resultado = await handleEmail(msg, config(db), () => AGORA);
      assert.deepEqual(enviados, [DESTINO]);
      assert.deepEqual([resultado, respostas(db).length], ['nao_responde_envio', 0]);
    }
  });
}

test('#321: ambas as rotas encaminham. O envio original identifica o curso, inclusive em contact e em References', async () => {
  for (const to of ['contact@guifav.dev', 'cursos@guifav.dev']) {
    const db = banco();
    const { msg, enviados } = mensagem({ ...respostaCurso, 'in-reply-to': '', references: '<outra@teste> ' + CURSO });
    await entrypoint().email({ ...msg, to }, config(db) as never);
    assert.deepEqual(enviados, [DESTINO]);
    const [r] = respostas(db);
    assert.ok(r);
    assert.deepEqual([r.context, r.email, r.mensagem, r.source, r.campanha, r.ref, r.link, r.ua_classe],
      ['curso:' + CHATGPT, ALUNO, CURSO, 'resposta', null, null, null, null]);
    assert.doesNotMatch(JSON.stringify(r), /assunto|resposta-1|bounce\+srs|gui@|outra@/);
  }
  const db = banco();
  assert.equal(await handleEmail({ ...mensagem(RESPOSTA).msg, to: 'cursos@guifav.dev' }, config(db), () => AGORA), 'gravado');
  assert.equal(respostas(db)[0].context, 'site');
});

test('#321: falha no encaminhamento não expõe destino, não consulta o banco nem registra', async () => {
  const db = banco();
  let consultas = 0;
  const prepare = db.prepare;
  db.prepare = sql => { consultas++; return prepare(sql); };
  const { msg } = mensagem(respostaCurso);
  await assert.rejects(handleEmail({ ...msg, to: 'cursos@guifav.dev',
    forward: async destino => { throw new Error('erro privado ' + destino); },
  }, config(db), () => AGORA), (e: Error) => !e.message.includes('privado') && !e.message.includes(DESTINO));
  assert.equal(consultas, 0);
  assert.equal(respostas(db).length, 0);
});

test('#321: sem vínculo único, remetente divergente ou automática, só encaminha', async () => {
  for (const h of [
    { 'in-reply-to': '', references: '' }, { from: 'outro@corp.com' }, { 'auto-submitted': 'auto-replied' },
    { 'in-reply-to': CURSO, references: ENVIO }, { 'in-reply-to': ENVIO, references: CURSO },
    { 'in-reply-to': '', references: CURSO + ' ' + ENVIO },
    { 'in-reply-to': CURSO, references: Array.from({ length: 19 }, (_, i) => `<r${i}@teste>`).join(' ') + ' ' + ENVIO },
  ]) {
    const db = banco();
    const { msg, enviados } = mensagem({ ...respostaCurso, ...h });
    await handleEmail({ ...msg, to: 'cursos@guifav.dev' }, config(db), () => AGORA);
    assert.deepEqual(enviados, [DESTINO]);
    assert.equal(respostas(db).length, 0, JSON.stringify(h));
  }
});

test('#321: linhas de um único envio são prova suficiente. Colisão de envio, contexto ou destinatário é ambígua', async () => {
  for (const [contexto, email, ref, esperado] of [
    ['curso:' + CHATGPT, ALUNO, 'em-3', 'gravado'], ['curso:' + CHATGPT, ALUNO, 'em-4', 'nao_responde_envio'],
    ['curso:' + CHATGPT, 'outro@corp.com', 'em-3', 'nao_responde_envio'], ['site', ALUNO, 'em-3', 'nao_responde_envio'],
    ['curso:outro', ALUNO, 'em-3', 'nao_responde_envio'],
  ]) {
    const db = banco();
    db.raw.prepare(`INSERT INTO engagement_events (id,context,email,signal,source,ref,occurred_at,recorded_at,campanha,mensagem)
      SELECT 'rs:5',?,?,'email_aberto','resend',?,occurred_at,recorded_at,?,mensagem FROM engagement_events WHERE id='rs:4'`)
      .run(contexto, email, ref, CAMP);
    assert.equal(await handleEmail(mensagem(respostaCurso).msg, config(db), () => AGORA), esperado);
    if (esperado === 'gravado') assert.equal(respostas(db)[0].campanha, CAMP);
    else assert.equal(respostas(db).length, 0);
  }
});

test('#321: concorrência entre rotas grava só uma resposta, preservando o endereço adicional do envio', async () => {
  const db = banco();
  db.raw.prepare('INSERT INTO conta_email(email,principal,confirmado_em) VALUES (?,?,?)')
    .run(ALUNO, 'principal@corp.com', new Date(AGORA).toISOString());
  const { msg, enviados } = mensagem(respostaCurso);
  const resultados = await Promise.all(['contact@guifav.dev', 'cursos@guifav.dev'].map(to =>
    handleEmail({ ...msg, to }, config(db), () => AGORA)));
  assert.deepEqual(resultados.sort(), ['gravado', 'ja_gravado']);
  assert.deepEqual(enviados, [DESTINO, DESTINO]);
  assert.deepEqual(respostas(db).map(r => r.email), [ALUNO]);
});

test('#321: oposição, esquecimento ou perda do vínculo antes do INSERT vencem a corrida', async () => {
  for (const caso of ['oposicao', 'esquecido', 'apagado', 'conflito']) {
    const db = banco();
    const env = config(db);
    const guard = await guardaCurso(ALUNO, env);
    const hmac = await heatingOptoutHmac(ALUNO, FORGET_KEY);
    const prepare = db.prepare;
    let interceptou = false;
    db.prepare = sql => {
      if (/INSERT INTO engagement_events/.test(sql)) {
        interceptou = true;
        const agora = new Date(AGORA).toISOString();
        if (caso === 'oposicao') db.raw.prepare('INSERT INTO heating_optout VALUES (?,?)').run(hmac, agora);
        if (caso === 'esquecido') db.raw.prepare('INSERT INTO curso_esquecido VALUES (?,?,?)').run(...guard, agora);
        if (caso === 'apagado') db.raw.exec("DELETE FROM engagement_events WHERE id='rs:4'");
        if (caso === 'conflito') db.raw.prepare("UPDATE engagement_events SET mensagem=? WHERE id='rs:1'").run(CURSO);
      }
      return prepare(sql);
    };
    const { msg, enviados } = mensagem(respostaCurso);
    const resultado = await handleEmail(msg, env, () => AGORA);
    assert.ok(interceptou);
    assert.notEqual(resultado, 'falha_registro');
    assert.deepEqual(enviados, [DESTINO]);
    assert.equal(respostas(db).length, 0, caso);
  }
});

test('migração 0021 sobre linhas da 0020: todas as colunas e os índices preservados', () => {
  const db = new DatabaseSync(':memory:');
  const dir = new URL('../../admin/migrations/', import.meta.url);
  const arqs = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of arqs.filter((f) => f < '0021')) db.exec(readFileSync(new URL(f, dir), 'utf-8'));
  db.prepare(`INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at, link, campanha,
    mensagem, ua_classe) VALUES ('rs:x', 'site', 'a@b.com', 'email_clicado', 'resend', 'em-1', '2026-12-01T00:00:00.000Z',
    '2026-12-01T00:00:01.000Z', 'https://guifav.dev/ferramentas/', ?, '<m@ses>', 'navegador')`).run(CAMP);
  const antes = db.prepare('SELECT * FROM engagement_events').all();
  const indices = (d: DatabaseSync) => (d.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'engagement_events' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  const idxAntes = indices(db);
  db.exec(readFileSync(new URL('0021_email_respondido.sql', dir), 'utf-8'));
  assert.deepEqual(db.prepare('SELECT * FROM engagement_events').all(), antes);
  assert.deepEqual(indices(db), idxAntes);
  assert.equal(idxAntes.length, 6);
});

test('migração 0021: sinal e origem novos aceitos, valores antigos continuam, valor desconhecido recusado', () => {
  const db = d1();
  const ins = db.raw.prepare(
    "INSERT INTO engagement_events (id, context, email, signal, source, occurred_at, recorded_at) VALUES (?, 'site', 'a@b.com', ?, ?, '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:00.000Z')",
  );
  ins.run('x1', 'email_respondido', 'resposta');
  ins.run('x2', 'email_bounce', 'resend');
  assert.throws(() => ins.run('x3', 'email_respondidoo', 'resposta'));
  assert.throws(() => ins.run('x4', 'email_respondido', 'email'));
});
