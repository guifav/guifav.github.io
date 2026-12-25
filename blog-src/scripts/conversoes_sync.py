"""Leva as conversões do site (tabela `conversions` do D1 `blog-admin`) e os perfis da área logada (tabela
`user_profiles`, issue #284 corte 2) para o Twenty (crm.guifav.dev). Issue #97, fase 2.

Fonte: as linhas de `conversions` com `synced_at` nulo, gravadas pelo Worker `blog-newsletter` (fase 1, PRs #98 e #100).
Simulação por padrão: lê o D1 e o Twenty e mostra só contagens. Grava apenas com --apply.

No Twenty, criados se faltarem (metadata API):
- Objeto `siteConversion` ("Conversão do site"): acao (SELECT), comprovado (BOOLEAN), material e arquivo (TEXT), interesses
  (MULTI_SELECT), ocorreuEm (DATE_TIME), eventoId (TEXT único, o `id` do D1), pedidoId e gaClientId (TEXT), a origem da
  visita (issue #114: origemCanal e origemFonte, SELECT; utmSource, utmMedium, utmCampaign e paginaEntrada, TEXT) e a
  relação N:1 `pessoa` com Person.
- Na Person: siteInteresses (MULTI_SELECT, união dos interesses das conversões), siteUltimaConversao (DATE_TIME),
  siteEmailComprovado (BOOLEAN: alguma conversão com o email comprovado por link ou pelo login com a conta Google) e siteGaClientId (TEXT, o client_id do
  GA4 da conversão mais recente que trouxe um).

Regras:
- Correspondência por email, no principal e nos adicionais, sem diferença de caixa (a mesma do twenty_sync.py). Mais de
  uma Pessoa com o email: a conversão vai para a mais antiga (createdAt, depois id), e a contagem mostra o caso.
- Datas com milissegundos do começo ao fim (o Worker grava `toISOString()`): ordenar, comparar e gravar no segundo cheio
  trocaria a Pessoa mais antiga e o client_id mais recente quando dois eventos caem no mesmo segundo.
- Pessoa nova só nasce de uma ação com o email comprovado (download, confirmação da newsletter ou login no site), só com o
  email.
- Pedido sem clique (`material_request`, `verified = 0`) só vira Conversão se o email já estiver numa Pessoa (decisão do
  Gui na #97, 2026-11-23). Sem Pessoa, a linha fica pendente no D1: se o email chegar ao CRM depois (pelo download, pela
  newsletter ou à mão), o pedido vai junto na rodada seguinte.
- Idempotente: a Conversão é identificada pelo eventoId (campo único no Twenty); a que já existe não é criada de novo, e
  a linha é marcada com `synced_at` depois que a Pessoa e as Conversões do email foram gravadas.
- siteInteresses só ganha valores, nunca perde: uma tag tirada à mão volta se a pessoa tiver uma conversão nova com o tema.
  Um interesse novo no catálogo vira opção nova das duas multi-seleções, com o rótulo do catálogo adaptado às regras do
  Twenty (`twenty_sync.option_label`: vírgula vira " / ", até 63 caracteres; issue #233).
- Linha malformada (ação, email, datas, interesses ou ids fora do formato que o Worker grava; o email com a mesma regra
  do `normalizeEmail` do Worker) não é gravada nem marcada, e é contada em `linha_invalida` (o wrapper alerta).
- Lê e valida tudo (D1, metadados, Pessoas e Conversões) antes de qualquer escrita. A saída tem só contagens, nunca emails.
  Um campo SELECT que já existe no Twenty sem todas as opções que o sync grava é recusado antes de qualquer escrita, com
  uma exceção: no campo Ação (`SELECT_COMPLETAVEIS`), o próprio sync cria as opções que faltam (com --apply, antes das
  Conversões), como faz com os interesses.
- Origem (issue #114): vai na Conversão, nunca na Pessoa, com as listas e os padrões do Worker
  (workers/newsletter/src/origem.ts) e do CHECK da migração 0006. Linha anterior à #114 tem a origem toda nula e vira
  Conversão com os campos de origem vazios. Origem fora do formato (canal ou fonte fora da lista, UTM ou página de
  entrada que não casam, fonte sem canal) é linha inválida. O --forget apaga a Conversão inteira, e a origem sai junto.
- Id da Pessoa no D1 (issue #193, migração 0008): ao marcar `synced_at`, o sync grava em `twenty_person_id` o id da
  Pessoa no Twenty a que cada Conversão está ligada (para o link do painel /admin/contatos): para Conversões criadas na
  rodada, o id da Pessoa criada ou encontrada pelo email; para linhas pendentes cuja Conversão já existia no Twenty
  (por exemplo após queda antes da marcação), o `pessoaId` da própria Conversão existente, mesmo que o email hoje
  resolva para outra Pessoa. Se o id (da Pessoa ou da Conversão existente) estiver ausente ou fora do padrão do CHECK
  (letras ASCII, números e hífen, de 1 a 64), a linha é marcada com `twenty_person_id` nulo e conta em
  `pessoa_id_invalido`. Linhas já sincronizadas antes da migração
  (`synced_at IS NOT NULL AND twenty_person_id IS NULL`) são preenchidas a partir da relação `pessoa` (`pessoaId`) das
  Conversões já lidas do Twenty (inclusive as da lixeira), sem escrever nada no Twenty e mesmo quando não há linhas
  pendentes; contam em `ids_a_preencher` e só são gravadas com --apply. Ficam com `twenty_person_id` nulo as linhas
  ainda pendentes (como o pedido sem Pessoa e a pessoa na lixeira) e as já sincronizadas cuja Conversão não está no
  Twenty ou não tem um `pessoaId` válido (contadas em `sem_conversao_no_crm`, sem erro). Enquanto houver linha
  sincronizada sem id (inclusive as que ficam nulas de vez, como a de uma Conversão apagada de vez no CRM), cada rodada
  lê os metadados e as Conversões do Twenty (sem listar Pessoas quando não há pendentes válidas), e uma falha do Twenty
  nessa leitura faz o sync falhar como em qualquer outra leitura. O sync consulta `twenty_person_id` logo no início e
  falha sem gravar nada enquanto a migração 0008 não estiver aplicada. O --forget apaga a linha inteira de
  `conversions`, e a coluna sai junto.
- Lixeira do Twenty: a listagem padrão da REST esconde registros apagados pela interface, mas os campos únicos (eventoId
  e o email principal da Pessoa) continuam valendo para eles. Por isso Pessoas e Conversões são lidas com a lixeira.
  Conversão na lixeira conta como já existente (não é recriada; a linha é marcada). Email cuja única Pessoa está na
  lixeira não ganha Pessoa nova nem Conversão: a linha fica pendente e conta em `pessoa_na_lixeira` (o wrapper alerta),
  porque restaurar ou apagar de vez essa Pessoa é decisão humana.

Contas unidas no site (tabela `conta_email`, issues #304 e #363): antes das conversões, cada conta passa a ter uma Pessoa só.
- Uma Pessoa com parte dos emails: recebe os que faltam em `additionalEmails`. Nenhuma: nasce uma só, com todos.
- Duas ou mais: são juntadas pelo merge do Twenty (`PATCH /rest/people/merge`), que move os registros ligados, soma emails,
  completa campos vazios e apaga DE VEZ as que saem. Fica a que tem o principal da conta em `primaryEmail`; senão, a que o
  tem nos adicionais; senão, a mais antiga. Conta em `pessoas_unidas` as que saem.
- No merge, `false` é valor preenchido e a Pessoa que fica vence. Por isso ela recebe antes o bloqueio de envio e o email
  comprovado de qualquer uma, a data da última conversão e o último client_id conhecido, pelo D1. Recebe também, em `pessoasUnidas`,
  os ids das que saem: é por ele que o sync, o --forget e o heating acham a que ficou a partir de um id antigo do D1.
- Não junta, e conta em `pessoas_a_juntar` para decisão humana: Pessoa cujo email principal não é da conta, com email de
  outra conta, com `exclusaoSolicitadaEm` ou que mudou entre a listagem e a releitura feita logo antes.
- Ordem: campos preservados, merge, releitura e, por fim, `twenty_person_id` no D1. Queda antes do merge deixa as Pessoas
  separadas e a rodada seguinte repete tudo. Queda depois dele deixa no D1 ids que não existem mais no CRM: a rodada
  seguinte os troca, por `pessoasUnidas` (`ids_de_pessoa_trocados`). Se o Twenty recusar o merge, o D1
  não muda, conta em `uniao_de_pessoas_falhou`, as demais contas seguem e o comando sai com código 2 (o wrapper alerta).

Remoção (direito do titular), --forget (issue #134, épico #197 corte 2 e issue #295): lê UM email da entrada padrão
(fora do histórico do shell e da lista de processos). Exige FORGET_HMAC_KEY (32 caracteres ou mais, igual à do Worker)
antes de qualquer leitura ou escrita; o sync normal não precisa dela. Logo depois de validar a chave e o email, antes de
qualquer leitura do D1 ou do Twenty, --forget --apply grava:
- o marcador mínimo na tabela `forgotten` do D1 (upsert, fica a data mais recente): `email_hmac` (HMAC-SHA256 em hex
  minúsculo de `forget-v1\\n` + email normalizado, nunca o email em claro) e `forgotten_at` (pelo relógio do próprio D1,
  em ISO UTC com milissegundos). Com esse marcador, o Worker recusa links assinados emitidos antes (ou no instante) da
  remoção;
- a oposição permanente ao heating na tabela `heating_optout` do D1 (decisão do Gui, 2026-11-27; mesmo upsert do Worker,
  com `email_hmac` = HMAC-SHA256 em hex minúsculo de `heating-optout-v1\\n` + email normalizado com `FORGET_HMAC_KEY` e
  `opted_out_at` pelo relógio do próprio D1), antes de apagar o resto. Assim, quem pede para apagar tudo não volta a ser
  pontuado pelo job do heating nem volta a ser ligado pelo login (`/identidade` do PR #203 recusa quem tem a marca).
As linhas do email no D1 continuam sendo o diário da remoção:
apaga no Twenty (de vez, inclusive as que estão na lixeira) as Conversões cujos eventoId são os ids dessas linhas, relê
o Twenty com a lixeira para provar que nenhuma sobrou, limpa os quatro campos `heating*` (heatingNota, heatingFaixa,
heatingSinais e heatingCalculadoEm) da Pessoa ativa — tanto as achadas pelo email quanto as referenciadas pelos
`twenty_person_id` salvos nas linhas de `conversions` e de `heating` (contexto `site`) do email antes de apagá-las
(a nota não fica no resumo que sobra na Pessoa mesmo se o email mudou no CRM; épico #197) — e só então apaga as linhas
no D1 em `conversions` (levando junto `twenty_person_id` e a origem), `engagement_events` e `heating` no contexto `site`
(não toca nos contextos de curso `curso:<slug>`). Em seguida apaga as linhas do email em `site_identities` (migração
0013): o trigger `AFTER DELETE ON site_identities` da migração 0014 enfileira automaticamente cada `uid` removido na
fila única `ga4_purge_queue` (`ga4_pendente = 1`, `bq_tentativas = 0`, `sessoes = '[]'`). Quando há credencial GCP
(`HEATING_GCP_SA_FILE`), processa imediatamente os `uid`s enfileirados: envia a remoção no GA4 (Admin API
`properties.submitUserDeletion`), apaga no BigQuery tabela por tabela (`events_YYYYMMDD`, `events_intraday_YYYYMMDD`,
`users_YYYYMMDD` existentes e linhas exclusivas de `pseudonymous_users_YYYYMMDD`, nunca no wildcard e nunca tocando em
linhas com `user_id` de outra pessoa) e persiste os pares `(user_pseudo_id, ga_session_id)` descobertos em `sessoes`
para as repetições D+1, D+3 e eventuais adiamentos por streaming buffer no job diário (da 5ª tentativa em diante,
diárias enquanto houver tabela adiada, contando `bq_remocao_travada`). Sem `HEATING_GCP_SA_FILE` (por exemplo no Mac),
apenas apaga `site_identities` (o trigger enfileira para o job diário na KVM), informa `ga4_fila_pendente_total` e sai
com código 2. Com credencial, se o GA4 responder 403/erro ou se o BigQuery falhar, o item
permanece pendente em `ga4_purge_queue` para o job diário retomar, com mensagem fixa (sem `uid`) e saída com código 2,
sem impedir as demais remoções. Uma queda no meio (mesmo na leitura do Twenty, na limpeza dos campos heating ou na
marcação/releitura de exclusaoSolicitadaEm na Pessoa) deixa os marcadores (`forgotten` e `heating_optout`) gravados e o
D1 intacto, e repetir o comando conclui, mesmo que o email da Pessoa tenha mudado no CRM. A Pessoa não é apagada e seus
dados (nome, cargo, empresa e campos site*) ficam intactos; cada Pessoa ativa ligada ao email recebe a data/hora UTC da
solicitação no campo `exclusaoSolicitadaEm` (DATE_TIME, criado se faltar; mantida a primeira data em pedidos repetidos),
confirmado por releitura antes de apagar o D1 (issue #295). Simulação sem --apply.

Papéis mínimos da conta de serviço (`HEATING_GCP_SA_FILE`, projeto `mindapps`):
- BigQuery Job User (`roles/bigquery.jobUser`) no projeto `mindapps`;
- WRITER no dataset `analytics_341040810` (para descobrir tabelas e executar DELETE por tabela);
- Editor na propriedade GA4 `341040810` (para `properties.submitUserDeletion`).

Limpeza dos marcadores (issue #134): os marcadores em `forgotten` ficam por 8 dias (o link mais longo vale 7 dias, mais
1 dia de folga de relógio). No sync e no --forget com --apply, os marcadores com `forgotten_at` mais velho que 8 dias
(pelo relógio do próprio D1) são apagados logo depois da contagem, antes de ler o Twenty; sem --apply, só conta em
`marcadores_vencidos`.

Sync e --forget nunca rodam juntos: os dois pegam o mesmo lock (arquivo em CONVERSOES_SYNC_LOCK, padrão
/tmp/guifav-conversoes-sync.lock). Sem ele, o sync poderia criar no Twenty uma Conversão de uma linha pendente entre a
limpeza do Twenty e a do D1, e essa Conversão ficaria sem linha no D1 que a ligasse ao email.

Rodar na KVM (todas as credenciais vêm do ambiente):
    CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... D1_DATABASE_ID=... TWENTY_API_KEY=... \\
    TWENTY_LOCAL_URL=http://127.0.0.1:3100 python3 scripts/conversoes_sync.py [--apply]
    printf '%s\\n' "$EMAIL" | FORGET_HMAC_KEY=... [HEATING_GCP_SA_FILE=...] ... python3 scripts/conversoes_sync.py --forget [--apply]
"""
from __future__ import annotations

import argparse
import copy
import fcntl
import hashlib
import hmac
import inspect
import json
import os
import re
import sys
import time
import unicodedata
import urllib.parse
from collections import Counter, OrderedDict
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import twenty_sync as TS  # noqa: E402
from twenty_sync import SyncError  # noqa: E402

OBJ = {"nameSingular": "siteConversion", "namePlural": "siteConversions", "labelSingular": "Conversão do site",
       "labelPlural": "Conversões do site", "icon": "IconTargetArrow", "isLabelSyncedWithName": False,
       "description": "Ações do site guifav.dev com email (pedido e download de material, confirmação da newsletter, "
                      "login no site). "
                      "Gravadas pelo sync da issue #97 a partir do D1 blog-admin; não edite à mão."}
PLURAL = OBJ["namePlural"]
ACOES = {
    "material_request": ("MATERIAL_REQUEST", "Pedido de material"),
    "material_download": ("MATERIAL_DOWNLOAD", "Download de material"),
    "newsletter_confirm": ("NEWSLETTER_CONFIRM", "Inscrição confirmada"),
    # Login no site com a conta Google (épico #197, decisão do Gui de 27/11): comprovado, sem material, um por pessoa.
    "site_login": ("SITE_LOGIN", "Login no site"),
}
# Ações sem material (o resto exige o slug do material).
SEM_MATERIAL = {"newsletter_confirm", "site_login"}
# SELECT cujas opções novas o próprio sync cria (com --apply, antes de qualquer Conversão): o campo Ação de produção nasceu
# com as três primeiras ações, e a quarta (SITE_LOGIN) entra na primeira rodada depois do deploy.
SELECT_COMPLETAVEIS = {"acao"}
# Origem da visita (issue #114): valor no D1 -> (opção no Twenty, rótulo). As mesmas listas do Worker e da migração 0006.
CANAIS = OrderedDict([
    ("busca", ("BUSCA", "Busca")), ("assistente", ("ASSISTENTE", "Assistente de IA")), ("social", ("SOCIAL", "Rede social")),
    ("email", ("EMAIL", "Email")), ("pago", ("PAGO", "Pago")), ("outro_site", ("OUTRO_SITE", "Outro site")),
    ("direto", ("DIRETO", "Direto")), ("desconhecida", ("DESCONHECIDA", "Desconhecida")),
])
FONTES = OrderedDict([
    ("google", ("GOOGLE", "Google")), ("bing", ("BING", "Bing")), ("chatgpt", ("CHATGPT", "ChatGPT")),
    ("perplexity", ("PERPLEXITY", "Perplexity")), ("claude", ("CLAUDE", "Claude")), ("copilot", ("COPILOT", "Copilot")),
    ("gemini", ("GEMINI", "Gemini")), ("linkedin", ("LINKEDIN", "LinkedIn")), ("youtube", ("YOUTUBE", "YouTube")),
    ("github", ("GITHUB", "GitHub")), ("outro", ("OUTRO", "Outro")),
])
SEM_FONTE = {"direto", "desconhecida"}
COLORS = ("blue", "purple", "green", "orange", "turquoise", "pink", "yellow", "red", "sky", "gray")
CONV_FIELDS = OrderedDict([
    ("acao", {"type": "SELECT", "label": "Ação", "icon": "IconClick", "options": [
        {"value": v, "label": lbl, "color": COLORS[i], "position": i} for i, (v, lbl) in enumerate(ACOES.values())]}),
    ("comprovado", {"type": "BOOLEAN", "label": "Email comprovado", "icon": "IconMailCheck"}),
    ("material", {"type": "TEXT", "label": "Material", "icon": "IconFileDownload"}),
    ("arquivo", {"type": "TEXT", "label": "Arquivo baixado", "icon": "IconFile"}),
    ("interesses", {"type": "MULTI_SELECT", "label": "Interesses", "icon": "IconTags"}),
    ("ocorreuEm", {"type": "DATE_TIME", "label": "Ocorreu em", "icon": "IconCalendarEvent"}),
    ("eventoId", {"type": "TEXT", "label": "Id do evento (D1)", "icon": "IconHash", "isUnique": True}),
    ("pedidoId", {"type": "TEXT", "label": "Id do pedido (D1)", "icon": "IconLink"}),
    ("gaClientId", {"type": "TEXT", "label": "client_id do GA4", "icon": "IconChartLine"}),
    ("origemCanal", {"type": "SELECT", "label": "Origem: canal", "icon": "IconRoute", "options": [
        {"value": v, "label": lbl, "color": COLORS[i % 10], "position": i} for i, (v, lbl) in enumerate(CANAIS.values())]}),
    ("origemFonte", {"type": "SELECT", "label": "Origem: fonte", "icon": "IconWorld", "options": [
        {"value": v, "label": lbl, "color": COLORS[i % 10], "position": i} for i, (v, lbl) in enumerate(FONTES.values())]}),
    ("utmSource", {"type": "TEXT", "label": "utm_source", "icon": "IconTag"}),
    ("utmMedium", {"type": "TEXT", "label": "utm_medium", "icon": "IconTag"}),
    ("utmCampaign", {"type": "TEXT", "label": "utm_campaign", "icon": "IconTag"}),
    ("paginaEntrada", {"type": "TEXT", "label": "Página de entrada", "icon": "IconDoorEnter"}),
])
ORIGEM_COLS = ("origin_channel", "origin_source", "utm_source", "utm_medium", "utm_campaign", "landing_path")
RELATION = {"name": "pessoa", "type": "RELATION", "label": "Pessoa", "icon": "IconUser",
            "inverse_label": "Conversões do site", "inverse_icon": "IconTargetArrow"}
