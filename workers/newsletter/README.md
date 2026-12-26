# Worker `blog-newsletter`

Inscrição da newsletter do blog guifav.dev (issue #21, parte A). Recebe o formulário do blog, manda o email de confirmação e, quando o link é aberto, cadastra o contato no segmento do Resend.

| Rota | O que faz |
| --- | --- |
| `POST /subscribe` | Confere a origem, aplica o limite por IP, confere o Turnstile, valida o email, aplica o limite por endereço, consulta a lista de emails bloqueados (#214; email bloqueado, ou lista ilegível, não recebe nada) e manda o email com o link assinado, que leva dentro da assinatura a origem da visita (issue #114). Responde sempre com 303 para `/blog/inscricao-enviada/`, exceto com Turnstile reprovado (`/blog/assinar/#erro-verificacao`). Com `lista=radar` (formulário do `/radar/`, issue #261), a confirmação sai de `RADAR_FROM` com o texto do Radar, o link leva a lista assinada e as respostas vão para `/radar/inscricao-enviada/` e `/radar/#erro-verificacao`; outro valor de `lista` responde 400. |
| `GET /confirm` | Valida o link (HMAC-SHA256, 48 h), consulta o marcador `forgotten` (#134) para recusar links emitidos antes ou no instante da remoção (em falha ou prazo estourado do D1, devolve 502 sem chamar o Resend), consulta a lista de emails bloqueados (#214; bloqueado: `/blog/inscricao-invalida/` sem tocar no Resend nem no D1; lista ilegível: 502), cria ou reativa o contato no segmento, grava a propriedade `site_confirmed_at` e a conversão `newsletter_confirm` (issue #97), com a origem que veio no link (#114), e redireciona para `/blog/inscricao-confirmada/`. Link inválido, expirado ou anterior à remoção: `/blog/inscricao-invalida/`. Link do Radar (`l=radar`, #261): inscreve também no tópico do Radar, grava os interesses `EXPERT_INSIGHTS` e `AI_RADAR` e usa `/radar/inscricao-confirmada/` e `/radar/inscricao-invalida/`. |
| `POST /material` | Formulário das páginas de material (`/ferramentas/planilha-custos-ia/`, `/ferramentas/mapa-decisao-ia/`, `/materiais/livro-desbloqueando-a-inteligencia-artificial/`). Confere a origem, o limite por IP, o Turnstile, o email, o limite por endereço (chave `material:<email>`) e a lista de emails bloqueados (#214; email bloqueado, ou lista ilegível, não recebe o email e não grava nada, com a mesma resposta), grava a conversão `material_request` (email ainda não comprovado, `verified = 0`, com o `ga_client_id` do campo `ga_cid` quando válido, issue #99, e a origem da visita, issue #114) e manda pelo Resend, de `MATERIAL_FROM`, um email com um link assinado por arquivo (7 dias) e, só se a caixa `insights=sim` veio marcada, o link de confirmação da lista. Não cria contato. Responde 303 para `<pagina>enviado/`, exceto com Turnstile reprovado (`<pagina>#erro-verificacao`), onde `<pagina>` vem do catálogo (`src/materiais.ts`). |
| `GET /material/download` | Confere o link (HMAC-SHA256 com prefixo `m1` e o id do arquivo: nunca vale como confirmação, e o link de um arquivo não abre outro), consulta o marcador `forgotten` (#134) para recusar links emitidos antes ou no instante da remoção (em falha ou prazo estourado do D1, entrega o arquivo sem gravar conversão nem mandar evento ao GA4), lê o arquivo do bundle ou em stream do bucket R2 `MATERIAIS_R2`, grava a conversão `material_download` (issue #97) com `request_id` apontando para o pedido, `file` com o arquivo baixado e a origem herdada do pedido (#114), manda ao GA4 o evento `material_download` pelo Measurement Protocol (issue #99) e devolve o arquivo como anexo, sem cache (com `content-length` nos arquivos do R2). Link inválido, expirado ou anterior à remoção: `<pagina>#link-expirado`. |
| `POST /resend/webhook` | Webhook da conta do Resend para o site e os cursos (#197, #306 e #321). Exige `RESEND_HEATING_WEBHOOK_SECRET` no formato svix (`whsec_` + base64; ausente ou inválido responde `503 webhook não configurado` sem ler o corpo), corpo até 64 KiB (`413` acima disso; recusa antes de ler quando `Content-Length` já excede) e assinatura svix válida (`svix-id`, `svix-timestamp` dentro de ±5 min e `svix-signature` `v1,<base64>` em tempo constante, calculada sobre `svix-id.svix-timestamp.` concatenado aos bytes brutos do corpo; a decodificação UTF-8 continua exigida para o JSON; falha responde `401`). Mapeia `email.delivered` -> `email_entregue`, `email.opened` -> `email_aberto`, `email.clicked` -> `email_clicado` e `email.complained` -> `email_spam` em `engagement_events` (`source = 'resend'`, `ref = data.email_id`, id idempotente `rs:` + SHA-256 de `svix-id\nemail`), de forma síncrona antes de responder 200. No `email_clicado`, grava também `link` (migração `0017_engagement_link.sql`, #226): esquema, host e caminho do destino, sem consulta, fragmento nem usuário e senha (as UTMs ficam de fora); nulo quando o caminho tem `@`, literal ou codificado (inclusive codificado de novo, como `%2540` ou `%25%34%30`), quando a URL não é http(s) ou quando fica fora de 10 a 2048 caracteres (os limites do CHECK da 0017), e o sinal é gravado do mesmo jeito. Nos outros sinais, `link` é nulo. Extrai o remetente de `data.from` de forma estrita (endereço puro ou `Nome <endereco>` com um único par `<>`, `>` como último caractere, sem `@`, `,` ou `;` antes do `<` e endereço validado como email, comparado em minúsculas): reserva `cursos@guifav.dev` para as [tags do curso](#webhook-e-respostas-do-curso-321). Grava também `curso:<slug>` quando o remetente é `<slug>@guifav.dev` com o slug em `HEATING_CURSOS` (`wrangler.toml`, slugs `[a-z0-9][a-z0-9-]{0,63}` separados por vírgula; slugs fora do padrão e slugs cujo `<slug>@guifav.dev` também esteja em `HEATING_REMETENTES_SITE` são recusados da lista de cursos com log curto de contagem, mantendo o remetente como `site`), e `site` só quando o endereço está em `HEATING_REMETENTES_SITE` (`wrangler.toml`, endereços separados por vírgula; endereços fora do formato de email são ignorados com log curto); qualquer outro remetente (inclusive ausente ou malformado) não grava, responde `200 {"ok":true,"ignorado":"remetente_desconhecido"}` e loga só a contagem. Abertura (`email.opened`) e clique (`email.clicked`) só gravam quando a lista `to` inteira tem exatamente um item (contando inválidos; com mais de um, respondem `200 {"ok":true,"ignorado":"varios_destinatarios"}` sem gravar); entrega e spam continuam gravando por destinatário. Ignora outros tipos (`200 {"ok":true,"ignorado":"<tipo>"}`), cliques sem URL http(s) válida, links de descadastro (`resend.com`, `resend.dev` ou caminho com `unsubscribe`/`descadastr`) e links para `/prioridade` em `guifav.dev` ou `insights.guifav.dev` (página e rota removidas em 28/11; links antigos em emails já enviados continuam ignorados e não gravam nada). Também ignora (`ignorado: confirmacao`, #261) o clique no link de confirmação da inscrição (`insights.guifav.dev/confirm`) e a abertura e o clique de qualquer email com a tag `tipo=confirmacao`, que o `POST /subscribe` grava em toda confirmação; a devolução desse email continua gravando. Consulta `heating_optout` (HMAC com `FORGET_HMAC_KEY` e prefixo `heating-optout-v1\n`) na mesma instrução SQL do `INSERT`, evitando corrida com a oposição gravada pelo `heating_sync.py --optout`, e não grava quando há oposição (`gravados` conta só as linhas inseridas, por `meta.changes`). Falha do D1 responde `500` para o Resend reenviar, com log curto sem email. Sinais do Resend, corte A (#250, migração `0020_resend_sinais.sql`): `email.bounced` com `bounce.type = Permanent` grava `email_bounce` (um destinatário só, como abertura e clique; `Transient` responde `ignorado: bounce_temporario`; a mensagem do servidor de destino nunca é gravada); todo evento de email grava `campanha` (o `broadcast_id`, UUID em minúsculas) e `mensagem` (o Message-ID, 5 a 300 caracteres ASCII visíveis `<...@...>`), nulos quando faltam ou saem do formato; o clique grava `ua_classe` (`navegador`, `scanner` ou `desconhecido`, por regra fixa sobre `click.userAgent`), nunca o user agent nem o IP. Eventos de contato, sem remetente, entram no contexto `site` com `ref` de escopo: `contact.topics.updated` no tópico `TOPIC_ID` grava `email_descadastro` (`opt_out`) ou `email_reinscricao` (`opt_in`) com `ref = topico` (outro tópico: `ignorado: outro_topico`); `contact.updated` com `unsubscribed: true` grava `email_descadastro` com `ref = conta`, exceto email em `email_bloqueado` (`ignorado: bloqueado_no_crm`, o descadastro veio do sync de bloqueio), e `unsubscribed: false` grava `email_reinscricao` só se o último estado da conta registrado até o instante do evento for `email_descadastro` (`ignorado: sem_descadastro`). Falha ao ler `email_bloqueado` responde `500`. Os sinais novos nunca pontuam; desde a régua v2 (#251) descadastro e devolução bloqueiam os sinais de email no `heating_sync.py`, e `ua_classe = scanner` descarta o clique. |
| `POST /identidade` | Vínculo `uid -> email` das sessões logadas no site e no curso (épico #197, corte 2). Aceita `POST` e preflight `OPTIONS` com CORS restrito a `Origin: https://guifav.dev` (sem credenciais/cookies; `Origin` diferente responde `403`), corpo opcional `application/x-www-form-urlencoded` de até 1 KiB com os campos da origem da visita (`origem_canal`, `origem_fonte`, `utm_source`, `utm_medium`, `utm_campaign`, `origem_entrada`, os mesmos dos formulários e revalidados por `parseOrigem`; acima disso `413`, UTF-8 inválido `400`), limite por IP (`RL_IP`, `429`) e `Authorization: Bearer <ID token do Firebase>`. Verifica o ID token via WebCrypto RS256 com o JWKS do securetoken (cache em memória pelo `max-age` do `Cache-Control`, prazo de 3 s na busca), exigindo `alg = RS256`, `kid` no JWKS, `iss = https://securetoken.google.com/mindapps`, `aud = mindapps`, `exp` no futuro (folga zero) e `iat` no passado (folga de 5 min), `sub` de 1 a 128 em `[0-9A-Za-z]`, `email_verified === true`, email válido e `firebase.tenant === "guifav-dev-g6dp4"`. Qualquer falha na verificação responde `401` sem detalhe e loga motivo curto sem email nem token. Com oposição em `heating_optout` (mesma instrução SQL, sem corrida; detectada por `meta.changes = 0`), não grava e responde `409` sem corpo, com CORS, e o `assets/auth.js` desliga o vínculo naquele navegador e tira o `user_id`; senão faz upsert em `site_identities` (`uid`, `email`, `linked_at`), grava a conversão `site_login` em `conversions` só quando a chamada traz corpo (o `assets/auth.js` atual sempre manda, no mínimo `origem_canal=desconhecida`; a chamada sem corpo é de um `auth.js` antigo em cache durante a publicação e grava só o vínculo, então a conversão nunca nasce sem a origem que o cliente novo manda) (comprovada, `verified = 1`, sem material, `interests = '[]'`, com a origem da visita; id SHA-256 de `site_login\n<email>`, então uma por pessoa, e a repetição é ignorada; na mesma guarda de `heating_optout`) e responde `204`. O `conversoes_sync.py` cria a Pessoa no Twenty a partir dela, como num download (épico #197, decisão do Gui de 27/11). Falha ao gravar a conversão responde `500` (o site tenta de novo na página seguinte; o upsert é idempotente). Falha do D1, ou resposta do D1 sem `meta.changes`, responde `500` com log curto sem email. |
| `GET`/`POST`/`DELETE /curso/progresso` | Progresso pelo email verificado no token do site. O GET lê, o POST grava e o DELETE desmarca uma aula apenas no curso de texto. Limite próprio por IP `RL_CURSO` (60/min). Ver os contratos de cada curso abaixo. |
| `GET`/`PUT /conta/perfil` | Perfil opcional da área logada `/conta/` (issue #284, tabela `user_profiles`, migração `0023_conta_perfil_lgpd.sql`). Usa a mesma verificação RS256 do ID token do Firebase de `/identidade` (tenant `guifav-dev-g6dp4`, `email_verified === true`; o email do titular vem só do token, nunca do corpo), CORS restrita a `Origin: https://guifav.dev` (sem credenciais/cookies; `OPTIONS` libera `GET, PUT, POST, DELETE`; outra origem responde `403`, método inválido `405` com `Allow`), `cache-control: no-store` em todas as respostas e limite por IP próprio, `RL_CONTA` (60 por minuto, namespace `2104`, separado de `RL_IP` e `RL_CURSO`). `GET` lê `user_profiles` para o email do token e responde `200` com `{email, name, role, company, company_website, updated_at}` (strings vazias e `updated_at: null` quando ainda não há linha). `PUT` exige `content-type: application/json` e corpo de até 4 KiB (`413` acima disso; UTF-8/JSON inválido, campo não texto ou acima do limite responde `400`), limpa caracteres de controle e espaços em `name`, `role` e `company` (até 200 caracteres cada), valida e normaliza `company_website` como host público sem esquema, porta, caminho, credenciais nem `www.` redundante (até 255 caracteres; rejeita `localhost`, sufixos internos, IPs literais e esquemas fora de http/https; vazio salva `null`), faz upsert preservando as colunas `crm_*` e devolve `200` com o perfil salvo. Token ausente ou inválido responde `401`; falha do D1 responde `500` com log curto sem email. |
| `POST /conta/lgpd-remocao` | Pedido de remoção de dados pela área logada `/conta/` (issue #284, tabela `lgpd_pedidos`, migração `0023_conta_perfil_lgpd.sql`). Não apaga dados no Worker: envia um alerta operacional pelo Resend (de `CONTA_FROM`, endereço padrão `conta@guifav.dev`, fora de `HEATING_REMETENTES_SITE` e de `HEATING_CURSOS` para o webhook de heating ignorar todos os eventos) para `CONTACT_FORWARD_TO` (segredo normalizado e validado como email) com o titular e os comandos operacionais (`--forget` e `--forget-curso`, sem data variável no corpo). Usa a mesma CORS (`Origin: https://guifav.dev`), `cache-control: no-store`, `RL_CONTA`, limite de corpo de 4 KiB (`413` acima disso; corpo vazio ou objeto JSON opcional, UTF-8/JSON inválido responde `400`) e autenticação RS256 de `/conta/perfil`. Sem `FORGET_HMAC_KEY` válida (>= 32 caracteres), `RESEND_API_KEY` ou `CONTACT_FORWARD_TO` válido (ou com `CONTA_FROM` vazio), responde `500` sem ler o D1 nem chamar o Resend. Antes do envio, adquire atomicamente em `lgpd_pedidos` (por `email_hmac`, HMAC-SHA256 com `FORGET_HMAC_KEY` e prefixo `lgpd-pedido-v1\n`, nunca email em claro) um lease temporário curto de 60 s (`now - 24 h + 60 s`, condicional a `pedido_em <= now - 24 h`): falha do D1 (ou ausência de `meta.changes`) responde `500` com log curto sem email sem chamar o Resend, e `meta.changes === 0` (trava de 24 h ou lease ativo, inclusive entre isolates e na virada do dia UTC) responde `429` sem chamar o Resend. Envia ao Resend com prazo limitado estritamente abaixo do lease (`30 s < 60 s`, via `AbortController`) usando `Idempotency-Key` estável por titular (`lgpd-<32 hex>`, mantida por 24 h no Resend, cobrindo toda a janela inclusive na virada do dia UTC) e payload JSON idêntico byte a byte. Se o Resend responder `409` com `name: "concurrent_idempotent_requests"`, mantém o lease curto sem promover para 24 h e responde `429`. Em qualquer outra falha do Resend (outro `409`, HTTP não 2xx, erro de rede ou timeout), libera condicionalmente o próprio lease (`DELETE FROM lgpd_pedidos WHERE email_hmac = ? AND pedido_em = ?`) e responde `502` (se o `DELETE` falhar no D1, loga sem email e o lease ainda expira sozinho em 60 s, nunca em 24 h). Somente após `2xx` do Resend, promove `pedido_em` de forma monotônica para a trava real de 24 h usando o instante pós-resposta (`max(inicio, pos_2xx)`), para o D1 nunca liberar antes do vencimento da chave de 24 h do Resend sob latência positiva; se essa escrita pós-envio falhar no D1, registra erro curto no log sem email e responde `200`, pois o alerta já foi enviado e a `Idempotency-Key` de 24 h protege contra duplicata. |
| `GET`/`PUT`/`DELETE /conta/salvos` | Artigos salvos da área logada `/conta/#salvos` e do botão `Salvar artigo` nos posts de `/blog/<slug>/` (issue #284, corte 3, tabela `saved_articles`, migração `0024_saved_articles.sql`). Usa a mesma verificação RS256 do ID token de `/identidade` (tenant `guifav-dev-g6dp4`, `email_verified === true`; email extraído exclusivamente do token), CORS restrita a `Origin: https://guifav.dev` (sem credenciais/cookies; `OPTIONS` libera `GET, PUT, POST, DELETE`; outra origem responde `403`, método inválido `405` com `Allow: GET, PUT, DELETE, OPTIONS`, rota desconhecida `404`), `cache-control: no-store`, limite por IP próprio `RL_CONTA` (`429`) e limite de corpo de 4 KiB (`413` em `PUT` e `DELETE`). `GET` lê até 500 artigos de `saved_articles` para o email do token, ordenados por `saved_at DESC, slug ASC`, e devolve `200` com `{salvos: [{slug, read, saved_at, updated_at}, ...]}`. `PUT` exige `content-type: application/json` e objeto JSON `{slug, read?, saved_at?, only_existing?}` com `slug` casando `^[a-z0-9][a-z0-9-]{0,179}$`, `read` e `only_existing` booleanos opcionais e `saved_at` opcional no formato ISO UTC `AAAA-MM-DDTHH:MM:SS.mmmZ` com data de calendário válida e não futura (UTF-8/JSON inválido ou qualquer campo fora do padrão respondem `400`): se `(email, slug)` já existe, atualiza `updated_at` e `read` (quando informado, preservando sempre o `saved_at` original e o `read` anterior se omitido, mesmo com 500 itens salvos); se não existe e `only_existing: true`, responde `404` sem inserir nada (evita reinserir artigo removido em outra aba ao alternar lido/não lido); caso contrário, insere atomicamente com `saved_at` (quando informado, para o fluxo de desfazer remoção) ou o instante atual impondo o teto de 500 artigos na própria instrução SQL (`WHERE (SELECT count(*) FROM saved_articles WHERE email = ?) < 500`), respondendo `409` ao exceder o limite ou `200` com `{ok: true, salvo: {slug, read, saved_at, updated_at}}`. `DELETE` aceita `?slug=<slug>` na query string (ou corpo JSON `{slug}` com `content-type: application/json` como fallback quando `?slug` está ausente e há corpo; `slug` ausente ou inválido responde `400`), apaga `(email, slug)` de forma idempotente e devolve `200` com `{ok: true, slug}`. Token ausente ou inválido responde `401`; falha do D1 responde `500` com log curto sem email. |
| `POST /conta/material` | Envio de material por email pela área logada `/conta/#materiais` (issue #284, corte 4), sem Turnstile e sem caixa dos Expert Insights (`confirmLink` sempre `null`, tag `insights=nao`), compartilhando `enviarMaterial()` (`src/material-envio.ts`) com o `POST /material` público. Usa a mesma verificação RS256 do ID token de `/identidade` (tenant `guifav-dev-g6dp4`, `email_verified === true`; email extraído exclusivamente do token), CORS restrita a `Origin: https://guifav.dev` (`OPTIONS` libera `GET, PUT, POST, DELETE`; outra origem responde `403`, método inválido `405` com `Allow: POST, OPTIONS`), `cache-control: no-store`, limite por IP `RL_CONTA` (`429`) e limite de corpo de 4 KiB (`413`). Exige `content-type: application/json` e objeto JSON `{material, ga_cid?, ga_sid?, canal?, fonte?, utm_source?, utm_medium?, utm_campaign?, entrada?}` (UTF-8/JSON inválido ou `material` fora de `src/materiais.ts` responde `400`; `ga_cid`/`ga_sid` e origem revalidados como no fluxo público). Sem `CONFIRM_SECRET`/`FORGET_HMAC_KEY` válidas (>= 32 caracteres) ou `RESEND_API_KEY`/`MATERIAL_FROM`/`WORKER_URL`/`REPLY_TO`, responde `500`. Aplica o limite por endereço compartilhado `RL_EMAIL` (`material:<email>`, respondendo `429` JSON sem gravar nem chamar o Resend) e a trava `email_bloqueado` (#214, fail-closed sem gravar nem enviar: quando o email está em `email_bloqueado`, devolve `200` indistinguível para não expor bloqueio do CRM; em falha ou timeout do D1 ao ler a lista, responde `503` JSON). Quando liberado, assina os links com `MATERIAL_TTL_MS` (7 dias, preservando `GET /material/download` e `--forget`) e envia pelo Resend de `MATERIAL_FROM`: se o Resend recusar (HTTP não-2xx) ou falhar na rede, responde `502` JSON sem gravar `material_request` nem emitir `generate_lead`; quando o Resend aceita, grava `material_request` (`verified = 0`, id `requestId(m.id, email, materialExp(now))`, `ga_cid`/`ga_sid` e origem) em `conversions`, envia `generate_lead` ao GA4 apenas quando `recordConversion` retornar `'inserted'` (PR #283) e responde `200` (`{ok: true, mensagem: "Enviamos o link para <email>. Ele vale por 7 dias."}` ou plural para materiais com mais de um arquivo). Token ausente ou inválido responde `401`. |
| `GET /conta/materiais` | Histórico de downloads comprovados de materiais do titular para os selos da aba `/conta/#materiais` (issue #284, corte 4). Usa a mesma verificação RS256 do ID token de `/identidade` (email extraído exclusivamente do token), CORS restrita a `Origin: https://guifav.dev` (outra origem responde `403`, método inválido `405` com `Allow: GET, OPTIONS`), `cache-control: no-store` e limite por IP `RL_CONTA` (`429`). Consulta `conversions` no D1 para o email do token com `action = 'material_download' AND verified = 1 AND material IS NOT NULL`, agrupado por `material` (`MAX(occurred_at)`), ignorando `material_request` não comprovado e outros emails, e responde `200` com `{downloads: {"<material_id>": "<iso_utc>", ...}}`. Token ausente ou inválido responde `401`; falha do D1 responde `500` com log curto sem email. |
| `GET`/`PUT /conta/emails` | Preferências de email da área logada `/conta/#emails` e do interruptor rápido do Radar em `/conta/#inicio` (issue #284, corte 5, `src/conta-emails.ts` e `src/resend-contacts.ts`), sem double opt-in. Usa a mesma verificação RS256 do ID token de `/identidade` (tenant `guifav-dev-g6dp4`, `email_verified === true`; email extraído exclusivamente do token), CORS restrita a `Origin: https://guifav.dev` (`OPTIONS` libera `GET, PUT, POST, DELETE`; outra origem responde `403`, método inválido `405` com `Allow: GET, PUT, OPTIONS`), `cache-control: no-store`, limite por IP `RL_CONTA` (`429`), limite de corpo de 4 KiB (`413` em `PUT`) e logs sanitizados sem email. Sem `RESEND_API_KEY`, `SEGMENT_ID`, `TOPIC_ID`, `RADAR_TOPIC_ID` ou `FORGET_HMAC_KEY` válida (>= 32 caracteres), responde `500`. `GET` consulta `email_bloqueado` (#214; erro responde `502`, bloqueado devolve `200 {expert_insights: false, radar: false, bloqueado: true}` sem chamar o Resend) e lê ao vivo no Resend (`GET /contacts/<email>` via `contactPath`, `inSegment` paginado em `SEGMENT_ID` e `GET /contacts/<id>/topics` paginado em até 20 páginas de 100): `404`, `unsubscribed: true` ou fora do segmento devolvem `200` com ambos `false`; ativo devolve os booleanos reais de `TOPIC_ID` e `RADAR_TOPIC_ID`; falha de rede/JSON/5xx/cursor inválido responde `502` e `429` do Resend no contato ou nos tópicos responde `503` (nos segmentos, `502`), nunca inventando estado. `PUT` exige `content-type: application/json` e `{lista: 'expert_insights' \| 'radar', ativo: boolean, canal?, fonte?, utm_source?, utm_medium?, utm_campaign?, entrada?}` (UTF-8/JSON inválido, `lista` fora da lista ou `ativo` não booleano respondem `400`; origem revalidada via `parseOrigemJson`) e serializa mutações por email no isolate via `withEmailLock`. Ao desligar (`ativo: false`), nunca envia `unsubscribed: true`: `404` é no-op `200`, e para qualquer contato existente (inclusive com `unsubscribed: true` ou fora do segmento) aplica `PATCH /contacts/<id>/topics` com `opt_out` apenas no tópico pedido, preservando o outro tópico e sem gravar conversão. Ao ligar (`ativo: true`), consulta `email_bloqueado` (erro `502`; bloqueado `403 {ok: false, bloqueado: true, erro}`) e lê o estado ao vivo no Resend: ao ligar `radar`, ativa `TOPIC_ID` junto só se o contato nunca teve `opt_out` registrado nesse tópico (`eiPrev !== 'opt_out'`); ao ligar `expert_insights`, mantém `RADAR_TOPIC_ID: opt_in` apenas se já estava efetivamente ativo no segmento (nunca ressuscita tópico dormente). Quando o(s) tópico(s) já estão ativos no segmento, responde `200` como no-op puro sem tocar no D1 nem no Resend. Na transição real desligado -> ligado, grava a prova write-ahead em `conversions` antes de mutar o Resend (`action = 'newsletter_confirm'`, `verified = 1`, id determinístico HEX64 `SHA-256('conta_newsletter_confirm\n<email>\n<topicos_ordenados>\n<AAAA-MM-DD>')`, 1 retry imediato em `'error'`; persistindo erro, responde `502` mantendo o Resend intacto). Em seguida aplica no Resend: se `!activeInSeg`, faz upsert com os 2 tópicos explícitos, `unsubscribed: false`, `SEGMENT_ID` e `properties.site_confirmed_at` (com fallback 409/422 aplicando `PATCH /topics` antes de `PATCH /contacts` e `POST /segments/<id>` + `safeInSegment`); se `activeInSeg`, grava `PATCH /contacts/<email>` com `{unsubscribed: false, properties: {site_confirmed_at}}` antes do `PATCH /topics` parcial contendo apenas os tópicos em transição para `opt_in`. Em falha do Resend com erro de rede ambíguo ou prova `'inserted'`, confirma o estado ao vivo em 3 estados (`'ativo'`, `'inativo'` ou `'indeterminado'`): `'ativo'` preserva a prova (executando o upsert monotônico se `'duplicate'`) e responde `200`; `'inativo'` faz rollback condicional `DELETE FROM conversions WHERE id = ? AND occurred_at = ? AND synced_at IS NULL` apenas quando o Passo 1 retornou `'inserted'` e responde `502`/`503`; `'indeterminado'` nunca executa rollback (e executa o upsert monotônico se `'duplicate'`) respondendo `502`/`503`. Se o Passo 1 retornou `'duplicate'` e o Resend confirmou sucesso, executa um upsert atômico monotônico (`ON CONFLICT(id) DO UPDATE SET occurred_at = ... WHERE synced_at IS NULL`) para recriar a linha ou avançar `occurred_at` estritamente além do timestamp da tentativa anterior, tornando inócuo um rollback atrasado de outro isolate mesmo no mesmo milissegundo ou com clock skew. Devolve `200 {ok: true, expert_insights, radar, expert_insights_ligado_junto}`. Token ausente ou inválido responde `401`. |
| `GET`/`POST /conta/certificados` | Certificados de conclusão da área logada `/conta/#cursos` (#305, `src/certificados.ts`, tabela `certificado`, migração `0027_certificados.sql`). Mesma verificação do ID token, CORS, `no-store`, `RL_CONTA` e corpo de 4 KiB das demais rotas de `/conta/`. O `GET` devolve `certificados`, `elegiveis` e `linkedin_publicacao_ativa`. O `POST` recebe `curso` e `nome` e só emite com 100% das aulas em `curso_progresso` (30 no Sutskever 30, 31 no ChatGPT no dia a dia); com aula faltando responde `409`. Emitir de novo devolve o certificado existente (`200`). O nome tem de 2 a 120 caracteres, pelo menos uma letra e nenhum caractere invisível ou de controle. |
| `PATCH /conta/certificados/<codigo>` | Edita o `nome` ou tira do ar e republica a página (`publico`). Certificado de outra conta responde `404`. |
| `POST /conta/certificados/<codigo>/publicar` | Publica o certificado no LinkedIn da pessoa (`src/linkedin-publicar.ts`) com a autorização dada na janela do LinkedIn. `multipart/form-data` com `code`, `texto` (até 3.000 caracteres) e `imagem` (PNG até 2 MB). Exige certificado público e os segredos `LINKEDIN_CLIENT_ID` e `LINKEDIN_CLIENT_SECRET`. O token é usado uma vez e não é gravado. Quando o post foi enviado e o LinkedIn não confirmou (prazo, erro de rede ou 5xx na última etapa), a resposta traz `possivelmente_publicado: true`, e a tela pede para conferir o perfil antes de tentar de novo. |
| `GET /certificados/<codigo>` | Página pública do certificado em `guifav.dev/certificados/*` (rota de zona no `wrangler.toml`), com nome, curso e data, sem email. `noindex` e `no-store`. Código inexistente, malformado ou fora do ar recebe o mesmo `404`. |

Os materiais ficam em dois lugares, sem cópia pública no site: arquivos pequenos ficam em `materiais/` e entram no Worker como módulos de dados (`[[rules]]` no `wrangler.toml`, ligados em `src/worker.ts`); arquivos grandes (como o PDF do livro) ficam no bucket R2 privado `blog-materiais` (binding `MATERIAIS_R2` no `wrangler.toml`) e são lidos em stream a cada download sem carregar o arquivo inteiro em memória. O catálogo (id, página, título, arquivos com `r2Key` opcional, interesses) está em `src/materiais.ts`. Para trocar um arquivo do bundle, substitua-o em `materiais/` e faça o deploy; para trocar um arquivo do R2, envie o objeto novo pelo Wrangler (comando abaixo). O registro de quem pediu cada material é o log de envios do Resend, com as tags `material` e `insights`.

`site_confirmed_at` registra o opt-in pelo site. A sincronização com o export do Substack (`blog-src/scripts/import_subscribers.py --sync`) nunca descadastra quem tem esse campo.

Os limites (cerca de 5 pedidos por IP e 1 email por endereço a cada 60 s, no `wrangler.toml`) usam o rate limit nativo do Workers, que é aproximado e conta separado em cada localidade do Cloudflare. Junto com o Turnstile, eles contêm abuso, mas não são um teto global garantido.

O link carrega o email e a validade, e a assinatura prova a origem. O único estado é o D1 `blog-admin` (binding `DB`, esquema nas migrações do painel), com as conversões do site (issue #97):

- `conversions`: uma linha por ação com email comprovado pelo link assinado (`material_download`, `newsletter_confirm` no `/confirm`), pela área logada (`newsletter_confirm` no `PUT /conta/emails`, onde a conta Google já comprova o email) ou pelo login com a conta Google (`site_login`, gravada pelo `POST /identidade`), com o material (nulo na confirmação e no login), os interesses do catálogo naquele momento e a data. Nos links assinados públicos (`/confirm` e `/material/download`), o `id` é o SHA-256 da ação com a assinatura do link (só a forma canônica vale): abrir de novo o mesmo link não duplica, e um pedido novo gera outra linha. No `PUT /conta/emails`, o `id` é o SHA-256 HEX64 de `conta_newsletter_confirm\n<email>\n<topicos_ordenados>\n<AAAA-MM-DD>` (deduplicado por combinação de tópicos e dia UTC). No login, o `id` é o SHA-256 de `site_login\n<email>`: uma linha por pessoa, sem interesses nem client_id do GA4, com a origem da visita do primeiro login. Nos fluxos por link, dois pedidos do mesmo endereço no mesmo segundo produzem o mesmo link e contam como uma conversão. `synced_at` fica nulo até o sync da fase 2 levar a linha ao Twenty (veja "Conversões no Twenty" abaixo).
- Pedido e download por pessoa (issue #99): `material_request` guarda o email do pedido com `verified = 0` (o email só é comprovado quando o link é aberto) e o `ga_client_id` que o formulário mandou (`ga_cid`, preenchido pelo `assets/track.js` só com os cookies aceitos). O id do pedido é o SHA-256 do material, do email e da validade dos links; o download recalcula o mesmo id a partir do link verificado e grava em `request_id`. A tabela `material_requests` (só contagem) saiu na migração 0005.
- GA4 (issue #99): no download, o Worker manda `material_download` (`material_id`, `file_id`) ao Measurement Protocol, com o `client_id` do pedido, que liga o download à visita no GA4; sem ele, com um `client_id` aleatório (contagem anônima). Nunca leva email. Precisa de `GA4_MEASUREMENT_ID` (no `wrangler.toml`) e do segredo `GA4_API_SECRET`; sem o segredo, o evento não sai, e o log diz isso. No GA4, registre `material_id` e `file_id` como dimensões personalizadas de evento.
- Origem da visita (issue #114, migração 0006): `origin_channel` (busca, assistente, social, email, pago, outro_site, direto ou desconhecida), `origin_source` (google, bing, chatgpt, perplexity, claude, copilot, gemini, linkedin, youtube, github ou outro; nula em direto e desconhecida), `utm_source`, `utm_medium` e `utm_campaign` (só se casarem com `[a-z0-9._-]{1,64}`) e `landing_path` (caminho da página de entrada, sem query). Um rótulo, sem identificador: a URL completa de onde a pessoa veio, o termo buscado, gclid e afins, IP e user agent nunca entram, e o CHECK da migração recusa no próprio D1 qualquer valor fora das listas e dos padrões.
  - **Navegador:** o `assets/track.js` classifica a visita na primeira página da aba e guarda o rótulo no `sessionStorage` (`site_origin_v1`), que nenhuma navegação interna troca e que some ao fechar a aba. No envio dos formulários com `action` em `/subscribe` ou `/material` deste Worker, ele põe os campos ocultos `origem_canal`, `origem_fonte`, `utm_source`, `utm_medium`, `utm_campaign` e `origem_entrada`, com ou sem o aceite dos cookies (legítimo interesse; o banner não muda). Os campos nascem no envio, então os formulários do blog, da home e das páginas de material não mudam. Precedência do canal: clique pago, `utm_medium` de email ou de rede social, fonte conhecida do `utm_source`, host do referrer (ou pacote do app Android), `fbclid` e, por último, `utm_medium` `organic` ou `referral`. Um id de clique pago (`gclid`, `gbraid`, `wbraid` e `dclid` para google, `msclkid` para bing, `li_fat_id` para linkedin) classifica a visita como `pago` e dá a fonte quando não há `utm_source`; o `fbclid` não é anúncio (a Meta o põe em todo link que sai do Facebook e do Instagram) e só indica `social` sem outro sinal. Nenhum desses valores é guardado.
  - **Worker:** `src/origem.ts` revalida cada campo contra as mesmas listas e padrões. Campo fora do padrão vira nulo sozinho; sem canal válido (formulário sem JavaScript ou campo adulterado), o canal é `desconhecida`. Linhas anteriores à migração ficam com a origem toda nula (sem medição).
  - **Inscrição:** nos fluxos públicos (`/subscribe` e `/confirm`), a conversão `newsletter_confirm` só nasce no clique do email. A origem vai dentro do link de confirmação, no parâmetro `o` (os seis campos separados por `~`), coberto pela assinatura (payload `v2`): trocar ou tirar a origem invalida o link, e o Worker não guarda nada antes do clique. Os links `v1` emitidos antes do deploy continuam valendo até expirar, sem origem. A confirmação que sai do email de material (caixa dos Expert Insights) leva a origem do pedido do material. Na área logada (`PUT /conta/emails`), como o email já vem comprovado pelo ID token do Google, a conversão `newsletter_confirm` nasce sem clique em email, na transição desligado -> ligado, com a origem enviada no corpo JSON.
  - **Material:** o pedido grava a origem; o download a herda do pedido pelo `request_id`.
  - **GA4:** `contact_click` e `schedule_click` levam `origin_channel` e `origin_source` (só quando há fonte). Registre os dois como dimensões personalizadas de evento no GA4, para lê-los também nos relatórios; no BigQuery eles já chegam em `event_params`. É piso: só conta quem aceitou os cookies ou o sinal sem cookie do Consent Mode.
  - Mudar uma lista ou um padrão é mudar juntos `src/origem.ts`, o `assets/track.js`, uma migração nova com o CHECK e o `blog-src/scripts/conversoes_sync.py` (o `test_conversoes_sync.py` confere que as quatro listas são iguais).
- Nos fluxos públicos (`/confirm`, `/material` e `/material/download`), a gravação é de melhor esforço e roda depois da resposta (`ctx.waitUntil`): se o D1 falhar ou demorar, o arquivo é entregue e a confirmação conclui do mesmo jeito, e o log registra a falha sem o email. Exceção na área logada (`PUT /conta/emails`): a prova `newsletter_confirm` é gravada sincronamente em write-ahead no D1 antes de mutar o Resend (com rollback condicional se o Resend confirmar inativo após falha).
- Um verificador de links do provedor de email que abra o link de download conta como clique. O email só vai ao endereço digitado, então a conversão ainda é dessa caixa de entrada; o risco aceito é alguém digitar o email de outra pessoa e o verificador dela abrir o link.

**Conversões no Twenty (issue #97, fase 2):** `blog-src/scripts/conversoes_sync.py` leva as linhas com `synced_at` nulo ao Twenty (crm.guifav.dev) e roda de hora em hora na KVM (`/root/.roger/bin/blog-conversoes-sync.sh`, minuto 23, alerta por email se o script falhar ou houver linha inválida). Simulação por padrão; grava com `--apply`. Ele cria, se faltarem, o objeto "Conversão do site" (`siteConversion`, ligado à Pessoa, com a origem da visita em "Origem: canal", "Origem: fonte", "utm_source", "utm_medium", "utm_campaign" e "Página de entrada", issue #114) e, na Pessoa, os campos "Interesses (site)", "Última conversão no site", "Email comprovado no site" e "client_id do GA4 (site)". A regra de cada caso está no docstring do script; as principais:

- Pessoa nova só nasce de uma ação com o email comprovado (download, confirmação ou login no site), só com o email. O pedido sem clique (`verified = 0`) só vira Conversão se o email já for uma Pessoa; senão a linha fica pendente e vai junto quando o email chegar ao CRM.
- "Interesses (site)" só ganha valores: uma tag tirada à mão volta se a pessoa tiver uma conversão nova com o tema. Interesse novo no catálogo (`src/materiais.ts`) vira opção nova das multi-seleções, com o rótulo do catálogo; nunca renomeie um id já gravado.
- Remoção a pedido do titular (contact@guifav.dev, issue #134): `printf '%s\n' "$EMAIL" | python3 scripts/conversoes_sync.py --forget` mostra o que sai (exige `FORGET_HMAC_KEY` com 32 caracteres ou mais; o sync normal não precisa dela), e com `--apply` grava primeiro o marcador mínimo na tabela `forgotten` do D1 (migração `0007_forgotten.sql`), antes de qualquer leitura do D1 ou do Twenty, depois apaga no Twenty as Conversões cujos ids são as linhas do email no D1, relê o Twenty para provar que nenhuma sobrou e só então apaga as linhas em `conversions` no D1. As linhas do D1 são o diário da remoção: se algo falhar no meio (mesmo na leitura do Twenty), o marcador já bloqueia cliques antigos, `conversions` fica intacta e repetir o comando conclui, mesmo que o email da Pessoa tenha mudado no CRM. A Pessoa e os campos do site dela ficam (decisão do Gui, 2026-11-23), como a privacidade diz; se a pessoa pedir para apagar o contato também, apague a Pessoa à mão no Twenty. Se a pessoa pedir para apagar o contato no Resend, faça sempre nesta ordem: rode primeiro o `--forget --apply` e só depois apague o contato no Resend à mão, porque um clique num link de confirmação entre os dois passos recriaria o contato. O email vai pela entrada padrão, e nada do que o script imprime ou grava em `forgotten` tem email em claro. Rode na KVM com as mesmas variáveis do wrapper.
- Marcador `forgotten` (issue #134): guarda apenas `email_hmac` (HMAC-SHA256 em hexadecimal minúsculo de `forget-v1\n` + email normalizado, calculado com `FORGET_HMAC_KEY`, nunca o email em claro) e `forgotten_at` (data da remoção pelo relógio do próprio D1, em ISO UTC com milissegundos; em repetição do `--forget`, o upsert mantém a data mais recente). Fica guardado por 8 dias (o link de download vale 7 dias, e o dia extra dá folga de relógio). No sync horário (`conversoes_sync.py --apply`) e no `--forget --apply`, os marcadores com `forgotten_at` mais velho que 8 dias (pelo relógio do D1) são apagados logo depois da contagem, antes de ler o Twenty, então a limpeza não depende de o Twenty estar no ar; sem `--apply`, o script só conta esses registros em `marcadores_vencidos`. No `/confirm` e no `/material/download`, o Worker calcula a emissão do link (`x` menos 48 h na confirmação ou menos 7 dias no download) e recusa links emitidos antes ou no instante de `forgotten_at` sem gravar no D1, chamar o Resend nem enviar evento ao GA4. Links emitidos depois da remoção valem normalmente. A leitura do marcador tem prazo de 1,5 s (`FORGET_TIMEOUT_MS`): se falhar ou estourar o prazo, o `/confirm` responde 502 sem chamar o Resend e o `/material/download` entrega o arquivo sem gravar conversão nem avisar o GA4. Corrida residual: no `/material/download`, um clique que leu `forgotten` um instante antes de o `--forget --apply` gravar o marcador ainda pode gravar pela `waitUntil`; a janela é de milissegundos e repetir o `--forget --apply` apaga o que tiver sobrado.
- Lixeira do Twenty: a REST esconde o que foi apagado pela interface, mas os campos únicos (`eventoId` e o email principal da Pessoa) continuam valendo, então o script lê Pessoas e Conversões com a lixeira. Conversão na lixeira não é recriada nem restaurada. Email cuja única Pessoa está na lixeira fica pendente e conta em `pessoa_na_lixeira` (o wrapper alerta): restaure a Pessoa ou apague-a de vez. O `--forget` apaga de vez também as Conversões que estão na lixeira.
- Id da Pessoa no D1 (issue #193, migração `0008_conversions_twenty.sql`): ao marcar `synced_at`, o sync grava em `twenty_person_id` o id da Pessoa no Twenty ligada a cada Conversão, para o link do painel `/admin/contatos`. Também preenche as linhas já sincronizadas antes da migração 0008 (`synced_at` preenchido e `twenty_person_id` nulo) a partir da relação `pessoa` (`pessoaId`) das Conversões já lidas do Twenty (inclusive na lixeira), sem escrever nada no Twenty e mesmo quando não há linhas pendentes. Os contadores `ids_a_preencher`, `sem_conversao_no_crm` (linha sincronizada sem Conversão correspondente no CRM ou sem `pessoaId` válido; fica nula, sem erro) e `pessoa_id_invalido` (id de Pessoa ausente ou fora do padrão do CHECK, inclusive o `pessoaId` ausente de uma Conversão que já existia no Twenty; a linha é marcada com a coluna nula) aparecem sempre na saída. O `--forget` apaga o id junto com a linha de `conversions`.
- Contas unidas (issues #304 e #363): quem une dois emails em `/conta/` vira uma Pessoa só no Twenty na rodada seguinte, em até cerca de uma hora. O script usa o merge do Twenty, que apaga de vez a Pessoa que sai; a recuperação é pelo backup diário. Fica a que tem o email principal da conta, e o bloqueio de envio de qualquer uma é mantido. O campo `pessoasUnidas` guarda os ids das que saíram, e é por ele que o sync, o heating e as remoções acham a que ficou a partir de um id antigo do D1: não apagar. `pessoas_unidas` conta as que saíram; `pessoas_a_juntar`, as contas que o script não junta sozinho (email principal de fora da conta, email de outra conta, pedido de remoção ou Pessoa alterada durante a rodada); `uniao_de_pessoas_falhou`, as que o Twenty recusou (código 2, com alerta).
- Emails bloqueados (issue #214): o Gui marca no Twenty o campo Bloqueado da Pessoa (todos os emails dela; é o único lugar do bloqueio); o `blog-src/scripts/bloqueados_sync.py` (wrapper a cada 15 minutos na KVM) copia esses emails para a tabela `email_bloqueado` do D1 (migração `0016_email_bloqueado.sql`), só com o HMAC-SHA256 de `bloqueado-v1\n` + email normalizado com `FORGET_HMAC_KEY`, e marca o contato no Resend como `unsubscribed: true`. Antes de mandar a confirmação (`/subscribe`) ou o material (`/material`), e antes de inscrever (`/confirm`), o Worker consulta a tabela com o mesmo prazo de 1,5 s do marcador `forgotten`; se a consulta falha ou estoura o prazo, o envio não sai (no `/confirm`, 502). O `/material/download` não consulta a lista: não envia email, e um link já entregue antes do bloqueio continua baixando. Um email que deixa de estar bloqueado no Twenty volta a receber depois do ciclo seguinte do sync.
- Sync e `--forget` nunca rodam juntos: os dois pegam o mesmo lock (`CONVERSOES_SYNC_LOCK`, padrão `/tmp/guifav-conversoes-sync.lock`), e o segundo sai com erro em vez de esperar.
- Datas com milissegundos do começo ao fim (o Worker grava `toISOString()`), e a validação de cada linha segue o que o Worker grava (o email com a regra do `normalizeEmail`).

## Testes

```
npm test
```

Node 22.18 ou mais novo (TypeScript direto pelo `node --test`). Os testes rodam no workflow do Pages, junto com os do blog.

## Conta esperada nas gravações (#350)

Quem remove da conta o próprio email de entrada passa, com a mesma sessão, a usar uma conta separada. Para um pedido atrasado não gravar na conta nova o que foi feito na antiga, cada gravação informa a conta a que se destina.

- **Identificador:** `GET /conta/perfil`, `/conta/salvos`, `/conta/vinculos`, `/conta/certificados` e `/curso/progresso` devolvem `conta`, o HMAC do email principal com `FORGET_HMAC_KEY`. A página só guarda e devolve o valor; ele não é o email e não serve de credencial.
- **Envio:** cabeçalho `x-conta-esperada` em toda gravação da tabela abaixo. O nome está em `access-control-allow-headers` (`CORS_HEADERS_CONTA`, em `src/conta-esperada.ts`).
- **Conflito:** conta diferente da atual, vazia ou malformada recebe `409` com `codigo: "conta_mudou"`, e nada é gravado. A conferência é feita na chegada e repetida dentro da instrução (ou de cada instrução do lote) que grava. A mesma transação lê a condição, e é essa leitura que decide entre conflito e sucesso: se a conta mudar logo depois da gravação, a resposta continua de sucesso. A resposta não traz a conta nova: a página precisa reler antes de tentar de novo.
- **União no meio do pedido:** com a conta informada, o pedido também recebe o conflito, em vez de seguir para o novo principal. O destino da gravação é sempre a conta informada.
- **Conta que muda e volta durante o pedido:** o que foi recusado nunca vira sucesso. Em `POST /conta/vinculos/confirmar` e na saída por `PUT /curso/emails`, em que a guarda aborta o lote, a resposta pode ser `500` em vez do conflito.
- **Repetição do mesmo pedido:** é conferida de novo contra a conta atual. Repetir a remoção do próprio login responde `conta_mudou`, porque a primeira já separou a conta. Se o login voltar à mesma conta, o identificador volta a valer.
- **Sem o cabeçalho:** só páginas abertas antes da #350 gravam assim. Até 21/01/2027 o pedido funciona como antes. A partir de 22/01/2027, 0h de Brasília (`CONTA_OBRIGATORIA_DESDE`, em `src/conta-esperada.ts`), ele recebe `428` com `codigo: "conta_ausente"`, nada é gravado e a pessoa precisa recarregar a página. Cada recusa deixa `gravação recusada: conta_ausente` no log, sem email. Para adiar, mude a data e faça o deploy.
- **Limpeza depois da data:** a constante e a comparação com ela em `abrirTrava` deixam de ter função e podem sair. `Trava` continua aceitando `null`, porque os links assinados dos emails gravam sem conta informada.

| Rota | Onde grava | Trava |
|---|---|---|
| `PUT /conta/perfil` | conta principal | sim |
| `PUT` e `DELETE /conta/salvos` | conta principal | sim |
| `POST` e `DELETE /conta/vinculos`, `POST /conta/vinculos/confirmar` | conta principal | sim |
| `POST /conta/certificados`, `PATCH /conta/certificados/<codigo>` | conta principal | sim |
| `POST /conta/lgpd-remocao` | conta principal | sim |
| `POST` e `DELETE /curso/progresso`, `PUT /curso/emails` | conta principal | sim |
| `POST /conta/vinculos/pedido`, `POST /conta/certificados/<codigo>/publicar` | nada no D1 | só na chegada (também recusa sem a conta) |
| `POST /conta/material`, `PUT /conta/emails`, `POST /identidade` | email do próprio login | não: a união e a separação não mudam esse endereço |
| `POST /curso/emails`, `/curso/confirmar`, `/curso/descadastro` | endereço do formulário ou do link | não: não há conta aberta na página |

Rota nova que grave na conta principal usa `abrirTrava`, `condicaoConta` em cada instrução e `gravarNaConta`, e entra na lista `ROTAS` de `tests/conta-esperada.test.ts`.

## Progresso dos cursos

O navegador envia o ID token em Authorization, com origem do site. O GET recebe
`?curso=<slug>`. POST e DELETE usam formulário com `curso` e `aula`.
A linha 0 é a inscrição. O Sutskever 30 mantém o POST de inscrição e as
aulas 1 a 30, resposta 204 e leitura de `inscrito` e `aulas` (#221).
O ChatGPT no dia a dia (#306) aceita somente aulas 1 a 31. Dia 0 é aula 1.
O GET inclui `emails` e não inscreve. A primeira aula cria inscrição sem
autorizar emails. O POST devolve `created` para o navegador emitir
`course_signup` só na criação. A sincronização usa `sincronizar=1`.
O DELETE é idempotente e preserva a inscrição. Uma remoção por
`heating_sync.py --forget-curso` bloqueia gravações e apaga progresso,
inscrição, envios e certificados daquele curso, inclusive na limpeza diária.
O `--forget` do site não apaga o curso.

### Dados do curso após a #306

O ChatGPT no dia a dia usa o D1 do site. A tabela `curso_inscricao` guarda
a inscrição e a opção de emails. A tabela `curso_progresso` guarda as aulas
marcadas e `curso_email_envio` registra os envios. O login continua no
Firebase Auth. O UID histórico da inscrição e os 31 IDs de dia do
[catálogo](../../dados/chatgpt-no-dia-a-dia.json) mantêm o vínculo dos
eventos de progresso mesmo após uma troca de login.

A migração e o desligamento terminaram na #306. O leitor da origem antiga,
a importação, o desligamento e seus testes específicos ficaram no histórico
Git de `blog-src/scripts`. Não há importação nem sincronização com o app
antigo na publicação. Mantenha a validação dos links de descadastro já
enviados e o [proxy do login e dos links antigos](../academia-ia-proxy/README.md).

A oposição ao heating preserva o progresso. A exclusão do curso bloqueia
novas gravações pelo Worker. O teste de `--forget-curso` em
[test_heating_sync.py](../../blog-src/scripts/test_heating_sync.py) também
confere a limpeza de uma gravação tardia. O CI roda essa prova com SQLite
em memória e mantém os testes de identidade, progresso e opção de emails.

### Emails do ChatGPT no dia a dia (#306 e #321)

A entrega 5 da #321 prepara os oito modelos e a confirmação. **A publicação
deste código já troca o remetente dos envios ativos.** A configuração do
repositório tem `CURSO_EMAILS_ATIVO = "1"`. Esta entrega não altera a chave,
a agenda, as demais listas nem o roteamento. Para liberar o novo remetente
à base, seguir a seção
[Recebimento ativo e liberação do remetente](#recebimento-ativo-e-liberação-do-remetente).
A [imagem da #306](docs/curso-emails.png) é histórica e não serve para
aprovar as novas mensagens.

Para validar localmente em `workers/newsletter`, rode `npm test` no Node 22.
Os testes usam as migrações do painel em SQLite em memória, relógio controlado
e respostas simuladas. Para inspecionar os dois formatos sem disparar emails,
este exemplo gera uma prévia local com links de confirmação e saída inertes.
Use `null` no lugar de uma contagem para ver a sequência sem login.
Na notificação de aula, o quinto argumento é a primeira aula pendente.

```sh
node --input-type=module <<'JS'
import { MODELOS, cursoEmail, confirmacaoCurso } from './src/curso-email.ts';
const mensagens = [
  confirmacaoCurso('#confirmar', '#sair'),
  ...MODELOS.map(tipo => tipo === 'aula' ? cursoEmail(tipo, 5, 1, '#sair', 1)
    : cursoEmail(tipo, 1, tipo === 'conclusao' ? 31 : 0, '#sair')),
];
for (const { html, text } of mensagens) console.log(html, text);
JS
```

Os links novos usam `CONFIRM_SECRET` com finalidades distintas para entrada
e saída. `DRIP_HMAC_SECRET` continua verificando os descadastros do app antigo.

Com login, o GET de progresso devolve a opção atual. `PUT /curso/emails`
recebe o ID token e `emails=1` ou `emails=0`. Sem login, `POST /curso/emails`
recebe o formulário com Turnstile, usa os limites por IP e por endereço e
responde 202. O link expira em 48 horas. A confirmação acontece por
`POST /curso/confirmar`. Se houver uma saída antes da primeira inscrição,
`curso_confirmacao_cancelada` guarda somente o HMAC de remoção do curso
e a hora da saída. Assim o link anterior não vale mais. A primeira
rodada após 48 horas apaga o registro, mesmo com os envios desligados.
A marca de esquecimento também o remove na mesma transação.
O link de saída não expira e só
`POST /curso/descadastro` altera a preferência. Nenhum dos dois links abre
sessão. O webhook assinado suspende os envios em caso de denúncia de spam
ou devolução permanente, mesmo se a pessoa tiver recusado a pontuação.

O POST grava a aula e a reserva da notificação elegível na mesma transação.
O envio continua em `waitUntil` sem atrasar a resposta. Desmarcar uma aula
cancela as tentativas pendentes baseadas no progresso anterior, mesmo que
a pessoa volte ao mesmo conjunto de aulas. Remarcar
preserva as chaves e não cria outra notificação. A sincronização continua
sem envio imediato. Marcar a aula 31 avulsa não envia notificação. Só há
conclusão com as 31 marcações, qualquer que seja a última aula marcada.

O catálogo fornece o dia público (`weekdayLabel`, Dia 0 a Dia 30) e o
título literal. A coluna `aula` vai de 1 a 31 e é interna. A orientação
do diário vem do subtítulo, da síntese ou de uma dica sobre a atividade
da aula.

Com conta, o assunto da notificação identifica a aula marcada e o botão
abre a primeira pendente, mesmo fora de ordem. O progresso conta marcações
de um total de 31. Sem conta, o botão segue `proxima_aula` e o email omite
o progresso. Boas-vindas às 8h55 permitem o diário das 9h para quem tem
conta. Sem conta, só há outra aula no dia seguinte. Uma marcação às 8h55
com notificação entregue permite o diário das 9h. A sincronização sem
envio mantém a pausa de 24 horas desde a prática.

O cron roda das 9h às 9h50 de Brasília, de dez em dez minutos. Atende até
20 pessoas em sequência por rodada. Um bloqueio confirmado no CRM desliga
os emails do curso e invalida as reservas daquela opção, sem ocupar vaga
nem apagar progresso. Se a consulta falhar ou exceder o prazo, o Worker
mantém a opção e a reserva, sem chamar o Resend nem consumir uma tentativa.
A contagem das 9h50 exclui bloqueios confirmados e conclusões já encerradas.

A chave de idempotência inclui o curso, o email e o tipo de envio com o
identificador da aula ou a data local, quando aplicável. Após cinco minutos,
a fila pode retomar uma reserva abandonada ou uma falha com a mesma chave.
São até quatro solicitações ao Resend nas 24 horas a partir da reserva
original. Uma solicitação que pode ter saído antes de uma interrupção
conta nesse limite.

Somente uma resposta HTTP de sucesso confirma transporte e permite avançar
a sequência. `409 concurrent_idempotent_requests` admite nova tentativa.
`409 invalid_idempotent_request` registra falha e fecha a janela de repetição
daquela chave, como no cancelamento de uma aula. Nunca troque a chave para
forçar uma entrega. A confirmação do formulário fica fora da fila. A chave
usa o hash do pedido renderizado, que já incorpora o instante e a atribuição
assinada. Repetir o mesmo pedido no mesmo milissegundo produz a mesma chave.
Duas atribuições que geram assinaturas diferentes usam chaves diferentes.
O HTTP 202 do formulário apenas acusa o recebimento do pedido.

A migração aditiva [0029](../admin/migrations/0029_curso_email_render.sql)
acrescenta cinco campos opcionais em `curso_email_envio`. A reserva guarda
`versao_email` e `aulas_marcadas` (um bit por aula, nulo sem login). A
autorização final grava `payload_sha256` sobre os bytes exatos do JSON
antes da primeira chamada. Se há aula de destino, também grava `dia_id` e
`dados_aula` com os campos públicos usados na mensagem. São dia e título
do destino, dia e título da marcação quando houver, orientação quando
usada. Não guarda dados do formulário,
texto privado, HTML, links assinados, assinaturas ou cópia do endereço.

Os gatilhos da 0029 descartam mapa, destino, dados editoriais e hash na
mesma transação do sucesso, conflito terminal, quarta falha ou cancelamento
por mudança de progresso ou de opção. A primeira rodada após 24 horas
fecha a janela das reservas versionadas pendentes com `iniciado_em=NULL`
e aciona a mesma limpeza, inclusive com o envio desativado. Assim um recuo
do relógio não reabre a janela. A quarta chamada interrompida perde os
dados transitórios na primeira rodada após o prazo de cinco minutos.
A versão segue a retenção e a remoção da reserva. Na união #304,
as chaves de um adicional continuam impedindo duplicatas, mas a janela de
tentativas daquele endereço fecha e seus dados de renderização não migram.

Após a primeira autorização, a versão corrente (3) reconstrói a mensagem com os campos
da reserva e seus endereços públicos fixos. A repetição independe do catálogo
do novo deploy, de memória local e do `REPLY_TO` do site. A última escrita
verifica inscrição, opção, progresso, reserva, metadados e hash. A divergência
impede o transporte. O alerta de versão incompatível traz só a contagem.
Não registrar payload, link, assinatura, chave ou destinatário em evidências.

Para mudar o modelo, layout, URLs, assinatura, remetente, tags ou serialização,
registre uma nova versão em `formatos`. Há dois caminhos para a anterior.
Com a consulta de pendências [abaixo](#recebimento-ativo-e-liberação-do-remetente)
vazia logo antes do deploy, ela sai no mesmo PR, como na passagem para a 3.
Se houver pendências, preserve o código, as constantes, o vetor de bytes do
teste e a geração dos links até a última janela ficar vazia. Mantenha `CONFIRM_SECRET` estável e preserve
a validação dos links de saída já emitidos. Um formato desconhecido nunca
é substituído pelo atual. A primeira troca, a partir de reservas sem versão,
exige a verificação abaixo.

Como o banco exige `tentativas >= 1`, se a primeira consulta falhar, a
mesma linha fica na etapa `:autorizar` (por exemplo, `conclusao:autorizar`).
O número 1 identifica a primeira tentativa ainda disponível. Ao autorizar
o envio, o Worker retoma a chave original na mesma linha, sem alterar
`iniciado_em`. O sufixo nunca entra na chave de idempotência do Resend.

Com 31 aulas, a inscrição passa a `completed` com `emails=0` também quando
a entrega se esgota, expira ou perde a validade por mudança de opção.
A rodada normal recupera inscrições antigas nessas condições sem registrar
um envio fictício. Quem se descadastrou ou tem email inválido mantém esse
estado mesmo com as 31 aulas, para a saída nunca se perder.

A limpeza mantém os diários por 30 dias mesmo com o envio desligado.
A reserva do diário
também ocupa o dia efetivo da tentativa, incluindo quando a repetição
acontece no dia seguinte. As demais chaves impedem repetições enquanto a
inscrição existir. A remoção do curso elimina todas as chaves.

#### Aviso único da mudança (#306)

`src/curso-aviso.ts` manda um só email a quem se inscreveu antes de
17/12/2026, para contar que o curso mudou para o site. A variável
`CURSO_AVISO` do `wrangler.toml` controla o envio:

| Valor | Efeito |
|---|---|
| vazio (padrão) | nada sai |
| `teste` | só `CONTACT_FORWARD_TO` recebe, uma vez por dia e por texto |
| `inscritos` | cada pessoa da lista recebe uma vez |

O aviso sai depois da fila das aulas, no mesmo cron, até 20 pessoas por
rodada. Ficam fora os descadastrados, os emails inválidos, os adicionais de
uma conta, quem pediu remoção e os bloqueados no CRM. Também fica fora quem
concluiu com opção de email registrada e sem o email de conclusão enviado
nela, porque até a versão 3 a conclusão apagava o descadastro. Se a lista de
bloqueio não puder ser lida, nada sai. A chave `aviso:2026-12` em
`curso_email_envio` impede a repetição e é gravada antes da chamada ao Resend.
Marcar ou desmarcar aulas não cancela a nova tentativa. Uma falha repete com a mesma chave até quatro vezes, só nas 24 horas em que o
Resend reconhece a repetição. O aviso não religa os lembretes nem muda o
status da inscrição. O link de saída é o mesmo dos outros emails.

**Para enviar**, sempre com o ok do Gui em cada passo:

1. Trocar para `teste` por PR, publicar o Worker e conferir o email às 9h.
2. Trocar para `inscritos` por PR e publicar depois das 9h50, para a primeira
   rodada ser a das 9h do dia seguinte.
3. Conferir as contagens por estado e então voltar a variável para vazio:

```sql
SELECT estado, tentativas, count(*) AS pessoas FROM curso_email_envio
WHERE curso='chatgpt-no-dia-a-dia' AND chave='aviso:2026-12' GROUP BY 1,2;
```

Encerrado o envio, o módulo, a variável e o texto podem sair do código. As
linhas do banco ficam, como prova de quem recebeu.

## Deploy

O deploy é manual, depois do merge, e não está no CI. O DNS de `guifav.dev` só muda com ok do Gui.

Exceção: quando o site passa a depender de um comportamento novo do Worker e o Worker novo continua compatível com o site antigo, o deploy do Worker vem ANTES do merge, a partir do SHA aprovado, para o Pages nunca publicar um formulário que o Worker em produção ainda não entende. Foi o caso da inscrição no Radar (#261, corte 2): com o Worker antigo, o formulário do `/radar/` mandaria `lista=radar`, o campo seria ignorado e a pessoa confirmaria só nos Expert Insights.

**Área logada (`/conta/`, issue #284):** também segue a ordem **antes do merge** na `main`, porque o merge já publica no GitHub Pages o menu global com os links para `/conta/`, o botão `Salvar artigo` nos posts de `/blog/<slug>/` e a própria página `/conta/`, que consomem `GET`/`PUT /conta/perfil`, `POST /conta/lgpd-remocao`, `GET`/`PUT`/`DELETE /conta/salvos`, `GET /conta/materiais`, `POST /conta/material` e `GET`/`PUT /conta/emails`. A ordem obrigatória antes do merge é:

1. Aplicar as migrações `0023_conta_perfil_lgpd.sql` e `0024_saved_articles.sql` no D1 remoto, a partir de `workers/admin/`: `npx wrangler@4 d1 migrations apply blog-admin --remote` (criam apenas tabelas novas `user_profiles`, `lgpd_pedidos` e `saved_articles`, compatíveis com o Worker anterior; os cortes 4 e 5 reutilizam `conversions` e `email_bloqueado` existentes e não exigem migração nova).
2. Conferir os segredos `CONTACT_FORWARD_TO`, `FORGET_HMAC_KEY` e `RESEND_API_KEY` com `npx wrangler@4 secret list` em `workers/newsletter/` (as variáveis `SEGMENT_ID`, `TOPIC_ID` e `RADAR_TOPIC_ID` já vêm de `[vars]` no `wrangler.toml`) e publicar o Worker a partir do SHA aprovado: `npx wrangler@4 deploy`.
3. Fazer sonda sem efeito colateral contra o Worker publicado, sem token e com `Origin: https://guifav.dev`: `GET https://insights.guifav.dev/conta/perfil`, `POST https://insights.guifav.dev/conta/lgpd-remocao`, `GET https://insights.guifav.dev/conta/salvos`, `GET https://insights.guifav.dev/conta/materiais`, `POST https://insights.guifav.dev/conta/material`, `GET https://insights.guifav.dev/conta/emails` e `PUT https://insights.guifav.dev/conta/emails` devem responder `401` (em vez de `404`).
4. Só então fazer o merge na `main` para o GitHub Pages publicar o menu global, o botão nos posts e `/conta/`.

O `--forget` (`blog-src/scripts/conversoes_sync.py --forget --apply`) conta e apaga também as linhas do email em `user_profiles`, `lgpd_pedidos` e `saved_articles` (além das demais tabelas do site), então as migrações `0023` e `0024` precisam estar aplicadas antes de rodar o `--forget` atualizado. Em rollback do Worker, a `0023` e a `0024` criam apenas tabelas novas e não alteram tabelas existentes, então reverter o Worker não exige desfazer as migrações.

**Certificados (#305):** a migração e o Worker também entram **antes do merge**, nesta ordem:

1. Aplicar a `0027_certificados.sql`, a partir de `workers/admin/`: `npx wrangler@4 d1 migrations apply blog-admin --remote`. Ela só cria a tabela `certificado` e é compatível com o Worker e os scripts anteriores. A partir do merge, o `heating_sync.py` lê essa tabela quando há alguém em `curso_esquecido`, e o `--forget-curso` sempre apaga dela: sem a migração, os dois falham, inclusive a rodada diária das 13:53 UTC.
2. Publicar o Worker a partir do SHA aprovado: `npx wrangler@4 deploy`. Ele responde ao site anterior sem mudança. Publicado sem a tabela, quebraria também a união de contas.
3. Conferir sem token e com `Origin: https://guifav.dev` que `GET https://insights.guifav.dev/conta/certificados` responde `401`, e que `https://guifav.dev/certificados/inexistente` responde o `404` do Worker, com `x-robots-tag: noindex, nofollow`.
4. Fazer o merge, que publica a área de certificados em `/conta/`.

Em rollback do Worker, a tabela pode ficar.

**Conta esperada (#350):** sem migração e sem segredo novo. O Worker vai ao ar **antes** da página que envia `x-conta-esperada`; ele responde ao site anterior sem mudança. Conferir com um preflight (`OPTIONS https://insights.guifav.dev/conta/perfil`, `Origin: https://guifav.dev`) que `access-control-allow-headers` traz `x-conta-esperada`. Depois que a página estiver publicada, o rollback do Worker exige reverter a página primeiro: o Worker anterior não autoriza o cabeçalho, e o navegador bloquearia todas as gravações.

**Livro no R2 (issue #183):** o bucket privado `blog-materiais` e o objeto `livro/desbloqueando-a-inteligencia-artificial.pdf` já existem na conta Cloudflare. O deploy do Worker (`npx wrangler@4 deploy`) precisa rodar logo depois do merge: sem ele, o formulário da página do livro responde `400 material desconhecido`. Para substituir o PDF no R2:

```
npx wrangler@4 r2 object put blog-materiais/livro/desbloqueando-a-inteligencia-artificial.pdf --file <pdf> --content-type application/pdf --remote
```

**Conversões (issues #97, #99 e #114):** antes do `wrangler deploy` deste Worker, aplique as migrações `0004_conversions.sql`, `0005_conversions_pedido.sql` e `0006_conversions_origem.sql` no D1, a partir de `workers/admin/`: `npx wrangler@4 d1 migrations apply blog-admin --remote`. Sem as tabelas, o Worker funciona, mas cada download e confirmação gera um erro no log e nenhuma conversão é gravada. O mesmo vale para a `0006` (#114): um Worker com a origem sobre um D1 sem as colunas novas não grava conversão nenhuma, então a migração vem sempre antes do deploy. A ordem inversa (D1 com a `0006` e Worker antigo) é segura: as colunas novas ficam nulas, e por isso o rollback do Worker não precisa desfazer a migração. O sync novo (`conversoes_sync.py`) lê as colunas novas e falha, sem gravar nada, enquanto a `0006` não estiver aplicada. Por isso a ordem é: migração, sync novo na KVM e só então o Worker. O sync antigo levaria ao Twenty, sem origem, as conversões que o Worker novo grava, e as marcaria como sincronizadas; o sync novo funciona com a origem nula. O wrapper da KVM roda o script a partir da `main` atualizada, então, depois do merge, a migração vem antes da rodada seguinte (minuto 23). Grave o segredo do GA4 com `npx wrangler@4 secret put GA4_API_SECRET` (o valor vem do GA4, em Admin > Fluxos de dados > guifav.dev > Segredos da API do Measurement Protocol). Depois do deploy, baixe um material com um endereço legível e confira a linha com `npx wrangler@4 d1 execute blog-admin --remote --command "SELECT action, material, occurred_at FROM conversions ORDER BY occurred_at DESC LIMIT 1"`; apague a linha de teste em seguida.

**Marcador de remoção (issue #134):** a ordem obrigatória do deploy é:

1. Aplicar a migração `0007_forgotten.sql` no D1, a partir de `workers/admin/`: `npx wrangler@4 d1 migrations apply blog-admin --remote`.
2. Gravar o mesmo segredo `FORGET_HMAC_KEY` (32 caracteres ou mais, por exemplo `openssl rand -base64 48`) no Worker (`npx wrangler@4 secret put FORGET_HMAC_KEY`) e no ambiente do wrapper da KVM (`/root/.roger/bin/blog-conversoes-sync.sh`).
3. Só então publicar o Worker (`npx wrangler@4 deploy`).

O que acontece em cada ordem errada:

- **Worker publicado antes de `FORGET_HMAC_KEY` no Worker** (ou com chave de menos de 32 caracteres): todas as rotas respondem `500 Worker sem configuração`.
- **Worker publicado antes da migração `0007`**: toda leitura em `forgotten` falha; `/confirm` responde `502` sem chamar o Resend, e `/material/download` entrega o arquivo sem gravar conversão nem mandar evento ao GA4.
- **Sync ou `--forget` na KVM rodando antes da migração `0007`**: o script falha ao contar ou gravar marcadores na tabela inexistente, sem alterar o Twenty nem o D1. Como o wrapper da KVM roda a partir da `main` atualizada, aplique a `0007` logo depois do merge e antes da rodada seguinte (minuto 23).
- **Sync na KVM rodando antes da migração `0008`** (issue #193): o sync consulta `twenty_person_id` logo no início e falha sem alterar o Twenty nem o D1; o `--forget` continua funcionando sem ela. Como o wrapper da KVM roda a partir da `main` atualizada, aplique a `0008_conversions_twenty.sql` logo depois do merge e antes da rodada seguinte (minuto 23).
- **`--forget` sem `FORGET_HMAC_KEY` na KVM** (ou com chave curta): falha antes de qualquer leitura ou escrita. O sync normal continua funcionando sem ela.
- **`FORGET_HMAC_KEY` diferente entre o Worker e a KVM**: os HMACs não batem; o `--forget` grava o marcador com uma chave, o Worker busca com outra e não encontra, deixando links antigos passarem sem bloqueio.
- **Rollback do Worker**: a `0007` cria apenas a tabela nova `forgotten` e não altera `conversions`; um Worker antigo a ignora, então reverter o Worker não exige desfazer a migração.

**Heating de contatos e oposição (épico #197, corte 1):** o engajamento de cada curso é separado do engajamento no site (decisão do Gui, 2026-11-27). Cada linha de `engagement_events` e `heating` pertence a um `context`: `site` (conversões, emails da newsletter e dos materiais, blog e site) ou `curso:<slug>` (cadastro, aulas e emails do próprio curso, com `<slug>` de 1 a 64 caracteres em `[a-z0-9-]` começando por letra ou número); em `heating`, a chave primária é `(context, email)`. A oposição em `heating_optout` vale para todos os contextos: quem se opõe não é pontuado no site nem em curso algum. Desde 28/11 (decisão do Gui), a oposição é pedida por email a `contact@guifav.dev` e gravada com `blog-src/scripts/heating_sync.py --optout`; a página `/prioridade/` e a rota `POST /prioridade` foram removidas.

- **Remetentes do site (`HEATING_REMETENTES_SITE` no `wrangler.toml`):** endereços separados por vírgula, comparados em minúsculas (valor inicial `insights@guifav.dev,insights@expert.guifav.dev`: o remetente dos materiais e da confirmação neste Worker e o dos broadcasts dos Expert Insights em `blog-src/scripts/newsletter_draft.py`; desde a #261, também `radar@expert.guifav.dev`, o remetente do AI Intelligence Radar, que conta no heating do site por decisão do Gui). O contexto `site` só é gravado quando `data.from` corresponde a um endereço dessa lista. Endereços fora do formato de email na variável são ignorados com log curto. **Um remetente novo do site** precisa entrar em `HEATING_REMETENTES_SITE` (com novo deploy do Worker).
- **Lista de cursos (`HEATING_CURSOS` no `wrangler.toml`):** slugs separados por vírgula (valor inicial `chatgpt-no-dia-a-dia`). Quando o webhook do Resend recebe um evento cujo remetente (`data.from`) é `<slug>@guifav.dev` e `<slug>` está nessa lista, o evento entra em `curso:<slug>`. Slugs fora do padrão do CHECK ou cujo `<slug>@guifav.dev` também esteja em `HEATING_REMETENTES_SITE` são recusados da lista de cursos com log curto de contagem (no conflito, o remetente continua `site`). A exceção reservada é `cursos@guifav.dev`, descrita abaixo. Mantenha o slug legado na lista mesmo depois da troca.
- **Remetente desconhecido:** fora do endereço reservado, qualquer remetente fora de `HEATING_REMETENTES_SITE` e de `HEATING_CURSOS` (inclusive `from` ausente ou fora do formato estrito `endereco` / `Nome <endereco>`) não grava nada, responde `200 {"ok":true,"ignorado":"remetente_desconhecido"}` e registra apenas a contagem no log.
- **Job diário no Twenty e no D1 (`blog-src/scripts/heating_sync.py`):** calcula as notas por contexto, grava a tabela `heating` no D1 e leva para o Twenty os campos `heating*` na Pessoa, o objeto `courseEnrollment` ("Inscrição em curso") e o campo `cursos` na Pessoa, de múltipla escolha, que repete os cursos das Inscrições dela para filtrar People (a Inscrição é a fonte; edição à mão é desfeita). No Twenty, `heatingCalculadoEm` (rótulo "Heating: nota mudou em") e `calculadoEm` na Inscrição (rótulo "Nota mudou em") só mudam quando a nota ou o estado muda, para não reescrever registros todo dia; a data do último cálculo diário fica em `heating.computed_at` no D1 (exibida no painel `/admin/contatos?ordem=heating`). Quando um email sai do cadastro da Pessoa no CRM, a linha dele em `heating` mantém o `twenty_person_id` salvo, a nota continua contando para essa Pessoa e o `--forget` ainda a encontra (#365; contador `emails_pelo_id_salvo`). Se algum desses campos já existir no Twenty com outro rótulo, o script não o renomeia. Na troca da tabela `heating` no D1, o script usa o `batch` da API REST da Cloudflare, cuja documentação garante transação apenas no `batch()` do binding em Workers (risco aceito: se a troca falhar no meio sem rollback, a rodada seguinte refaz a tabela inteira).

A ordem obrigatória em produção é:

1. Aplicar as migrações `0010_conversions_verified_check.sql` (recria `conversions` com `CHECK (verified IN (0, 1))`, pendência do #198) e `0011_heating.sql` (tabelas `engagement_events`, `heating` e `heating_optout`) no D1, a partir de `workers/admin/`: `npx wrangler@4 d1 migrations apply blog-admin --remote`. As duas entram sempre **antes** do deploy do Worker.
2. Publicar o Worker (`npx wrangler@4 deploy`). Até o webhook ser criado no Resend (passo 4), o endpoint `POST /resend/webhook` existe mas não recebe nada (e responde `503 webhook não configurado` sem ler o corpo enquanto `RESEND_HEATING_WEBHOOK_SECRET` não estiver gravado).
3. Colocar no ar o PR do job do heating (que estende o `--forget` para apagar também `engagement_events` e `heating`) e o PR da política de privacidade. Só depois dos dois em produção o webhook é criado no Resend.
4. Criar o terceiro endpoint de webhook no painel do Resend (sem alterar o webhook do curso), copiar o segredo de assinatura gerado (`whsec_...`) e gravá-lo no Worker com `npx wrangler@4 secret put RESEND_HEATING_WEBHOOK_SECRET` (se o deploy do Worker ainda não tiver sido feito antes dessa ativação, grave o segredo **antes** do `npx wrangler@4 deploy`):
   - Endpoint: `https://insights.guifav.dev/resend/webhook`
   - Eventos: `email.delivered`, `email.opened`, `email.clicked` e `email.complained`; desde o #250 também `email.bounced`, `contact.updated` e `contact.topics.updated` (assinados depois da migração 0020 e do deploy do Worker, nessa ordem)

O que acontece fora dessa ordem:

- **Worker publicado antes das migrações `0010` e `0011`**: `POST /resend/webhook` falha ao consultar `heating_optout` e responde `500` (o Resend reenvia).
- **Webhook criado no Resend antes do PR do job (`--forget`) e do PR da política**: começam a entrar eventos em `engagement_events` antes de a política descrever a prioridade de contato e a oposição, e antes de o `--forget` apagar `engagement_events` e `heating`.
- **Webhook criado no Resend antes de gravar `RESEND_HEATING_WEBHOOK_SECRET`**: as entregas recebem `503` e entram em retry no Resend até o segredo ser gravado.
- **Rollback do Worker**: as migrações `0010` e `0011` são compatíveis com o Worker anterior (`conversions` mantém as mesmas colunas e índices; as tabelas novas são ignoradas), então reverter o Worker não exige desfazer as migrações.

**Identidade das sessões logadas (épico #197, corte 2):** antes de publicar o Worker com `POST /identidade`, aplique a migração `0013_site_identities.sql` no D1 a partir de `workers/admin/`: `npx wrangler@4 d1 migrations apply blog-admin --remote`. A migração cria apenas a tabela `site_identities` e o índice por email; reverter o Worker não exige desfazer a migração. Sem ela, `POST /identidade` responde `500` em falha do D1.

1. **Segmento** "IA Aplicada" no Resend. Copie o id para `SEGMENT_ID` no `wrangler.toml`. Com `SEGMENT_ID` vazio, o Worker responde 500 e não cadastra ninguém.
   **Tópico** "Expert Insights, de Guilherme Favaron" no Resend (antes "IA Aplicada", renomeado em #55) (privado, `default_subscription` opt_in), com o id em `TOPIC_ID`. O descadastro da newsletter vale só para o tópico, e não para todos os broadcasts da conta. Quem confirma de novo pelo site volta ao tópico: o `POST /contacts` leva `topics` com `opt_in`. Para um email que já existe, esse POST é upsert (201, mesmo id) e aplica status global, segmento, propriedades e tópico, conforme sondado na API em 2026-11-12. O caminho de reserva (reativar, tópico, segmento) só roda se a API recusar o POST com 409 ou 422. Com `TOPIC_ID` vazio, o Worker responde 500.
   **Tópico do AI Intelligence Radar** (issue #261): "AI Intelligence Radar, de Guilherme Favaron" (privado, `default_subscription` **opt_out**, criado em 05/12/2026), com o id em `RADAR_TOPIC_ID` e o remetente em `RADAR_FROM`. O opt_out padrão garante que nenhum contato existente (inscrito só nos Expert Insights) receba o Radar sem pedir. O formulário da página `/radar/` manda `lista=radar` ao `POST /subscribe`: a confirmação sai de `RADAR_FROM`, com o texto do Radar, e o link leva a lista assinada (`l=radar`, payload `v3`, sempre com a origem). O `GET /confirm` desse link inscreve nos dois tópicos (Expert Insights e Radar), grava a conversão `newsletter_confirm` com os interesses `EXPERT_INSIGHTS` e `AI_RADAR` e usa as páginas de `/radar/` (enviada, confirmada, inválida, erro de verificação em `/radar/#erro-verificacao`). As listas são separadas: a confirmação só pelos Expert Insights não toca o tópico do Radar, e o descadastro de um tópico não tira do outro. O webhook do heating continua registrando descadastro e reinscrição só do tópico `TOPIC_ID`; os eventos do tópico do Radar caem em `ignorado: outro_topico`, e sair só do Radar não bloqueia os sinais de email de quem segue nos Expert Insights. Sem `RADAR_TOPIC_ID` ou `RADAR_FROM`, a inscrição e a confirmação do Radar respondem 500 e nada é enviado; a dos Expert Insights continua.
2. **Turnstile:** crie um widget para `guifav.dev`. A chave pública vai para `TURNSTILE_SITE_KEY` em `blog-src/src/consts.ts`; a secreta, para o segredo abaixo.
3. **Segredos** (antes do deploy), de uma vez (`npx wrangler@4 secret bulk`, lendo um JSON pela entrada padrão, sem o valor passar pela tela nem pelo histórico): `RESEND_API_KEY`, `TURNSTILE_SECRET`, `CONFIRM_SECRET` (`openssl rand -base64 48`) e `FORGET_HMAC_KEY` (`openssl rand -base64 48`, o mesmo valor no wrapper da KVM). Confira com `npx wrangler@4 secret list`.
4. **Publicação:** `npx wrangler@4 deploy`. A rota `insights.guifav.dev` é um domínio próprio do Worker, e o Cloudflare cria o registro DNS do subdomínio.
5. **Propriedade `site_confirmed_at`** no Resend, antes de publicar uma versão que a grava: o Resend recusa a gravação de propriedade inexistente, e a confirmação viraria 502. Crie com `blog-src/scripts/import_subscribers.py --schema`. A importação dos assinantes do Substack só roda depois deste deploy e do teste real com o marcador gravado: um Worker sem o marcador no ar durante a importação deixaria confirmações sem proteção contra o `--sync`.
6. **Teste real** com um endereço que se consiga ler: inscrição no site publicado, email recebido de `insights@guifav.dev`, clique no link, contato no segmento. Confirmação repetida não duplica. Depois, o contato de teste sai.

O formulário (`NEWSLETTER_FORM_ENABLED` e a chave pública do Turnstile em `blog-src/src/consts.ts`) foi ligado no PR #34, junto com o primeiro deploy, em 2026-11-11.

## Webhook e respostas do curso (#321)

O webhook da entrega 4 aceita o endereço antigo `chatgpt-no-dia-a-dia@guifav.dev`
e o novo contrato. O código da entrega 5 usa
`Guilherme Favaron | ChatGPT no dia a dia <cursos@guifav.dev>` e
`reply_to: cursos@guifav.dev` só no curso, inclusive na confirmação.
A prova real de recebimento e resposta continua pendente.

### Contrato do Resend

Verifique a assinatura svix nos bytes originais antes de usar qualquer campo.
Cada evento traz sua própria identificação, inclusive se chegar antes de
`email.delivered`. A entrega registra `data.message_id` em `mensagem` e
`data.email_id` em `ref`, como os demais sinais. Sem Message-ID válido,
o evento pode ser registrado, mas não serve de vínculo para uma resposta.

| Remetente em `data.from` | Contexto |
| --- | --- |
| Um endereço de `HEATING_REMETENTES_SITE` | `site` |
| `<slug>@guifav.dev` permitido | `curso:<slug>`, mesmo sem tags e para eventos anteriores à troca |
| `cursos@guifav.dev` | Só `curso:chatgpt-no-dia-a-dia`, com as duas tags válidas abaixo |
| Desconhecido ou malformado | Ignorado |

O envio usa uma lista de pares em `POST /emails`.

```json
{"tags":[{"name":"curso","value":"chatgpt-no-dia-a-dia"},{"name":"tipo","value":"aula"}]}
```

No webhook assinado, o contrato esperado é um objeto, conforme os exemplos de
[entrega](https://resend.com/docs/webhooks/emails/delivered) e
[devolução](https://resend.com/docs/webhooks/emails/bounced).

```json
{"data":{"from":"cursos@guifav.dev","tags":{"curso":"chatgpt-no-dia-a-dia","tipo":"aula"},"message_id":"<envio@example.org>","email_id":"em_exemplo"}}
```

- O slug deve corresponder exatamente a `chatgpt-no-dia-a-dia`, estar em
  `HEATING_CURSOS` e passar pelas validações de formato e conflito com o site.
  Reserve `cursos` fora da lista de slugs e `cursos@guifav.dev` fora da lista
  do site. O compartilhado tem precedência sobre as duas listas.
- `tipo` aceita `confirmacao`, `aviso` e os nomes de `MODELOS` em `src/curso-email.ts`,
  `boas-vindas`, `aula`, `nudge`, `urgency`, `fomo`, `self-investment`,
  `farewell` e `conclusao`. Abertura e clique de confirmação são ignorados.
  A tag de curso nunca muda o contexto de outro remetente.
- No compartilhado, tags ausentes, lista no lugar do objeto, chaves duplicadas,
  valores inválidos ou conflito de configuração devolvem 200 com
  `ignorado=tags_curso_invalidas`. Conte essas ocorrências no log operacional.
  Não há atribuição, pontuação ou supressão por inferência. Nunca logue o
  payload, as tags, os endereços ou os identificadores.
- O identificador svix e o destinatário deduplicam o evento. A oposição
  impede o registro de engajamento. Devolução permanente suspende o endereço
  atingido e denúncia de spam suspende a conta principal, inclusive quando
  vem de um adicional (#304). Isso vale até para a confirmação e independe da
  oposição. A devolução permanente impede a reativação. Entregas atrasadas
  não reativam envios.
- A primeira denúncia suspende os emails mesmo se a hora assinada coincidir
  com a adesão. Ao reativar, o Worker grava em `opcao_em` o maior valor entre
  a hora atual e a opção anterior mais 1 ms, no mesmo UPDATE que incrementa
  `opcao_versao`. Assim, a reentrega da denúncia anterior não cancela a nova
  opção nem altera sua versão, mesmo sem histórico de heating. Esse ajuste
  não muda os horários de envio. Cada descadastro explícito continua
  invalidando confirmações pendentes, inclusive no mesmo milissegundo.

### Recebimento e privacidade (#253 e #321)

`contact@guifav.dev` e `cursos@guifav.dev` usam o mesmo handler `email`.
Primeiro ele encaminha a mensagem inteira para `CONTACT_FORWARD_TO`, segredo
que corresponde ao destino verificado no Email Routing. Sem destino válido
ou se o encaminhamento falhar, lança erro genérico antes de acessar o D1.
Falha no registro após encaminhar só gera um aviso sem dados pessoais.

O Worker procura até 20 Message-IDs distintos em `In-Reply-To` e `References`,
nessa ordem, apenas entre registros de origem `resend`. A caixa de entrada
não define o contexto. Mensagens novas, automáticas, de lista, com remetente
inválido, com mais de 20 IDs distintos ou com referências a contextos diferentes
seguem para o destino sem registro. O filtro inclui envelope nulo, avisos de entrega, `Auto-Submitted`,
`Precedence`, `X-Autoreply`, `X-Autorespond` e `List-Id`.

- No site vale o primeiro Message-ID conhecido, mesmo quando a pessoa responde
  de outro endereço. Se os eventos desse ID divergirem em destinatário ou
  `ref`, ou indicarem campanhas diferentes, o Worker só encaminha a resposta,
  sem tentar outro ID. Se apenas parte dos eventos tiver campanha, vale a
  campanha conhecida. A resposta registrada vale 30 pontos, no máximo uma por dia UTC.
- No curso, o `From` normalizado deve ser o próprio destinatário. Todas as
  referências conhecidas precisam apontar para um único envio do ChatGPT no
  dia a dia, sem conflito de destinatário, campanha ou identificador. Vale
  também para respostas a mensagens antigas recebidas em `contact@`.
  A resposta não altera nenhuma nota nem alimenta o resumo de disparos do CRM.
- Qualquer sinal desse envio com Message-ID pode comprovar o vínculo antes de
  `delivered`. Se a resposta chegar antes de qualquer prova, ela é encaminhada
  sem registro. Não há fila de mensagens sem vínculo. Uma reentrega da
  resposta depois da prova pode registrar o evento uma única vez.

A mesma instrução SQL verifica o vínculo, `heating_optout` e, no curso,
`curso_esquecido`, e grava `email_respondido` com origem `resposta`. Guarda só
o endereço do remetente, contexto, instante de chegada e identificadores do
envio e da campanha, quando disponível. A chave `rp:` usa SHA-256 do Message-ID
da resposta e do email. Sem ID válido, usa a data do cabeçalho e o primeiro
ID citado no lugar dele. A chave vale para as duas rotas, inclusive em paralelo.
O registro não recebe assunto, corpo, anexos ou cabeçalhos crus. O destino
privado nunca entra no registro ou nos logs.

### Recebimento ativo e liberação do remetente

**Roteamento ativo em produção.** Em 18/12/2026, após a integração e a
publicação da #325, a coordenação confirmou que a regra exata de
`cursos@guifav.dev` já encaminhava diretamente ao mesmo destino privado
verificado de `contato@`. Com autorização específica, alterou apenas a ação
da regra para encaminhar ao Worker `blog-newsletter`. Duas releituras
confirmaram a nova ação. O matcher, a prioridade, as outras três regras,
o catch-all desligado, o DNS, os registros MX e o `REPLY_TO` global
permaneceram inalterados.

Na próxima fase, conferir se a regra exata continua ativa e aponta para
`blog-newsletter`. Em caso de divergência, interromper a verificação sem
alterar a regra. Não expor o destino em evidências ou no repositório.

**Liberação do remetente à base.** Os textos dos emails estão aprovados.
O aceite da configuração de roteamento não autoriza envios de teste.
O envio controlado ainda não foi autorizado e não há comprovação de envio
real. A liberação à base depende da comprovação das tags e da resposta real
conforme o plano abaixo, salvo decisão expressa posterior do responsável
pelo projeto.

A prova se aplica apenas à liberação do remetente à base. O merge técnico e
a migração autorizada (0029) não ativam o novo remetente e podem ocorrer
independentemente dessa prova.

**Até a liberação, manter o Worker atual em produção.** Com
`CURSO_EMAILS_ATIVO = "1"`, o deploy da entrega 5 já troca o remetente dos
envios à base. Não publicar diretamente essa versão com a troca ativa.

**Plano de teste, somente após autorização específica.** Usar a recepção da
#325, com a política e o sincronizador compatíveis. Não publicar o Worker
da entrega 5 para realizar o teste.

1. Para o envio controlado, fora da fila, usar uma caixa de teste,
   remetente e resposta em `cursos@guifav.dev` só nesse envio e as tags acima.
   Conferir no webhook real assinado a presença, formato e valores de
   `data.tags`, `data.message_id` e `data.email_id`, a entrega no contexto
   correto e a deduplicação. Validar também os eventos de abertura, clique,
   devolução permanente e spam em testes controlados do provedor.
2. Responder de verdade pela caixa de teste ao envio controlado. Conferir
   recebimento no destino verificado, um único `email_respondido` no contexto
   do curso, nenhuma mudança nas notas e ausência de conteúdo nos registros.
   Testar também uma mensagem sem vínculo e uma resposta de site em `contact@`.
   Registrar só o resultado agregado.

**Publicação da entrega 5.** Só a coordenação publica, após duas revisões
aprovadas no mesmo head, CI verde, merge e liberação do remetente à base.

1. Depois do merge e **antes do deploy**, aplicar no D1 `blog-admin` somente
   a migração 0029, a única aprovada para esta entrega. Conferir as cinco
   colunas e os três gatilhos. O Worker anterior continua compatível e deixa
   a versão nula.
2. Após a liberação, programar a troca fora do cron, sem sobrepor execuções.
   Deixar o Worker anterior atender a fila nos horários normais. Desligar o
   envio para a fila expirar pode perder pedidos e notificações.
   **Só trocar com a janela vazia.**
   Esperar também as respostas em voo do formulário e os `waitUntil` dos
   POSTs, que podem começar fora do cron. Repetir esta consulta agregada
   imediatamente antes e depois da troca.

```sql
WITH relogio AS (
  SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now','-24 hours') AS corte,
         strftime('%Y-%m-%dT%H:%M:%fZ','now','-5 minutes') AS lease
)
SELECT versao_email, estado, count(*) AS pendentes
FROM curso_email_envio, relogio
WHERE curso='chatgpt-no-dia-a-dia' AND estado IN ('reservado','falhou')
  AND ((iniciado_em>corte AND tentativas<4)
       OR (estado='reservado' AND atualizado_em>=lease))
GROUP BY versao_email, estado;
```

Antes da troca, qualquer linha adia a virada. Depois, conferir se só aparecem
reservas da versão nova. Reconciliar as contagens de falhas, conflitos,
expirações e tentativas esgotadas na transição. Uma queda na fila por
expiração não comprova envio. Se aparecer uma versão incompatível, interromper
a transição e manter ou restaurar um executor compatível dentro da janela,
sem sobrepor versões nem recriar chaves. Reservas antigas que podem ter
chegado ao provedor ficam protegidas contra reenvio pelo novo remetente.
Só `:autorizar` com primeira chamada comprovadamente disponível pode usar o
novo formato após revalidação. Preservar chaves e datas de envio. Não alterar
domínio, MX, DNS ou configurações globais.

**Rollback do código.** Manter a 0029 e as reservas. Não recolocar o Worker
antigo com envios ativos enquanto houver tentativas versionadas em aberto,
pois ele ignora a versão e o hash. Aplicar a mesma verificação de janela
vazia, com a versão compatível concluindo as tentativas. Se uma emergência
exigir a pausa pelo controle existente, contabilizar as pendências antes,
restabelecer o formato compatível a tempo de recuperá-las e registrar
perdas por expiração separadamente. O descadastro continua disponível.

**Rollback do roteamento.** Na mesma regra exata de `cursos@guifav.dev`,
restaurar apenas a ação anterior de encaminhamento direto ao mesmo destino
privado verificado correspondente a `CONTACT_FORWARD_TO`. Reler a configuração.
**Nunca apagar a regra.** Preservar o matcher, a prioridade, as outras três regras,
o catch-all desligado, o DNS, os registros MX e o `REPLY_TO` global. Manter
a leitura dos eventos legados.

## Remetente

A confirmação da newsletter do site sai de `insights@guifav.dev`. Esse domínio está verificado no Resend e com rastreamento de abertura e clique desligado, então o link chega sem redirecionamento. A newsletter (parte B) usa `expert.guifav.dev`, com rastreamento ligado.

A confirmação da inscrição no AI Intelligence Radar (#261) sai de `RADAR_FROM` (`radar@expert.guifav.dev`), o remetente do Radar decidido pelo Gui. Como `expert.guifav.dev` tem rastreamento ligado (subdomínio `links`), o link de confirmação passa pelo redirecionamento do Resend e chega ao `/confirm` com a query intacta (a assinatura continua valendo). O webhook do heating ignora a abertura e o clique desse email (tag `tipo=confirmacao`) e o clique no link de confirmação (`ignorado: confirmacao`): abrir o pedido não é engajamento, e a confirmação já vira a conversão `newsletter_confirm`.
