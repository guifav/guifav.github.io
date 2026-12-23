---
title: "Janela de 1 milhão de tokens: quando mandar tudo à IA"
subtitle: "Os 80 contratos do meu teste somaram 907 mil tokens e couberam numa janela só. Caber é a parte fácil: os estudos mostram o modelo lendo pior o meio de uma entrada longa, e a conta mostra cada pergunta pagando a leitura da base inteira."
description: "Quando vale mandar todos os documentos para a IA numa janela de 1 milhão de tokens: o que Lost in the Middle e Context Rot medem e quanto custa cada pergunta."
summary: "Mandar a base inteira na janela de contexto vale para conjuntos pequenos e fechados, em que a resposta depende de ler tudo, como comparar duas propostas ou um contrato com aditivo. Os estudos mostram que o acerto cai com a resposta no meio da entrada e com o tamanho do texto, e no meu teste cada pergunta com os 80 contratos custou US$ 1,81 de entrada e levou 35 segundos até a primeira palavra."
date: 2026-12-18T12:00:00Z
slug: janela-de-1-milhao-de-tokens
cover: img/janela-de-1-milhao-de-tokens/01-mesa-de-leitura-1456.webp
type: newsletter
---

Mandar todos os documentos para a IA numa janela de 1 milhão de tokens vale quando o conjunto é pequeno, fechado e a resposta depende de ler tudo, como comparar duas propostas concorrentes ou revisar um contrato cujo aditivo muda o sentido de uma cláusula anterior. Para uma base que cresce, que muda ao longo do dia ou que cada área só pode ler em parte, a janela grande vira uma conta alta por pergunta e um leitor menos atento no meio do texto.

Em 24 de novembro publiquei aqui o [teste em 80 contratos comparando RAG, contexto longo e Text-to-SQL](/blog/rag-contexto-longo-ou-text-to-sql-teste-80-contratos/). Aquele texto respondeu qual arquitetura acerta uma pergunta de contagem. Neste eu fico com uma só, a mais sedutora das três, porque é a proposta que mais chega à mesa de quem decide: se o modelo aceita 1 milhão de tokens, por que não mandar tudo de uma vez?