PERSON_FIELDS = OrderedDict([
    ("siteInteresses", {"type": "MULTI_SELECT", "label": "Interesses (site)", "icon": "IconTags"}),
    ("siteUltimaConversao", {"type": "DATE_TIME", "label": "Última conversão no site", "icon": "IconCalendarEvent"}),
    ("siteEmailComprovado", {"type": "BOOLEAN", "label": "Email comprovado no site", "icon": "IconMailCheck"}),
    ("siteGaClientId", {"type": "TEXT", "label": "client_id do GA4 (site)", "icon": "IconChartLine"}),
])
HEATING_PERSON_FIELDS = ("heatingNota", "heatingFaixa", "heatingSinais", "heatingCalculadoEm")
EXCLUSAO_FIELD_NAME = "exclusaoSolicitadaEm"
EXCLUSAO_PERSON_FIELD = OrderedDict([
    (EXCLUSAO_FIELD_NAME, {"type": "DATE_TIME", "label": "Exclusão solicitada em", "icon": "IconCalendarEvent"}),
])
UNIDAS_FIELD_NAME = "pessoasUnidas"
UNIDAS_PERSON_FIELD = OrderedDict([
    (UNIDAS_FIELD_NAME, {"type": "TEXT", "label": "Pessoas unidas (ids)", "icon": "IconUsers"}),
])
MULTI = {"interesses", "siteInteresses"}

HEX64 = re.compile(r"[0-9a-f]{64}")
# A mesma regra do normalizeEmail de workers/newsletter/src/index.ts (minúsculas, local até 64, rótulos de domínio sem
# hífen nas pontas, total até 254). Classes só ASCII: o \d e o \w do Python aceitam dígitos e letras Unicode.
_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
EMAIL = re.compile(r"[a-z0-9.!#$%&*+/=?^_`{|}~-]{1,64}@" + _LABEL + r"(?:\." + _LABEL + r")+")
MAX_EMAIL = 254
SLUG = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")
INTEREST = re.compile(r"[A-Z][A-Z0-9_]{0,62}")
GA_CID = re.compile(r"[0-9]{1,20}\.[0-9]{1,20}")  # o parseGaClientId de workers/newsletter/src/ga4.ts
UTM = re.compile(r"[a-z0-9._-]{1,64}")  # o UTM de workers/newsletter/src/origem.ts
ENTRADA = re.compile(r"/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]*")  # o ENTRADA de origem.ts: segmentos não vazios
MAX_ENTRADA = 200
TWENTY_PERSON_ID = re.compile(r"[0-9A-Za-z-]{1,64}")  # o CHECK de twenty_person_id na migração 0008 (issue #193)
MAX_LABEL = 120
MARK_CHUNK = 50  # ids por UPDATE no D1 (até 52 parâmetros com synced_at e twenty_person_id; limite de 100 do D1)
FORGET_MARK = "conversões apagadas"
# Marcador mínimo de remoção (issue #134), oposição ao heating (épico #197) e trava de pedido LGPD (issue #284):
# mesmos prefixos e piso de chave do Worker (workers/newsletter/src/forget.ts).
FORGET_PREFIX = "forget-v1\n"
HEATING_OPTOUT_PREFIX = "heating-optout-v1\n"
LGPD_PEDIDO_PREFIX = "lgpd-pedido-v1\n"
MIN_FORGET_KEY = 32
# Retenção dos marcadores em dias (issue #134): precisa cobrir o maior TTL dos links assinados (`TTL_MS` e
# `MATERIAL_TTL_MS` em `workers/newsletter/src/token.ts`) mais 1 dia de folga. Ao alterar um TTL, atualize junto este
# valor, `privacidade/index.html` e `workers/newsletter/README.md`.
FORGET_TTL_DAYS = 8
_D1_NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ','now')"
_D1_CUTOFF_SQL = f"strftime('%Y-%m-%dT%H:%M:%fZ','now','-{FORGET_TTL_DAYS} days')"
# Filtro da REST do Twenty que devolve ativos e lixeira juntos (conferido ao vivo na 2.32 com uma sonda descartável).
WITH_TRASH = "or(deletedAt[is]:NULL,deletedAt[is]:NOT_NULL)"
LOCK_DEFAULT = "/tmp/guifav-conversoes-sync.lock"

# Sincronização do perfil da conta (`user_profiles` -> Twenty; issue #284, corte 2).
PROFILE_TEXT_MAX = 200
PROFILE_WEBSITE_MAX = 255
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]+")
_SPACES_RE = re.compile(r"\s+")
_HTTP_SCHEME_RE = re.compile(r"^https?://", re.IGNORECASE)
_ANY_SCHEME_SEP_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://")
_HOST_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_TLD_RE = re.compile(r"^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$")
_IPV4_OR_NUM_RE = re.compile(r"^\d+(?:\.\d+)*$")
_PRIVATE_HOST_SUFFIXES = (
    ".localhost", ".local", ".internal", ".localdomain", ".arpa",
    ".lan", ".home", ".intranet", ".corp",
)
# Webmails gratuitos: rejeitados como domínio corporativo tanto no email quanto em `company_website`.
FREE_WEBMAIL_DOMAINS = frozenset({
    "gmail.com", "googlemail.com", "gmail.com.br",
    "outlook.com", "outlook.com.br",
    "hotmail.com", "hotmail.com.br",
    "live.com", "msn.com",
    "ymail.com",
    "icloud.com", "me.com", "mac.com",
    "proton.me", "protonmail.com", "pm.me",
    "uol.com.br", "bol.com.br", "terra.com.br", "ig.com.br",
    "globo.com", "globomail.com", "r7.com", "zipmail.com.br",
    "aol.com", "zoho.com",
})
# Famílias de webmail com múltiplos TLDs/ccTLDs (ex.: yahoo.*, gmx.*, fastmail.*, tutanota.*, tuta.*, proton.*).
FREE_WEBMAIL_PREFIXES = frozenset({
    "yahoo", "gmx", "fastmail", "tutanota", "tuta", "proton",
    "outlook", "hotmail", "live", "gmail",
})
_PUBLIC_SLDS = frozenset({"com", "co", "net", "org", "ne", "or"})
# Domínios genéricos de rede social ou perfil pessoal: rejeitados em `company_website` (incluindo subdomínios).
SOCIAL_PROFILE_DOMAINS = frozenset({
    "linkedin.com", "instagram.com", "facebook.com", "github.com",
    "x.com", "twitter.com", "youtube.com", "tiktok.com", "threads.net",
    "linktr.ee", "medium.com", "substack.com", "notion.so", "notion.site",
})
EMPATE_DOMINIO_AVISO = "AVISO: empate pré-existente de empresa por domínio no Twenty (vinculada a mais antiga)"
EMPATE_NOME_AVISO = "AVISO: empate pré-existente de empresa por nome no Twenty (vinculada a mais antiga)"

# GA4 e BigQuery (épico #197, corte 2).
GCP_PROJECT = "mindapps"
GA4_PROPERTY_ID = "341040810"
GA4_STREAM_ID = "13120304692"
BQ_DATASET = f"analytics_{GA4_PROPERTY_ID}"
BQ_LOCATION = "southamerica-east1"
GA4_DELETE_URL = f"https://analyticsadmin.googleapis.com/v1alpha/properties/{GA4_PROPERTY_ID}:submitUserDeletion"
GA4_EDIT_SCOPE = "https://www.googleapis.com/auth/analytics.edit"
GA4_PURGE_PENDENTE_MSG = (
    "remoção no GA4 pendente na fila para o job diário: confira o papel de Editor da conta de serviço na propriedade GA4"
)
BQ_PURGE_PENDENTE_MSG = "remoção no BigQuery pendente na fila para o job diário"
# Conta a fila inteira (como ga4_fila_pendente_total), não só a pessoa do comando: um item com sessões excedidas não se
# resolve sozinho e mantém o código 2 em todo --forget/--optout até a ação manual na fila.
BQ_FILA_COM_ERRO_MSG = (
    "há remoções no BigQuery com erro na fila (o job diário repete e alerta em ga4_indisponivel ou bq_sessoes_excedidas;"
    " sessões excedidas pedem ação manual na fila)"
)
GA4_FILA_SEM_CRED_MSG = "remoção no GA4 e no BigQuery enfileirada para o job diário (sem credencial GCP neste ambiente)"
SITE_UID_RE = re.compile(r"[0-9A-Za-z]{1,128}")  # CHECK da migração 0013 (site_identities) e 0014 (ga4_purge_queue)
BQ_TABLE_SUFFIX_RE = re.compile(r"(?:intraday_)?\d{8}")
BQ_DAY_SUFFIX_RE = re.compile(r"\d{8}")
BQ_USERS_TABLE_RE = re.compile(r"users_(\d{8})")
BQ_PSEUDO_TABLE_RE = re.compile(r"pseudonymous_users_(\d{8})")
# Teto do JSON de sessões guardado na fila (CHECK da 0014): cerca de 25 mil sessões por pessoa. Nunca se corta a lista:
# acima disso a remoção no BigQuery não começa (o item fica na fila e conta em `bq_sessoes_excedidas`, o wrapper alerta).
GA4_PURGE_SESSOES_MAX = 1_000_000
GA4_PURGE_MAX_TENTATIVAS = 5
# Teto de bytes por consulta do BigQuery (o export do site tem poucos MB por dia; o teto só barra consulta fora do normal).
BQ_MAX_BYTES = 10 * 1024 ** 3
GA4_FILA_PENDENTE_MSG = (
    "há remoções no GA4 pendentes na fila (o job diário repete); confira o papel de Editor da conta de serviço"
)


class GoogleIndisponivel(Exception):
    """Falha de autenticação, rede, permissão ou ausência de biblioteca/credencial no Google."""


class SessoesExcedidas(GoogleIndisponivel):
    """As sessões descobertas não cabem no teto da fila: a remoção no BigQuery não começa, para nada se perder."""


def _full(rx: re.Pattern, v) -> bool:
    return isinstance(v, str) and rx.fullmatch(v) is not None


def _filled(v) -> bool:
    """Trata None e '' como vazios, preservando 0 (ex.: nota 0 de email_spam) e False."""
    return v is not None and v != ""


def valid_email(v) -> bool:
    return _full(EMAIL, v) and len(v) <= MAX_EMAIL


def forget_hmac(email: str, key: str) -> str:
    """HMAC-SHA256 em hex minúsculo de `forget-v1\\n` + email normalizado (issue #134), igual ao Worker."""
    if not isinstance(key, str) or len(key) < MIN_FORGET_KEY:
        raise SyncError("FORGET_HMAC_KEY ausente ou curta demais")
    norm = email.strip().lower() if isinstance(email, str) else ""
    if not valid_email(norm):
        raise SyncError("email inválido na entrada")
    return hmac.new(key.encode("utf-8"), (FORGET_PREFIX + norm).encode("utf-8"), hashlib.sha256).hexdigest()


def heating_optout_hmac(email: str, key: str) -> str:
    """HMAC-SHA256 em hex minúsculo de `heating-optout-v1\\n` + email normalizado (épico #197), igual ao Worker."""
    if not isinstance(key, str) or len(key) < MIN_FORGET_KEY:
        raise SyncError("FORGET_HMAC_KEY ausente ou curta demais")
    norm = email.strip().lower() if isinstance(email, str) else ""
    if not valid_email(norm):
        raise SyncError("email inválido na entrada")
    return hmac.new(key.encode("utf-8"), (HEATING_OPTOUT_PREFIX + norm).encode("utf-8"), hashlib.sha256).hexdigest()


def lgpd_pedido_hmac(email: str, key: str) -> str:
    """HMAC-SHA256 em hex minúsculo de `lgpd-pedido-v1\\n` + email normalizado (issue #284), igual ao Worker."""
    if not isinstance(key, str) or len(key) < MIN_FORGET_KEY:
        raise SyncError("FORGET_HMAC_KEY ausente ou curta demais")
    norm = email.strip().lower() if isinstance(email, str) else ""
    if not valid_email(norm):
        raise SyncError("email inválido na entrada")
    return hmac.new(key.encode("utf-8"), (LGPD_PEDIDO_PREFIX + norm).encode("utf-8"), hashlib.sha256).hexdigest()


def _upsert_forget_mark(c: TS.Clients, email_hmac: str) -> None:
    # Relógio do próprio D1 (issue #134): evita diferença entre a KVM e o Cloudflare; o upsert mantém a data mais recente.
    c.d1(
        f"INSERT INTO forgotten (email_hmac, forgotten_at) VALUES (?, {_D1_NOW_SQL}) "
        f"ON CONFLICT (email_hmac) DO UPDATE SET forgotten_at = max(forgotten.forgotten_at, {_D1_NOW_SQL})",
        [email_hmac],
    )


def _upsert_heating_optout(c: TS.Clients, email_hmac: str) -> None:
    # Mesmo upsert do Worker (com relógio do D1): grava a oposição permanente ao heating (épico #197).
    c.d1(
        f"INSERT INTO heating_optout (email_hmac, opted_out_at) VALUES (?, {_D1_NOW_SQL}) "
        f"ON CONFLICT(email_hmac) DO UPDATE SET opted_out_at = excluded.opted_out_at",
        [email_hmac],
    )


def _count_expired_marks(c: TS.Clients, exclude_hmac: str | None = None) -> int:
    if exclude_hmac is None:
        return int(c.d1(f"SELECT count(*) AS n FROM forgotten WHERE forgotten_at < {_D1_CUTOFF_SQL}")[0]["n"])
    return int(
        c.d1(
            f"SELECT count(*) AS n FROM forgotten WHERE forgotten_at < {_D1_CUTOFF_SQL} AND email_hmac != ?",
            [exclude_hmac],
        )[0]["n"]
    )


_D1_PEDIDO_CUTOFF_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-24 hours')"


def _prune_expired_marks(c: TS.Clients) -> None:
    c.d1(f"DELETE FROM forgotten WHERE forgotten_at < {_D1_CUTOFF_SQL}")


def _count_expired_link_requests(c: TS.Clients) -> int:
    return int(c.d1(f"SELECT count(*) AS n FROM conta_email_pedido WHERE expira_em < {_D1_PEDIDO_CUTOFF_SQL}")[0]["n"])


def _prune_expired_link_requests(c: TS.Clients) -> None:
    c.d1(f"DELETE FROM conta_email_pedido WHERE expira_em < {_D1_PEDIDO_CUTOFF_SQL}")


def emails_da_conta(c: TS.Clients, email: str) -> list[str]:
    """Devolve `[principal, ...adicionais]` a partir de qualquer email da conta (normalizado)."""
    norm = (email or "").strip().lower()
    if not valid_email(norm):
        raise SyncError("email inválido")
    row = c.d1("SELECT principal FROM conta_email WHERE email = ?", [norm])
    principal = (row[0].get("principal") or "").strip().lower() if row else norm
    if not valid_email(principal):
        raise SyncError("email inválido")
    adds = c.d1("SELECT email FROM conta_email WHERE principal = ? ORDER BY confirmado_em ASC, email ASC", [principal])
    out = [principal]
    for r in adds:
        em = (r.get("email") or "").strip().lower()
        if em and em not in out:
            out.append(em)
    return out


def _delete_account_links(c: TS.Clients, emails: list[str]) -> None:
    if not emails:
        return
    ph = ",".join("?" * len(emails))
    args = [*emails, *emails]
    # Apagar conta_email_pedido antes de conta_email garante que uma falha na remoção dos pedidos
    # preserve os vínculos para que uma nova execução pelo adicional ainda encontre toda a conta.
    has_peds = int(c.d1(f"SELECT count(*) AS n FROM conta_email_pedido WHERE email IN ({ph}) OR principal IN ({ph})", args)[0]["n"])
    if has_peds:
        c.d1(f"DELETE FROM conta_email_pedido WHERE email IN ({ph}) OR principal IN ({ph})", args)
        if c.d1(f"SELECT count(*) AS n FROM conta_email_pedido WHERE email IN ({ph}) OR principal IN ({ph})", args)[0]["n"] != 0:
            raise SyncError("o D1 ainda tem pedidos em conta_email_pedido depois da remoção")
    has_links = int(c.d1(f"SELECT count(*) AS n FROM conta_email WHERE email IN ({ph}) OR principal IN ({ph})", args)[0]["n"])
    if has_links:
        c.d1(f"DELETE FROM conta_email WHERE email IN ({ph}) OR principal IN ({ph})", args)
        if c.d1(f"SELECT count(*) AS n FROM conta_email WHERE email IN ({ph}) OR principal IN ({ph})", args)[0]["n"] != 0:
            raise SyncError("o D1 ainda tem vínculos em conta_email depois da remoção")


def iso_ms(value: str) -> str:
    """Data em ISO UTC com milissegundos ('2026-11-24T10:00:00.900Z'); '' se inválida. Mesmas entradas do TS.iso."""
    v = (value or "").strip().replace(" ", "T", 1)
    if not v:
        return ""
    v = re.sub(r"([+-]\d\d)$", r"\1:00", v.replace("Z", "+00:00"))
    try:
        d = datetime.fromisoformat(v)
        if d.tzinfo is None:
            d = d.replace(tzinfo=timezone.utc)
        d = d.astimezone(timezone.utc)  # pode estourar o ano 1 ou 9999 ao trocar de fuso (OverflowError)
    except (ValueError, OverflowError):
        return ""
    return stamp(d)


def stamp(d: datetime) -> str:
    # Campos explícitos: o %Y do strftime no Linux não completa anos abaixo de 1000 com zeros ("999-..."), o que quebra
    # o formato ISO e a comparação como texto.
    return (f"{d.year:04d}-{d.month:02d}-{d.day:02d}T{d.hour:02d}:{d.minute:02d}:{d.second:02d}."
            f"{d.microsecond // 1000:03d}Z")


def _now() -> datetime:  # relógio do synced_at (substituível nos testes)
    return datetime.now(timezone.utc)


def parse_origem(r: dict) -> dict | None:
    """Origem da linha (issue #114) validada: dict com os seis campos (todos None numa linha anterior à #114) ou None se
    algo estiver fora do formato que o Worker grava e o CHECK do D1 aceita."""
    o = {k: r.get(k) for k in ORIGEM_COLS}
    if o["origin_channel"] is None:
        return o if all(v is None for v in o.values()) else None
    if o["origin_channel"] not in CANAIS:
        return None
    src = o["origin_source"]
    if src is not None and (src not in FONTES or o["origin_channel"] in SEM_FONTE):
        return None
    for k in ("utm_source", "utm_medium", "utm_campaign"):
        if o[k] is not None and not _full(UTM, o[k]):
            return None
    path = o["landing_path"]
    if path is not None and (not _full(ENTRADA, path) or len(path) > MAX_ENTRADA):
        return None
    return o


