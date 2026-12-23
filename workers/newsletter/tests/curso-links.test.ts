import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { entradaCurso, saidaCurso, validarEntrada, validarSaida } from '../src/curso-links.ts';
import { cursoEmail, confirmacaoCurso, payloadCurso, referenciaAula, MODELOS, AULAS, CURSO_URL, type Modelo } from '../src/curso-email.ts';
import * as v1 from '../src/curso-email-v1.ts';
import { parseOrigem } from '../src/origem.ts';
import { signLink, TTL_MS } from '../src/token.ts';
import programa from '../../../dados/chatgpt-no-dia-a-dia.json' with { type: 'json' };

const email = 'a+curso@example.org';
const secrets = { CONFIRM_SECRET: randomBytes(32).toString('hex'), DRIP_HMAC_SECRET: randomBytes(32).toString('hex') };
const now = Date.UTC(2026, 11, 16);
const origem = parseOrigem(new URLSearchParams('origem_canal=busca&origem_fonte=google'));

test('sair do curso com assinatura nova ou antiga, somente para o mesmo endereço', async () => {
  const old = createHmac('sha256', secrets.DRIP_HMAC_SECRET).update('unsub:' + email).digest('hex');
  for (const params of [new URLSearchParams({ email, token: old }), new URLSearchParams(await saidaCurso(email, secrets.CONFIRM_SECRET))]) {
    assert.equal(await validarSaida(params, secrets), email);
    assert.equal(await validarEntrada(params, secrets.CONFIRM_SECRET, now), null);
    params.set('email', 'b@example.org');
    assert.equal(await validarSaida(params, secrets), null);
  }
  const session = createHmac('sha256', secrets.DRIP_HMAC_SECRET).update('session:' + email).digest('hex');
  assert.equal(await validarSaida(new URLSearchParams({ email, token: session }), secrets), null);
});

test('confirmação só para o curso, origem assinada e expiração em 48 horas', async () => {
  const params = new URLSearchParams(await entradaCurso(email, secrets.CONFIRM_SECRET, now, origem));
  assert.deepEqual(await validarEntrada(params, secrets.CONFIRM_SECRET, now + TTL_MS - 1), { email, issued: now, origem });
  assert.equal(await validarEntrada(params, secrets.CONFIRM_SECRET, now + TTL_MS), null);
  assert.equal(await validarSaida(params, secrets), null);
  const newsletter = new URLSearchParams(await signLink(email, now, secrets.CONFIRM_SECRET, origem));
  assert.equal(await validarEntrada(newsletter, secrets.CONFIRM_SECRET, now), null);
  params.set('o', 'direto~~~~~');
  assert.equal(await validarEntrada(params, secrets.CONFIRM_SECRET, now), null);
});

const sair = CURSO_URL + 'unsubscribe/?email=teste&token=exemplo';
const confirmar = CURSO_URL + 'confirmar/#pedido';
const modelos = () => [
  ...MODELOS.map(tipo => cursoEmail(tipo, 1, tipo === 'conclusao' ? 31 : 1, sair, 2)),
  confirmacaoCurso(confirmar, sair),
];
type Dia = { aula: number; id: string; title: string; subtitle: string; rule: string; weekdayLabel: string; durationMinutes: number };
const dias = programa.weeks.flatMap<Dia>(w => w.days);
const escapar = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');

