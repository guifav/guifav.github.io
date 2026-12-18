# Blog do guifav.dev

Fonte do blog publicado em `https://guifav.dev/blog/` (épico #16). Astro com saída estática; o workflow `.github/workflows/pages.yml` gera o blog, junta com o site atual e publica no GitHub Pages.

## Rodar localmente

Requer Node 22.23.4 ou superior (`.nvmrc`).

```bash
cd blog-src
npm ci
npm test          # funções puras (node --test)
npm run dev       # http://localhost:4321/blog/
npm run build     # gera dist/
```

Para conferir o site inteiro como ele vai ao ar, a partir da raiz do repo:

```bash
python3 scripts/assemble_site.py   # monta _site/ a partir de site-manifest.txt + blog-src/dist
python3 scripts/check_site.py      # links internos, noindex antes do cutover, RSS e sitemap (requer node no PATH)
python3 -m http.server -d _site 8099
python3 scripts/verify_live.py http://127.0.0.1:8099 --local
```

## O que vai ao ar

- Da raiz do repo, só o que está em `site-manifest.txt`. Pasta nova (por exemplo `workers/`) não é publicada sem entrar na lista. `docs/`, `_next/` e `_mockups/` ficam fora por decisão do Gui.
- O blog vai para `/blog/`. O GitHub Pages só serve o `404.html` da raiz, que atende o blog também.

## Posts

Um markdown por post em `src/content/posts/<slug>.md`, direto na pasta e com o nome do arquivo igual ao campo `slug`. O `npm run build` roda antes `scripts/check-posts.ts`, que falha com slug duplicado, nome diferente do slug ou post em subpasta (sem isso, o Astro juntaria dois posts com o mesmo slug em uma página só, sem erro). O esquema está em `src/lib/schema.ts`:

| Campo | Obrigatório | Observação |
| --- | --- | --- |
| `title`, `description` | sim | |
| `subtitle` | não | |
| `date` | sim | data de publicação (ISO 8601); nulo, booleano e número são rejeitados |
| `updated` | não | data real de alteração; nunca a data da importação |
| `slug` | sim | idêntico ao do Substack; vira a URL `/blog/<slug>/` |
| `cover` | não | caminho dentro do blog, por exemplo `img/<slug>/capa-1456.webp` |
| `type` | não | `newsletter` (padrão) ou `podcast` |
| `spotify_url` | só em podcast | link https de episódio do Spotify (open.spotify.com ou Spotify for Creators); vira o player embutido |
| `index` | não | padrão `true`; com `false`, a página sai com `noindex, follow` e fica fora do sitemap |
| `newsletter` | não | padrão `false`; marca o post para o rascunho de envio (#21) |
| `topics` | não | lista de temas da #104, com pelo menos 1 tema quando presente (a lista vazia é recusada, tanto `topics: []` quanto `topics:` sem valor), sem repetição, dentre `ia-sobre-dados-da-empresa`, `custos-e-modelos-de-ia`, `agentes-de-ia`, `implantacao-de-ia` e `engenharia-de-software-com-ia` (`TOPIC_IDS` em `schema.ts`, congelados: o id é o endereço da página e não acompanha renomeação do título); o primeiro é o tema principal. Post fora do foco fica sem tema |
| `summary` | não | resumo de 2 ou 3 frases para o topo do post (#108), até 500 caracteres; independente da `description`, que continua obrigatória |

Imagens ficam em `public/img/<slug>/`, publicadas em `/blog/img/<slug>/`.

## Temas e "Leia também" (#104)

Os temas ficam em `src/lib/topics.ts`: nome, abertura, description, chamada da conversão e a **ordem de leitura** de cada um. Cada tema tem a página `/blog/tema/<id>/` (`src/pages/tema/[tema].astro`), no sitemap, e aparece na linha "Temas" da lista do blog e na migalha dos posts dele.

- Para pôr um post num tema, acrescente `topics: [<id>]` no frontmatter **e** o post em `posts` do tema, na posição de leitura, com a pergunta que ele responde. O build falha se as duas listas divergirem, se um post fora do índice ou podcast tiver tema ou se um tema ficar com menos de 5 posts indexáveis (`topicProblems`).
- Tema sem 5 posts fortes fica em `WAITING_TOPICS`: sem página, e nenhum post pode usá-lo. Hoje é o caso de `engenharia-de-software-com-ia`.
- Todo post indexável tem o bloco de relacionados (3 posts). Com tema, o título é "Mais artigos sobre <tema>", com link para a página, e os posts são os seguintes na ordem de leitura do primeiro tema. Sem tema, o título é "Leia também" e os posts são os indexáveis mais próximos por data. Podcasts e posts com `index: false` ficam sem o bloco.
- Contra a canibalização (agy, #104): do post para a página de tema, só a migalha e o título do bloco. Link no corpo do post com o texto exato de uma consulta-alvo vai para o post dono da consulta, nunca para a página de tema.
- Os textos dos temas saem em nome do Gui: mudança neles passa pela aprovação dele no PR.

## HTML no corpo dos posts

O que cada barreira garante, e como classificar achados de revisão, está em [`CONTRATO-DE-CONTEUDO.md`](CONTRATO-DE-CONTEUDO.md).

O markdown pode trazer HTML cru (o importador do Substack gera `figure`, `picture`, `video`, tabelas e iframes). Ele passa por uma lista do que é permitido no render (`src/lib/sanitize.ts`, ligada em `astro.config.mjs`):

- elemento fora da lista (`script`, `style`, `svg`, `form`, `article`, `center`, qualquer tag desconhecida), iframe que não seja https de Spotify, YouTube ou Vimeo e imagem ou vídeo com URL ativa em `src`, `srcset` ou `poster` fazem o build falhar, com o arquivo e as tags. Nada some em silêncio: o importador tem de gerar só HTML da lista;
- atributos fora da lista (`on*`, `srcdoc`, `data-*`, estilo que não seja o do realce de código) e URLs `javascript:` e `data:` em links são removidos, sem perda de conteúdo.

`public/` só aceita mídia (webp, png, jpg, jpeg, gif, avif, mp4, webm), porque o Astro copia essa pasta sem passar pela limpeza. HTML, SVG, JS, CSS e o resto fazem o build falhar (checagem em `scripts/check-posts.ts`). Sob `/blog/`, o site publicado só tem `.html`, `.xml` e essa mídia.

Os scripts do layout levam o atributo `data-site-script`. Script novo no layout precisa dele, senão o `check_site.py` trava o deploy.

O Astro guarda em cache (`.astro/` e `node_modules/.astro/`) o HTML já renderizado dos posts e não refaz esse HTML quando só o config muda. Depois de mexer no `astro.config.mjs` ou em `src/lib/sanitize.ts`, apague essas duas pastas antes do build. No CI o build parte sempre sem cache.

## Antes do cutover

`PRE_CUTOVER_NOINDEX` em `src/consts.ts` deixa o blog inteiro com `noindex`, e o `check_site.py` falha se alguma página fora do blog apontar para ele. O PR do cutover (#24) troca a constante para `false`.

Os três posts `teste-*` existem só para conferir o leiaute e saem com a importação (#19).

## Newsletter: rascunho do envio (#21, parte B)

`scripts/newsletter_draft.py` monta o email de um post publicado e cria o broadcast como **rascunho** no Resend. Ele nunca envia: o envio é o clique do Gui no painel do Resend. Roda na KVM, com a chave do Resend só no ambiente de lá.

```
# só gera email.html e email.txt para conferir
python3 scripts/newsletter_draft.py <slug> --dry-run --out /tmp/email
# cria o rascunho "blog/<slug>" (com --update, reescreve o rascunho que já existe)
RESEND_API_KEY=... NEWSLETTER_SEGMENT_ID=... NEWSLETTER_TOPIC_ID=... CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \
D1_DATABASE_ID=... FORGET_HMAC_KEY=... python3 scripts/newsletter_draft.py <slug>
```

- Trava dos emails bloqueados (issue #214): antes de qualquer chamada de broadcast, o script lê a tabela `email_bloqueado` do D1 `blog-admin` (credenciais e `FORGET_HMAC_KEY` dos mesmos arquivos do wrapper `/root/.roger/bin/blog-bloqueados-sync.sh`) e os contatos do segmento no Resend. Se algum contato ativo do segmento estiver bloqueado, ou se qualquer das duas leituras falhar, recusa sem criar nem alterar rascunho.

- A fonte é a página publicada em `https://guifav.dev/blog/<slug>/` (`--source dist` usa o build local). O post precisa estar no ar antes do rascunho.
- A conversão é por lista fechada de tags, classes, atributos e esquemas de link. O que estiver fora dela interrompe o script.
- Um broadcast por post: se já existe um rascunho, nada muda; se já existe um enviado, agendado ou em envio, o script para.
- O rascunho sai preso ao tópico "Expert Insights, de Guilherme Favaron" (antes "IA Aplicada"; `NEWSLETTER_TOPIC_ID`, obrigatório): o link de descadastro do email tira a pessoa só da newsletter, não de todos os broadcasts da conta. Um rascunho que já existe sem esse tópico faz o script parar; `--update` o corrige.
- HTML acima de 102 KB, o limite em que o Gmail corta a mensagem, leva só o começo do post e o link "Ler no site".
- Remetente padrão `Guilherme Favaron | Expert Insights <insights@expert.guifav.dev>` (`NEWSLETTER_FROM` só aceita `expert.guifav.dev`), reply-to `contact@guifav.dev`.
- `--aviso completo|curto` põe no topo o aviso da mudança de IA Aplicada para Expert Insights: `completo` no 1º envio (19/11/2026, também troca o preheader), `curto` no 2º e no 3º. Sem a flag, não há aviso. O rodapé lembra o nome antigo até 19/02/2027.
- Testes: `python3 scripts/test_newsletter_draft.py` (sem rede; rodam no CI).

### Respostas e engajamento

O [Worker da newsletter](../workers/newsletter/README.md#webhook-e-respostas-do-curso-321)
identifica o envio original também nas respostas que chegam em `contact@guifav.dev`.
Em `scripts/heating_sync.py`, só a resposta do site vale pontos. A resposta do
ChatGPT no dia a dia fica no contexto do curso, sem mudar nenhuma nota.
`scripts/disparo_engajamento_sync.py` só usa respostas do site para atualizar
os disparos e o último engajamento no CRM.

Para conferir com dados artificiais, rode `python3 scripts/test_heating_sync.py`
e `python3 scripts/test_disparo_engajamento_sync.py` a partir de `blog-src`.