def parse_row(r: dict) -> dict | None:
    """Linha do D1 validada e normalizada, ou None se algo estiver fora do formato que o Worker grava."""
    try:
        action, verified = r.get("action"), r.get("verified")
        if action not in ACOES or verified not in (0, 1) or isinstance(verified, bool):
            return None
        if (action == "material_request") != (verified == 0):
            return None  # só o pedido é não comprovado
        if not _full(HEX64, r.get("id")) or not valid_email(r.get("email")):
            return None
        material = r.get("material")
        if action in SEM_MATERIAL:
            if material is not None:
                return None
        elif not _full(SLUG, material):
            return None
        for k, rx in (("file", SLUG), ("request_id", HEX64), ("ga_client_id", GA_CID)):
            if r.get(k) is not None and not _full(rx, r.get(k)):
                return None
        if r.get("file") is not None and action != "material_download":
            return None
        if r.get("request_id") is not None and action != "material_download":
            return None
        # O login (Worker /identidade) grava sem client_id do GA4 e sem interesses: qualquer coisa diferente é linha adulterada.
        if action == "site_login" and (r.get("ga_client_id") is not None or (r.get("interests") or "") != "[]"):
            return None
        when = iso_ms(r.get("occurred_at") or "")
        if not when:
            return None
        origem = parse_origem(r)
        if origem is None:
            return None
        raw = json.loads(r.get("interests") or "")
        if not isinstance(raw, list):
            return None
        interests: OrderedDict[str, str] = OrderedDict()
        for it in raw:
            if not isinstance(it, dict) or not _full(INTEREST, it.get("id")):
                return None
            label = it.get("rotulo")
            if not isinstance(label, str) or not label.strip() or len(label) > MAX_LABEL:
                return None
            interests.setdefault(it["id"], label.strip())
        return {"id": r["id"], "email": r["email"], "action": action, "verified": verified == 1, "material": material,
                "file": r.get("file"), "request_id": r.get("request_id"), "ga": r.get("ga_client_id"), "when": when,
                "interests": interests, "origem": origem}
    except (ValueError, TypeError, AttributeError, OverflowError):
        return None


def read_metadata(c: TS.Clients) -> dict:
    q = ("{ objects(paging:{first:200}){ edges{ node{ id nameSingular namePlural "
         "fields(paging:{first:500}){ edges{ node{ id name type options } } } } } } }")
    data = c.twenty("POST", "/metadata", {"query": q}, op="ler metadados")
    try:
        nodes = {e["node"]["nameSingular"]: e["node"] for e in data["data"]["objects"]["edges"]}
        person = nodes["person"]
        conv = nodes.get(OBJ["nameSingular"])

        def fields(o):
            return {f["node"]["name"]: f["node"] for f in o["fields"]["edges"]} if o else {}
        meta = {"person_id": person["id"], "person": fields(person), "conv_id": conv["id"] if conv else None, "conv": fields(conv)}
    except (KeyError, TypeError) as e:
        raise SyncError("metadados do Twenty em formato inesperado") from e
    if conv and conv.get("namePlural") != PLURAL:
        raise SyncError("objeto siteConversion com plural inesperado")
    # Campo com o nome certo e tipo errado: recusa em vez de gravar no lugar errado.
    for spec, have in ((PERSON_FIELDS, meta["person"]), (EXCLUSAO_PERSON_FIELD, meta["person"]),
                       (UNIDAS_PERSON_FIELD, meta["person"]), (CONV_FIELDS, meta["conv"])):
        for k, f in spec.items():
            if k in have and have[k]["type"] != f["type"]:
                raise SyncError(f"campo {k} existe com outro tipo")
            # SELECT que já existe precisa ter todas as opções que o sync grava: senão o Twenty recusaria a Conversão no
            # meio da rodada, depois de outras escritas. Exceção: os campos de SELECT_COMPLETAVEIS (só a Ação), cujas
            # opções que faltam o ensure_schema cria antes de qualquer Conversão.
            if k in have and f["type"] == "SELECT" and k not in SELECT_COMPLETAVEIS:
                missing = {o["value"] for o in f["options"]} - set(_option_values(have[k]))
                if missing:
                    raise SyncError(f"campo {k} existe sem as opções {', '.join(sorted(missing))}")
    if RELATION["name"] in meta["conv"] and meta["conv"][RELATION["name"]]["type"] != "RELATION":
        raise SyncError("campo pessoa existe com outro tipo")
    return meta


def list_records(c: TS.Clients, plural: str) -> list[dict]:
    """Listagem REST completa, com a lixeira (mesmo contrato de paginação do twenty_sync.list_people)."""
    out, cursor = [], ""
    for _ in range(TS.MAX_PAGES):
        q = (f"?limit={TS.PAGE}&filter={urllib.parse.quote(WITH_TRASH)}"
             + (f"&starting_after={urllib.parse.quote(cursor)}" if cursor else ""))
        data = c.twenty("GET", f"/rest/{plural}{q}", op=f"listar {plural}")
        page = (data.get("data") or {}).get(plural)
        info = data.get("pageInfo")
        if not isinstance(page, list) or not isinstance(info, dict) or not isinstance(info.get("hasNextPage"), bool):
            raise SyncError(f"listagem de {plural} inválida")
        out += page
        if not info["hasNextPage"]:
            return out
        nxt = info.get("endCursor") or ""
        if not nxt or nxt == cursor:
            raise SyncError(f"paginação de {plural} sem progresso")
        cursor = nxt
    raise SyncError(f"paginação sem fim em {plural}")


def people_by_email(people: list[dict]) -> dict[str, list[dict]]:
    """Pessoas ativas por email, da mais antiga para a mais nova. As da lixeira ficam de fora (veja trashed_emails)."""
    idx: dict[str, list[dict]] = {}
    for p in sorted(people, key=lambda p: (iso_ms(p.get("createdAt") or "") or "9999", p["id"])):
        if p.get("deletedAt"):
            continue
        for e in TS._emails(p):
            idx.setdefault(e, []).append(p)
    return idx


def trashed_emails(people: list[dict]) -> set[str]:
    return {e for p in people if p.get("deletedAt") for e in TS._emails(p)}


def _unidas(person: dict, existing: set[str]) -> dict[str, str]:
    """{id que saiu: entrada} das junções confirmadas em `pessoasUnidas` (issue #363). A entrada é `id`, da Pessoa juntada
    direto, ou `id/via`, de uma que a Pessoa `via` já tinha absorvido. O campo é gravado antes do merge: enquanto o id ou o
    `via` existir no CRM, a junção não aconteceu e a entrada não vale."""
    out: dict[str, str] = {}
    for entry in str(person.get(UNIDAS_FIELD_NAME) or "").split():
        parts = entry.split("/")
        if len(parts) <= 2 and all(_full(TWENTY_PERSON_ID, x) and x not in existing for x in parts):
            out.setdefault(parts[0], entry)
    return out


def absorbed_ids(people: list[dict]) -> dict[str, str]:
    """{id de Pessoa que saiu numa junção: id da que ficou, ativa}. `people` é a listagem completa, com a lixeira. Duas
    Pessoas ativas com o mesmo id absorvido (campo mexido à mão, ou restaurada da lixeira com uma tentativa interrompida)
    param o comando: escolher uma poderia marcar a remoção na Pessoa errada."""
    existing = {p["id"] for p in people}
    out: dict[str, str] = {}
    for p in people:
        for old in ({} if p.get("deletedAt") else _unidas(p, existing)):
            if out.setdefault(old, p["id"]) != p["id"]:
                raise SyncError("duas Pessoas têm o mesmo id em pessoasUnidas; corrija o campo no Twenty e rode de novo")
    return out


def active_by_ref(people: list[dict]) -> dict[str, dict]:
    """Pessoas ativas pelo id salvo no D1, que pode ser o de uma Pessoa que saiu numa junção."""
    active = {p["id"]: p for p in people if not p.get("deletedAt")}
    return {**{old: active[new] for old, new in absorbed_ids(people).items()}, **active}


def _option_values(field: dict | None) -> list[str]:
    return [o["value"] for o in (field or {}).get("options") or []]


def person_patch(p: dict | None, rows: list[dict]) -> dict:
    """Campos site* desejados para a Pessoa (p None: Pessoa nova), só os que mudam."""
    cur_int = list((p or {}).get("siteInteresses") or [])
    merged = cur_int + [i for r in rows for i in r["interests"] if i not in cur_int]
    merged = list(OrderedDict.fromkeys(merged))
    cur_last = iso_ms((p or {}).get("siteUltimaConversao") or "")
    last = max([cur_last] + [r["when"] for r in rows])
    proven = bool((p or {}).get("siteEmailComprovado")) or any(r["verified"] for r in rows)
    want = {"siteInteresses": merged, "siteUltimaConversao": last, "siteEmailComprovado": proven}
    with_ga = [r for r in rows if r["ga"]]
    cur_ga = (p or {}).get("siteGaClientId") or ""
    if with_ga:
        newest = max(with_ga, key=lambda r: (r["when"], r["id"]))
        # Só troca um client_id já gravado por outro de uma conversão tão ou mais recente que a última conhecida.
        if not cur_ga or newest["when"] >= cur_last:
            want["siteGaClientId"] = newest["ga"]
    if p is None:
        return want
    out = {}
    for k, v in want.items():
        have = p.get(k)
        if k == "siteUltimaConversao":
            have = iso_ms(have or "") or None
        if k == "siteEmailComprovado":
            have = bool(have)
        if have != v:
            out[k] = v
    return out


def conversion_body(r: dict, person_id: str) -> dict:
    code, label = ACOES[r["action"]]
    o = r["origem"]
    return {"name": f"{label}: {r['material']}" if r["material"] else label, "acao": code, "comprovado": r["verified"],
            "material": r["material"], "arquivo": r["file"], "interesses": list(r["interests"]), "ocorreuEm": r["when"],
            "eventoId": r["id"], "pedidoId": r["request_id"], "gaClientId": r["ga"],
            "origemCanal": CANAIS[o["origin_channel"]][0] if o["origin_channel"] else None,
            "origemFonte": FONTES[o["origin_source"]][0] if o["origin_source"] else None,
            "utmSource": o["utm_source"], "utmMedium": o["utm_medium"], "utmCampaign": o["utm_campaign"],
            "paginaEntrada": o["landing_path"], "pessoaId": person_id}


_CREATE_FIELD_MUTATION = "mutation($input: CreateOneFieldMetadataInput!){ createOneField(input:$input){ id name type options } }"


def _create_field(c: TS.Clients, object_id: str, name: str, spec: dict, opts: list | None = None) -> dict:
    f = {"objectMetadataId": object_id, "name": name, "isNullable": True,
         **{k: v for k, v in spec.items() if k != "options"}}
    if spec["type"] == "SELECT":
        f["options"] = spec["options"]
    if spec["type"] == "MULTI_SELECT":
        f["options"] = opts or []
    data = c.twenty("POST", "/metadata", {"query": _CREATE_FIELD_MUTATION, "variables": {"input": {"field": f}}}, op="criar campo")
    created = ((data.get("data") or {}).get("createOneField")) if isinstance(data, dict) else None
    if not isinstance(created, dict) or not created.get("id") or created.get("name") != name:
        raise SyncError(f"criação do campo {name} retornou resposta inválida")
    return created


def ensure_exclusao_field(c: TS.Clients, meta: dict) -> None:
    """Cria na Pessoa o campo `exclusaoSolicitadaEm` se faltar nos metadados (issue #295). Só roda com --apply."""
    if EXCLUSAO_FIELD_NAME not in meta["person"]:
        meta["person"][EXCLUSAO_FIELD_NAME] = _create_field(
            c, meta["person_id"], EXCLUSAO_FIELD_NAME, EXCLUSAO_PERSON_FIELD[EXCLUSAO_FIELD_NAME]
        )


def ensure_unidas_field(c: TS.Clients, meta: dict) -> None:
    """Cria na Pessoa o campo `pessoasUnidas` se faltar nos metadados (issue #363). Só roda com --apply."""
    if UNIDAS_FIELD_NAME not in meta["person"]:
        meta["person"][UNIDAS_FIELD_NAME] = _create_field(c, meta["person_id"], UNIDAS_FIELD_NAME, UNIDAS_PERSON_FIELD[UNIDAS_FIELD_NAME])


def ensure_schema(c: TS.Clients, meta: dict, labels: dict[str, str]) -> None:
    """Cria o que falta: objeto, campos, relação, opções novas de interesse e as opções que faltam nos campos de
    SELECT_COMPLETAVEIS (a Ação). Só roda com --apply, depois das leituras."""
    if not meta["conv_id"]:
        m = "mutation($input: CreateOneObjectInput!){ createOneObject(input:$input){ id } }"
        data = c.twenty("POST", "/metadata", {"query": m, "variables": {"input": {"object": OBJ}}}, op="criar objeto")
        meta["conv_id"] = data["data"]["createOneObject"]["id"]
    new_opts = lambda field: [  # noqa: E731
        {"value": v, "label": TS.option_label(labels[v]), "color": COLORS[(len(_option_values(field)) + i) % len(COLORS)],
         "position": len(_option_values(field)) + i}
        for i, v in enumerate(sorted(v for v in labels if v not in _option_values(field)))]
    for obj_key, obj_id, spec in (("person", meta["person_id"], PERSON_FIELDS), ("conv", meta["conv_id"], CONV_FIELDS)):
        for name, f in spec.items():
            if name not in meta[obj_key]:
                meta[obj_key][name] = _create_field(c, obj_id, name, f, new_opts(None) if name in MULTI else None)
    if RELATION["name"] not in meta["conv"]:
        f = {"objectMetadataId": meta["conv_id"], "name": RELATION["name"], "type": "RELATION", "label": RELATION["label"],
             "icon": RELATION["icon"], "isNullable": True,
             "relationCreationPayload": {"targetObjectMetadataId": meta["person_id"], "targetFieldLabel": RELATION["inverse_label"],
                                         "targetFieldIcon": RELATION["inverse_icon"], "type": "MANY_TO_ONE"}}
        data = c.twenty("POST", "/metadata", {"query": _CREATE_FIELD_MUTATION, "variables": {"input": {"field": f}}}, op="criar relação")
        meta["conv"][RELATION["name"]] = data["data"]["createOneField"]
    um = "mutation($input: UpdateOneFieldMetadataInput!){ updateOneField(input:$input){ id options } }"
    for obj_key, name in (("person", "siteInteresses"), ("conv", "interesses")):
        field = meta[obj_key][name]
        add = new_opts(field)
        if add:  # as opções antigas vão como estão (com id), para o Twenty não recriar nem apagar nenhuma
            options = list(field.get("options") or []) + add
            data = c.twenty("POST", "/metadata", {"query": um, "variables": {"input": {"id": field["id"], "update": {"options": options}}}},
                            op="criar opção")
            field["options"] = data["data"]["updateOneField"]["options"]
    for name in sorted(SELECT_COMPLETAVEIS):
        field = meta["conv"][name]
        have = _option_values(field)
        add = [{"value": o["value"], "label": o["label"], "color": o["color"], "position": len(have) + i}
               for i, o in enumerate(o for o in CONV_FIELDS[name]["options"] if o["value"] not in have)]
        if add:  # as opções antigas vão como estão (com id), para o Twenty não recriar nem apagar nenhuma
            options = list(field.get("options") or []) + add
            data = c.twenty("POST", "/metadata", {"query": um, "variables": {"input": {"id": field["id"], "update": {"options": options}}}},
                            op="criar opção")
            field["options"] = data["data"]["updateOneField"]["options"]


# ------------------------------------------------------------------ Perfil da conta -> Twenty (issue #284, corte 2)


def _clean_profile_text(v, max_len: int = PROFILE_TEXT_MAX) -> tuple[bool, str | None]:
    if v is None:
        return True, None
    if not isinstance(v, str):
        return False, None
    cleaned = _SPACES_RE.sub(" ", _CTRL_RE.sub(" ", v)).strip()
    if not cleaned:
        return True, None
    if len(cleaned) > max_len:
        return False, None
    return True, cleaned


def _clean_crm_str(v) -> str:
    if not isinstance(v, str):
        return ""
    return _SPACES_RE.sub(" ", _CTRL_RE.sub(" ", v)).strip()


def normalize_domain(raw: str | None) -> str | None:
    """Extrai host público em minúsculas (sem esquema http(s), www., porta, caminho/query/fragmento nem barra final).
    Rejeita credenciais, espaços, caracteres de controle, esquemas não http(s), IPs literais e localhost/internos."""
    if not isinstance(raw, str) or _CTRL_RE.search(raw):
        return None
    trimmed = raw.strip()
    if not trimmed or any(ch.isspace() for ch in trimmed) or "\\" in trimmed:
        return None
    if trimmed.startswith("//"):
        return None
    if _HTTP_SCHEME_RE.match(trimmed):
        candidate = trimmed
    elif _ANY_SCHEME_SEP_RE.match(trimmed):
        return None
    else:
        head = re.split(r"[/?#]", trimmed, maxsplit=1)[0]
        if ":" in head:
            if "@" in head or head.startswith("["):
                return None
            host_part, _, port_part = head.partition(":")
            if "." not in host_part or not (port_part and port_part.isascii() and port_part.isdigit()):
                return None
        candidate = f"https://{trimmed}"
    try:
        u = urllib.parse.urlsplit(candidate)
    except ValueError:
        return None
    if u.scheme.lower() not in ("http", "https"):
        return None
    if u.username is not None or u.password is not None or "@" in u.netloc:
        return None
    if "[" in u.netloc or "]" in u.netloc:
        return None
    try:
        port = u.port
    except ValueError:
        return None
    if ":" in u.netloc and port is None:
        return None
    raw_host = u.hostname or ""
    if not raw_host or raw_host.startswith(".") or raw_host.endswith("."):
        return None
    try:
        host = raw_host.encode("idna").decode("ascii").lower()
    except UnicodeError:
        return None
    if not host or len(host) > 253 or host.startswith(".") or host.endswith("."):
        return None
    if _IPV4_OR_NUM_RE.fullmatch(host):
        return None
    if host == "localhost" or host.endswith(_PRIVATE_HOST_SUFFIXES):
        return None
    labels = host.split(".")
    if len(labels) < 2:
        return None
    if not all(_HOST_LABEL_RE.fullmatch(lbl) for lbl in labels):
        return None
    if not _TLD_RE.fullmatch(labels[-1]):
        return None
    if len(labels) >= 3 and labels[0] == "www":
        labels = labels[1:]
    return ".".join(labels)


def is_free_webmail_domain(host: str | None) -> bool:
    if not host:
        return False
    h = host.lower()
    if h in FREE_WEBMAIL_DOMAINS or any(h.endswith("." + d) for d in FREE_WEBMAIL_DOMAINS):
        return True
    labels = h.split(".")
    for i in range(len(labels) - 1):
        if labels[i] not in FREE_WEBMAIL_PREFIXES:
            continue
        tail = labels[i + 1:]
        if len(tail) == 1:
            return True
        if len(tail) == 2 and tail[0] in _PUBLIC_SLDS and len(tail[1]) == 2 and tail[1].isalpha():
            return True
    return False


