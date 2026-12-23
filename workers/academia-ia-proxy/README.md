# Proxy do curso e do login do guifav.dev

O GitHub Pages serve a abertura e as 31 aulas em
`/cursos/chatgpt-no-dia-a-dia/`. O Worker também atende o login de todo o
site. Mantenha as cinco rotas do [wrangler.toml](wrangler.toml).

## Endereços e privacidade

- O login em `/__/auth/*` e `/__/firebase/*` vai ao Firebase com método,
  corpo, cookies e parâmetros. Só os redirecionamentos para o próprio domínio
  do Firebase voltam com o domínio do site.
- O curso aceita GET e HEAD. Outros métodos recebem 405. A abertura e as
  aulas sem a barra final recebem 301 para o mesmo endereço com barra.
  `/program` e `/program/` levam à abertura com 301. Os endereços públicos
  em `/academia-ia` e `/cursos/academia-ia` mantêm o caminho sob o prefixo
  atual. A query original acompanha essas mudanças.
- `/dashboard` e `/admin` continuam com 302 para `/conta/#cursos` e
  `/admin`. Em todos os prefixos, `/api/drip/session` descarta a credencial
  e os demais parâmetros no primeiro salto. Usa apenas o caminho de aula
  de `next` para montar o destino no site. Sem esse caminho, volta para a
  abertura. O 302 não cria sessão e usa `no-referrer`.
- Confirmação e descadastro leem os parâmetros no navegador. O Pages recebe
  apenas o caminho do HTML sem rastreadores. Se esse HTML faltar, a resposta
  é 503 sem corpo. Nos outros caminhos, uma página ausente ou um dia fora
  do catálogo recebe 404 com link para o índice e sem scripts. HEAD usa o
  mesmo status e omite o corpo.

## Cache e invalidação

Só as 32 páginas de leitura sem query, Cookie ou Authorization admitem
`public, max-age=0, must-revalidate`. Login, links com parâmetros, páginas
assinadas, arquivos de prática, redirecionamentos e erros usam `private, no-store`.
Se a origem restringir o cache, enviar `Set-Cookie` ou variar a resposta
por identidade, a resposta fica privada.

A cópia expira imediatamente. A cada leitura pública, o Worker consulta o
Pages com `cache: "no-store"` e repassa apenas os validadores
`If-None-Match` e `If-Modified-Since`. O Pages pode confirmar a versão
com 304. Quando o Pages já serve o novo HTML com outro ETag, a próxima
consulta recebe 200 e substitui a cópia antiga. O mesmo vale para uma
reversão. O teste de invalidação em [worker.test.js](worker.test.js)
simula a sequência 200, 304 e 200 na mesma URL.

## Capa e páginas de leitura

A capa usa a marca do site, as cores do curso e o mapa do Dia 0 ao Dia 30.
O PNG em `assets/cursos` é a imagem do Open Graph, do Twitter Card e do
JSON-LD. Ao alterar a arte, gere o PNG a partir do SVG com `rsvg-convert`
local. Na raiz do repositório, rode os comandos abaixo.

```sh
rsvg-convert assets/cursos/chatgpt-no-dia-a-dia-capa.svg -o assets/cursos/chatgpt-no-dia-a-dia-capa.png
python3 scripts/build_chatgpt_dia_a_dia.py
python3 scripts/build_chatgpt_dia_a_dia.py --check
python3 scripts/test_build_chatgpt_dia_a_dia.py
node --test workers/academia-ia-proxy/worker.test.js
```

Os testes usam html5lib 1.1 e Node 22. Conferem a imagem, os endereços
canônicos e a ordem das aulas no [catálogo](../../dados/chatgpt-no-dia-a-dia.json).
O índice usa `Course` e cada aula usa `LearningResource` com o vínculo ao curso.

## Publicação

1. Rode `npm test` com a versão do Node de `blog-src/.nvmrc` e
   `npx wrangler@4 deploy --dry-run` neste diretório. Confira a versão
   ativa com `npx wrangler@4 deployments list`.
2. Somente após revisão, CI verde e merge, publique do commit integrado
   com `npx wrangler@4 deploy`. Não altere o DNS nem habilite
   `global_fetch_strictly_public`. O fetch ao domínio do site precisa
   chegar ao Pages.
3. Confira a abertura, uma aula, os arquivos para prática, os dois 301
   antigos e os redirecionamentos dos emails. Confira o botão de login
   Google na conta e o One Tap na home após cada publicação. Nunca
   registre cookies, tokens ou dados pessoais.

Após o desligamento da #306, a correção de problemas é no site e no
Worker. Não restaure versões que dependem do Cloud Run. O histórico do
D1 cobre 30 dias no plano verificado durante a virada.
