// Modelos ativos de academia-ia@2486ae9 (#306). Os mesmos blocos geram HTML e texto.
import programa from '../../../dados/chatgpt-no-dia-a-dia.json' with { type: 'json' };

export const CURSO_URL = 'https://guifav.dev/cursos/chatgpt-no-dia-a-dia/';
export const AULAS = programa.weeks.flatMap(w => w.days.map(d => ({
  aula: d.aula, id: d.id, titulo: d.title, dia: d.weekdayLabel, tema: w.theme, url: CURSO_URL + 'dia/' + d.id + '/',
})));

export const MODELOS = ['boas-vindas', 'aula', 'nudge', 'urgency', 'fomo', 'self-investment', 'farewell', 'conclusao'] as const;
export type Modelo = typeof MODELOS[number];
type Mensagem = { subject: string; html: string; text: string };
type Bloco = { tipo: 'titulo' | 'paragrafo' | 'destaque' | 'rotulo' | 'nota'; texto: string }
  | { tipo: 'botao' | 'secundario'; texto: string; url: string };
const titulo = (texto: string): Bloco => ({ tipo: 'titulo', texto });
const p = (texto: string): Bloco => ({ tipo: 'paragrafo', texto });
const destaque = (texto: string): Bloco => ({ tipo: 'destaque', texto });
const rotulo = (texto: string): Bloco => ({ tipo: 'rotulo', texto });
const nota = (texto: string): Bloco => ({ tipo: 'nota', texto });
const botao = (texto: string, url: string, secundario = false): Bloco =>
  ({ tipo: secundario ? 'secundario' : 'botao', texto, url });

const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const marca = 'ChatGPT no dia a dia';
const subtitulo = '30 dias para sair do chat e fazer a IA trabalhar com você';
const motivo = 'Você recebeu este email porque pediu as lições diárias do curso ChatGPT no dia a dia.';
const parar = 'Quero parar de receber';
const independente = 'Curso independente, sem vínculo com a OpenAI.';
const serie = 'Série 30x10 — Gestores';
const etiqueta = 'font-size:11px;font-weight:700;letter-spacing:1.7px;text-transform:uppercase;color:#ab3500';
const estilos = {
  titulo: 'font-size:24px;font-weight:700;line-height:1.25',
  paragrafo: 'font-size:15px;line-height:1.6',
  destaque: 'font-size:16px;line-height:1.5;font-weight:600',
  rotulo: etiqueta,
  nota: 'font-size:13px;line-height:1.55;color:#594139',
};

function blocoHtml(b: Bloco) {
  if ('url' in b) {
    const colors = b.tipo === 'botao' ? 'color:#fff;background:#ab3500' : 'color:#ab3500;background:#fff';
    return `<a style="display:inline-block;margin:0 8px 16px 0;padding:12px 18px;border:1px solid #ab3500;border-radius:6px;font-size:14px;font-weight:600;text-decoration:none;${colors}" href="${esc(b.url)}">${esc(b.texto)}</a>`;
  }
  const tag = b.tipo === 'titulo' ? 'h1' : 'p';
  return `<${tag} style="margin:0 0 16px;${estilos[b.tipo]}">${esc(b.texto)}</${tag}>`;
}