def is_social_profile_domain(host: str | None) -> bool:
    if not host:
        return False
    h = host.lower()
    return h in SOCIAL_PROFILE_DOMAINS or any(h.endswith("." + d) for d in SOCIAL_PROFILE_DOMAINS)


def resolve_corporate_domain(company_website: str | None, email: str) -> str | None:
    """Resolve o domínio corporativo normalizado: primeiro de `company_website` (fora de webmails e redes sociais),
    depois do domínio do email da conta (fora de webmails gratuitos)."""
    if company_website:
        host = normalize_domain(company_website)
        if host and not is_free_webmail_domain(host) and not is_social_profile_domain(host):
            return host
    if isinstance(email, str) and "@" in email:
        email_dom = email.rsplit("@", 1)[1]
        host = normalize_domain(email_dom)
        if host and not is_free_webmail_domain(host):
            return host
    return None


def normalize_company_name(name: str | None) -> str:
    """Normaliza nome de empresa para comparação sem duplicatas: trim, espaços colapsados, sem acentos e sem caixa."""
    if not isinstance(name, str):
        return ""
    cleaned = _SPACES_RE.sub(" ", _CTRL_RE.sub(" ", name)).strip()
    if not cleaned:
        return ""
    decomposed = unicodedata.normalize("NFD", cleaned)
    return "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn").casefold()


def split_full_name(full_name: str) -> dict[str, str]:
    """Divide o nome completo no shape composto do Twenty (`{firstName, lastName}`)."""
    cleaned = _SPACES_RE.sub(" ", _CTRL_RE.sub(" ", full_name)).strip()
    if not cleaned:
        return {"firstName": "", "lastName": ""}
    parts = cleaned.split(" ", 1)
    return {"firstName": parts[0], "lastName": parts[1] if len(parts) > 1 else ""}


def _person_name_str(person: dict) -> str:
    raw = person.get("name")
    if not isinstance(raw, dict):
        return ""
    first = _clean_crm_str(raw.get("firstName"))
    last = _clean_crm_str(raw.get("lastName"))
    if first and last:
        return f"{first} {last}"
    return first or last


def _person_company_id(person: dict) -> str | None:
    cid = person.get("companyId")
    if isinstance(cid, str) and cid.strip():
        return cid.strip()
    comp = person.get("company")
    if isinstance(comp, dict):
        nested = comp.get("id")
        if isinstance(nested, str) and nested.strip():
            return nested.strip()
    return None


def _company_sort_key(comp: dict) -> tuple[str, str]:
    return (iso_ms(comp.get("createdAt") or "") or "9999", str(comp.get("id") or ""))


def _company_raw_domain_url(comp: dict) -> str:
    dn = comp.get("domainName")
    if isinstance(dn, dict):
        url = dn.get("primaryLinkUrl")
        if isinstance(url, str):
            return url.strip()
    return ""


def _company_domain(comp: dict) -> str | None:
    raw = _company_raw_domain_url(comp)
    return normalize_domain(raw) if raw else None


def _build_domain_name(domain: str, existing: dict | None = None) -> dict:
    """Monta o shape composto completo de `Company.domainName`, preservando `primaryLinkLabel` e `secondaryLinks`."""
    cur = existing.get("domainName") if isinstance(existing, dict) else None
    if not isinstance(cur, dict):
        cur = {}
    label = cur.get("primaryLinkLabel")
    if not isinstance(label, str):
        label = ""
    sec = cur.get("secondaryLinks")
    if not isinstance(sec, list):
        sec = []
    return {
        "primaryLinkUrl": f"https://{domain}",
        "primaryLinkLabel": label,
        "secondaryLinks": copy.deepcopy(sec),
    }


def _index_companies(companies: list[dict]) -> dict:
    active_by_domain: dict[str, list[dict]] = {}
    active_by_name: dict[str, list[dict]] = {}
    trashed_domains: set[str] = set()
    trashed_names: set[str] = set()
    for comp in sorted(companies, key=_company_sort_key):
        if not isinstance(comp, dict) or not isinstance(comp.get("id"), str) or not comp["id"]:
            raise SyncError("listagem de companies inválida")
        dom = _company_domain(comp)
        nname = normalize_company_name(comp.get("name"))
        if comp.get("deletedAt"):
            if dom:
                trashed_domains.add(dom)
            if nname:
                trashed_names.add(nname)
            continue
        if dom:
            active_by_domain.setdefault(dom, []).append(comp)
        if nname:
            active_by_name.setdefault(nname, []).append(comp)
    return {
        "active_by_domain": active_by_domain,
        "active_by_name": active_by_name,
        "trashed_domains": trashed_domains,
        "trashed_names": trashed_names,
    }


def parse_profile_row(r: dict) -> dict | None:
    """Linha de `user_profiles` validada e higienizada, ou None se fora do formato esperado."""
    if not isinstance(r, dict):
        return None
    email = r.get("email")
    if not valid_email(email):
        return None
    updated_at = iso_ms(r.get("updated_at") or "")
    if not updated_at:
        return None
    ok_n, name = _clean_profile_text(r.get("name"), PROFILE_TEXT_MAX)
    ok_r, role = _clean_profile_text(r.get("role"), PROFILE_TEXT_MAX)
    ok_c, company = _clean_profile_text(r.get("company"), PROFILE_TEXT_MAX)
    if not (ok_n and ok_r and ok_c):
        return None
    raw_site = r.get("company_website")
    if raw_site is None:
        company_website = None
    elif isinstance(raw_site, str):
        if _CTRL_RE.search(raw_site):
            return None
        site_trimmed = raw_site.strip()
        if len(site_trimmed) > PROFILE_WEBSITE_MAX:
            return None
        company_website = site_trimmed or None
    else:
        return None
    ok_cn, crm_name = _clean_profile_text(r.get("crm_name"), PROFILE_TEXT_MAX)
    ok_cr, crm_role = _clean_profile_text(r.get("crm_role"), PROFILE_TEXT_MAX)
    raw_cid = r.get("crm_company_id")
    crm_company_id = raw_cid if _full(TWENTY_PERSON_ID, raw_cid) else None
    crm_synced_at = iso_ms(r.get("crm_synced_at") or "") or None
    return {
        "email": email,
        "name": name,
        "role": role,
        "company": company,
        "company_website": company_website,
        "updated_at": updated_at,
        "crm_name": crm_name if ok_cn else None,
        "crm_role": crm_role if ok_cr else None,
        "crm_company_id": crm_company_id,
        "crm_synced_at": crm_synced_at,
    }


def _mark_empty_profiles(c: TS.Clients, empty_profiles: list[dict], now_iso: str) -> None:
    """Avança `crm_synced_at` de perfis totalmente vazios sem apagar os snapshots anteriores `crm_*`."""
    for prof in empty_profiles:
        sync_ts = max(now_iso, prof["updated_at"])
        c.d1(
            "UPDATE user_profiles "
            "SET crm_synced_at = CASE WHEN updated_at = ? THEN ? ELSE crm_synced_at END "
            "WHERE email = ?",
            [prof["updated_at"], sync_ts, prof["email"]],
        )


def _read_record_by_id(c: TS.Clients, plural: str, singular: str, rid: str, op: str) -> dict | None:
    """Lê um registro pelo id na REST do Twenty. Retorna None apenas em HTTP 404; resposta 2xx malformada ou outro
    erro HTTP levanta SyncError (fail-closed)."""
    try:
        data = c.twenty("GET", f"/rest/{plural}/{urllib.parse.quote(rid)}", op=op)
    except SyncError as exc:
        if str(exc).startswith("Twenty respondeu 404 "):
            return None
        raise
    if not isinstance(data, dict) or not isinstance(data.get("data"), dict):
        raise SyncError(f"leitura de {singular} inválida")
    rec = data["data"].get(singular)
    if not isinstance(rec, dict) or rec.get("id") != rid:
        raise SyncError(f"leitura de {singular} inválida")
    return rec


def _remove_company_from_index(c_idx: dict, comp_obj: dict, *, to_trash: bool) -> None:
    """Remove `comp_obj` dos índices ativos em memória e, se `to_trash`, registra domínio e nome na lixeira."""
    cid = comp_obj.get("id")
    for bucket in (c_idx["active_by_domain"], c_idx["active_by_name"]):
        empty_keys = []
        for k, items in bucket.items():
            filtered = [item for item in items if item.get("id") != cid]
            if filtered:
                bucket[k] = filtered
            else:
                empty_keys.append(k)
        for k in empty_keys:
            del bucket[k]
    if to_trash:
        dom = _company_domain(comp_obj)
        nname = normalize_company_name(comp_obj.get("name"))
        if dom:
            c_idx["trashed_domains"].add(dom)
        if nname:
            c_idx["trashed_names"].add(nname)


def _reindex_company(c_idx: dict, comp_obj: dict, fresh_comp: dict) -> None:
    """Substitui `comp_obj` pelos dados frescos e atualiza os índices ativos (domínio e nome) em memória."""
    _remove_company_from_index(c_idx, comp_obj, to_trash=False)
    comp_obj.clear()
    comp_obj.update(fresh_comp)
    dom = _company_domain(comp_obj)
    if dom:
        dom_list = c_idx["active_by_domain"].setdefault(dom, [])
        dom_list.append(comp_obj)
        dom_list.sort(key=_company_sort_key)
    nname = normalize_company_name(comp_obj.get("name"))
    if nname:
        name_list = c_idx["active_by_name"].setdefault(nname, [])
        name_list.append(comp_obj)
        name_list.sort(key=_company_sort_key)


def _evaluate_profile(prof: dict, target: dict, c_idx: dict) -> dict:
    """Calcula o plano de atualização de uma Pessoa (precedência CRM vs conta e Decisão 4) sem mutar estado."""
    local_counts: Counter = Counter()
    patch: dict = {}
    new_crm_name = prof["crm_name"]
    new_crm_role = prof["crm_role"]
    new_crm_company_id = prof["crm_company_id"]

    # 1) Nome -> Person.name ({firstName, lastName})
    want_name = prof["name"]
    if want_name is not None:
        cur_name = _person_name_str(target)
        snap_name = prof["crm_name"]
        if cur_name == want_name:
            new_crm_name = want_name
        elif not cur_name or (snap_name is not None and cur_name == snap_name):
            patch["name"] = split_full_name(want_name)
            new_crm_name = want_name
        else:
            local_counts["conflito_perfil_crm"] += 1

    # 2) Cargo -> Person.jobTitle
    want_role = prof["role"]
    if want_role is not None:
        cur_role = _clean_crm_str(target.get("jobTitle"))
        snap_role = prof["crm_role"]
        if cur_role == want_role:
            new_crm_role = want_role
        elif not cur_role or (snap_role is not None and cur_role == snap_role):
            patch["jobTitle"] = want_role
            new_crm_role = want_role
        else:
            local_counts["conflito_perfil_crm"] += 1

    # 3) Empresa -> Person.companyId (Decisão 4: domínio corporativo, match domínio, match nome, lixeira, criação)
    cur_cid = _person_company_id(target)
    snap_cid = prof["crm_company_id"]
    can_change_company = (not cur_cid) or (snap_cid is not None and cur_cid == snap_cid)
    want_company_name = prof["company"]
    has_company_input = bool(want_company_name or prof["company_website"])
    corp_domain = resolve_corporate_domain(prof["company_website"], prof["email"])

    company_domain_match: tuple[dict, str] | None = None
    company_name_match: tuple[dict, str, bool] | None = None
    company_to_create: tuple[str, str] | None = None

    if corp_domain is None:
        if want_company_name:
            local_counts["empresa_sem_dominio"] += 1
    else:
        # Prioridade 1: match por domínio
        by_dom = c_idx["active_by_domain"].get(corp_domain) or []
        if by_dom:
            matched_comp = by_dom[0]
            if len(by_dom) > 1:
                local_counts["empresa_empate_dominio"] += 1
            if cur_cid == matched_comp["id"]:
                if _full(TWENTY_PERSON_ID, matched_comp["id"]):
                    new_crm_company_id = matched_comp["id"]
            elif can_change_company:
                company_domain_match = (matched_comp, corp_domain)
                patch["companyId"] = matched_comp["id"]
                if _full(TWENTY_PERSON_ID, matched_comp["id"]):
                    new_crm_company_id = matched_comp["id"]
            elif has_company_input:
                local_counts["conflito_perfil_crm"] += 1
        else:
            domain_in_trash = corp_domain in c_idx["trashed_domains"]
            # Prioridade 2: match por nome normalizado em todas as Company ativas.
            # Quando corp_domain só existe na lixeira, ainda tenta vincular Company ativa pelo nome sem preencher
            # domainName (evita erro 400 de unicidade contra o registro na lixeira) e nunca cria nova Company.
            norm_name = normalize_company_name(want_company_name)
            if norm_name:
                by_name = c_idx["active_by_name"].get(norm_name) or []
                if by_name:
                    without_dom = [comp for comp in by_name if not _company_raw_domain_url(comp)]
                    if without_dom:
                        matched_comp = without_dom[0]
                        if len(by_name) > 1:
                            local_counts["empresa_empate_nome"] += 1
                        if cur_cid == matched_comp["id"]:
                            if not domain_in_trash:
                                company_name_match = (matched_comp, corp_domain, True)
                            if _full(TWENTY_PERSON_ID, matched_comp["id"]):
                                new_crm_company_id = matched_comp["id"]
                        elif can_change_company:
                            company_name_match = (matched_comp, corp_domain, not domain_in_trash)
                            patch["companyId"] = matched_comp["id"]
                            if _full(TWENTY_PERSON_ID, matched_comp["id"]):
                                new_crm_company_id = matched_comp["id"]
                        else:
                            local_counts["conflito_perfil_crm"] += 1
                    else:
                        local_counts["empresa_conflito_dominio"] += 1
                elif domain_in_trash or norm_name in c_idx["trashed_names"]:
                    local_counts["empresa_na_lixeira"] += 1
                else:
                    # Prioridade 3: criação de nova Company (somente se Person.companyId não estiver bloqueado pelo CRM)
                    if can_change_company:
                        company_to_create = (want_company_name, corp_domain)
                    else:
                        local_counts["conflito_perfil_crm"] += 1
            else:
                # Sem nome da empresa: se o domínio só está na lixeira, conta empresa_na_lixeira;
                # caso contrário, empresa_sem_nome (nunca usa domínio como nome).
                if can_change_company or has_company_input:
                    local_counts["empresa_na_lixeira" if domain_in_trash else "empresa_sem_nome"] += 1

    return {
        "patch": patch,
        "new_crm_name": new_crm_name,
        "new_crm_role": new_crm_role,
        "new_crm_company_id": new_crm_company_id,
        "company_domain_match": company_domain_match,
        "company_name_match": company_name_match,
        "company_to_create": company_to_create,
        "local_counts": local_counts,
    }