function equivalentes({html, text}: ReturnType<typeof cursoEmail>) {
  const decodificar = (s: string) => s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'").replaceAll('&amp;', '&');
  const visivel = decodificar(html.split('<body')[1].replace(/^[^>]*>/, '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ').trim();
  const simples = text.replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim();
  assert.equal(visivel, simples);
  assert.ok(JSON.stringify([...html.matchAll(/href="([^"]+)"/g)].map(m => decodificar(m[1]))) ===
    JSON.stringify(text.match(/https?:\/\/\S+/g)), 'destinos diferentes entre os dois formatos');
  return simples;
}

const tempo = /\d+\s*min(?:utos?)?\b/i;
function conferirTempo(m: ReturnType<typeof cursoEmail>, destino?: Dia) {
  const linhas = m.text.split('\n\n');
  assert.doesNotMatch(m.subject, tempo);
  const esperado = destino && 'A aula leva ' + destino.durationMinutes + ' min.';
  assert.equal(linhas.filter(p => p === esperado).length, Number(!!destino));
  return linhas.slice(2, -7).filter(p => p !== esperado);
}

test('#321 os 31 dias públicos têm assunto específico, título intacto e botão do mesmo dia', () => {
  assert.equal(dias.length, 31);
  for (const d of dias) {
    for (const tipo of MODELOS) {
      if (tipo === 'conclusao') continue;
      const feita = dias[d.aula === 1 ? 1 : 0];
      const m = tipo === 'aula' ? cursoEmail(tipo, feita.aula, 1, sair, d.aula)
        : cursoEmail(tipo, d.aula, tipo === 'nudge' ? null : d.aula - 1, sair);
      const assunto = tipo === 'aula' ? feita : d;
      assert.ok(m.subject.includes(assunto.weekdayLabel), tipo);
      // No primeiro email o título vai para o corpo, conferido logo abaixo.
      if (tipo !== 'boas-vindas') assert.ok(m.subject.includes(assunto.title), tipo);
      const visivel = equivalentes(m);
      conferirTempo(m, d);
      assert.ok(visivel.includes(d.title) && m.html.includes(escapar(d.title)));
      const botao = m.html.match(/<a [^>]*>([^<]+)<\/a>/)![1];
      assert.ok(botao.endsWith(d.weekdayLabel) && m.text.includes(botao));
      assert.doesNotMatch(visivel, /\baula \d+\b|\bDia 31\b|\b(boas?[- ]vind[oa]s?|bem[- ]vind[oa]|alun[oa])\b/i);
      assert.doesNotMatch(visivel, /[—–]/);
    }
  }
});

// Recarrega só o módulo que monta AULAS a partir do JSON em memória.
async function cursoComFixture(semanas: typeof programa.weeks, nome: string): Promise<typeof import('../src/curso-email.ts')> {
  const originais = programa.weeks;
  try {
    programa.weeks = semanas;
    return await import(new URL('../src/curso-email.ts?' + nome, import.meta.url).href);
  } finally {
    programa.weeks = originais;
  }
}

test('#321 os sete modelos usam a duração do destino mesmo com o JSON em ordem inversa', async () => {
  const semanas = structuredClone(programa.weeks).reverse();
  for (const semana of semanas) {
    for (const dia of semana.days.reverse()) Object.assign(dia, { durationMinutes: 100 + dia.aula });
  }
  const curso = await cursoComFixture(semanas, 'duracoes');
  assert.deepEqual(curso.AULAS.map(d => d.id), dias.map(d => d.id));
  for (const destino of semanas.flatMap<Dia>(w => w.days)) {
    for (const tipo of MODELOS.slice(0, 7)) {
      const marcada = destino.aula === 24 ? 1 : 24;
      const m = curso.cursoEmail(tipo, marcada, 1, sair, destino.aula);
      equivalentes(m);
      conferirTempo(m, destino);
      assert.ok(m.text.includes(CURSO_URL + 'dia/' + destino.id + '/'));
    }
  }
  for (const m of [curso.confirmacaoCurso(confirmar, sair), curso.cursoEmail('conclusao', 31, 31, sair)]) {
    equivalentes(m);
    conferirTempo(m);
  }
});

test('#321 títulos com pontuação e caracteres especiais são texto em assunto, HTML e versão simples', () => {
  const originais = AULAS.slice(0, 2).map(d => d.titulo);
  try {
    AULAS[0].titulo = `Origem — "A" & <exemplo> d'água`;
    AULAS[1].titulo = 'Destino: 1 < 2 & 3 > 2';
    const m = cursoEmail('aula', 1, 1, sair, 2);
    assert.ok(m.subject.includes(AULAS[0].titulo));
    assert.ok(m.html.includes('<title>' + escapar(m.subject) + '</title>'));
    for (const d of AULAS.slice(0, 2)) {
      assert.ok(m.text.includes(d.titulo) && m.html.includes(escapar(d.titulo)) && !m.html.includes(d.titulo));
    }
    equivalentes(m);
  } finally {
    originais.forEach((titulo, n) => AULAS[n].titulo = titulo);
  }
});

test('boas-vindas e diário levam a chamada e a regra da aula, com o tempo e o botão do mesmo dia', () => {
  for (const d of dias) {
    for (const tipo of ['boas-vindas', 'nudge'] as const) {
      const ref = referenciaAula(tipo, d.aula, d.aula);
      assert.deepEqual(ref, { id: d.id, dados: {
        dia: d.weekdayLabel, titulo: d.title, durationMinutes: d.durationMinutes, orientacao: d.subtitle, regra: d.rule,
      } });
      // A coluna dados_aula aceita até 2048 caracteres.
      assert.ok(JSON.stringify(ref.dados).length <= 2048);
      const m = cursoEmail(tipo, d.aula, null, sair);
      equivalentes(m);
      const corpo = conferirTempo(m, d);
      if (tipo === 'boas-vindas') assert.equal(corpo[1], `Comece por ${d.weekdayLabel} · ${d.title}.`);
      assert.deepEqual(tipo === 'boas-vindas' ? corpo.slice(2) : corpo, [d.subtitle, 'A regra de hoje · ' + d.rule]);
      assert.ok(m.text.includes(CURSO_URL + 'dia/' + d.id + '/'));
    }
  }
});

test('#321 cada dica da Semana 4 acompanha uma edição no catálogo, sem alterar envios já reservados', async () => {
  const semanas = structuredClone(programa.weeks);
  for (const d of semanas[3].days) d.subtitle = 'Chamada nova do ' + d.weekdayLabel + '.';
  const curso = await cursoComFixture(semanas, 'semana-4');
  for (const d of semanas[3].days) {
    for (const tipo of ['boas-vindas', 'nudge'] as const) {
      const ref = referenciaAula(tipo, d.aula, d.aula);
      const anterior = cursoEmail(tipo, d.aula, null, sair, d.aula, ref);
      assert.deepEqual(curso.cursoEmail(tipo, d.aula, null, sair, d.aula, ref), anterior);
      const nova = curso.cursoEmail(tipo, d.aula, null, sair);
      assert.ok(equivalentes(nova).includes(d.subtitle), d.id);
      assert.ok(!equivalentes(anterior).includes(d.subtitle));
    }
  }
});

test('#321 as referências gravadas pela versão 1 mantêm as orientações anteriores', () => {
  for (const ref of [
    { id: 'week-2-day-9', dados: { dia: 'Dia 9', titulo: 'Sobre você', orientacao: 'Escreva o Sobre Mim no papel da personagem.' } },
    { id: 'week-2-day-14', dados: { dia: 'Dia 14', titulo: 'Auditoria de contexto', orientacao: 'Compare a pauta com as notas da Lia.' } },
  ]) {
    const { aula } = dias.find(d => d.id === ref.id)!;
    for (const tipo of ['boas-vindas', 'nudge'] as const) {
      const m = v1.cursoEmail(tipo, aula, null, sair, aula, ref);
      const visivel = equivalentes(m);
      assert.ok(visivel.includes(ref.dados.titulo) && visivel.includes(ref.dados.orientacao));
      assert.doesNotMatch(visivel, tempo);
      assert.ok(m.text.includes(CURSO_URL + 'dia/' + ref.id + '/'));
    }
  }
});

test('#321 novos emails sem aviso, inclusive entre aulas da Semana 3 fora de ordem', () => {
  for (const d of dias) {
    for (const tipo of MODELOS.slice(0, 7)) {
      const feita = dias[d.aula === 16 ? 20 : 15];
      const m = tipo === 'aula' ? cursoEmail(tipo, feita.aula, 1, sair, d.aula)
        : cursoEmail(tipo, d.aula, 0, sair);
      if (tipo === 'aula') assert.equal(m.subject, 'Aula concluída · ' + feita.weekdayLabel + ' · ' + feita.title);
      equivalentes(m);
      for (const parte of [m.html, m.text]) {
        assert.ok(parte.includes(CURSO_URL + 'dia/' + d.id + '/'));
        assert.doesNotMatch(parte, /\bGPTs?\b|em atualização|Plugin Creator/i);
      }
    }
  }
});

test('#321 a ressalva e o título anterior permanecem nas referências antigas de todos os modelos com destino', () => {
  for (const tipo of MODELOS.slice(0, 7)) {
    const ref = v1.referenciaAula(tipo, 24, 16);
    delete ref.dados.durationMinutes;
    Object.assign(ref.dados, { aviso: true, titulo: 'GPT Preparador de 1:1' });
    const m = v1.cursoEmail(tipo, 24, 1, sair, 16, ref);
    equivalentes(m);
    assert.doesNotMatch(m.text, tempo);
    for (const parte of [m.html, m.text]) {
      assert.match(parte, /Dia 15 · GPT Preparador de 1:1/);
      assert.match(parte, /em atualização/);
      assert.match(parte, /se .*não encontrar .*GPTs/i);
      assert.match(parte, /roteiro|instruções/i);
      assert.doesNotMatch(parte, /crie (um|seu) GPT/i);
    }
  }
});

test('#321 confirmação explica o pedido e o prazo, sem aula ou exemplo extra', () => {
  const m = confirmacaoCurso(confirmar, sair);
  const texto = equivalentes(m);
  assert.match(texto, /pedido/i);
  assert.match(texto, /48 horas/);
  assert.match(texto, /ignorar/i);
  assert.doesNotMatch(texto, /fictíci|invente|exemplo|exercício|Dia \d/i);
});

test('#321 conclusão oferece compartilhamento voluntário só da URL pública e Expert Insights', () => {
  const m = cursoEmail('conclusao', 31, 31, sair);
  const texto = equivalentes(m);
  conferirTempo(m);
  assert.doesNotMatch(m.text, /\/dia\/|Abrir a aula/);
  assert.match(texto, /31 aulas/);
  assert.match(texto, /se o curso ajudou/i);
  assert.match(texto, /Expert Insights/);
  assert.doesNotMatch(texto, /fiz|fez todos|eu gosto|eu uso|exercício/i);
  const links = [...m.html.matchAll(/href="([^"]+)".*?>([^<]+)<\/a>/g)];
  for (const [nome, base] of [['LinkedIn','https://www.linkedin.com/sharing/share-offsite/'], ['X','https://x.com/intent/tweet']]) {
    const link = links.find(l => l[2].endsWith(nome));
    assert.ok(link);
    assert.ok(link[1] === base + '?url=' + encodeURIComponent(CURSO_URL));
  }
  assert.ok(m.text.includes('https://guifav.dev/blog/assinar/'));
});

test('#321 todos os nove rodapés têm descadastro explícito, maior, com cor própria e sublinhado', () => {
  assert.equal(modelos().length, 9);
  const pequenos = modelos().filter(({html}) => /font-size:\s*13px/.test(html));
  assert.equal(pequenos.length, 0);
  for (const {html, text} of modelos()) {
    assert.match(html, /name="viewport" content="width=device-width/);
    assert.ok([...html.matchAll(/font-size:\s*(\d+)px/g)].every(m => Number(m[1]) >= 16));
    assert.doesNotMatch(html, /(?:min-width|(?<!max-)width):\s*\d+px|<script|<img/i);
    const [link] = [...html.matchAll(/<a [^>]+>[^<]+<\/a>/g)].filter(m => m[0].includes(sair.replace('&', '&amp;')));
    assert.ok(link);
    assert.match(link[0], /descadastr/i);
    assert.match(link[0], /text-decoration:\s*underline/);
    assert.match(link[0], /color:\s*#[\da-f]{6}/i);
    assert.ok(Number(link[0].match(/font-size:\s*(\d+)px/)?.[1]) > 16);
    assert.ok(text.includes(sair));
    assert.match(text, /descadastr/i);
  }
});

test('#321 todos os CTAs de continuidade abrem a aula pendente em HTML e texto', () => {
  const mensagens = modelos().slice(0, 7);
  assert.equal(mensagens.filter(m => m.html.includes('href="' + CURSO_URL + '"')).length, 0);
  for (const dia of AULAS) {
    for (const modelo of MODELOS) {
      if (modelo === 'conclusao') continue;
      const m = modelo === 'aula' ? cursoEmail(modelo, dia.aula === 1 ? 2 : 1, 1, sair, dia.aula)
        : cursoEmail(modelo, dia.aula, dia.aula - 1, sair);
      assert.equal(m.html.match(/href="([^"]+)"/)?.[1], dia.url);
      assert.ok(m.text.includes(dia.url));
      if (modelo === 'boas-vindas') assert.ok(m.subject.length <= 50 && /aula|ChatGPT/i.test(m.subject));
    }
  }
});

test('#321 português, equivalência de HTML e texto e validade de 48 horas', () => {
  for (const [n, m] of modelos().entries()) {
    const {subject, text} = m;
    const simples = equivalentes(m);
    conferirTempo(m, n < 7 ? dias[1] : undefined);
    assert.doesNotMatch(subject + ' ' + simples, /[—–]|substack|plataforma|30x10|30 dias|outros alunos|ritmo|sem praticar|abandone|desista/i);
    assert.doesNotMatch(text, /drip\/session/);
  }
  const pedido = confirmacaoCurso(confirmar, sair);
  for (const parte of [pedido.text, pedido.html]) {
    assert.ok(parte.includes(confirmar));
    assert.match(parte, /48 horas/);
  }
  assert.throws(() => cursoEmail('conclusao', 31, 1, sair), RangeError);
});

test('#321 lembretes distintos, progresso neutro, zero e singular com conta', () => {
  const assuntos = new Set();
  for (const tipo of MODELOS.slice(2, 7)) {
    const zero = cursoEmail(tipo, 1, 0, sair);
    const uma = cursoEmail(tipo, 2, 1, sair);
    const duas = cursoEmail(tipo, 3, 2, sair);
    assuntos.add(zero.subject);
    for (const parte of ['html', 'text'] as const) {
      assert.match(zero[parte], /nenhuma aula|sem aulas marcadas/i);
      assert.match(uma[parte], /\b(uma|1) aula\b/i);
      assert.doesNotMatch(uma[parte], /\b1 aulas\b/);
      assert.match(duas[parte], /\b2 aulas\b/i);
      for (const [i, m] of [zero, uma, duas].entries()) assert.ok(m[parte].includes(i + ' de 31'));
    }
  }
  assert.equal(assuntos.size, 5);
});

// Não atualizar o hash para acompanhar um novo layout. Enquanto a versão
// tiver reservas válidas, mantenha o código e o vetor dela no repositório.
test('#321 contrato de bytes da versão 1 independe de títulos e de ids futuros no catálogo', () => {
  const digest = createHash('sha256');
  const registrar = (tipo: Modelo | 'confirmacao', m: ReturnType<typeof cursoEmail>) =>
    digest.update(v1.payloadCurso('teste@example.org', tipo, m, 'saida'));
  registrar('confirmacao', v1.confirmacaoCurso('#confirmar', '#sair'));
  for (const tipo of MODELOS) {
    if (tipo === 'conclusao') registrar(tipo, v1.cursoEmail(tipo, 31, 31, '#sair'));
    else for (let aula = 1; aula <= 31; aula++) {
      const referencia = {id: 'dia-de-teste', dados: {
        dia: 'Dia ' + (aula - 1), titulo: 'Título — "A" & <B>', aviso: aula === 16,
        orientacao: 'Use o exemplo fictício.', concluida: {dia: aula === 1 ? 'Dia 1' : 'Dia 0', titulo: 'Antes'},
      }};
      registrar(tipo, tipo === 'aula' ? v1.cursoEmail(tipo, aula === 1 ? 2 : 1, 1, '#sair', aula, referencia)
        : v1.cursoEmail(tipo, aula, aula - 1, '#sair', aula, referencia));
      if (tipo === 'nudge' || tipo === 'boas-vindas') registrar(tipo, v1.cursoEmail(tipo, aula, null, '#sair', aula, referencia));
    }
  }
  assert.equal(digest.digest('hex'), '9a62f6d90ab4d0719a85860d04ce3394d298c5bfd2c918e017111f8d9af372fd');
});