A gravação completa do teste está no vídeo abaixo, do canal [@guifav](https://www.youtube.com/@guifav). Ele mostra o RAG errando a contagem, a consulta SQL acertando e a parte de contexto longo que eu aprofundo aqui, com as fontes na tela.

<div class="video"><iframe src="https://www.youtube-nocookie.com/embed/UehtjylpLEM?rel=0" title="RAG, Text-to-SQL ou contexto longo: qual usar na empresa?" loading="lazy" allow="fullscreen; picture-in-picture" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe></div>

Organizei o texto em seis perguntas: o que cabe na janela, quando ler tudo ganha, o que acontece com a informação do meio, se os modelos novos resolveram isso, quanto custa cada pergunta e como decidir antes de aprovar o projeto. No fim ficam as perguntas frequentes.

## O que cabe numa janela de 1 milhão de tokens?

Os modelos atuais do Claude aceitam 1 milhão de tokens de entrada, segundo a [página de modelos da Anthropic](https://platform.claude.com/docs/en/about-claude/models/overview), e a Meta anunciou o [Llama 4 Scout](https://ai.meta.com/blog/llama-4-multimodal-intelligence/) em abril de 2025 com janela de 10 milhões. Para dar escala, em fevereiro de 2024 o Gemini 1.5 Pro saía com janela padrão de 128 mil tokens e oferecia 1 milhão só a um grupo fechado de testes.

No meu teste, os 80 contratos da empresa de exemplo, cada um com 12 páginas, somaram 907.163 tokens pela contagem do endpoint da Anthropic, em 22 de novembro de 2026. Ocupam 91% da janela do Claude Sonnet 5.5. Os dez contratos dos dez maiores clientes somam 113.501 tokens.

Quem aprova o projeto ainda precisa saber se o modelo lê o contrato 40 com a mesma atenção que dá ao contrato 1, e quanto custa cada pergunta feita sobre os 80 de uma vez.

<figure>
<img src="/blog/img/janela-de-1-milhao-de-tokens/01-mesa-de-leitura-1456.webp" srcset="/blog/img/janela-de-1-milhao-de-tokens/01-mesa-de-leitura-728.webp 728w, /blog/img/janela-de-1-milhao-de-tokens/01-mesa-de-leitura-1456.webp 1456w" sizes="(max-width: 760px) 100vw, 720px" width="1456" height="819" alt="Desenho técnico de uma mesa com vinte documentos em fila sob uma luminária; os raios de luz chegam mais longe nas pontas e mais curtos no meio, onde está o documento com a resposta, destacado em laranja." loading="lazy" decoding="async">
<figcaption><em>A janela de contexto é uma mesa onde tudo cabe. A atenção do modelo chega mais fraca aos documentos do meio.</em></figcaption>
</figure>

## Quando ler tudo ganha do RAG?

Para um conjunto fechado e pequeno, ler tudo costuma ganhar. Comparar duas propostas concorrentes pede as duas inteiras na frente do modelo. Revisar um contrato em que o aditivo da última página muda a cláusula de reajuste da página três também: o RAG corta o documento em pedaços e manda ao modelo só os mais parecidos com a pergunta, e o aditivo pode ficar de fora do recorte. No contrato do CLI-072 da empresa de exemplo, o índice de reajuste só aparece no Primeiro Termo Aditivo, na página 12.

A pesquisa sustenta essa vantagem com uma ressalva de preço. Li e colegas, do Google DeepMind e da Universidade de Michigan, compararam RAG e contexto longo em vários conjuntos de dados públicos ([EMNLP 2024](https://arxiv.org/abs/2407.16833)). Com recurso suficiente, o contexto longo superou o RAG na média de desempenho. A vantagem que sobrou para o RAG foi o custo, bem menor.

## O que é o "lost in the middle"?

Em 2023, pesquisadores de Stanford publicaram o [Lost in the Middle](https://aclanthology.org/2024.tacl-1.9/) (TACL, 2024). Eles puseram a resposta de uma pergunta em um de 20 documentos, mudaram a posição desse documento na entrada e mediram o acerto. O acerto foi maior com a resposta no começo ou no fim, e caiu no meio, formando uma curva em U.

O número que me fez parar está na comparação com o modelo sem documento nenhum. O GPT-3.5-Turbo, respondendo só de memória, acertava 56,1%. Com os 20 documentos e a resposta no décimo, acertou 53,8%. Ter a resposta na entrada, no lugar errado da pilha, rendeu menos do que não ter documento algum.

<figure>
<img src="/blog/img/janela-de-1-milhao-de-tokens/02-curva-em-u-1456.webp" srcset="/blog/img/janela-de-1-milhao-de-tokens/02-curva-em-u-728.webp 728w, /blog/img/janela-de-1-milhao-de-tokens/02-curva-em-u-1456.webp 1456w" sizes="(max-width: 760px) 100vw, 720px" width="1456" height="819" alt="Gráfico do acerto do GPT-3.5-Turbo conforme a posição do documento com a resposta entre 20 documentos: 75,8% na primeira posição, 57,2% na quinta, 53,8% na décima, 55,4% na décima quinta e 63,2% na vigésima, com a linha tracejada de 56,1% do modelo sem documento nenhum." loading="lazy" decoding="async">
<figcaption><em>Redesenhado da Figura 1 de Liu et al., Lost in the Middle (TACL 2024). É o mesmo gráfico do vídeo.</em></figcaption>
</figure>

## Os modelos novos resolveram a leitura de textos longos?

Aqueles eram modelos de 2023. Em julho de 2025, a Chroma publicou o relatório [Context Rot](https://www.trychroma.com/research/context-rot), com 18 modelos mais novos, entre eles GPT-4.1, Claude 4, Gemini 2.5 e Qwen3. Em todos os experimentos, o desempenho caiu conforme a entrada crescia, mesmo em tarefas simples.

O teste que eu levo para reunião é o do LongMemEval. A Chroma fez as mesmas perguntas em duas versões: uma com cerca de 300 tokens focados, só com o trecho que importa, e outra com cerca de 113 mil tokens de histórico em volta. Os modelos foram muito melhores na versão de 300 tokens. Por coincidência, 113 mil tokens é quase o tamanho dos dez contratos dos dez maiores clientes do meu teste.

Na minha medição, o Claude Sonnet 5.5 com os 80 contratos inteiros acertou os 17 contratos que vencem em março de 2027 nas três rodadas. O resultado mostra que, para uma pergunta de contagem com gabarito claro e a base inteira na janela, o modelo atual dá conta. Outra pergunta, em outra base, pede a mesma medição, e é ela que a Chroma faz em escala.

## Quanto custa cada pergunta com a base inteira na janela?

Pelo preço de lista da Anthropic lido em 23 de novembro de 2026, o Claude Sonnet 5.5 cobra US$ 2 por milhão de tokens de entrada. Mandar os 907 mil tokens dos 80 contratos sai por US$ 1,81 por pergunta, só de entrada. Com duzentas pessoas fazendo dez perguntas por dia, um volume de exemplo, são US$ 3.628 por dia e quase US$ 80 mil num mês de 22 dias úteis.

O cache de prompt barateia a leitura repetida para US$ 0,10 por milhão, e a mesma conta cai para US$ 0,09 por pergunta e cerca de US$ 4 mil por mês. O cache tem duas condições. Ele vale para o começo do prompt que se repete 100% idêntico e dura cinco minutos por padrão, renovados a cada uso, segundo a [documentação de prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching). Quando a base muda ao longo do dia, ou quando cada área só pode ler uma parte dos documentos, o começo do prompt muda e o cache deixa de servir entre as pessoas.

O cache também barateia a leitura sem mudar o que a Chroma mediu: o modelo continua respondendo com a base inteira na frente dele. E há a espera. Nas três rodadas da minha medição, a primeira palavra da resposta levou 35,0, 36,5 e 12,7 segundos, mediana de 35 segundos.

<figure>
<img src="/blog/img/janela-de-1-milhao-de-tokens/03-estante-inteira-1456.webp" srcset="/blog/img/janela-de-1-milhao-de-tokens/03-estante-inteira-728.webp 728w, /blog/img/janela-de-1-milhao-de-tokens/03-estante-inteira-1456.webp 1456w" sizes="(max-width: 760px) 100vw, 720px" width="1456" height="819" alt="Desenho técnico de uma estante com 80 contratos; três perguntas atravessam a estante inteira e um colchete laranja marca a leitura completa cobrada a cada pergunta, US$ 1,81 de entrada; ao lado, um marcador de página indica o cache de 5 minutos." loading="lazy" decoding="async">
<figcaption><em>Com tudo na janela, cada pergunta paga a leitura da estante inteira. O cache é um marcador que dura cinco minutos e só serve para o começo idêntico.</em></figcaption>
</figure>

A conta completa, com API, assinatura por usuário e GPU própria em reais, está no texto [Quanto custa rodar IA sobre os dados da empresa](/blog/quanto-custa-rodar-ia-sobre-dados-da-empresa/).

## Como decidir se a pergunta pede o texto inteiro?

O mesmo estudo do Google DeepMind testou uma saída que eu uso como referência de desenho. No Self-Route, o próprio modelo decide, antes de responder, se a pergunta se resolve com os trechos recuperados ou pede o texto inteiro. O roteador manteve o desempenho comparável ao do contexto longo e cortou o custo em 65% no Gemini 1.5 Pro e em 39% no GPT-4o.

<figure>
<img src="/blog/img/janela-de-1-milhao-de-tokens/04-agulha-1456.webp" srcset="/blog/img/janela-de-1-milhao-de-tokens/04-agulha-728.webp 728w, /blog/img/janela-de-1-milhao-de-tokens/04-agulha-1456.webp 1456w" sizes="(max-width: 760px) 100vw, 720px" width="1456" height="819" alt="Desenho técnico de uma agulha de ferrovia: o trilho da pergunta se divide em um ramal para poucos trechos (RAG) e outro para o texto inteiro (contexto longo), com a alavanca da agulha em laranja e a legenda o modelo decide antes de ler." loading="lazy" decoding="async">
<figcaption><em>O roteador funciona como a agulha da ferrovia: decide quanto ler antes de começar a leitura.</em></figcaption>
</figure>

Na hora de decidir, eu faço quatro perguntas sobre a pergunta do usuário, as mesmas do fim do vídeo:

| A pergunta do usuário | Arquitetura |
| --- | --- |
| A resposta é um número que sai de muitas linhas? | Text-to-SQL |
| A resposta mora em poucos trechos de uma base grande de documentos? | RAG |
| O conjunto cabe inteiro na janela e a resposta depende de ler tudo? | Contexto longo, com o custo por pergunta calculado antes |
| A pergunta mistura número e documento? | Roteamento, com a origem de cada parte na resposta |

O contexto longo ocupa uma linha da tabela. Ele é a escolha certa quando as duas condições da linha valem juntas, e a conta do custo por pergunta entra no projeto antes da aprovação, com o volume real de perguntas da empresa.

## Que teste rodar antes de aprovar o contexto longo?

Antes de aprovar, eu rodo na base da própria empresa duas perguntas com gabarito conhecido que miram o ponto fraco do contexto longo. A primeira põe um fato no meio de um documento longo e pergunta por ele, para ver se a curva em U aparece na sua base. A segunda pede mais do que o sistema consegue ler numa chamada, para ver se ele avisa que leu só uma parte. Erro que aparece, o time corrige. Erro silencioso vai para a reunião de diretoria.

Os testes completos, com as quatro perguntas e a planilha da conta por pergunta, estão no [Mapa de decisão de arquitetura de IA](/ferramentas/mapa-decisao-ia/).

Se o seu time propôs mandar tudo para a janela, qual pergunta da sua empresa você usaria como gabarito para provar que o modelo leu o meio?

## Perguntas frequentes sobre a janela de 1 milhão de tokens

### Quantos documentos cabem em 1 milhão de tokens?

Depende do tamanho de cada documento. No meu teste, 80 contratos de 12 páginas somaram 907.163 tokens e ocuparam 91% da janela do Claude Sonnet 5.5. A contagem certa vem do endpoint de contagem de tokens do provedor, rodado sobre os seus documentos.

### O modelo lê com a mesma atenção todo o texto da janela?

Os estudos mostram atenção desigual. No Lost in the Middle, o acerto foi maior com a resposta no começo ou no fim da entrada, e no meio ficou abaixo do acerto sem documento nenhum. No Context Rot, da Chroma, o desempenho de 18 modelos caiu conforme a entrada crescia, em todos os experimentos.

### Quanto custa uma pergunta com 907 mil tokens na entrada?

No Claude Sonnet 5.5, a US$ 2 por milhão de tokens de entrada, são US$ 1,81 por pergunta sem cache e cerca de US$ 0,09 com cache. O cache dura cinco minutos e só vale para o começo do prompt que se repete idêntico.

### Quando vale mandar todos os documentos para a IA?

Quando o conjunto é pequeno e fechado e a resposta depende de ler tudo, como comparar duas propostas ou revisar um contrato com aditivo. Para bases grandes, que mudam ou têm permissão por área, a conta por pergunta e a queda de atenção pesam mais.
