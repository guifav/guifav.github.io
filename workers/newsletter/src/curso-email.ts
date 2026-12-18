// #321. Os números de aula são internos. Nos emails, o dia e o título
// seguem o catálogo usado para gerar as páginas do curso.
import { CHATGPT, CURSOS_PROGRESSO, EMAIL_CURSOS } from './curso-estado.ts';
import programa from '../../../dados/chatgpt-no-dia-a-dia.json' with { type: 'json' };

export const CURSO_URL = 'https://guifav.dev/cursos/chatgpt-no-dia-a-dia/';
const urlDia = (id: string) => CURSO_URL + 'dia/' + id + '/';
const total = CURSOS_PROGRESSO[CHATGPT];

// O subtítulo já descreve a atividade em boa parte das aulas. Nos dias
// em que ele antecipa duração ou encerramento, aproveitar a síntese do
// catálogo ou apontar para um passo específico do próprio exercício.
const dicas: Record<string, string> = {
  'week-1-day-0': 'No diagnóstico, escolha sua trilha pelo tipo de tarefa que quer praticar. Pense em uma equipe fictícia para a qual você vai preparar uma reunião ou escrever um resumo semanal.',
  'week-1-day-1': 'Compare os dois textos para a diretoria da empresa fictícia. O que mudou quando você definiu os critérios de um bom status antes de pedir o texto?',
  'week-1-day-2': 'Mantenha o cargo e a empresa fictícios nas duas abas. Qual das sugestões libera duas horas na quarta-feira?',
  'week-1-day-3': 'Compare as duas recomendações. Se a pesquisa estiver disponível, abra uma das fontes e confira se ela sustenta a sugestão.',
  'week-1-day-4': 'No caso fictício da pessoa que vem perdendo prazos, confira a recomendação da IA com as quatro etapas da aula. Qual informação faria você mudar de ideia?',
  'week-1-day-5': 'Leia os dois comunicados sobre a meta de receita da empresa fictícia. Procure no segundo texto uma escolha de linguagem que veio dos três exemplos.',
  'week-2-day-9': 'Para escrever o Sobre Mim, responda no papel da personagem que coordena uma equipe fictícia de produto. Invente um prazo para reduzir a espera dos clientes.',
  'week-3-day-15': 'Compare a pauta sugerida para a reunião com as notas fictícias da Lia. Que pergunta faz sentido à luz do que ela contou?',
  'week-3-day-16': 'Use a semana fictícia de José e Sandra. Confira se o texto para a diretoria distingue as entregas dos riscos e deixa claro o que depende de aprovação.',
  'week-3-day-17': 'Leia o email fictício sobre o atraso de uma contratação. Antes de consultar a crítica, marque o trecho que você reescreveria e compare as duas leituras.',
  'week-3-day-18': 'Na reunião fictícia de planejamento, João interrompe uma apresentação. Ao ler o feedback, veja se dá para separar o que ele fez do impacto que causou.',
  'week-3-day-20': 'Na reunião fictícia com a diretoria, a proposta é pausar um projeto para dar espaço a outro. Que pergunta sobre essa troca você incluiria na pauta?',
  'week-4-day-26': 'Compare as três propostas de apresentação com os relatos das doze semanas e os eventos do trimestre fictício. Qual delas explica melhor o que aconteceu?',
  'week-4-day-27': 'Para ensaiar a demonstração, escolha uma meta da planilha fictícia do curso e mostre onde ela aparece na síntese.',
  'week-4-day-28': 'Escolha uma tarefa do curso e compare os tempos que você anotou. Inclua o tempo de preparação e de revisão na conta.',
  'week-4-day-29': 'Revise os arquivos da pasta de prática. Escolha um roteiro para manter e confira se ele aparece no plano de manutenção.',
};

export const AULAS = programa.weeks.flatMap(w => w.days.map(d => ({
  aula: d.aula, id: d.id, titulo: d.title, dia: d.weekdayLabel, url: urlDia(d.id),
  aviso: w.id === 'week-3' && !!w.notice,
  orientacao: dicas[d.id] ?? (['week-1-day-6', 'week-2-day-14'].includes(d.id) ? d.takeaway : d.subtitle),
}))).sort((a, b) => a.aula - b.aula);

