// #321. Os números de aula são internos. Nos emails, o dia e o título
// seguem o catálogo usado para gerar as páginas do curso.
import { CHATGPT, CURSOS_PROGRESSO, EMAIL_CURSOS } from './curso-estado.ts';
import programa from '../../../dados/chatgpt-no-dia-a-dia.json' with { type: 'json' };

export const CURSO_URL = 'https://guifav.dev/cursos/chatgpt-no-dia-a-dia/';
export const CERTIFICADO_URL = 'https://guifav.dev/conta/#cursos';
const urlDia = (id: string) => CURSO_URL + 'dia/' + id + '/';
const total = CURSOS_PROGRESSO[CHATGPT];

export const AULAS = programa.weeks.flatMap(w => w.days.map(d => ({
  aula: d.aula, id: d.id, titulo: d.title, dia: d.weekdayLabel, url: urlDia(d.id),
  durationMinutes: d.durationMinutes, orientacao: d.subtitle, regra: d.rule,
}))).sort((a, b) => a.aula - b.aula);

export const MODELOS = ['boas-vindas', 'aula', 'nudge', 'urgency', 'fomo', 'self-investment', 'farewell', 'conclusao'] as const;
export type Modelo = typeof MODELOS[number];
type Mensagem = { subject: string; html: string; text: string };