def _sync_profiles(
    c: TS.Clients,
    profile_rows: list[dict],
    people: list[dict],
    companies: list[dict],
    counts: Counter,
    *,
    apply: bool = False,
) -> None:
    """Sincroniza perfis de `user_profiles` com `Person` e `Company` no Twenty respeitando precedência CRM vs conta
    e a regra da Decisão 4 para empresas (sem duplicar nomes)."""
    p_idx = people_by_email(people)
    c_idx = _index_companies(companies)
    now_iso = stamp(_now())
    dry_comp_seq = 0

    # A API REST do Twenty v2.32 não oferece compare-and-swap atômico: em --apply, reler People (com lixeira) e
    # Company imediatamente antes de escrever fecha a janela do lote paginado; a janela residual entre a releitura
    # e o PATCH é limite conhecido e aceito da API.
    for prof in profile_rows:
        persons = p_idx.get(prof["email"]) or []
        if len(persons) == 0:
            counts["pessoa_ausente"] += 1
            continue
        if len(persons) > 1:
            counts["pessoa_ambigua"] += 1
            continue
        target = persons[0]

        plan = _evaluate_profile(prof, target, c_idx)
        has_twenty_write = bool(plan["patch"] or plan["company_name_match"] or plan["company_to_create"])
        snapshot_changed = (
            plan["new_crm_name"] != prof["crm_name"]
            or plan["new_crm_role"] != prof["crm_role"]
            or plan["new_crm_company_id"] != prof["crm_company_id"]
        )

        # Em --apply, relê a listagem completa de People (WITH_TRASH) ANTES de criar Company ou enviar qualquer PATCH:
        # 1) revalida unicidade do email em primaryEmail e additionalEmails (case-insensitive, verificado no Twenty 2.32,
        #    onde RawJsonFilter de additionalEmails só oferece `like` case-sensitive);
        # 2) detecta exclusão/lixeira ou remoção do email da Person;
        # 3) obtém os valores frescos de name, jobTitle e companyId para reavaliar precedência CRM vs conta antes de
        #    criar Company órfã ou sobrescrever edição manual.
        if apply and (has_twenty_write or snapshot_changed):
            fresh_people = list_records(c, "people")
            p_idx = people_by_email(fresh_people)
            fresh_persons = p_idx.get(prof["email"]) or []
            if len(fresh_persons) == 0:
                counts["pessoa_ausente"] += 1
                continue
            if len(fresh_persons) > 1:
                counts["pessoa_ambigua"] += 1
                continue
            target = fresh_persons[0]
            plan = _evaluate_profile(prof, target, c_idx)

        patch = plan["patch"]
        new_crm_name = plan["new_crm_name"]
        new_crm_role = plan["new_crm_role"]
        new_crm_company_id = plan["new_crm_company_id"]
        company_domain_match = plan["company_domain_match"]
        company_name_match = plan["company_name_match"]
        company_to_create = plan["company_to_create"]
        company_aborted = False

        # Releitura fresca da Company casada por domínio antes de gravar Person.companyId (em --apply).
        if apply and company_domain_match is not None:
            comp_obj, dom = company_domain_match
            fresh_comp = _read_record_by_id(c, "companies", "company", comp_obj["id"], "ler empresa")
            if fresh_comp is None:
                _remove_company_from_index(c_idx, comp_obj, to_trash=False)
                counts["empresa_ausente"] += 1
                patch.pop("companyId", None)
                new_crm_company_id = prof["crm_company_id"]
                company_aborted = True
            elif fresh_comp.get("deletedAt"):
                comp_obj.clear()
                comp_obj.update(fresh_comp)
                _remove_company_from_index(c_idx, comp_obj, to_trash=True)
                counts["empresa_na_lixeira"] += 1
                patch.pop("companyId", None)
                new_crm_company_id = prof["crm_company_id"]
                company_aborted = True
            else:
                _reindex_company(c_idx, comp_obj, fresh_comp)
                if _company_domain(fresh_comp) != dom:
                    counts["empresa_conflito_dominio"] += 1
                    patch.pop("companyId", None)
                    new_crm_company_id = prof["crm_company_id"]
                    company_aborted = True

        # Releitura fresca e eventual atualização de domínio da Company casada por nome.
        if company_name_match is not None:
            if apply:
                want_norm_name = normalize_company_name(prof["company"])
                cur_cid = _person_company_id(target)
                snap_cid = prof["crm_company_id"]
                can_change_company = (not cur_cid) or (snap_cid is not None and cur_cid == snap_cid)
                tried_ids: set[str] = set()
                while company_name_match is not None:
                    comp_obj, dom, fill_domain = company_name_match
                    can_fill_domain = fill_domain and dom not in c_idx["trashed_domains"]
                    cid = comp_obj["id"]
                    tried_ids.add(cid)
                    fresh_comp = _read_record_by_id(c, "companies", "company", cid, "ler empresa")
                    if fresh_comp is None:
                        _remove_company_from_index(c_idx, comp_obj, to_trash=False)
                        last_reason = "empresa_ausente"
                    elif fresh_comp.get("deletedAt"):
                        comp_obj.clear()
                        comp_obj.update(fresh_comp)
                        _remove_company_from_index(c_idx, comp_obj, to_trash=True)
                        last_reason = "empresa_na_lixeira"
                    else:
                        fresh_raw_url = _company_raw_domain_url(fresh_comp)
                        fresh_dom = _company_domain(fresh_comp)
                        _reindex_company(c_idx, comp_obj, fresh_comp)
                        if normalize_company_name(fresh_comp.get("name")) != want_norm_name:
                            last_reason = "empresa_conflito_dominio"
                        elif not fresh_raw_url:
                            if can_fill_domain:
                                dn_payload = _build_domain_name(dom, fresh_comp)
                                counts["empresas_a_atualizar"] += 1
                                c.twenty(
                                    "PATCH",
                                    f"/rest/companies/{urllib.parse.quote(cid)}",
                                    {"domainName": dn_payload},
                                    op="atualizar dominio da empresa",
                                )
                                _reindex_company(c_idx, comp_obj, {**comp_obj, "domainName": dn_payload})
                            break
                        elif fresh_dom == dom:
                            # Já recebeu o mesmo domínio no CRM: vincula sem PATCH redundante na Company.
                            break
                        else:
                            last_reason = "empresa_conflito_dominio"

                    # Candidata invalidada na releitura fresca: reavalia candidatas ativas restantes pelo mesmo
                    # nome normalizado (com releitura fresca fail-closed) antes de abortar o vínculo.
                    active_same_name = c_idx["active_by_name"].get(want_norm_name) or []
                    if len(active_same_name) <= 1:
                        plan["local_counts"].pop("empresa_empate_nome", None)
                    remaining = [
                        cand for cand in active_same_name
                        if cand["id"] not in tried_ids
                        and (not _company_raw_domain_url(cand) or _company_domain(cand) == dom)
                        and (cur_cid == cand["id"] or can_change_company)
                    ]
                    if remaining:
                        next_comp = remaining[0]
                        next_fill = fill_domain and dom not in c_idx["trashed_domains"]
                        company_name_match = (next_comp, dom, next_fill)
                        if cur_cid == next_comp["id"]:
                            patch.pop("companyId", None)
                        else:
                            patch["companyId"] = next_comp["id"]
                        if _full(TWENTY_PERSON_ID, next_comp["id"]):
                            new_crm_company_id = next_comp["id"]
                        continue

                    if active_same_name and not any(
                        not _company_raw_domain_url(cand) or _company_domain(cand) == dom
                        for cand in active_same_name
                    ):
                        last_reason = "empresa_conflito_dominio"
                    counts[last_reason] += 1
                    patch.pop("companyId", None)
                    new_crm_company_id = prof["crm_company_id"]
                    company_aborted = True
                    break
            else:
                comp_obj, dom, fill_domain = company_name_match
                if fill_domain and dom not in c_idx["trashed_domains"]:
                    dn_payload = _build_domain_name(dom, comp_obj)
                    counts["empresas_a_atualizar"] += 1
                    comp_obj["domainName"] = dn_payload
                    dom_list = c_idx["active_by_domain"].setdefault(dom, [])
                    if comp_obj not in dom_list:
                        dom_list.append(comp_obj)
                        dom_list.sort(key=_company_sort_key)

        counts.update(plan["local_counts"])

        if company_to_create is not None:
            cname, dom = company_to_create
            dn_payload = _build_domain_name(dom)
            counts["empresas_a_criar"] += 1
            if apply:
                data = c.twenty(
                    "POST",
                    "/rest/companies",
                    {"name": cname, "domainName": dn_payload},
                    op="criar empresa",
                )
                cid = ((data.get("data") or {}).get("createCompany") or {}).get("id")
                if not _full(TWENTY_PERSON_ID, cid):
                    raise SyncError("criação de empresa sem id válido")
            else:
                dry_comp_seq += 1
                cid = f"__dry_company_{dry_comp_seq}__"
            new_comp = {"id": cid, "createdAt": now_iso, "name": cname, "domainName": dn_payload}
            c_idx["active_by_domain"].setdefault(dom, []).append(new_comp)
            c_idx["active_by_name"].setdefault(normalize_company_name(cname), []).append(new_comp)
            patch["companyId"] = cid
            if _full(TWENTY_PERSON_ID, cid):
                new_crm_company_id = cid

        # Escrita na Person (somente campos que mudam e respeitam precedência após releitura fresca).
        if patch:
            counts["perfis_a_atualizar"] += 1
            if apply:
                c.twenty(
                    "PATCH",
                    f"/rest/people/{urllib.parse.quote(target['id'])}",
                    patch,
                    op="atualizar perfil da pessoa",
                )
            if "name" in patch:
                target["name"] = copy.deepcopy(patch["name"])
            if "jobTitle" in patch:
                target["jobTitle"] = patch["jobTitle"]
            if "companyId" in patch:
                target["companyId"] = patch["companyId"]
        else:
            counts["perfis_sem_mudanca"] += 1

        # Snapshot no D1 (somente em --apply e somente quando houve escrita/empate ou atualização sem conflito).
        snapshot_changed = (
            new_crm_name != prof["crm_name"]
            or new_crm_role != prof["crm_role"]
            or new_crm_company_id != prof["crm_company_id"]
        )
        needs_sync_stamp = prof["crm_synced_at"] is None or prof["updated_at"] > prof["crm_synced_at"]
        had_conflict_or_pending = bool(
            company_aborted
            or plan["local_counts"].get("conflito_perfil_crm")
            or plan["local_counts"].get("empresa_sem_dominio")
            or plan["local_counts"].get("empresa_sem_nome")
            or plan["local_counts"].get("empresa_conflito_dominio")
            or plan["local_counts"].get("empresa_na_lixeira")
        )
        if apply and (patch or snapshot_changed or (needs_sync_stamp and not had_conflict_or_pending)):
            sync_ts = max(now_iso, prof["updated_at"])
            c.d1(
                "UPDATE user_profiles "
                "SET crm_name = ?, crm_role = ?, crm_company_id = ?, "
                "crm_synced_at = CASE WHEN updated_at = ? THEN ? ELSE crm_synced_at END "
                "WHERE email = ?",
                [new_crm_name, new_crm_role, new_crm_company_id, prof["updated_at"], sync_ts, prof["email"]],
            )


def _pick_survivor(principal: str, people: list[dict]) -> dict:
    """Pessoa que fica: principal da conta em `primaryEmail`; senão, nos adicionais; senão, a mais antiga."""
    def key(p: dict) -> tuple:
        prim = ((p.get("emails") or {}).get("primaryEmail") or "").strip().lower()
        rank = 0 if prim == principal else 1 if principal in TS._emails(p) else 2
        return rank, iso_ms(p.get("createdAt") or "") or "9999", p["id"]
    return min(people, key=key)


def _emails_key(p: dict) -> tuple[str, list[str]]:
    return ((p.get("emails") or {}).get("primaryEmail") or "").strip().lower(), TS._emails(p)


def _can_merge(person: dict, account: set[str], foreign: set[str]) -> bool:
    """Só junta Pessoa que é claramente da conta (issue #363)."""
    prim = ((person.get("emails") or {}).get("primaryEmail") or "").strip().lower()
    emails = set(TS._emails(person))
    owned = prim in account if prim else emails <= account
    return owned and not emails & foreign and not _has_exclusao(person)


def _preserved_fields(survivor: dict, losers: list[dict], existing: set[str], last_ga: str) -> dict:
    """O que gravar na Pessoa que fica antes de juntar: os ids das que saem, para achar a que ficou por um id antigo, e os
    campos que o merge do Twenty perderia, porque `false` e data antiga contam como preenchidos."""
    entries = [*_unidas(survivor, existing).values(), *(e for p in losers for e in (p["id"], *(f"{x}/{p['id']}" for x in _unidas(p, existing))))]
    out: dict = {UNIDAS_FIELD_NAME: " ".join(entries)}
    for k in ("bloqueado", "siteEmailComprovado"):
        if survivor.get(k) is not True and any(p.get(k) is True for p in losers):
            out[k] = True
    newest = max([survivor, *losers], key=lambda p: iso_ms(p.get("siteUltimaConversao") or ""))  # empate: a que fica
    if newest is not survivor and (last := iso_ms(newest.get("siteUltimaConversao") or "")):
        out["siteUltimaConversao"] = last
    if not last_ga:  # sem histórico no D1: o da Pessoa com a conversão mais recente entre as que têm client_id
        with_ga = [p for p in [survivor, *losers] if p.get("siteGaClientId")]
        last_ga = max(with_ga, key=lambda p: iso_ms(p.get("siteUltimaConversao") or ""))["siteGaClientId"] if with_ga else ""
    if last_ga and last_ga != survivor.get("siteGaClientId"):
        out["siteGaClientId"] = last_ga
    return out


def _last_ga_client_id(c: TS.Clients, emails: set[str], pids: list[str]) -> str:
    """client_id da conversão mais recente que tem um, entre as já sincronizadas destes emails e destas Pessoas. A data da
    última conversão na Pessoa não diz de qual delas veio o client_id: conversão sem ele mantém o anterior (person_patch)."""
    found = []
    for col, values in (("email", sorted(emails)), ("twenty_person_id", pids)):
        for i in range(0, len(values), MARK_CHUNK):
            part = values[i:i + MARK_CHUNK]
            found += c.d1("SELECT occurred_at, id, ga_client_id AS ga FROM conversions WHERE synced_at IS NOT NULL AND ga_client_id "
                          f"IS NOT NULL AND {col} IN ({','.join('?' * len(part))}) ORDER BY occurred_at DESC, id DESC LIMIT 1", part)
    return max(((iso_ms(r["occurred_at"]), r["id"], r["ga"]) for r in found if _full(GA_CID, r["ga"])), default=("", "", ""))[2]


def _merge_filled(v) -> bool:
    """O `hasRecordFieldValue` do Twenty 2.32: `false` e zero contam como preenchidos."""
    if isinstance(v, dict):
        return any(_merge_filled(x) for x in v.values())
    return bool(v.strip()) if isinstance(v, str) else bool(v) if isinstance(v, list) else v is not None


def _simulated_merge(survivor: dict, losers: list[dict]) -> dict:
    """A Pessoa como o merge do Twenty a deixaria, nos campos que o resto da rodada lê."""
    out = dict(survivor)
    for p in losers:
        for k, v in p.items():
            if isinstance(out.get(k), list) and isinstance(v, list):
                out[k] = list(dict.fromkeys([*out[k], *v])) if all(isinstance(x, str) for x in [*out[k], *v]) else out[k]
            elif not _merge_filled(out.get(k)):
                out[k] = v
    prim = (out.get("emails") or {}).get("primaryEmail") or ""
    emails = {e for p in [survivor, *losers] for e in TS._emails(p)}
    out["emails"] = {"primaryEmail": prim, "additionalEmails": sorted(emails - {prim.strip().lower()})}
    return out


def _write_unidas(c: TS.Clients, person: dict, value: str) -> None:
    c.twenty("PATCH", f"/rest/people/{urllib.parse.quote(person['id'])}", {UNIDAS_FIELD_NAME: value}, op="desfazer junção não concluída")
    person[UNIDAS_FIELD_NAME] = value


def _drop_unfinished_merges(c: TS.Clients, people: list[dict], *, apply: bool) -> None:
    """Tira de `pessoasUnidas` as entradas de uma junção que não aconteceu (a rodada caiu antes do merge): se aquela Pessoa
    fosse juntada depois a outra, duas diriam que a absorveram."""
    existing = {p["id"] for p in people}
    for p in people:
        value = " ".join(_unidas(p, existing).values())
        if not p.get("deletedAt") and value != " ".join(str(p.get(UNIDAS_FIELD_NAME) or "").split()):
            if apply:
                _write_unidas(c, p, value)
            p[UNIDAS_FIELD_NAME] = value


def _merge_account_people(
    c: TS.Clients, principal: str, people: list[dict], existing: set[str], counts: Counter, *, apply: bool,
) -> tuple[dict, list[str]] | None:
    """Junta as Pessoas de uma conta unida, já relidas. Devolve (Pessoa que ficou, ids que saíram), ou None se o Twenty
    recusou."""
    survivor = _pick_survivor(principal, people)
    losers = [p for p in people if p["id"] != survivor["id"]]
    loser_ids = [p["id"] for p in losers]
    unidas_before = " ".join(_unidas(survivor, existing).values())
    want_emails = {e for p in people for e in TS._emails(p)}
    pids = [x for p in people for x in (p["id"], *_unidas(p, existing))]
    patch = _preserved_fields(survivor, losers, existing, _last_ga_client_id(c, want_emails, pids))
    if not apply:
        counts["pessoas_unidas"] += len(losers)
        return {**_simulated_merge(survivor, losers), **patch}, loser_ids

    sid = survivor["id"]
    c.twenty("PATCH", f"/rest/people/{urllib.parse.quote(sid)}", patch, op="preservar campos antes de juntar")
    survivor.update(patch)  # se o merge for recusado, o resto da rodada parte do que está gravado
    try:
        c.twenty("PATCH", "/rest/people/merge", {"ids": [sid, *loser_ids], "conflictPriorityIndex": 0}, op="juntar pessoas")
    except SyncError:
        # Erro depois de o Twenty concluir a transação: se as que saem já não existem, a junção aconteceu.
        if any(_read_record_by_id(c, "people", "person", i, "conferir junção") is not None for i in loser_ids):
            counts["uniao_de_pessoas_falhou"] += 1
            _write_unidas(c, survivor, unidas_before)
            return None
    merged = _read_record_by_id(c, "people", "person", sid, "conferir pessoa que ficou")
    if merged is None or not want_emails <= set(TS._emails(merged)) or (
        any(p.get("bloqueado") is True for p in people) and merged.get("bloqueado") is not True
    ) or not set(loser_ids) <= set(_unidas(merged, existing - set(loser_ids))):
        raise SyncError("a Pessoa que ficou não confere depois da junção")
    counts["pessoas_unidas"] += len(losers)
    return merged, loser_ids


def _fix_person_ids(c: TS.Clients, people: list[dict], counts: Counter, *, apply: bool) -> None:
    """Troca no D1 o `twenty_person_id` das Pessoas que saíram numa junção, desta rodada ou de uma que caiu antes daqui."""
    swap = absorbed_ids(people)
    old_ids = sorted(swap)
    for table in ("conversions", "heating"):
        for i in range(0, len(old_ids), MARK_CHUNK):
            part = old_ids[i:i + MARK_CHUNK]
            for r in c.d1(f"SELECT twenty_person_id AS pid, count(*) AS n FROM {table} "
                          f"WHERE twenty_person_id IN ({','.join('?' * len(part))}) GROUP BY twenty_person_id", part):
                if apply:
                    c.d1(f"UPDATE {table} SET twenty_person_id = ? WHERE twenty_person_id = ?", [swap[r["pid"]], r["pid"]])
                counts["ids_de_pessoa_trocados"] += int(r["n"])