export const MODELOS = ['boas-vindas', 'aula', 'nudge', 'urgency', 'fomo', 'self-investment', 'farewell', 'conclusao'] as const;
export type Modelo = typeof MODELOS[number];
type Mensagem = { subject: string; html: string; text: string };

// Endereço público já usado pelo curso. A versão inclui a ordem dos campos
// do JSON e o destino de um clique, mesmo que mude a configuração do site.
export const REMETENTE = `Guilherme Favaron | ChatGPT no dia a dia <${EMAIL_CURSOS}>`;
const descadastroPost = 'https://insights.guifav.dev/curso/descadastro?';
export function payloadCurso(email: string, tipo: Modelo | 'confirmacao', msg: Mensagem, sair: string) {
  return JSON.stringify({
    from: REMETENTE, to: [email], reply_to: EMAIL_CURSOS,
    subject: msg.subject, html: msg.html, text: msg.text,
    tags: [{ name: 'curso', value: CHATGPT }, { name: 'tipo', value: tipo }],
    headers: { 'List-Unsubscribe': '<' + descadastroPost + sair + '>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  });
}

const marca = 'ChatGPT no dia a dia';
const descadastro = 'Descadastrar dos emails do curso';
const independente = 'Curso independente, sem vínculo com a OpenAI.';
const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');

type Acao = { texto: string; url: string };
function montar(subject: string, paragrafos: string[], acoes: Acao[], sair: string,
  motivo = 'Você pediu para receber as aulas deste curso por email.'): Mensagem {
  const text = [marca, subject, ...paragrafos, ...acoes.flatMap(a => [a.texto, a.url]),
    'Guilherme Favaron', motivo, descadastro, sair, independente].join('\n\n');
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:12px;background:#fff8f6;color:#261814;font-family:Arial,sans-serif;font-size:16px;line-height:1.55">
<div style="max-width:560px;margin:auto;background:#ffffff;overflow-wrap:break-word">
<div style="padding:20px">
<p style="margin:0 0 12px;color:#943000;font-size:16px">${marca}</p>
<h1 style="margin:0 0 16px;font-size:23px;line-height:1.3">${esc(subject)}</h1>
${paragrafos.map(p => `<p style="margin:0 0 16px;font-size:16px">${esc(p)}</p>`).join('\n')}
${acoes.map(a => `<a href="${esc(a.url)}" style="display:inline-block;margin:0 8px 8px 0;padding:12px 16px;background:#983100;color:#ffffff;font-size:16px;font-weight:bold;text-decoration:underline">${esc(a.texto)}</a>`).join('\n')}
<p style="margin:20px 0 0;font-size:16px">Guilherme Favaron</p></div>
<div style="padding:20px;color:#594139;background:#fff1ed;font-size:16px">
<p style="margin:0">${esc(motivo)}</p>
<a href="${esc(sair)}" style="display:inline-block;padding:12px 0;color:#174d78;font-size:18px;font-weight:bold;text-decoration:underline">${descadastro}</a>
<p style="margin:0">${independente}</p>
</div></div></body></html>`;
  return { subject, html, text };
}

// Só os campos públicos que este modelo usa. Nunca guardar o objeto
// completo do catálogo, a URL, o email renderizado ou dados da inscrição.
type Rotulo = { dia: string; titulo: string };
type Referencia = {
  id: string;
  dados: Rotulo & { concluida?: Rotulo; orientacao?: string; aviso?: boolean };
};
function rotulo({dia, titulo}: Rotulo): Rotulo {
  return { dia, titulo };
}

export function referenciaAula(modelo: Modelo, aula: number, proxima: number): Referencia {
  const destino = AULAS[proxima - 1];
  if (destino?.aula !== proxima || AULAS[aula - 1]?.aula !== aula) throw new RangeError('aula inválida');
  const dados: Referencia['dados'] = rotulo(destino);
  if (modelo === 'aula') dados.concluida = rotulo(AULAS[aula - 1]);
  if (modelo === 'nudge' || modelo === 'boas-vindas') dados.orientacao = destino.orientacao;
  if (destino.aviso) dados.aviso = true;
  return { id: destino.id, dados };
}

const lembretes = {
  urgency: ['Próxima aula', 'Para retomar, abra a aula e veja qual é o primeiro passo. Você pode deixar o restante para depois.'],
  fomo: ['Uma pergunta para começar', 'Que parte desta aula você gostaria de entender melhor? Use essa pergunta para orientar a leitura.'],
  'self-investment': ['Para guardar', 'Ao ler a aula, escolha uma ideia que valha a pena guardar para consultar depois.'],
  farewell: ['Último lembrete', 'Os lembretes param por aqui. Guarde o link desta aula para voltar ao curso quando quiser.'],
};

function progresso(feitas: number | null) {
  if (feitas === null) return [];
  const frase = feitas === 0 ? 'Nenhuma aula marcada como concluída'
    : feitas === 1 ? '1 aula marcada como concluída' : `${feitas} aulas marcadas como concluídas`;
  return [`${frase} (${feitas} de ${total}).`];
}

const identificar = (d: Rotulo) => `${d.dia} · ${d.titulo}`;

// A notificação identifica a marcação no assunto. O botão sempre aponta
// para a primeira pendência ou, sem conta, para o dia da sequência.
export function cursoEmail(modelo: Modelo, aula: number, feitas: number | null, sair: string,
  proxima = aula, referencia?: Referencia): Mensagem {
  if (!Number.isInteger(aula) || aula < 1 || aula > total
    || (feitas !== null && (!Number.isInteger(feitas) || feitas < 0 || feitas > total))
    || (modelo === 'conclusao') !== (feitas === total)
    || (modelo === 'aula' && (!feitas || aula === total || aula === proxima))) {
    throw new RangeError('progresso inválido');
  }

  if (modelo === 'conclusao') {
    const url = encodeURIComponent(CURSO_URL);
    return montar(`Você marcou as ${total} aulas como concluídas`, [
      'Os emails do curso terminam aqui. Você pode voltar às aulas quando quiser.',
      'Se quiser compartilhar o curso, escolha o LinkedIn ou o X e escreva sua própria mensagem.',
      'Para receber outros textos sobre IA, você pode assinar o Expert Insights.',
    ], [
      { texto: 'Compartilhar no LinkedIn', url: 'https://www.linkedin.com/sharing/share-offsite/?url=' + url },
      { texto: 'Compartilhar no X', url: 'https://x.com/intent/tweet?url=' + url },
      { texto: 'Conhecer o Expert Insights', url: 'https://guifav.dev/blog/assinar/' },
    ], sair);
  }

  if (!Number.isInteger(proxima) || proxima < 1 || proxima > total) throw new RangeError('aula inválida');
  const { id, dados } = referencia ?? referenciaAula(modelo, aula, proxima);
  const nome = identificar(dados);
  const abrir = (assunto: string, ...corpo: string[]) => {
    if (dados.aviso) corpo.push('As aulas da Semana 3 estão em atualização. Se você não encontrar os GPTs personalizados, pule a configuração e use as instruções como roteiro em uma conversa comum, com dados fictícios.');
    return montar(assunto, [...corpo, ...progresso(feitas)],
      [{ texto: `Abrir a aula do ${dados.dia}`, url: urlDia(id) }], sair);
  };

  if (modelo === 'aula') {
    if (!dados.concluida) throw new RangeError('marcação ausente');
    return abrir(`Aula concluída · ${identificar(dados.concluida)}`, `Próxima aula pendente · ${nome}`);
  }
  if (modelo === 'boas-vindas' || modelo === 'nudge') {
    if (!dados.orientacao) throw new RangeError('orientação ausente');
    const inicio = modelo === 'boas-vindas';
    const corpo = [dados.orientacao];
    if (inicio) corpo.unshift('Sua inscrição está confirmada. A partir de agora, você recebe as aulas por email.');
    if (!dados.aviso && !/fictíci/i.test(dados.orientacao)) corpo.push('Use apenas dados fictícios para praticar.');
    return abrir(inicio ? `Aula do ${nome}` : nome, ...corpo);
  }
  const [assunto, corpo] = lembretes[modelo];
  return abrir(`${assunto} · ${nome}`, corpo);
}

export function confirmacaoCurso(link: string, sair: string) {
  return montar('Confirme seu email para receber as aulas', [
    'Recebemos um pedido para enviar as aulas de ChatGPT no dia a dia a este endereço.',
    'Para receber as aulas, abra o link e confirme o pedido na página. O link vale por 48 horas.',
    'Se você não fez o pedido, pode ignorar este email.',
  ], [{ texto: 'Confirmar meu email', url: link }], sair, 'Este endereço foi informado no formulário de inscrição do curso.');
}