// Endereço público já usado pelo curso. A versão inclui a ordem dos campos
// do JSON e o destino de um clique, mesmo que mude a configuração do site.
export const REMETENTE = `Guilherme Favaron | ChatGPT no dia a dia <${EMAIL_CURSOS}>`;
const descadastroPost = 'https://insights.guifav.dev/curso/descadastro?';
export function payloadCurso(email: string, tipo: Modelo | 'confirmacao' | 'aviso', msg: Mensagem, sair: string) {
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
<body style="margin:0;padding:12px;background:#fafafa;color:#171717;font-family:Arial,sans-serif;font-size:16px;line-height:1.55">
<div style="max-width:560px;margin:auto;background:#ffffff;overflow-wrap:break-word">
<div style="padding:20px">
<p style="margin:0 0 12px;color:#525252;font-size:16px">${marca}</p>
<h1 style="margin:0 0 16px;font-size:23px;line-height:1.3">${esc(subject)}</h1>
${paragrafos.map(p => `<p style="margin:0 0 16px;font-size:16px">${esc(p)}</p>`).join('\n')}
${acoes.map(a => `<a href="${esc(a.url)}" style="display:inline-block;margin:0 8px 8px 0;padding:12px 16px;background:#ffbe00;color:#171717;border-radius:8px;font-size:16px;font-weight:bold;text-decoration:none">${esc(a.texto)}</a>`).join('\n')}
<p style="margin:20px 0 0;font-size:16px">Guilherme Favaron</p></div>
<div style="padding:20px;color:#525252;background:#f5f5f5;font-size:16px">
<p style="margin:0">${esc(motivo)}</p>
<a href="${esc(sair)}" style="display:inline-block;padding:12px 0;color:#171717;font-size:18px;font-weight:bold;text-decoration:underline">${descadastro}</a>
<p style="margin:0">${independente}</p>
</div></div></body></html>`;
  return { subject, html, text };
}

// Só os campos públicos que este modelo usa. Nunca guardar o objeto
// completo do catálogo, a URL, o email renderizado ou dados da inscrição.
type Rotulo = { dia: string; titulo: string };
type Referencia = {
  id: string;
  dados: Rotulo & { durationMinutes: number; concluida?: Rotulo; orientacao?: string; regra?: string };
};
function rotulo({dia, titulo}: Rotulo): Rotulo {
  return { dia, titulo };
}

export function referenciaAula(modelo: Modelo, aula: number, proxima: number): Referencia {
  const destino = AULAS[proxima - 1];
  if (destino?.aula !== proxima || AULAS[aula - 1]?.aula !== aula) throw new RangeError('aula inválida');
  const dados: Referencia['dados'] = { ...rotulo(destino), durationMinutes: destino.durationMinutes };
  if (modelo === 'aula') dados.concluida = rotulo(AULAS[aula - 1]);
  if (modelo === 'nudge' || modelo === 'boas-vindas') {
    dados.orientacao = destino.orientacao;
    dados.regra = destino.regra;
  }
  return { id: destino.id, dados };
}

const lembretes = {
  urgency: ['Sua próxima aula', 'Abra a aula com uma tarefa de hoje na mão e use o prompt nela. Você sai com a tarefa adiantada e a regra aprendida.'],
  fomo: ['Comece pelo texto que está travado', 'Escolha o email ou documento que você vem adiando e faça a aula com ele. Treinar com trabalho de verdade ensina mais do que qualquer exercício.'],
  'self-investment': ['Marque um horário', 'Ponha a próxima aula na agenda de amanhã, antes da primeira reunião. Estudo sem hora marcada fica para depois.'],
  farewell: ['Último lembrete', 'Os lembretes param por aqui. A aula continua aberta neste link, sem prazo.'],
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
      'Você terminou o curso. Escolha um dos prompts que aprendeu e use de novo nesta semana, numa tarefa de verdade.',
      'Seu certificado está pronto para emitir na sua conta. Você pode baixar em PNG ou PDF e publicar no LinkedIn.',
      'Os emails param aqui e as aulas continuam abertas. Se o curso ajudou, compartilhe no LinkedIn ou no X com um exemplo do que mudou no seu trabalho.',
      'Para continuar aprendendo comigo, assine o Expert Insights.',
    ], [
      { texto: 'Emitir meu certificado', url: CERTIFICADO_URL },
      { texto: 'Compartilhar no LinkedIn', url: 'https://www.linkedin.com/sharing/share-offsite/?url=' + url },
      { texto: 'Compartilhar no X', url: 'https://x.com/intent/tweet?url=' + url },
      { texto: 'Conhecer o Expert Insights', url: 'https://guifav.dev/blog/assinar/' },
    ], sair);
  }

  if (!Number.isInteger(proxima) || proxima < 1 || proxima > total) throw new RangeError('aula inválida');
  const { id, dados } = referencia ?? referenciaAula(modelo, aula, proxima);
  const nome = identificar(dados);
  const abrir = (assunto: string, ...corpo: string[]) =>
    montar(assunto, [...corpo, `A aula leva ${dados.durationMinutes} min.`, ...progresso(feitas)],
      [{ texto: `Abrir a aula do ${dados.dia}`, url: urlDia(id) }], sair);

  if (modelo === 'aula') {
    if (!dados.concluida) throw new RangeError('marcação ausente');
    return abrir(`Aula concluída · ${identificar(dados.concluida)}`, `A próxima é ${nome}.`);
  }
  if (modelo === 'boas-vindas' || modelo === 'nudge') {
    if (!dados.orientacao || !dados.regra) throw new RangeError('orientação ausente');
    const corpo = [dados.orientacao, 'A regra de hoje · ' + dados.regra];
    if (modelo === 'nudge') return abrir(nome, ...corpo);
    // O título fica no corpo para o assunto caber inteiro na lista de mensagens do celular.
    return abrir(`Inscrição confirmada · aula do ${dados.dia}`, 'A partir de agora, você recebe as aulas por email.',
      `Comece por ${nome}.`, ...corpo);
  }
  const [assunto, corpo] = lembretes[modelo];
  return abrir(`${assunto} · ${nome}`, corpo);
}

// Aviso único a quem se inscreveu antes da mudança para o site (curso-aviso.ts).
export function avisoCurso(sair: string) {
  return montar('O ChatGPT no dia a dia agora faz parte do guifav.dev', [
    'Olá,',
    'Você se inscreveu no meu curso gratuito ChatGPT no dia a dia. Ele mudou de casa e agora faz parte do guifav.dev, com a mesma conta dos outros cursos do site.',
    `Aproveitei a mudança para reescrever as ${total} aulas. Cada uma ensina uma regra, mostra um antes e depois e termina com uma prática para você levar ao seu trabalho. Se não tiver um caso à mão, use o que já vem pronto na aula.`,
    'As aulas estão abertas, sem login. Para continuar de onde parou, entre com Google ou LinkedIn usando este mesmo email. As aulas que você concluiu na sua conta continuam marcadas.',
    `Com as ${total} aulas marcadas como concluídas, você pode emitir um certificado em guifav.dev/conta, baixar e compartilhar no LinkedIn. Se você fez o curso só por email, entre na conta e marque as aulas que já concluiu.`,
    'Se tiver alguma dúvida, responda este email.',
  ], [{ texto: 'Abrir o curso', url: CURSO_URL }], sair,
  'Você recebeu este email porque se inscreveu no curso ChatGPT no dia a dia.');
}

export function confirmacaoCurso(link: string, sair: string) {
  return montar('Confirme seu email para receber as aulas', [
    'Recebemos um pedido para enviar as aulas de ChatGPT no dia a dia a este endereço.',
    'Para receber as aulas, abra o link e confirme o pedido na página. O link vale por 48 horas.',
    'Se você não fez o pedido, pode ignorar este email.',
  ], [{ texto: 'Confirmar meu email', url: link }], sair, 'Este endereço foi informado no formulário de inscrição do curso.');
}