def run(c: TS.Clients, *, apply: bool = False, out=None) -> Counter:
    out = out or sys.stdout
    counts: Counter = Counter()
    # 1) Leituras e validações no D1. Nenhuma escrita de conversões ou perfis antes das leituras iniciais.
    raw = c.d1("SELECT id, email, action, material, interests, occurred_at, verified, ga_client_id, request_id, file, "
               + ", ".join(ORIGEM_COLS) + " FROM conversions WHERE synced_at IS NULL ORDER BY occurred_at, id")
    to_fill = [r["id"] for r in c.d1("SELECT id FROM conversions WHERE synced_at IS NOT NULL AND twenty_person_id IS NULL ORDER BY id")]
    raw_profiles = c.d1(
        "SELECT email, name, role, company, company_website, updated_at, "
        "crm_name, crm_role, crm_company_id, crm_synced_at "
        "FROM user_profiles "
        "WHERE (name IS NOT NULL AND name != '') "
        "   OR (role IS NOT NULL AND role != '') "
        "   OR (company IS NOT NULL AND company != '') "
        "   OR (company_website IS NOT NULL AND company_website != '') "
        "   OR crm_synced_at IS NULL "
        "   OR updated_at > crm_synced_at "
        "ORDER BY updated_at, email"
    )
    rows = []
    for r in raw:
        p = parse_row(r)
        if p is None:
            counts["linha_invalida"] += 1
        else:
            rows.append(p)
    profile_rows: list[dict] = []
    empty_profiles_to_mark: list[dict] = []
    for r in raw_profiles:
        pr = parse_profile_row(r)
        if pr is None:
            counts["perfil_invalido"] += 1
        elif pr["name"] is None and pr["role"] is None and pr["company"] is None and pr["company_website"] is None:
            if pr["crm_synced_at"] is None or pr["updated_at"] > pr["crm_synced_at"]:
                empty_profiles_to_mark.append(pr)
        else:
            profile_rows.append(pr)
    counts["pendentes_lidas"] = len(raw)
    counts["perfis_lidos"] = len(raw_profiles)
    raw_vinculos = c.d1("SELECT email, principal FROM conta_email ORDER BY principal, confirmado_em, email")
    accounts: OrderedDict[str, list[str]] = OrderedDict()
    for rv in raw_vinculos:
        princ = (rv.get("principal") or "").strip().lower()
        em = (rv.get("email") or "").strip().lower()
        if not princ or not em:
            continue
        lst = accounts.setdefault(princ, [princ])
        if em not in lst:
            lst.append(em)
    expired_marks = _count_expired_marks(c)
    counts["marcadores_vencidos"] = expired_marks
    expired_link_reqs = _count_expired_link_requests(c)
    counts["pedidos_vinculo_vencidos"] = expired_link_reqs
    # Limpeza dos marcadores vencidos (#134) e pedidos de vínculo vencidos há mais de 24 h (#304): não dependem do Twenty.
    if apply and expired_marks:
        _prune_expired_marks(c)
    if apply and expired_link_reqs:
        _prune_expired_link_requests(c)
    for k in (
        "linha_invalida", "pedido_sem_pessoa", "pessoa_na_lixeira", "email_em_mais_de_uma_pessoa", "pessoas_a_criar",
        "pessoas_a_atualizar", "pessoas_a_juntar", "pessoas_unidas", "uniao_de_pessoas_falhou", "ids_de_pessoa_trocados",
        "conversoes_a_criar", "conversoes_ja_no_crm", "conversoes_na_lixeira",
        "linhas_a_marcar", "ids_a_preencher", "sem_conversao_no_crm", "pessoa_id_invalido",
        "perfis_lidos", "perfil_invalido", "pessoa_ausente", "pessoa_ambigua",
        "perfis_a_atualizar", "perfis_sem_mudanca", "conflito_perfil_crm",
        "empresas_a_criar", "empresas_a_atualizar",
        "empresa_sem_dominio", "empresa_sem_nome",
        "empresa_conflito_dominio", "empresa_na_lixeira", "empresa_ausente",
        "empresa_empate_dominio", "empresa_empate_nome",
    ):
        counts[k] += 0  # sempre visíveis na saída
    if not rows and not to_fill and not profile_rows and not accounts:
        if apply and empty_profiles_to_mark:
            _mark_empty_profiles(c, empty_profiles_to_mark, stamp(_now()))
        has_invalid = bool(raw or counts["perfil_invalido"])
        if empty_profiles_to_mark:
            tail = "gravado" if apply else "simulação: nada foi gravado (use --apply)"
        elif apply and (expired_marks or expired_link_reqs):
            tail = "nada pendente; marcadores vencidos apagados" if not has_invalid else "só linhas inválidas; marcadores vencidos apagados"
        else:
            tail = "nada pendente" if not has_invalid else "só linhas inválidas; nada foi gravado"
        _report(counts, out, tail)
        return counts

    # 2) Etapa de vínculos + conversões (vínculos rodam mesmo sem conversão pendente).
    people: list[dict] | None = None
    created_people_in_conv = False
    planned_new_people: list[dict] = []
    reconciled_updated_pids: set[str] = set()
    if rows or to_fill or accounts:
        meta = read_metadata(c) if (rows or to_fill) else {"conv_id": None, "person": {}, "conv": {}}
        people = list_records(c, "people") if (rows or accounts) else None
        existing = list_records(c, PLURAL) if ((rows or to_fill) and meta["conv_id"]) else []
        known = {x.get("eventoId") for x in existing if x.get("eventoId")}
        trashed_conv = {x.get("eventoId") for x in existing if x.get("eventoId") and x.get("deletedAt")}
        conv_person = {x["eventoId"]: x.get("pessoaId") for x in existing if x.get("eventoId")}
        idx = people_by_email(people or [])
        trashed = trashed_emails(people or [])

        # Reconciliação das contas unidas no Twenty antes do plano de conversões (#304 e #363).
        unlinked_zero_person_accounts: dict[str, tuple[str, list[str]]] = {}
        trashed_account_emails: set[str] = set()
        ambiguous_account_emails: set[str] = set()
        unidas_field_missing = 0
        if people:
            _drop_unfinished_merges(c, people, apply=apply)
        for princ, acc_emails in accounts.items():
            if any(em in trashed and not idx.get(em) for em in acc_emails):
                trashed_account_emails.update(acc_emails)
                continue
            active_persons: list[dict] = []
            seen_pids: set[str] = set()
            for em in acc_emails:
                for p in (idx.get(em) or []):
                    if p["id"] not in seen_pids:
                        seen_pids.add(p["id"])
                        active_persons.append(p)
            if len(active_persons) >= 2:
                foreign = {em for other, ems in accounts.items() if other != princ for em in ems}
                # O merge apaga de vez: decide sobre as Pessoas relidas agora, não sobre a listagem do começo da rodada. O
                # que mudou entra no índice, para as conversões e os perfis não irem para quem já não tem o email.
                listed = {p["id"]: _emails_key(p) for p in active_persons}
                fresh = {i: _read_record_by_id(c, "people", "person", i, "reler pessoa antes de juntar") for i in listed}
                if not apply:  # a simulação não limpou o campo no Twenty
                    for p in active_persons:
                        if fresh[p["id"]] is not None:
                            fresh[p["id"]][UNIDAS_FIELD_NAME] = p.get(UNIDAS_FIELD_NAME)
                people = [fresh.get(p["id"], p) for p in people if fresh.get(p["id"], p) is not None]
                idx, trashed = people_by_email(people), trashed_emails(people)
                same = all(f is not None and not f.get("deletedAt") and _emails_key(f) == listed[i] for i, f in fresh.items())
                if not same or not all(_can_merge(f, set(acc_emails), foreign) for f in fresh.values()):
                    counts["pessoas_a_juntar"] += 1
                    # Pessoa que mudou agora: os emails que ela tinha, da conta ou não, esperam a próxima rodada.
                    ambiguous_account_emails.update(acc_emails, *(ems for _, ems in listed.values()))
                    continue
                if UNIDAS_FIELD_NAME not in meta["person"]:
                    if not meta.get("person_id"):  # rodada sem conversão pendente: os metadados não foram lidos
                        meta = {**read_metadata(c), "conv_id": meta["conv_id"], "conv": meta["conv"]}
                    if UNIDAS_FIELD_NAME not in meta["person"]:
                        unidas_field_missing = 1
                        if apply:
                            ensure_unidas_field(c, meta)
                done = _merge_account_people(c, princ, list(fresh.values()), {p["id"] for p in people}, counts, apply=apply)
                if done is None:
                    ambiguous_account_emails.update(acc_emails)
                    continue
                merged, gone = done
                people = [merged if p["id"] == merged["id"] else p for p in people if p["id"] not in gone]
                idx = people_by_email(people)
                conv_person = {k: merged["id"] if v in gone else v for k, v in conv_person.items()}
                active_persons = [merged]
            if len(active_persons) == 1:
                person = active_persons[0]
                have_emails = set(TS._emails(person))
                missing = [em for em in acc_emails if em not in have_emails]
                if missing:
                    emails_obj = dict(person.get("emails") or {})
                    raw_prim = emails_obj.get("primaryEmail") or ""
                    prim = raw_prim if raw_prim.strip() else missing[0]
                    cur_add = list(emails_obj.get("additionalEmails") or [])
                    cur_add_lower = {x.strip().lower() for x in cur_add if isinstance(x, str) and x.strip()}
                    new_add = cur_add + [
                        em for em in missing
                        if em != prim.strip().lower() and em not in cur_add_lower
                    ]
                    patch_emails = {"emails": {"primaryEmail": prim, "additionalEmails": new_add}}
                    if apply:
                        c.twenty(
                            "PATCH",
                            f"/rest/people/{urllib.parse.quote(person['id'])}",
                            patch_emails,
                            op="atualizar emails da pessoa",
                        )
                    person["emails"] = patch_emails["emails"]
                    idx = people_by_email(people or [])
                    counts["pessoas_a_atualizar"] += 1
                    reconciled_updated_pids.add(person["id"])
                continue
            for em in acc_emails:
                unlinked_zero_person_accounts[em] = (princ, acc_emails)
        if people is not None:
            _fix_person_ids(c, people, counts, apply=apply)

        # Plano das conversões. Agrupa por Pessoa (dois emails da mesma Pessoa viram uma gravação só, calculada sobre
        # todas as linhas dela), por conta unida sem Pessoa no CRM e, para quem ainda não está unido nem no CRM, por email.
        by_email: OrderedDict[str, list[dict]] = OrderedDict()
        for r in rows:
            by_email.setdefault(r["email"], []).append(r)
        groups: OrderedDict[tuple, dict] = OrderedDict()
        for email, rs in by_email.items():
            if email in unlinked_zero_person_accounts:
                princ, acc_emails = unlinked_zero_person_accounts[email]
                g = groups.setdefault(
                    ("a", princ),
                    {
                        "email": princ,
                        "additional_emails": [em for em in acc_emails if em != princ],
                        "target": None,
                        "rows": [],
                        "is_account": True,
                    },
                )
                g["rows"] += rs
                continue
            persons = idx.get(email) or []
            if not persons and (email in trashed or email in trashed_account_emails):
                counts["pessoa_na_lixeira"] += len(rs)  # fica pendente: restaurar ou apagar de vez é decisão humana
                continue
            if not persons and email in ambiguous_account_emails:
                # Conta ainda com 2+ Pessoas ativas (não juntadas nesta rodada): não criar outra Pessoa.
                continue
            if not persons and not any(r["verified"] for r in rs):
                counts["pedido_sem_pessoa"] += len(rs)  # fica pendente: só vira Conversão quando o email estiver no CRM
                continue
            if len(persons) > 1:
                counts["email_em_mais_de_uma_pessoa"] += 1
            key = ("p", persons[0]["id"]) if persons else ("e", email)
            g = groups.setdefault(key, {"email": email, "additional_emails": [], "target": persons[0] if persons else None, "rows": []})
            g["rows"] += rs
        plan = []
        labels: dict[str, str] = {}
        dry_now = stamp(_now())
        for g in groups.values():
            rs = sorted(g["rows"], key=lambda r: (r["when"], r["id"]))
            if g.get("is_account") and not any(r["verified"] for r in rs):
                counts["pedido_sem_pessoa"] += len(rs)
                continue
            target = g["target"]
            patch = person_patch(target, rs)
            new = [r for r in rs if r["id"] not in known]
            if target is None:
                counts["pessoas_a_criar"] += 1
            elif patch and target["id"] not in reconciled_updated_pids:
                counts["pessoas_a_atualizar"] += 1
            counts["conversoes_a_criar"] += len(new)
            counts["conversoes_ja_no_crm"] += len(rs) - len(new)
            counts["conversoes_na_lixeira"] += sum(r["id"] in trashed_conv for r in rs)
            counts["linhas_a_marcar"] += len(rs)
            for r in rs:
                if r["id"] in conv_person and not _full(TWENTY_PERSON_ID, conv_person[r["id"]]):
                    counts["pessoa_id_invalido"] += 1
            if target is not None and new and not _full(TWENTY_PERSON_ID, target.get("id")):
                counts["pessoa_id_invalido"] += len(new)
            for r in rs:
                for i, lbl in r["interests"].items():
                    labels[i] = lbl  # rótulo do catálogo mais recente (linhas em ordem de data)
            if target is None:
                planned_new_people.append({
                    "id": f"__dry_person_{len(planned_new_people) + 1}__",
                    "createdAt": dry_now,
                    "name": {"firstName": "", "lastName": ""},
                    "jobTitle": "",
                    "companyId": None,
                    "emails": {"primaryEmail": g["email"], "additionalEmails": list(g["additional_emails"])},
                })
            plan.append((g["email"], g["additional_emails"], target, patch, new, rs))
        fill_plan: OrderedDict[str, list[str]] = OrderedDict()
        for row_id in to_fill:
            pid = conv_person.get(row_id)
            if _full(TWENTY_PERSON_ID, pid):
                fill_plan.setdefault(pid, []).append(row_id)
                counts["ids_a_preencher"] += 1
            else:
                counts["sem_conversao_no_crm"] += 1
        if rows or to_fill:
            missing_obj = 0 if meta["conv_id"] else 1
            counts["objeto_a_criar"] = missing_obj
            counts["campos_a_criar"] = (sum(k not in meta["person"] for k in PERSON_FIELDS) + sum(k not in meta["conv"] for k in CONV_FIELDS)
                                        + (RELATION["name"] not in meta["conv"]))
            counts["opcoes_a_criar"] = (sum(len([v for v in labels if v not in _option_values(meta[o].get(n))])
                                            for o, n in (("person", "siteInteresses"), ("conv", "interesses")))
                                        + sum(len([o for o in CONV_FIELDS[n]["options"] if o["value"] not in _option_values(meta["conv"][n])])
                                              for n in SELECT_COMPLETAVEIS if n in meta["conv"]))

        counts["campos_a_criar"] += unidas_field_missing

        # Escritas das conversões no Twenty e marcação em `conversions`, só com --apply.
        if apply and plan:
            ensure_schema(c, meta, labels)
            now = stamp(_now())
            for email, additional_emails, target, patch, new, rs in plan:
                if target is None:
                    data = c.twenty("POST", "/rest/people", {"emails": {"primaryEmail": email, "additionalEmails": additional_emails}, **patch},
                                    op="criar pessoa")
                    pid = data["data"]["createPerson"]["id"]
                    created_people_in_conv = True
                else:
                    pid = target["id"]
                    if patch:
                        c.twenty("PATCH", f"/rest/people/{urllib.parse.quote(pid)}", patch, op="atualizar pessoa")
                for r in new:
                    c.twenty("POST", f"/rest/{PLURAL}", conversion_body(r, pid), op="criar conversão")
                valid_pid = pid if _full(TWENTY_PERSON_ID, pid) else None
                if valid_pid is None and target is None and new:
                    counts["pessoa_id_invalido"] += len(new)
                by_pid: OrderedDict[str | None, list[str]] = OrderedDict()
                for r in rs:
                    if r["id"] in conv_person:
                        raw_pid = conv_person[r["id"]]
                        row_pid = raw_pid if _full(TWENTY_PERSON_ID, raw_pid) else None
                    else:
                        row_pid = valid_pid
                    by_pid.setdefault(row_pid, []).append(r["id"])
                for row_pid, ids in by_pid.items():
                    for i in range(0, len(ids), MARK_CHUNK):
                        part = ids[i:i + MARK_CHUNK]
                        c.d1(f"UPDATE conversions SET synced_at = ?, twenty_person_id = ? WHERE synced_at IS NULL AND id IN ({','.join('?' * len(part))})",
                             [now, row_pid, *part])
                counts["linhas_marcadas"] += len(rs)
        if apply and fill_plan:
            for pid, ids in fill_plan.items():
                for i in range(0, len(ids), MARK_CHUNK):
                    part = ids[i:i + MARK_CHUNK]
                    c.d1(f"UPDATE conversions SET twenty_person_id = ? WHERE twenty_person_id IS NULL AND id IN ({','.join('?' * len(part))})",
                         [pid, *part])

    # 3) Etapa de perfis (`user_profiles` -> Twenty), depois das conversões (que já criam a Pessoa pelo `site_login`).
    if apply and empty_profiles_to_mark:
        _mark_empty_profiles(c, empty_profiles_to_mark, stamp(_now()))
    if profile_rows:
        if people is None or (apply and created_people_in_conv):
            people = list_records(c, "people")
        profile_people = people if (apply or not planned_new_people) else (list(people) + planned_new_people)
        companies = list_records(c, "companies")
        _sync_profiles(c, profile_rows, profile_people, companies, counts, apply=apply)

    _report(counts, out, "gravado" if apply else "simulação: nada foi gravado (use --apply)")
    if counts.get("empresa_empate_dominio", 0) > 0:
        print(EMPATE_DOMINIO_AVISO, file=out)
    if counts.get("empresa_empate_nome", 0) > 0:
        print(EMPATE_NOME_AVISO, file=out)
    return counts


# ------------------------------------------------------------------ Remoção no Google (GA4 e BigQuery; épico #197, corte 2)

def _is_google_err(exc: Exception) -> bool:
    mod = type(exc).__module__ or ""
    return isinstance(exc, (OSError, ValueError)) or mod.startswith(("google.", "grpc", "requests.", "urllib3."))


def _is_not_found(exc: Exception) -> bool:
    return getattr(exc, "code", None) == 404 or type(exc).__name__ == "NotFound"


def _is_streaming_buffer_err(exc: Exception) -> bool:
    if getattr(exc, "code", None) == 400 or type(exc).__name__ == "BadRequest":
        return "streaming buffer" in str(exc).lower()
    return False


def _ga4_submit_user_deletion(uid: str, sa_file: str) -> bool:
    """Envia pedido de remoção de usuário no GA4 via Admin API v1alpha (`submitUserDeletion`)."""
    if not _full(SITE_UID_RE, uid) or not sa_file:
        return False
    try:
        from google.auth.transport.requests import AuthorizedSession  # type: ignore[import-not-found]
        from google.oauth2 import service_account  # type: ignore[import-not-found]
    except ImportError:
        return False
    try:
        creds = service_account.Credentials.from_service_account_file(sa_file, scopes=[GA4_EDIT_SCOPE])
        session = AuthorizedSession(creds)
        resp = session.post(GA4_DELETE_URL, json={"userId": uid}, timeout=30)
        return 200 <= int(getattr(resp, "status_code", 0)) < 300
    except Exception as e:  # noqa: BLE001
        if _is_google_err(e):
            return False
        raise


def _normalize_sessoes(raw) -> list[tuple[str, int]]:
    seen: set[tuple[str, int]] = set()
    if not raw:
        return []
    for item in raw:
        if isinstance(item, (list, tuple)) and len(item) == 2:
            psid, sid = item
        elif isinstance(item, dict):
            psid, sid = item.get("user_pseudo_id"), item.get("ga_session_id")
        else:
            continue
        if isinstance(psid, str) and psid and isinstance(sid, int) and not isinstance(sid, bool):
            seen.add((psid, sid))
    return sorted(seen)


def _parse_sessoes_json(raw: str | None) -> list[tuple[str, int]]:
    if not isinstance(raw, str) or not raw.strip():
        return []
    try:
        data = json.loads(raw)
    except ValueError:
        return []
    return _normalize_sessoes(data) if isinstance(data, list) else []


def _dump_sessoes_json(sessoes) -> str:
    """JSON compacto das sessões; nunca corta: acima do teto levanta `SessoesExcedidas`."""
    pairs = _normalize_sessoes(sessoes)
    encoded = json.dumps([[p, s] for p, s in pairs], separators=(",", ":"), ensure_ascii=False)
    if len(encoded) > GA4_PURGE_SESSOES_MAX:
        raise SessoesExcedidas("sessões acima do teto da fila")
    return encoded


def _bq_cfg(bigquery, query_parameters=None):
    """Config de consulta do BigQuery com o teto de bytes cobrados (BQ_MAX_BYTES)."""
    cfg = bigquery.QueryJobConfig()
    cfg.query_parameters = list(query_parameters or [])
    cfg.maximum_bytes_billed = BQ_MAX_BYTES
    return cfg


def _bq_user_tables_info_sql() -> str:
    return (
        f"SELECT table_name\n"
        f"FROM `{GCP_PROJECT}.{BQ_DATASET}.INFORMATION_SCHEMA.TABLES`\n"
        f"WHERE table_name LIKE 'users_%'\n"
        f"   OR table_name LIKE 'pseudonymous_users_%'"
    )


def _bq_discover_events_sql(has_known_sessoes: bool = False) -> str:
    extra_union = (
        "\n  UNION DISTINCT\n"
        "  SELECT s.user_pseudo_id, s.ga_session_id\n"
        "  FROM UNNEST(@sessoes_conhecidas) AS s"
        if has_known_sessoes
        else ""
    )
    return (
        f"WITH eventos AS (\n"
        f"  SELECT\n"
        f"    _TABLE_SUFFIX AS table_suffix,\n"
        f"    user_id,\n"
        f"    user_pseudo_id,\n"
        f"    (SELECT value.int_value FROM UNNEST(event_params) WHERE key = 'ga_session_id') AS ga_session_id\n"
        f"  FROM `{GCP_PROJECT}.{BQ_DATASET}.events_*`\n"
        f"),\n"
        f"sessoes AS (\n"
        f"  SELECT DISTINCT user_pseudo_id, ga_session_id\n"
        f"  FROM eventos\n"
        f"  WHERE user_id = @uid\n"
        f"    AND user_pseudo_id IS NOT NULL\n"
        f"    AND ga_session_id IS NOT NULL"
        f"{extra_union}\n"
        f")\n"
        f"SELECT DISTINCT\n"
        f"  e.table_suffix,\n"
        f"  e.user_pseudo_id,\n"
        f"  e.ga_session_id\n"
        f"FROM eventos AS e\n"
        f"LEFT JOIN sessoes AS s\n"
        f"  ON e.user_pseudo_id = s.user_pseudo_id\n"
        f" AND e.ga_session_id = s.ga_session_id\n"
        f"WHERE e.user_id = @uid\n"
        f"   OR ((e.user_id IS NULL OR e.user_id = '') AND s.user_pseudo_id IS NOT NULL)"
    )


