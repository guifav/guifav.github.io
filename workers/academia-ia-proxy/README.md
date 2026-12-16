# Proxy do curso e do login do guifav.dev

Este Worker atende o login de todo o site em `/__/auth/*` e
`/__/firebase/*`. Preserve o Worker e as cinco rotas. As aulas vêm do
GitHub Pages. As duas rotas antigas de academia-ia fazem 301 para o curso.
Links de sessão de emails antigos só redirecionam para uma aula ou para
a abertura. As telas de saída e confirmação usam HTML sem rastreadores e
não repassam parâmetros ao Pages.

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