function montar(subject: string, preview: string, blocos: Bloco[], sair: string, aviso = motivo): Mensagem {
  const text = [marca, subtitulo, ...blocos.map(b => 'url' in b ? b.texto + '\n' + b.url : b.texto),
    aviso, parar + '\n' + sair, independente, serie].join('\n\n');
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:28px 12px;background:#fff8f6;color:#261814;font-family:Inter,Arial,sans-serif">
<div style="display:none;max-height:0;overflow:hidden">${esc(preview)}</div>
<div style="max-width:560px;margin:auto;border:1px solid #e1bfb5;border-radius:6px;background:white;overflow:hidden">
<div style="padding:32px 28px 12px">
<p style="margin:0 0 5px;${etiqueta}">${marca}</p>
<p style="margin:0 0 24px;font-size:13px;line-height:1.5;color:#594139">${subtitulo}</p>
${blocos.map(blocoHtml).join('\n')}</div>
<div style="padding:22px 28px;background:#fff1ed;color:#594139;font-size:13px;line-height:1.55;border-top:1px solid #e1bfb5">
${aviso} <a href="${esc(sair)}" style="color:#594139">${parar}</a>
<p style="margin:8px 0;font-size:12px">${independente}</p>
<span style="font-size:11px;letter-spacing:1.4px;text-transform:uppercase">${serie}</span>
</div></div></body></html>`;
  return { subject, html, text };
}

export function cursoEmail(modelo: Modelo, aula: number, feitas: number, sair: string): Mensagem {
  const dia = AULAS[aula - 1];
  const total = AULAS.length;
  if (!dia || dia.aula !== aula || !Number.isInteger(feitas) || feitas < 0 || feitas > total) {
    throw new RangeError('progresso inválido');
  }
  const enviar = (assunto: string, resumo: string, ...blocos: Bloco[]) => montar(assunto, resumo, blocos, sair);
  const progresso = `${feitas}/${total}`;
  switch (modelo) {
    case 'boas-vindas':
      return enviar(`Bem-vindo ao curso ChatGPT no dia a dia: começamos pelo ${dia.dia}`,
        `Sua lição de hoje: ${dia.titulo}`, titulo('Você entrou. Bem-vindo.'),
        p('Vou te mandar uma lição por dia, sempre de manhã. Cada uma leva 10 a 20 minutos. Sem teoria abstrata — exercícios para aplicar com seu trabalho real.'),
        destaque(`Hoje começamos pelo ${dia.dia}: ${dia.titulo}.`), botao('Abrir lição de hoje', dia.url),
        p('Se perder uma lição, basta abrir o curso e continuar de onde parou.'));
    case 'aula': {
      const pct = Math.round(feitas * 100 / total);
      const faltam = total - feitas;
      return enviar(`Aula concluída: ${dia.titulo} (${pct}% do programa)`, `Progresso: ${progresso} aulas`,
        rotulo('Aula concluída'), destaque(dia.titulo), titulo(`Progresso: ${progresso} (${pct}%)`),
        p(`Mais ${faltam === 1 ? 'uma aula' : faltam + ' aulas'} e você fecha o programa. Cada uma leva 10 a 20 minutos.`),
        botao('Continuar na plataforma', CURSO_URL));
    }
    case 'nudge':
      return enviar(`Sua aula de hoje: ${dia.titulo}`, '10 a 20 minutos que podem mudar como você trabalha hoje.',
        rotulo('Sua aula de hoje'), titulo(dia.titulo), destaque(`Tema da semana: ${dia.tema}`),
        p(`10 a 20 minutos que podem mudar como você trabalha hoje. Você já completou ${feitas} de ${total} aulas.`),
        botao('Fazer a aula de hoje', dia.url));
    case 'urgency':
      return enviar('Seu ritmo tava ótimo — não perde agora', '2 dias sem praticar. A próxima aula espera por você.',
        rotulo('2 dias sem praticar'), titulo('Seu ritmo tava ótimo, não perde.'),
        p(`Você já completou ${feitas} de ${total} aulas. A próxima espera por você.`),
        destaque(dia.titulo), botao('Retomar agora (10–20 min)', dia.url));
    case 'fomo':
      return enviar('Outros alunos estão avançando — e você?', '3 dias sem praticar. O programa continua.',
        rotulo('3 dias sem praticar'), titulo('Enquanto isso, outros alunos estão avançando.'),
        p('O programa continua. Quem está praticando já está aplicando IA no dia a dia do trabalho. Você também pode — falta pouco.'),
        p(`Seu progresso: ${progresso}. Próxima aula:`), destaque(dia.titulo), botao('Voltar ao programa', dia.url));
    case 'self-investment':
      return enviar('Não se abandone — você começou por um motivo', 'Investir em si mesmo é uma decisão diária.',
        titulo('Não se abandone.'),
        p('Você começou o curso ChatGPT no dia a dia por um motivo. Talvez quisesse usar IA de verdade no trabalho. Talvez quisesse sair do chat e fazer algo prático. O motivo ainda existe.'),
        p(`Já completou ${feitas} de ${total} aulas. Isso não é pouco. Cada aula leva entre 10 e 20 minutos.`),
        p('Investir em si mesmo é uma decisão diária. Hoje pode ser o dia que você retoma.'),
        botao('Retomar de onde parei', CURSO_URL),
        nota('Se você não retomar, este será nosso penúltimo email. Não queremos encher sua caixa — só queremos que você não desista de você.'));
    case 'farewell':
      return enviar('Vamos parar de enviar emails', 'Quando quiser voltar, a plataforma continua lá.',
        titulo('Vamos parar de enviar emails.'),
        p('Respeitamos seu tempo. Como não houve atividade nos últimos dias, não vamos mais enviar lembretes.'),
        p(`Você completou ${feitas} de ${total} aulas — e o que aprendeu até aqui já vale.`),
        p('Quando quiser voltar, a plataforma continua lá. Sem prazo, sem pressão.'),
        botao('Acessar a plataforma', CURSO_URL, true));
    case 'conclusao': {
      const url = encodeURIComponent(CURSO_URL);
      const mensagem = encodeURIComponent('Acabei de concluir os 30 dias do curso ChatGPT no dia a dia: 30 exercícios práticos pra sair do chat e fazer a IA trabalhar.');
      return enviar('Você concluiu os 30 dias do curso ChatGPT no dia a dia',
        'Compartilhe sua jornada e continue recebendo os Expert Insights.', titulo('Trinta dias. Concluído.'),
        p('Você fez todos os exercícios.'),
        p('Dois pedidos pra fechar.'), destaque('1. Conta pra alguém'),
        botao('Compartilhar no LinkedIn', `https://www.linkedin.com/sharing/share-offsite/?url=${url}&summary=${mensagem}`, true),
        botao('Compartilhar no X', `https://x.com/intent/tweet?text=${mensagem}%20${url}`, true),
        destaque('2. Continue recebendo'),
        p('O curso ChatGPT no dia a dia foi a entrada. A continuação é semanal: novos exercícios, ferramentas e estudos de caso de IA aplicada à gestão.'),
        botao('Assinar os Expert Insights', 'https://guifav.dev/blog/assinar/'));
    }
  }
}

export function confirmacaoCurso(link: string, sair: string) {
  return montar('Confirme seu email para receber as aulas', 'Seu link vale por 48 horas.', [
    titulo('Quer receber as aulas por email?'),
    p('Confirme seu pedido para receber as aulas de ChatGPT no dia a dia. O link vale por 48 horas.'),
    botao('Confirmar meu email', link),
    nota('Se você não fez o pedido, pode ignorar esta mensagem.'),
  ], sair, 'Este endereço foi informado no formulário do curso ChatGPT no dia a dia.');
}