def _bq_delete_events_sql(table_ref: str, has_sessoes: bool) -> str:
    if not has_sessoes:
        return f"DELETE FROM {table_ref}\nWHERE user_id = @uid"
    return (
        f"DELETE FROM {table_ref}\n"
        f"WHERE user_id = @uid\n"
        f"   OR (\n"
        f"     (user_id IS NULL OR user_id = '')\n"
        f"     AND STRUCT(\n"
        f"       user_pseudo_id,\n"
        f"       (SELECT value.int_value FROM UNNEST(event_params) WHERE key = 'ga_session_id')\n"
        f"     ) IN (\n"
        f"       SELECT AS STRUCT s.user_pseudo_id, s.ga_session_id\n"
        f"       FROM UNNEST(@sessoes) AS s\n"
        f"     )\n"
        f"   )"
    )


def _bq_shared_pseudo_ids_sql() -> str:
    return (
        f"SELECT DISTINCT user_pseudo_id\n"
        f"FROM `{GCP_PROJECT}.{BQ_DATASET}.events_*`\n"
        f"WHERE user_pseudo_id IN UNNEST(@pseudo_ids)\n"
        f"  AND user_id IS NOT NULL\n"
        f"  AND user_id != ''\n"
        f"  AND user_id != @uid"
    )


def _bq_sessoes_param(bigquery, name: str, sessoes: list[tuple[str, int]]):
    return bigquery.ArrayQueryParameter(
        name,
        "STRUCT",
        [
            bigquery.StructQueryParameter(
                None,
                bigquery.ScalarQueryParameter("user_pseudo_id", "STRING", psid),
                bigquery.ScalarQueryParameter("ga_session_id", "INT64", sid),
            )
            for psid, sid in sessoes
        ],
    )


def _bq_apagar_uid(uid: str, sa_file: str, sessoes_conhecidas=(), persistir=None) -> dict:
    """Remove os dados do `uid` no export do GA4 no BigQuery tabela por tabela (nunca DELETE no wildcard):
    - `events_YYYYMMDD` e `events_intraday_YYYYMMDD`: linhas com `user_id = @uid` e linhas anônimas
      (`user_id IS NULL OR user_id = ''`) dos pares `(user_pseudo_id, ga_session_id)` descobertos ou já salvos
      (nunca apaga linhas com `user_id` de outra pessoa);
    - `users_YYYYMMDD` existentes: `WHERE user_id = @uid`;
    - `pseudonymous_users_YYYYMMDD` existentes: `WHERE pseudo_user_id IN UNNEST(@pseudo_ids)` apenas para os
      `user_pseudo_id` descobertos que nunca apareceram com outro `user_id` em `events_*`.
    Dataset ou tabela não encontrados na descoberta levantam `GoogleIndisponivel` (erro, não sucesso).
    Tabelas com recusa de DML por streaming buffer contam em `adiadas`.
    `persistir(sessoes)` é chamado com a união das sessões logo depois da descoberta e ANTES do primeiro DELETE: uma
    falha no meio não perde as sessões (as linhas com o uid já apagadas não deixariam redescobri-las)."""
    if not _full(SITE_UID_RE, uid):
        raise SyncError("uid inválido na remoção do BigQuery")
    if not sa_file:
        raise GoogleIndisponivel("HEATING_GCP_SA_FILE ausente")
    try:
        from google.cloud import bigquery  # type: ignore[import-not-found]
        from google.oauth2 import service_account  # type: ignore[import-not-found]
    except ImportError as e:
        raise GoogleIndisponivel("biblioteca do BigQuery ausente") from e

    known_sessoes = _normalize_sessoes(sessoes_conhecidas)
    discover_sql = _bq_discover_events_sql(bool(known_sessoes))

    try:
        creds = service_account.Credentials.from_service_account_file(sa_file)
        client = bigquery.Client(project=GCP_PROJECT, credentials=creds)

        # 1) Descobre tabelas de usuário existentes (e valida existência do dataset; NotFound é erro).
        info_rows = list(client.query(_bq_user_tables_info_sql(), job_config=_bq_cfg(bigquery), location=BQ_LOCATION).result())
        users_suffixes: set[str] = set()
        pseudo_suffixes: set[str] = set()
        for r in info_rows:
            tname = r["table_name"]
            if not isinstance(tname, str):
                continue
            m_u = BQ_USERS_TABLE_RE.fullmatch(tname)
            if m_u:
                users_suffixes.add(m_u.group(1))
                continue
            m_p = BQ_PSEUDO_TABLE_RE.fullmatch(tname)
            if m_p:
                pseudo_suffixes.add(m_p.group(1))

        # 2) Descobre tabelas `events_*` e pares `(user_pseudo_id, ga_session_id)` (NotFound é erro).
        disc_params: list = [bigquery.ScalarQueryParameter("uid", "STRING", uid)]
        if known_sessoes:
            disc_params.append(_bq_sessoes_param(bigquery, "sessoes_conhecidas", known_sessoes))
        rows = list(
            client.query(
                discover_sql,
                job_config=_bq_cfg(bigquery, query_parameters=disc_params),
                location=BQ_LOCATION,
            ).result()
        )

        tabelas: dict[str, set[tuple[str, int]]] = {}
        all_sessoes: set[tuple[str, int]] = set(known_sessoes)
        candidate_pseudo_ids: set[str] = {psid for psid, _ in all_sessoes}
        for row in rows:
            suffix = row["table_suffix"]
            if not _full(BQ_TABLE_SUFFIX_RE, suffix):
                continue
            sess = tabelas.setdefault(suffix, set())
            psid = row["user_pseudo_id"]
            sid = row["ga_session_id"]
            if isinstance(psid, str) and psid:
                candidate_pseudo_ids.add(psid)
                if isinstance(sid, int) and not isinstance(sid, bool):
                    sess.add((psid, sid))
                    all_sessoes.add((psid, sid))

        # 2b) Guarda a união das sessões antes de qualquer DELETE.
        if persistir is not None:
            persistir(sorted(all_sessoes))

        # 3) Antes de apagar `events_*`, verifica quais `user_pseudo_id` apareceram com outro `user_id`.
        exclusive_pseudo_ids: list[str] = []
        if pseudo_suffixes and candidate_pseudo_ids:
            shared_cfg = _bq_cfg(
                bigquery,
                query_parameters=[
                    bigquery.ScalarQueryParameter("uid", "STRING", uid),
                    bigquery.ArrayQueryParameter("pseudo_ids", "STRING", sorted(candidate_pseudo_ids)),
                ]
            )
            shared_rows = list(
                client.query(_bq_shared_pseudo_ids_sql(), job_config=shared_cfg, location=BQ_LOCATION).result()
            )
            shared_pseudo_ids = {
                r["user_pseudo_id"] for r in shared_rows if isinstance(r["user_pseudo_id"], str) and r["user_pseudo_id"]
            }
            exclusive_pseudo_ids = sorted(candidate_pseudo_ids - shared_pseudo_ids)

        tabelas_limpas = 0
        adiadas = 0

        # 4) DELETE tabela por tabela em `events_*` (nunca no wildcard, nunca em outro `user_id`).
        for suffix in sorted(tabelas):
            table_ref = f"`{GCP_PROJECT}.{BQ_DATASET}.events_{suffix}`"
            sessoes_list = sorted(tabelas[suffix])
            params: list = [bigquery.ScalarQueryParameter("uid", "STRING", uid)]
            if sessoes_list:
                params.append(_bq_sessoes_param(bigquery, "sessoes", sessoes_list))
            del_sql = _bq_delete_events_sql(table_ref, bool(sessoes_list))
            try:
                client.query(
                    del_sql,
                    job_config=_bq_cfg(bigquery, query_parameters=params),
                    location=BQ_LOCATION,
                ).result()
                tabelas_limpas += 1
            except Exception as e:  # noqa: BLE001
                if suffix.startswith("intraday_") and (_is_streaming_buffer_err(e) or _is_not_found(e)):
                    adiadas += 1
                elif _is_streaming_buffer_err(e):
                    adiadas += 1
                elif _is_not_found(e):
                    continue
                else:
                    raise

        # 5) DELETE tabela por tabela em `users_YYYYMMDD` existentes (`WHERE user_id = @uid`).
        if users_suffixes:
            users_disc_sql = (
                f"SELECT DISTINCT _TABLE_SUFFIX AS table_suffix\n"
                f"FROM `{GCP_PROJECT}.{BQ_DATASET}.users_*`\n"
                f"WHERE user_id = @uid"
            )
            u_rows = list(
                client.query(
                    users_disc_sql,
                    job_config=_bq_cfg(
                bigquery,
                        query_parameters=[bigquery.ScalarQueryParameter("uid", "STRING", uid)]
                    ),
                    location=BQ_LOCATION,
                ).result()
            )
            matched_u = sorted({
                r["table_suffix"]
                for r in u_rows
                if _full(BQ_DAY_SUFFIX_RE, r["table_suffix"]) and r["table_suffix"] in users_suffixes
            })
            for suffix in matched_u:
                del_u_sql = f"DELETE FROM `{GCP_PROJECT}.{BQ_DATASET}.users_{suffix}`\nWHERE user_id = @uid"
                try:
                    client.query(
                        del_u_sql,
                        job_config=_bq_cfg(
                bigquery,
                            query_parameters=[bigquery.ScalarQueryParameter("uid", "STRING", uid)]
                        ),
                        location=BQ_LOCATION,
                    ).result()
                    tabelas_limpas += 1
                except Exception as e:  # noqa: BLE001
                    if _is_streaming_buffer_err(e):
                        adiadas += 1
                    elif _is_not_found(e):
                        continue
                    else:
                        raise

        # 6) DELETE tabela por tabela em `pseudonymous_users_YYYYMMDD` existentes (só `user_pseudo_id` exclusivos).
        if pseudo_suffixes and exclusive_pseudo_ids:
            pseudo_disc_sql = (
                f"SELECT DISTINCT _TABLE_SUFFIX AS table_suffix\n"
                f"FROM `{GCP_PROJECT}.{BQ_DATASET}.pseudonymous_users_*`\n"
                f"WHERE pseudo_user_id IN UNNEST(@pseudo_ids)"
            )
            p_cfg = _bq_cfg(
                bigquery,
                query_parameters=[bigquery.ArrayQueryParameter("pseudo_ids", "STRING", exclusive_pseudo_ids)]
            )
            p_rows = list(client.query(pseudo_disc_sql, job_config=p_cfg, location=BQ_LOCATION).result())
            matched_p = sorted({
                r["table_suffix"]
                for r in p_rows
                if _full(BQ_DAY_SUFFIX_RE, r["table_suffix"]) and r["table_suffix"] in pseudo_suffixes
            })
            for suffix in matched_p:
                del_p_sql = (
                    f"DELETE FROM `{GCP_PROJECT}.{BQ_DATASET}.pseudonymous_users_{suffix}`\n"
                    f"WHERE pseudo_user_id IN UNNEST(@pseudo_ids)"
                )
                try:
                    client.query(
                        del_p_sql,
                        job_config=_bq_cfg(
                bigquery,
                            query_parameters=[bigquery.ArrayQueryParameter("pseudo_ids", "STRING", exclusive_pseudo_ids)]
                        ),
                        location=BQ_LOCATION,
                    ).result()
                    tabelas_limpas += 1
                except Exception as e:  # noqa: BLE001
                    if _is_streaming_buffer_err(e):
                        adiadas += 1
                    elif _is_not_found(e):
                        continue
                    else:
                        raise

        return {"tabelas_limpas": tabelas_limpas, "adiadas": adiadas, "sessoes": sorted(all_sessoes)}
    except GoogleIndisponivel:
        raise
    except Exception as e:  # noqa: BLE001
        if _is_google_err(e):
            raise GoogleIndisponivel(f"remoção no BigQuery falhou ({type(e).__name__})") from e
        raise


def processar_fila_ga4(
    c: TS.Clients,
    *,
    uids: list[str] | None = None,
    only_due: bool = False,
    include_uids: list[str] | None = None,
    ga4_delete=None,
    bq_delete=None,
    now_dt: datetime | None = None,
    stop_on_bq_error: bool = False,
) -> dict:
    """Processa itens da fila única `ga4_purge_queue` (migração 0014):
    - GA4 (`submitUserDeletion`) enquanto `ga4_pendente = 1`: sucesso zera `ga4_pendente`; 403/erro mantém 1 e conta
      em `ga4_remocao_pendente`;
    - BigQuery (`_bq_apagar_uid`) com os pares salvos em `sessoes` somados aos descobertos agora, repetido em D+1
      (tentativa 2), D+3 (tentativa 3) e enquanto houver tabela adiada por streaming buffer. As sessões descobertas
      são gravadas na fila antes do primeiro DELETE (`persistir`). Da 5ª tentativa em diante, tabela ainda adiada não
      tira o item da fila: ele continua todo dia e conta em `bq_remocao_travada` (o wrapper alerta).
      Em falha operacional do BigQuery, mantém `bq_tentativas` e agenda `proxima_em = agora` (tentativa imediata).
    O item só sai da fila quando GA4 está feito (`ga4_pendente = 0`) e o BigQuery terminou (`bq_concluido = 1`)."""
    res = {
        "ga4_removidos": 0,
        "ga4_remocao_pendente": 0,
        "bq_tabelas_limpas": 0,
        "bq_remocao_adiada": 0,
        "bq_remocao_falhou": 0,
        "bq_remocao_travada": 0,
        "bq_sessoes_excedidas": 0,
        "ga4_fila_processados": 0,
        "ga4_fila_restantes": 0,
        "sem_credencial": False,
    }
    now = now_dt or _now()
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    else:
        now = now.astimezone(timezone.utc)
    now_iso = stamp(now)

    rows: list[dict] = []
    seen_uids: set[str] = set()
    if uids is not None:
        valid_uids = sorted({u for u in uids if isinstance(u, str) and _full(SITE_UID_RE, u)})
        for i in range(0, len(valid_uids), MARK_CHUNK):
            part = valid_uids[i:i + MARK_CHUNK]
            ph = ",".join("?" * len(part))
            for r in c.d1(
                f"SELECT uid, ga4_pendente, sessoes, bq_tentativas, bq_concluido, geracao, proxima_em, criado_em "
                f"FROM ga4_purge_queue WHERE uid IN ({ph}) ORDER BY uid",
                part,
            ):
                if r["uid"] not in seen_uids:
                    seen_uids.add(r["uid"])
                    rows.append(r)
    elif only_due:
        for r in c.d1(
            "SELECT uid, ga4_pendente, sessoes, bq_tentativas, bq_concluido, geracao, proxima_em, criado_em "
            "FROM ga4_purge_queue WHERE proxima_em <= ? ORDER BY proxima_em, uid",
            [now_iso],
        ):
            if r["uid"] not in seen_uids:
                seen_uids.add(r["uid"])
                rows.append(r)
        if include_uids:
            extra = sorted({u for u in include_uids if isinstance(u, str) and _full(SITE_UID_RE, u) and u not in seen_uids})
            for i in range(0, len(extra), MARK_CHUNK):
                part = extra[i:i + MARK_CHUNK]
                ph = ",".join("?" * len(part))
                for r in c.d1(
                    f"SELECT uid, ga4_pendente, sessoes, bq_tentativas, bq_concluido, geracao, proxima_em, criado_em "
                    f"FROM ga4_purge_queue WHERE uid IN ({ph}) ORDER BY uid",
                    part,
                ):
                    if r["uid"] not in seen_uids:
                        seen_uids.add(r["uid"])
                        rows.append(r)

    if not rows:
        return res

    sa_file = (c.env.get("HEATING_GCP_SA_FILE") or "").strip()
    has_cred = bool(sa_file) or ga4_delete is not None or bq_delete is not None
    if not has_cred:
        res["sem_credencial"] = True
        res["ga4_fila_restantes"] = len(rows)
        return res

    for r in rows:
        uid = r.get("uid")
        if not _full(SITE_UID_RE, uid):
            continue
        ga4_pend = 1 if int(r.get("ga4_pendente") or 0) else 0
        saved_sessoes = _parse_sessoes_json(r.get("sessoes"))
        bq_tent = int(r.get("bq_tentativas") or 0)
        # Geração lida: fechar ou atualizar só nela preserva um reenfileiramento feito durante as chamadas ao Google.
        gen = int(r.get("geracao") or 0)

        if ga4_pend == 1:
            if ga4_delete is not None:
                try:
                    ok_ga4 = bool(ga4_delete(uid))
                except (GoogleIndisponivel, OSError):
                    ok_ga4 = False
            elif sa_file:
                ok_ga4 = _ga4_submit_user_deletion(uid, sa_file)
            else:
                ok_ga4 = False
            if ok_ga4:
                ga4_pend = 0
                res["ga4_removidos"] += 1
            else:
                res["ga4_remocao_pendente"] += 1

        bq_done = bool(int(r.get("bq_concluido") or 0))
        bq_failed = False
        bq_erro = None
        new_tent = bq_tent
        # Sessões conhecidas: as salvas e as que a descoberta desta tentativa gravar antes do primeiro DELETE.
        known = {"sessoes": list(saved_sessoes)}

        def persistir(novas, _uid=uid, _known=known):
            merged = _normalize_sessoes(list(_known["sessoes"]) + list(novas or ()))
            c.d1("UPDATE ga4_purge_queue SET sessoes = ? WHERE uid = ?", [_dump_sessoes_json(merged), _uid])
            _known["sessoes"] = merged

        next_due = stamp(now + timedelta(days=1))

        if not bq_done:
            try:
                if bq_delete is not None:
                    try:
                        accepts = "persistir" in inspect.signature(bq_delete).parameters
                    except (TypeError, ValueError):
                        accepts = False
                    bq_res = (bq_delete(uid, saved_sessoes, persistir=persistir) if accepts
                              else bq_delete(uid, saved_sessoes)) or {}
                elif sa_file:
                    bq_res = _bq_apagar_uid(uid, sa_file, sessoes_conhecidas=saved_sessoes, persistir=persistir)
                else:
                    raise GoogleIndisponivel("HEATING_GCP_SA_FILE ausente")
                res["bq_tabelas_limpas"] += int(bq_res.get("tabelas_limpas", 0))
                adiadas = int(bq_res.get("adiadas", 0))
                res["bq_remocao_adiada"] += adiadas
                known["sessoes"] = _normalize_sessoes(list(known["sessoes"]) + list(bq_res.get("sessoes") or ()))
                new_tent = min(bq_tent + 1, GA4_PURGE_MAX_TENTATIVAS)
                if new_tent == 1:
                    next_due = stamp(now + timedelta(days=1))  # D+1
                elif new_tent == 2:
                    next_due = stamp(now + timedelta(days=2))  # D+3
                elif adiadas == 0:
                    bq_done = True
                else:
                    next_due = stamp(now + timedelta(days=1))
                    if new_tent >= GA4_PURGE_MAX_TENTATIVAS:
                        res["bq_remocao_travada"] += 1
            except SessoesExcedidas:
                bq_failed = True
                bq_erro = "sessoes_excedidas"
                res["bq_sessoes_excedidas"] += 1
                next_due = stamp(now + timedelta(days=1))
            except (GoogleIndisponivel, OSError):
                bq_failed = True
                bq_erro = "falhou"
                res["bq_remocao_falhou"] += 1
                next_due = now_iso

        if ga4_pend == 0 and bq_done:
            c.d1("DELETE FROM ga4_purge_queue WHERE uid = ? AND geracao = ?", [uid, gen])
            res["ga4_fila_processados"] += 1
        elif bq_failed:
            # As sessões já gravadas por `persistir` ficam como estão (nada de sobrescrever com uma lista velha).
            c.d1(
                "UPDATE ga4_purge_queue SET ga4_pendente = ?, bq_tentativas = ?, bq_erro = ?, proxima_em = ? "
                "WHERE uid = ? AND geracao = ?",
                [ga4_pend, bq_tent, bq_erro, next_due, uid, gen],
            )
            res["ga4_fila_restantes"] += 1
            if stop_on_bq_error:
                break
        else:
            c.d1(
                "UPDATE ga4_purge_queue SET ga4_pendente = ?, sessoes = ?, bq_tentativas = ?, bq_concluido = ?, "
                "bq_erro = NULL, proxima_em = ? WHERE uid = ? AND geracao = ?",
                [ga4_pend, _dump_sessoes_json(known["sessoes"]), new_tent, 1 if bq_done else 0, next_due, uid, gen],
            )
            res["ga4_fila_processados"] += 1
            res["ga4_fila_restantes"] += 1

    return res


