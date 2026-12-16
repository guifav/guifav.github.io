# Proxy do curso e do login do guifav.dev

Primeira entrega da #306. O commit 2494ece contém o módulo ativo lido na
Cloudflare em 16/12/2026 (SHA-256 do arquivo original
`07f565629c6ad770ebf77b0079fcfdcbfdf87276eaa094631d65418f02051c01`).
Preserve as cinco rotas e a data de compatibilidade do Wrangler. O login do
site inteiro passa por este Worker, inclusive após a retirada do Cloud Run.

## Antes de publicar

Rode `npm test` com o Node de `blog-src/.nvmrc` e
`npx wrangler@4 deploy --dry-run` neste diretório. Confira a versão ativa
com `npx wrangler@4 deployments list` e registre o ID para rollback.
Após merge e CI verde, use `npx wrangler@4 deploy` a partir do código
mergeado. Não altere DNS. Com `CURSO_ORIGEM = "app"` e sem o segredo de
prévia, a origem do curso continua no Cloud Run.

Confira a abertura, uma aula, os dois 301 antigos com parâmetros e
`/__/firebase/init.json`. Confira também o login Google e One Tap em
`/conta/` e a entrada no app. Não registre cookies, tokens ou dados pessoais.

## Prévia temporária da entrega 4

1. Depois de publicar o HTML no Pages, gere 32 bytes aleatórios em hexadecimal
   minúsculo em memória local. Calcule o SHA-256 do **texto** de 64 caracteres
   em UTF-8, sem quebra de linha. Passe apenas o resumo hexadecimal pela
   entrada padrão de `npx wrangler@4 secret put CURSO_PREVIA_SHA256`.
   Esta operação publica uma versão. Repita as conferências de login.
2. No navegador de teste, instale o valor original como cookie de sessão
   `__Secure-curso-previa`, host exclusivo `guifav.dev`, Secure, HttpOnly,
   SameSite=Lax, Path=/cursos/chatgpt-no-dia-a-dia. Use a API de cookies
   do navegador, sem imprimir o valor nem colocá-lo em URL ou histórico.
3. Confira no mesmo endereço o site com noindex no perfil de teste e o app
   em outro perfil. A prévia não é uma proteção de conteúdo. As aulas são
   públicas no repositório. A seleção vale para o tráfego pelo proxy.
4. Remova o cookie e revogue a prévia com
   `npx wrangler@4 secret delete CURSO_PREVIA_SHA256` ao terminar.

## Virada e retorno

Só na entrega 5, depois das aprovações e da importação, mude a variável
`CURSO_ORIGEM` para `site`. Preserve a política de subrequisições da zona
para que o fetch a guifav.dev chegue ao Pages. Não habilite
`global_fetch_strictly_public`. Os links dos emails antigos usam
`next=/dia/<dayId>`. O proxy monta o endereço da aula sem abrir sessão.
A página de descadastro deve ler a query no navegador e usar caminhos
absolutos para os recursos, pois o proxy serve as duas variantes de barra.

Até o desligamento, volte a `app` para desfazer a virada e reverta o PR
correspondente. Se o próprio proxy apresentar regressão, restaure a versão
anterior com `npx wrangler@4 rollback <ID>` e confira novamente curso,
redirecionamentos, login Google e One Tap. Nunca remova este Worker.


### Ordem da entrega 5

A primeira importação e a conferência de totais precedem a mudança de
origem. Na versão já publicada da entrega 4, use
`npx wrangler@4 deploy --var CURSO_ORIGEM:site` no checkout do merge
daquela entrega. Teste os endereços, o login e a conta. Repita a importação
com o mesmo checkpoint, compare os totais e simule o heating antes de
integrar o PR da virada. O arquivo de configuração deste PR registra a
mesma origem. O job do heating acompanha a main na atualização diária.

Confira a publicação do Pages e o IndexNow. Só então publique o
blog-newsletter do merge da entrega 5 para ativar os envios. Para
interrompê-los use `npx wrangler@4 deploy --var CURSO_EMAILS_ATIVO:0`
no diretório desse Worker. A retomada exige nova conferência das reservas
da rodada para evitar envios repetidos.