def _has_exclusao(person: dict) -> bool:
    v = person.get(EXCLUSAO_FIELD_NAME)
    return isinstance(v, str) and bool(v.strip())


def forget(
    c: TS.Clients,
    email: str,
    *,
    apply: bool = False,
    out=None,
    forget_key: str | None = None,
    ga4_delete=None,
    bq_delete=None,
    now_dt: datetime | None = None,
    _markers_written: bool = False,
) -> Counter:
    """Grava o marcador `forgotten` (issue #134) e a oposição permanente ao heating em `heating_optout` (decisão do
    Gui, 2026-11-27; épico #197) antes de apagar o resto, apaga as conversões do Twenty e do D1, limpa o heating do
    contexto `site` no D1 e na Pessoa do Twenty (sem tocar nos contextos de curso), marca `exclusaoSolicitadaEm` em
    cada Pessoa ativa ligada ao email mantendo a primeira data e confirmando por releitura antes de apagar o D1
    (issue #295), apaga `site_identities` (cujo trigger enfileira os `uid`s em `ga4_purge_queue`), processa a fila
    imediatamente quando há credencial GCP e limpa marcadores vencidos de `forgotten`."""
    out = out or sys.stdout
    key = c.env.get("FORGET_HMAC_KEY", "") if forget_key is None else forget_key
    email = email.strip().lower()
    email_hmac = forget_hmac(email, key)  # valida chave e email antes de qualquer leitura ou escrita
    optout_hmac = heating_optout_hmac(email, key)
    lgpd_hmac = lgpd_pedido_hmac(email, key)
    counts: Counter = Counter()
    if apply and not _markers_written:
        # 1) Marcadores no D1 logo após validar chave e email, antes de qualquer leitura do D1 ou do Twenty (#134, #197):
        #    mesmo que a leitura do Twenty falhe em seguida, links antigos já ficam bloqueados e a oposição permanente
        #    ao heating impede nova pontuação e novo vínculo pelo login (`/identidade`).
        _upsert_forget_mark(c, email_hmac)
        _upsert_heating_optout(c, optout_hmac)
    # As linhas do D1 são o diário: enquanto existirem, os ids delas acham as Conversões no Twenty e os
    # `twenty_person_id` de `conversions` e `heating` (contexto `site`) acham a Pessoa ativa mesmo se o email mudou.
    conv_rows = c.d1("SELECT id, twenty_person_id FROM conversions WHERE email = ?", [email])
    ids = {r["id"] for r in conv_rows}
    site_events = int(c.d1("SELECT count(*) AS n FROM engagement_events WHERE context = 'site' AND email = ?", [email])[0]["n"])
    heating_rows = c.d1("SELECT twenty_person_id FROM heating WHERE context = 'site' AND email = ?", [email])
    site_heating = len(heating_rows)
    profile_rows = int(c.d1("SELECT count(*) AS n FROM user_profiles WHERE email = ?", [email])[0]["n"])
    lgpd_rows = int(c.d1("SELECT count(*) AS n FROM lgpd_pedidos WHERE email_hmac = ?", [lgpd_hmac])[0]["n"])
    saved_rows = int(c.d1("SELECT count(*) AS n FROM saved_articles WHERE email = ?", [email])[0]["n"])
    raw_identities = c.d1("SELECT uid FROM site_identities WHERE email = ?", [email])
    site_uids = sorted({r["uid"] for r in raw_identities if _full(SITE_UID_RE, r.get("uid"))})
    ref_pids = {
        r["twenty_person_id"]
        for r in (*conv_rows, *heating_rows)
        if _full(TWENTY_PERSON_ID, r.get("twenty_person_id"))
    }
    expired_marks = _count_expired_marks(c, exclude_hmac=email_hmac)
    if apply and expired_marks:
        # Limpeza dos marcadores vencidos independe do Twenty (#134).
        _prune_expired_marks(c)
    meta = read_metadata(c)
    all_people = list_records(c, "people")
    persons = people_by_email(all_people).get(email) or []
    by_ref = active_by_ref(all_people)
    target_persons: list[dict] = []
    seen_pids: set[str] = set()
    for p in persons:
        if p["id"] not in seen_pids:
            seen_pids.add(p["id"])
            target_persons.append(p)
    for pid in sorted(ref_pids):
        if pid in by_ref and by_ref[pid]["id"] not in seen_pids:
            seen_pids.add(by_ref[pid]["id"])
            target_persons.append(by_ref[pid])
    convs = [x for x in list_records(c, PLURAL) if x.get("eventoId") in ids] if meta["conv_id"] else []
    heating_fields = [k for k in HEATING_PERSON_FIELDS if k in meta["person"]]
    to_clear = [p for p in target_persons if any(_filled(p.get(k)) for k in heating_fields)]
    to_mark_exclusao = [p for p in target_persons if not _has_exclusao(p)]
    missing_exclusao_field = 1 if (to_mark_exclusao and EXCLUSAO_FIELD_NAME not in meta["person"]) else 0
    counts["d1_linhas"], counts["conversoes_no_crm"], counts["pessoas_mantidas"] = len(ids), len(convs), len(persons)
    counts["eventos_site"], counts["heating_site"], counts["pessoas_heating_limpas"] = site_events, site_heating, len(to_clear)
    counts["pessoas_marcadas_exclusao"] = len(to_mark_exclusao)
    counts["exclusao_sem_pessoa"] = 0 if target_persons else 1
    counts["campos_a_criar"] = missing_exclusao_field
    counts["identidades_site"] = len(site_uids)
    counts["perfis_conta"] = profile_rows
    counts["pedidos_lgpd"] = lgpd_rows
    counts["artigos_salvos"] = saved_rows
    counts["marcadores_vencidos"] = expired_marks
    ga4_pendente = False
    bq_falhou = False
    sem_cred_enfileirado = False
    if apply:
        # 2) Apaga no Twenty e relê para provar que nenhuma sobrou; antes de cada PATCH na Pessoa, relê o registro
        #    fresco para preservar uma data de exclusão gravada concorrentemente e ignorar registros apagados/na lixeira,
        #    garante `exclusaoSolicitadaEm` se faltar, limpa heating* e confirma `exclusaoSolicitadaEm` por releitura.
        for x in convs:
            c.twenty("DELETE", f"/rest/{PLURAL}/{urllib.parse.quote(x['id'])}", op="apagar conversão")
        if meta["conv_id"] and any(x.get("eventoId") in ids for x in list_records(c, PLURAL)):
            raise SyncError("ainda há Conversões do email no Twenty; o D1 ficou intacto, rode de novo")
        exclusao_ts = ""
        field_created = 0
        active_persons_seen = 0
        kept_email_persons = 0
        cleared_count = 0
        marked_count = 0
        email_person_ids = {p["id"] for p in persons}
        clear_patch = {k: None for k in heating_fields}
        for p in target_persons:
            pid = p["id"]
            fresh_before = _read_record_by_id(c, "people", "person", pid, "reler pessoa antes de atualizar")
            if fresh_before is None or fresh_before.get("deletedAt"):
                continue
            active_persons_seen += 1
            if pid in email_person_ids:
                kept_email_persons += 1
            needs_clear = any(_filled(fresh_before.get(k)) for k in heating_fields)
            needs_mark = not _has_exclusao(fresh_before)
            if not needs_clear and not needs_mark:
                continue
            if needs_mark and not exclusao_ts:
                if EXCLUSAO_FIELD_NAME not in meta["person"]:
                    ensure_exclusao_field(c, meta)
                    field_created = 1
                now = now_dt or _now()
                if now.tzinfo is None:
                    now = now.replace(tzinfo=timezone.utc)
                else:
                    now = now.astimezone(timezone.utc)
                exclusao_ts = stamp(now)
            patch: dict = {}
            if needs_clear:
                patch.update(clear_patch)
            if needs_mark:
                patch[EXCLUSAO_FIELD_NAME] = exclusao_ts
            if needs_mark and needs_clear:
                op = "limpar heating e marcar exclusão na pessoa"
            elif needs_mark:
                op = "marcar exclusão na pessoa"
            else:
                op = "limpar heating da pessoa"
            c.twenty("PATCH", f"/rest/people/{urllib.parse.quote(pid)}", patch, op=op)
            if needs_mark:
                fresh = _read_record_by_id(c, "people", "person", pid, "confirmar exclusão na pessoa")
                raw_excl = fresh.get(EXCLUSAO_FIELD_NAME) if fresh is not None else None
                confirmed = isinstance(raw_excl, str) and iso_ms(raw_excl) == exclusao_ts
                if fresh is None or fresh.get("deletedAt") or not confirmed:
                    raise SyncError(
                        "não foi possível confirmar exclusaoSolicitadaEm na Pessoa do Twenty; o D1 ficou intacto, rode de novo"
                    )
                marked_count += 1
            if needs_clear:
                cleared_count += 1
        counts["pessoas_mantidas"] = kept_email_persons
        counts["pessoas_heating_limpas"] = cleared_count
        counts["pessoas_marcadas_exclusao"] = marked_count
        counts["exclusao_sem_pessoa"] = 0 if active_persons_seen else 1
        counts["campos_a_criar"] = field_created
        # 3) Apaga as linhas do email em `conversions`, `engagement_events` (site) e `heating` (site) e confirma.
        c.d1("DELETE FROM conversions WHERE email = ?", [email])
        if c.d1("SELECT count(*) AS n FROM conversions WHERE email = ?", [email])[0]["n"] != 0:
            raise SyncError("o D1 ainda tem linhas do email depois da remoção")
        c.d1("DELETE FROM engagement_events WHERE context = 'site' AND email = ?", [email])
        if c.d1("SELECT count(*) AS n FROM engagement_events WHERE context = 'site' AND email = ?", [email])[0]["n"] != 0:
            raise SyncError("o D1 ainda tem eventos de site do email depois da remoção")
        c.d1("DELETE FROM heating WHERE context = 'site' AND email = ?", [email])
        if c.d1("SELECT count(*) AS n FROM heating WHERE context = 'site' AND email = ?", [email])[0]["n"] != 0:
            raise SyncError("o D1 ainda tem nota de site do email depois da remoção")
        c.d1("DELETE FROM user_profiles WHERE email = ?", [email])
        if c.d1("SELECT count(*) AS n FROM user_profiles WHERE email = ?", [email])[0]["n"] != 0:
            raise SyncError("o D1 ainda tem perfil da conta do email depois da remoção")
        c.d1("DELETE FROM lgpd_pedidos WHERE email_hmac = ?", [lgpd_hmac])
        if c.d1("SELECT count(*) AS n FROM lgpd_pedidos WHERE email_hmac = ?", [lgpd_hmac])[0]["n"] != 0:
            raise SyncError("o D1 ainda tem pedido LGPD do email depois da remoção")
        c.d1("DELETE FROM saved_articles WHERE email = ?", [email])
        if c.d1("SELECT count(*) AS n FROM saved_articles WHERE email = ?", [email])[0]["n"] != 0:
            raise SyncError("o D1 ainda tem artigos salvos do email depois da remoção")
        # 4) Apaga `site_identities` (o trigger da 0014 enfileira os uids em `ga4_purge_queue`);
        #    quando há credencial GCP, processa a fila na hora; sem credencial (Mac), só enfileira e avisa.
        if raw_identities:
            c.d1("DELETE FROM site_identities WHERE email = ?", [email])
            if c.d1("SELECT count(*) AS n FROM site_identities WHERE email = ?", [email])[0]["n"] != 0:
                raise SyncError("o D1 ainda tem identidades do site do email depois da remoção")
        if site_uids:
            g_res = processar_fila_ga4(
                c,
                uids=site_uids,
                ga4_delete=ga4_delete,
                bq_delete=bq_delete,
                now_dt=now_dt,
            )
            if g_res["sem_credencial"]:
                counts["ga4_fila_enfileirados"] = len(site_uids)
                sem_cred_enfileirado = True
            else:
                counts["ga4_removidos"] = g_res["ga4_removidos"]
                counts["ga4_remocao_pendente"] = g_res["ga4_remocao_pendente"]
                counts["bq_tabelas_limpas"] = g_res["bq_tabelas_limpas"]
                counts["bq_remocao_adiada"] = g_res["bq_remocao_adiada"]
                counts["ga4_fila_restantes"] = g_res["ga4_fila_restantes"]
                if g_res["bq_remocao_falhou"]:
                    counts["bq_remocao_falhou"] = g_res["bq_remocao_falhou"]
                    bq_falhou = True
                if g_res["bq_sessoes_excedidas"]:
                    counts["bq_sessoes_excedidas"] = g_res["bq_sessoes_excedidas"]
                    bq_falhou = True
                ga4_pendente = g_res["ga4_remocao_pendente"] > 0
    if apply:
        # A fila não depende do vínculo deste email (já apagado numa rodada anterior): o comando repetido continua
        # avisando e saindo com código 2 enquanto houver remoção no GA4 pendente, até o job diário concluir.
        counts["ga4_fila_pendente_total"] = int(
            c.d1("SELECT count(*) AS n FROM ga4_purge_queue WHERE ga4_pendente = 1")[0]["n"]
        )
        counts["bq_fila_com_erro_total"] = int(
            c.d1("SELECT count(*) AS n FROM ga4_purge_queue WHERE bq_erro IS NOT NULL")[0]["n"]
        )
    _report(counts, out, FORGET_MARK if apply else "simulação: nada foi apagado (use --apply)")
    if apply and counts.get("ga4_fila_pendente_total", 0) > 0 and not ga4_pendente and not sem_cred_enfileirado:
        print(GA4_FILA_PENDENTE_MSG, file=out)
    if apply and counts.get("bq_fila_com_erro_total", 0) > 0 and not bq_falhou:
        print(BQ_FILA_COM_ERRO_MSG, file=out)
    if apply and sem_cred_enfileirado:
        print(GA4_FILA_SEM_CRED_MSG, file=out)
    else:
        if apply and ga4_pendente:
            print(GA4_PURGE_PENDENTE_MSG, file=out)
        if apply and bq_falhou:
            print(BQ_PURGE_PENDENTE_MSG, file=out)
    return counts


def _report(counts: Counter, out, tail: str) -> None:
    for k in sorted(counts):
        print(f"{k}: {counts[k]}", file=out)
    print(tail, file=out)


def main(
    argv=None,
    transport=TS._transport,
    sleep=time.sleep,
    stdin=None,
    *,
    ga4_delete=None,
    bq_delete=None,
    now_dt: datetime | None = None,
) -> int:
    ap = TS._Parser(description="Leva as conversões do site para o Twenty (simulação por padrão).")
    ap.add_argument("--apply", action="store_true", help="grava no Twenty e no D1")
    ap.add_argument("--forget", action="store_true", help="apaga as conversões do email lido da entrada padrão")
    a = ap.parse_args(argv)
    env = {k: os.environ.get(k, "") for k in TS.REQUIRED_ENV}
    if not all(env.values()):
        print("ERRO: faltam variáveis de ambiente: " + ", ".join(k for k, v in env.items() if not v), file=sys.stderr)
        return 2
    forget_key = os.environ.get("FORGET_HMAC_KEY", "") if a.forget else ""
    if a.forget and len(forget_key) < MIN_FORGET_KEY:
        msg = ("falta variável de ambiente: FORGET_HMAC_KEY" if not forget_key
               else f"FORGET_HMAC_KEY curta demais (mínimo {MIN_FORGET_KEY} caracteres)")
        print(f"ERRO: {msg}", file=sys.stderr)
        return 2
    if "HEATING_GCP_SA_FILE" in os.environ:
        env["HEATING_GCP_SA_FILE"] = os.environ["HEATING_GCP_SA_FILE"]
    lock = None
    rc = 0
    try:
        lock = open(os.environ.get("CONVERSOES_SYNC_LOCK") or LOCK_DEFAULT, "a")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SyncError("outra execução do sync ou do --forget em andamento") from None
        c = TS.Clients(env, transport, sleep)
        if a.forget:
            lines = [x for x in (stdin or sys.stdin).read().splitlines() if x.strip()]
            if len(lines) != 1:
                raise SyncError("--forget espera exatamente um email na entrada padrão")
            norm_input = lines[0].strip().lower()
            input_f_hmac = forget_hmac(norm_input, forget_key)
            input_h_hmac = heating_optout_hmac(norm_input, forget_key)
            if a.apply:
                _upsert_forget_mark(c, input_f_hmac)
                _upsert_heating_optout(c, input_h_hmac)
            emails = emails_da_conta(c, norm_input)
            print(f"emails_da_conta: {len(emails)}")
            had_error = False
            any_rc2 = False
            for em in emails:
                try:
                    counts = forget(
                        c,
                        em,
                        apply=a.apply,
                        forget_key=forget_key,
                        ga4_delete=ga4_delete,
                        bq_delete=bq_delete,
                        now_dt=now_dt,
                        _markers_written=(a.apply and em == norm_input),
                    )
                    if a.apply and (
                        counts.get("ga4_remocao_pendente", 0) > 0
                        or counts.get("bq_remocao_falhou", 0) > 0
                        or counts.get("bq_sessoes_excedidas", 0) > 0
                        or counts.get("ga4_fila_pendente_total", 0) > 0
                        or counts.get("bq_fila_com_erro_total", 0) > 0
                    ):
                        any_rc2 = True
                except SyncError as e:
                    print(f"ERRO: {e}", file=sys.stderr)
                    had_error = True
                except Exception as e:  # noqa: BLE001
                    print(f"ERRO: falha inesperada ({type(e).__name__})", file=sys.stderr)
                    had_error = True
            if a.apply and not had_error:
                _delete_account_links(c, emails)
            rc = 1 if had_error else (2 if any_rc2 else 0)
        else:
            counts = run(c, apply=a.apply)
            if counts.get("perfil_invalido", 0) > 0:
                print(
                    f"AVISO: perfil_invalido={counts['perfil_invalido']} em user_profiles (linhas ignoradas)",
                    file=sys.stderr,
                )
                rc = 2
            if counts.get("uniao_de_pessoas_falhou", 0) > 0:
                print(
                    f"AVISO: uniao_de_pessoas_falhou={counts['uniao_de_pessoas_falhou']} (o Twenty recusou juntar as Pessoas da conta)",
                    file=sys.stderr,
                )
                rc = 2
    except SyncError as e:
        print(f"ERRO: {e}", file=sys.stderr)
        return 1
    except Exception as e:  # noqa: BLE001
        print(f"ERRO: falha inesperada ({type(e).__name__})", file=sys.stderr)
        return 1
    finally:
        if lock is not None:
            lock.close()  # fechar o arquivo solta o lock
    return rc


if __name__ == "__main__":
    sys.exit(main())
