#!/usr/bin/env python3
"""Gera a seção /radar/ (AI Intelligence Radar, issue #261) a partir das edições em dados/radar/AAAA-MM-DD.json.

    python3 scripts/build_radar.py           # reescreve radar/
    python3 scripts/build_radar.py --check   # falha se as páginas commitadas diferirem do gerador (CI)

Saída em radar/: index.html (arquivo das edições), como-funciona/index.html, <AAAA-MM-DD>/index.html (uma por
edição), rss.xml e as três páginas da inscrição (inscricao-enviada/, inscricao-confirmada/ e inscricao-invalida/,
com noindex). As páginas são a fonte publicada; não edite à mão.

Decisões do Gui na #261 (04/12): seção própria fora do feed do blog, indexável, com RSS próprio; página fixa Como
funciona dizendo que agentes de IA coletam e redigem sob o contrato editorial dele; publicação autônoma com travas
automáticas. Formato da edição e textos aprovados com "ok nos 4 pontos" (04/12). Em 05/12: cada edição tem um nome
de 5 a 7 palavras (o título da página, ao lado da data), e a linha de assinatura acima do título saiu.

As travas editoriais que dependem só do texto ficam em validate() e valem no build e no CI: sem travessão nem emoji,
nenhum nome interno, PT-BR acentuado, nenhum caractere de controle, toda afirmação de sinal com fonte https num domínio
público. Edição que falha não vira página. Correção de uma edição publicada entra na lista `correcoes` do JSON, com
data e hora (BRT): o instante mais recente da edição (a última correção, ou a publicação às 07:00) vira a meta
dados-publicados-em (lastmod do sitemap), e o IndexNow avisa a página, inclusive quando a correção sai no mesmo dia.

O cabeçalho do GA4, do consentimento e do Clarity, o menu, o CSS do site e os scripts com versão vêm do
cursos/index.html (com o content_group trocado para radar), como nas páginas dos cursos; o rodapé vem da fonte única
do site (scripts/rodape.py). Todo texto das edições é escapado: o JSON não carrega HTML, só `código` entre crases.
"""
from __future__ import annotations

import argparse
import html
import json
import os
import unicodedata
import re
import shutil
import sys
import tempfile
from datetime import date, datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit

from rodape import rodape

ROOT = Path(__file__).resolve().parent.parent
DADOS = ROOT / "dados" / "radar"
COURSES_INDEX = ROOT / "cursos" / "index.html"
OUT = ROOT / "radar"

SITE = "https://guifav.dev"
BASE = "/radar/"
COMO = BASE + "como-funciona/"
RSS = BASE + "rss.xml"
PERSON_ID = SITE + "/#person"
PERSON_NOME = "Guilherme Favaron"
WEBSITE_ID = SITE + "/#website"
SERIES_ID = SITE + BASE + "#radar"
NOME = "AI Intelligence Radar"
OG_IMAGE = SITE + "/og-image.png"
DATA_META = "dados-publicados-em"  # lastmod do sitemap (scripts/build_sitemaps.py)
CONTENT_GROUP = "radar"
HORA_UTC = "10:00:00"  # 07:00 BRT, horário da edição (decisão do Gui, 04/12)
RSS_MAX = 60
# Schema 2 (auditoria de SEO, AEO e GEO de 05/12, aprovada pelo Gui): resumo próprio da edição (meta description, og,
# arquivo e RSS, sem reticências), âncora estável e entidades em cada sinal.
SCHEMA = 2
RESUMO_CHARS = (70, 160)
NOME_MAX_CHARS = 55  # o <title> da edição é "<nome> | Guilherme Favaron"; o Google corta perto de 60 a 65 caracteres
TITULO_SINAL_MAX = 100
ENTIDADES = (1, 8)
ENTIDADE_MAX = 60
ANCORA_RE = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*", re.ASCII)
ANCORA_CHARS = (3, 60)
# ids que as páginas do radar já usam (os blocos da edição e do arquivo, o campo da inscrição, o botão de tema do
# menu) e os que os scripts do site procuram com getElementById: a âncora de um sinal não pode colidir com eles. Os
# testes conferem que todo id das páginas geradas (fora as âncoras) e todo getElementById de assets/*.js estão aqui, e
# o build recusa página com id repetido.
IDS_RESERVADOS = frozenset({"top-sinais", "para-entender", "ruido-do-dia", "fontes-e-metodo", "correcoes", "assinar",
                            "erro-verificacao", "edicoes", "edicao-mais-recente", "radar-email", "theme-toggle",
                            "quem-faz", "como-os-sinais-sao-escolhidos", "como-e-escrito", "i18n-en", "lang-toggle",
                            "coverflow", "guifav-auth-style", "guifav-auth-menu", "guifav-auth-dialog-title", "aula-assistida", "aula-login", "aula-player",
                            "aula-status", "curso-capa", "certificado-emitir", "certificado-entrar", "curso-certificado", "curso-progresso",
                            # ids da área logada (conta/index.html, assets/conta.js, assets/certificado.js e assets/salvar-artigo.js)
                            "cert-modal", "cert-modal-aviso", "cert-modal-box", "cert-modal-cancelar",
                            "cert-modal-confirmar", "cert-modal-form", "cert-modal-status", "cert-modal-sub",
                            "cert-modal-titulo", "cert-nome-input", "cert-print-sheet",
                            "conta-carregando", "conta-email", "conta-entrar", "conta-entrar-status", "conta-fora",
                            "conta-logado", "conta-login", "conta-main", "conta-page", "conta-sair", "conta-saudacao", "conta-toast",
                            "conta-toast-msg", "conta-toast-undo", "curso-row-chatgpt-no-dia-a-dia", "curso-chatgpt-bar",
                            "curso-chatgpt-carregando", "curso-chatgpt-cert", "curso-chatgpt-cta", "curso-chatgpt-erro",
                            "curso-chatgpt-prog", "curso-chatgpt-recarregar", "curso-chatgpt-texto",
                            "curso-row-sutskever-30", "curso-sutskever-bar",
                            "curso-sutskever-carregando", "curso-sutskever-cert", "curso-sutskever-cta", "curso-sutskever-erro",
                            "curso-sutskever-prog", "curso-sutskever-recarregar", "curso-sutskever-texto", "cursos-lista",
                            "emails-bloqueado", "emails-carregando", "emails-email", "emails-erro-load",
                            "emails-erro-msg", "emails-foot", "emails-intro", "emails-lista",
                            "emails-perfil-erro", "emails-perfil-recarregar", "emails-recarregar",
                            "f-cargo", "f-email", "f-emp", "f-nome", "f-site", "f-site-hint", "guifav-save-article",
                            "guifav-save-status", "inicio-curso-carregando", "inicio-curso-erro", "inicio-curso-lista",
                            "inicio-curso-vazio", "inicio-perfil-agora-nao", "inicio-perfil-nota",
                            "inicio-perfil-nota-msg", "inicio-radar-carregando", "inicio-radar-email",
                            "inicio-radar-erro", "inicio-radar-lista", "inicio-radar-sw-label", "inicio-radar-sw-retry",
                            "inicio-salvos-carregando", "inicio-salvos-erro",
                            "inicio-salvos-lista", "inicio-salvos-vazio", "lgpd-abrir", "lgpd-cancelar",
                            "lgpd-confirmar", "lgpd-modal", "lgpd-modal-box", "lgpd-modal-email", "lgpd-modal-listas",
                            "lgpd-modal-status", "lgpd-modal-titulo", "linkedin-modal", "linkedin-modal-box",
                            "linkedin-modal-confirmar",
                            "linkedin-modal-fallback", "linkedin-modal-fechar", "linkedin-modal-form",
                            "linkedin-modal-status", "linkedin-modal-titulo", "linkedin-post-count",
                            "linkedin-post-texto", "linkedin-preview-img", "linkedin-status",
                            "mat-badge-livro-desbloqueando-a-inteligencia-artificial",
                            "mat-badge-mapa-decisao-ia", "mat-badge-planilha-custos-ia",
                            "mat-btn-livro-desbloqueando-a-inteligencia-artificial", "mat-btn-mapa-decisao-ia",
                            "mat-btn-planilha-custos-ia", "mat-status-livro-desbloqueando-a-inteligencia-artificial",
                            "mat-status-mapa-decisao-ia", "mat-status-planilha-custos-ia", "materiais-email",
                            "materiais-erro-load", "materiais-erro-msg", "materiais-intro", "materiais-lista",
                            "materiais-perfil-erro", "materiais-perfil-recarregar", "materiais-recarregar",
                            "p-cursos", "p-emails", "p-inicio", "p-materiais", "p-perfil", "p-salvos",
                            "perfil-erro-load", "perfil-erro-msg", "perfil-form", "perfil-recarregar", "perfil-salvar",
                            "perfil-status", "salvos-busca", "salvos-carregando", "salvos-erro-load", "salvos-erro-msg",
                            "salvos-filtros", "salvos-lista", "salvos-recarregar", "salvos-status", "salvos-tema",
                            "salvos-vazio", "salvos-vazio-filtro", "sw-ei", "sw-radar", "sw-radar-inicio",
                            "unir-btn-confirmar", "unir-btn-entrar", "unir-btn-tentar", "unir-btn-trocar",
                            "unir-carregando", "unir-confirmar-erro", "unir-email-adicional", "unir-email-principal",
                            "unir-entrar", "unir-entrar-status", "unir-erro", "unir-erro-msg", "unir-erro-titulo",
                            "unir-main", "unir-outra-conta", "unir-outra-conta-msg", "unir-outra-conta-status",
                            "unir-outros-lista", "unir-outros-origem", "unir-outros-wrap", "unir-resumo-lista",
                            "unir-revisar", "unir-sucesso", "unir-sucesso-msg",
                            "vinculo-remover-box", "vinculo-remover-cancelar", "vinculo-remover-confirmar",
                            "vinculo-remover-email", "vinculo-remover-email-2", "vinculo-remover-modal",
                            "vinculo-remover-principal", "vinculo-remover-status", "vinculo-remover-titulo",
                            "vinculos-adicionar", "vinculos-bloco", "vinculos-carregando", "vinculos-erro-load",
                            "vinculos-erro-msg", "vinculos-form", "vinculos-form-hint", "vinculos-limite",
                            "vinculos-lista", "vinculos-novo-email", "vinculos-recarregar", "vinculos-status",
                            # fragmentos dos @id do JSON-LD que apontam para páginas do Radar (NewsArticle, BreadcrumbList
                            # e a série em /radar/#radar)
                            "edicao", "trilha", "radar"})

# Textos aprovados pelo Gui ("ok nos 4 pontos", 04/12; arquivo textos-para-ok.md da #261).
SUB = "O que um CTO precisa saber sobre IA, todo dia. Curadoria de Guilherme Favaron."
DECLARACAO = ("Esta edição foi produzida por agentes de IA que coletam e redigem sob o contrato editorial de Guilherme "
              "Favaron: toda conclusão ancorada em artefato público verificável, promessa de fabricante separada de "
              "evidência, nada publicado sem fonte.")
SEM_SINAIS = "Nenhum sinal passou do corte nesta edição."
# Textos da auditoria de SEO, AEO e GEO (05/12, aprovados pelo Gui): a assinatura abaixo do título da edição, os
# blocos do arquivo e o rótulo da paginação entre edições.
CURADORIA = "Curadoria de"
DESTAQUE_TITULO = "Edição mais recente"
ANTERIORES_TITULO = "Edições anteriores"
# Inscrição (issue #261, corte 2; textos aprovados pelo Gui em 05/12, "ok texto"). O formulário vai ao Worker
# blog-newsletter com lista=radar; a inscrição no Radar inclui os Expert Insights, e as listas ficam separadas.
WORKER_SUBSCRIBE = "https://insights.guifav.dev/subscribe"
TURNSTILE_SITEKEY = "0x4AAAAAAF8raRhCn4ciudgW"
TURNSTILE_JS = "https://challenges.cloudflare.com/turnstile/v0/api.js"
TURNSTILE_SCRIPT = f'<script async defer src="{TURNSTILE_JS}"></script>'  # o check_site compara com este texto exato
ASSINAR_TITULO = "Receba o Radar por email"
ASSINAR_NOTA = ("Um email por dia, às 7h, com a edição do dia. Você também passa a receber os Expert Insights, os artigos "
                "de Guilherme Favaron. A inscrição só vale depois que você confirma pelo link enviado ao seu email, e dá "
                "para sair de cada lista quando quiser.")
ASSINAR_PRIVACIDADE = "/privacidade/#radar"
# Textos que já existiam no site: o rótulo do campo e o botão (formulário dos Expert Insights) e o aviso de verificação
# reprovada (páginas dos materiais).
ASSINAR_ROTULO = "Seu email"
ASSINAR_BOTAO = "Assinar"
ERRO_VERIFICACAO = "A verificação antirrobô não passou. Tente de novo."
# Páginas da inscrição: noindex e fora do sitemap, como as do blog. Cada uma: título, parágrafo e o link final
# (texto, destino, o que vem antes e depois dele no parágrafo; destino None = a edição mais recente).
INSCRICAO = {
    "inscricao-enviada": ("Confira seu email",
                          "Se o endereço estiver correto, você vai receber em alguns minutos um email com o link para "
                          "confirmar a inscrição no AI Intelligence Radar. O link vale por 48 horas.",
                          ("tente de novo", BASE + "#assinar",
                           "Não chegou? Procure por \"AI Intelligence Radar\" nas pastas de spam e de promoções, ou ", ".")),
    "inscricao-confirmada": ("Inscrição confirmada",
                             "Pronto: a partir da próxima edição você recebe o AI Intelligence Radar todo dia às 7h, enviado "
                             "de radar@expert.guifav.dev, e também os Expert Insights, um email a cada artigo novo, enviado "
                             "de insights@expert.guifav.dev. Cada email traz um link para sair daquela lista, sem afetar a "
                             "outra.",
                             ("Ver a edição de hoje", None, "", "")),
    "inscricao-invalida": ("Link inválido ou expirado",
                           "O link de confirmação vale por 48 horas e só funciona se for usado exatamente como chegou no "
                           "email.",
                           ("Peça um link novo", BASE + "#assinar", "", "")),
}
COMO_TITULO = "Como funciona o AI Intelligence Radar"
COMO_DESC = ("Como o AI Intelligence Radar escolhe e escreve os sinais de IA do dia: fontes primárias, avaliação "
             "adversarial, oito critérios e contrato editorial.")
COMO_ABERTURA = ("O AI Intelligence Radar responde todo dia a uma pergunta: o que um CTO precisa saber sobre IA hoje. "
                 "Vale para empresas pequenas, médias e grandes, que vendem para empresas, para consumidores ou para os "
                 "dois, em qualquer país.")
COMO_QUEM = ("Agentes de IA coletam e redigem cada edição sob o contrato editorial de Guilherme Favaron, que define o "
             "que entra, como é escrito e o que nunca é publicado. A edição sai sem revisão manual, depois de passar "
             "por verificações automáticas.")
COMO_ESCOLHA = (
    "A coleta lê fontes primárias: lançamentos e releases no GitHub, modelos e artigos no Hugging Face, preprints do "
    "arXiv, blogs e documentação oficiais dos laboratórios. Canais oficiais no YouTube e no X servem para descobrir "
    "lançamentos; o que entra é sempre o artefato primário.",
    "Cada candidato passa por uma avaliação que tenta derrubá-lo. Sem artefato público verificável (código, pesos, "
    "release, artigo), ele não entra.",
    "Os aprovados são pontuados em oito critérios: novidade, força da evidência, confirmação por mais de uma fonte, "
    "sinal de quem constrói, utilidade para quem decide, ação possível, durabilidade e valor para entender o momento. "
    "Só entra o que passa do corte.",
    "Assunto já publicado não volta sem mudança material.",
    "Em dia fraco, a edição diz que nada passou do corte e não sai email.",
)
COMO_ESCRITA = (
    "Cada sinal separa o que aconteceu, o que significa, por que importa por porte e modelo de negócio, o que é "
    "evidência e o que é promessa do fabricante, o que fazer e o que acompanhar.",
    "Número de fabricante fica marcado como não replicado até alguém de fora confirmar.",
    "Toda edição termina com as fontes consultadas, as contagens e as limitações do dia.",
)
# Instante em que o texto atual da Como funciona entrou no ar: a meta dados-publicados-em da página (lastmod do sitemap).
# Mudou um texto da página, mude este valor junto (o teste da página confere o par).
COMO_ATUALIZADO = "2026-12-05T23:00:00-03:00"
# Instante da última mudança no molde do arquivo /radar/ (textos, blocos, JSON-LD), fora as edições: o lastmod do
# arquivo é o maior entre este instante e o das edições, para que uma mudança só no molde também avise sitemap e
# IndexNow (rodada 3 do #267). Um teste fixa o par (impressão do molde, instante): mudou o molde, mude este instante.
ARQUIVO_ATUALIZADO = "2026-12-05T23:00:00-03:00"
COMO_CORRECOES = ("Achou um erro? Responda ao email ou escreva para contact@guifav.dev; a correção entra na própria "
                  "edição, com a data.")

MESES = ("janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro",
         "novembro", "dezembro")
MESES_RSS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
DIAS_RSS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")

E = html.escape
DATA_RE = re.compile(r"\d{4}-\d{2}-\d{2}")
ARQUIVO_RE = re.compile(r"(\d{4}-\d{2}-\d{2})\.json")
CODE_RE = re.compile(r"`([^`]+)`")

CAMPOS = {"schema", "data", "nome", "resumo", "abertura", "sinais", "para_entender", "ruido", "metodo", "correcoes"}
CAMPOS_SINAL = {"titulo", "ancora", "entidades", "o_que_aconteceu", "o_que_significa", "por_que_importa", "segmento",
                "evidencia", "o_que_fazer", "o_que_monitorar", "fontes"}
CAMPOS_PARA_ENTENDER = {"titulo", "subtitulo", "paragrafos"}
CAMPOS_METODO = {"fontes", "contagem", "limitacoes"}
CAMPOS_CONTAGEM = ("brutos", "novos", "candidatos", "publicados")
# A ação curta de cada sinal (`acao`), que o email da edição mostra depois de "O que fazer.": uma frase só, de
# ACAO_MIN a ACAO_MAX caracteres. Obrigatória a partir da edição de ACAO_DESDE; antes dela o campo não existe (as edições
# publicadas ficam como estão, e o email delas sai sem a linha).
ACAO_DESDE = "2026-12-11"
ACAO_MIN, ACAO_MAX = 20, 160
# Pontuação de fim de frase em qualquer escrita: todo caractere cujo nome Unicode diz ponto final, exclamação,
# interrogação, reticências ou interrobang (inclusive as formas de largura total e o ponto ideográfico).
_FIM_DE_FRASE_NOME_RE = re.compile(r"FULL STOP|EXCLAMATION|QUESTION|ELLIPSIS|INTERROBANG")
FIM_DE_FRASE = frozenset(c for c in map(chr, range(0x110000))
                         if (nome := unicodedata.name(c, "")) and _FIM_DE_FRASE_NOME_RE.search(nome))
# Antes do ponto final da ação (no texto fora do código), a única pontuação de fim de frase aceita é o ponto ASCII entre
# dois dígitos ASCII, o de número de versão (0.35.0, v2.1.340, Python 3.14). Arquivo, domínio e nome com ponto
# (settings.json, llama.cpp, ASP.NET) vão entre crases. Regra fechada: "Atualize.depois", "Atualize.2 servidores" e
# "Atualize！Depois" não passam.
PONTO_DE_VERSAO_RE = re.compile(r"(?<=[0-9])\.(?=[0-9])")


def _outra_frase(texto: str) -> bool:
    """Se `texto` (a ação fora do código, sem o ponto final) tem pontuação que abre outra frase."""
    return any(c in FIM_DE_FRASE for c in PONTO_DE_VERSAO_RE.sub("", texto))
ROTULOS = (  # campo do sinal -> rótulo na página, na ordem do formato aprovado
    ("o_que_aconteceu", "O que aconteceu."),
    ("o_que_significa", "O que isso significa."),
    ("por_que_importa", "Por que importa para CTOs."),
    ("segmento", "Segmento mais impactado."),
    ("evidencia", "Evidência ou promessa."),
    ("o_que_fazer", "O que fazer."),
    ("o_que_monitorar", "O que monitorar."),
)

# Travas editoriais (contrato do conteúdo público do Gui e decisão de 16/11 sobre textos públicos do guifav.dev).
TRAVESSOES = ("\u2014", "\u2013", "\u2015", "\u2012")
# Todo caractere com a propriedade Unicode Emoji=Yes fora do ASCII (os dígitos, # e * ficam): pictogramas
# (U+1F000 a U+1FAFF), símbolos e dingbats, setas e estrelas, os do bloco técnico (relógios, teclado e controles de
# mídia), as setas, os quadrados, (c), (r), TM e afins; mais o keycap, as tags de bandeira e os junções/seletores.
EMOJI_RE = re.compile("[\U0001F000-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF\u231A\u231B\u23E9-\u23F3\u23F8-\u23FA"
                      "\u2328\u23CF\u00A9\u00AE\u203C\u2049\u2122\u2139\u2194-\u2199\u21A9\u21AA\u24C2"
                      "\u25AA\u25AB\u25B6\u25C0\u25FB-\u25FE\u2934\u2935\u3030\u303D\u3297\u3299"
                      "\u20E3\U000E0020-\U000E007F\uFE0F\u200D]")
# Nomes internos que nunca aparecem numa página pública (agentes, empresa do Gui, processo interno). Em qualquer caixa;
# a única grafia liberada é "GUI", exatamente assim, a sigla de interface gráfica.
INTERNOS_RE = re.compile(r"\b(?:(?i:GRI|Roger|Daisy|Vardo|Nina|E4|KVM|gui-brain|Paperclip|TalkWithData|Tinna)|"
                         r"(?!GUI\b)(?i:gui))\b")
# Repositórios e serviços internos dentro de uma URL de fonte, além dos nomes acima (a URL é conferida decodificada).
INTERNOS_URL_RE = re.compile(r"gui-brain|talkwithdata|paperclip|tinna|roger-guifav|daisy-guifav|vardo-guifav|"
                             r"griinstitute|gri-group", re.I)
# Fonte é URL https num domínio público: host sem colchetes (IPv6 e IPvFuture), porta de 1 a 65535 quando existe,
# rótulos DNS válidos e TLD de letras (o que já recusa IP literal), fora dos nomes de rede local ou reservados. Que o
# TLD exista e a fonte responda é conferido pelo pipeline diário, com a URL acessada antes da gravação da edição.
NETLOC_RE = re.compile(r"([^:@\[\]]+)(?::([1-9][0-9]{0,4}))?")
ROTULO_RE = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
TLD_RE = re.compile(r"[a-z]{2,63}|xn--[a-z0-9-]{1,59}")
TLDS_RESERVADOS = frozenset({"localhost", "local", "internal", "invalid", "test", "example", "lan", "home", "corp",
                             "intranet", "onion", "localdomain", "arpa"})
# Palavras que, sem acento, denunciam texto escrito sem acentuação (o relatório interno era sem acentos).
# Só palavras que não existem sem acento em português ("publica", "analise" e "evidencia" são verbos e ficam fora).
# Data por extenso sem o ano ("3 de dezembro"): fora do cabeçalho da edição, o trecho citado perde a referência no
# tempo. Toda data no texto leva o ano ("3 de dezembro de 2026"); intervalo vale ("de 3 a 5 de dezembro de 2026").
# Dia com ou sem zero, "1º", "1.º" ou "1°", mês em qualquer caixa, espaço comum ou duro; o ano é um token de
# exatamente 4 dígitos ASCII, seguido só do fim do texto, de espaço, de fecho (aspas, parênteses, colchetes), de ";:!?"
# de reticência ("…"), "." ou ","; depois dessa pontuação, só o fim do texto ou espaço. Ou seja: o token do ano é
# 4 dígitos, mais pontuação de fecho opcional, até o próximo espaço (lista fechada: "2026a", "20260", "2026.5", "2026-27", marca combinante e
# dígitos de outros sistemas não são ano). Um número decimal ou de
# versão antes ("1,5 de maio a julho", "2.5 de abril") não é dia. O código entre crases vira um separador que não é
# espaço nem palavra, para a regex não juntar os dois lados dele ("3 `releases` de maio").
ANO_FIM = r"""[)\]"'»”’;:!?\u2026.,]*(?=$|\s)"""  # ano + pontuação de fecho opcional + fim ou espaço, nada mais
DATA_SEM_ANO_RE = re.compile(r"(?<![\w.,])(?:1\.?[º°]|0?[1-9]|[12][0-9]|3[01])\s+de\s+(?:" + "|".join(MESES)
                             + r")\b(?!\s+de\s+[0-9]{4}" + ANO_FIM + ")", re.I)
# A edição é diária: "semana" não aparece nas quatro primeiras palavras da abertura ("A semana", "Nessa semana", "Na
# última semana", "Semana passada", "Uma semana forte"), auditoria de 05/12.
ABERTURA_SEMANA_RE = re.compile(r"(?:\S+\s+){0,3}[^\w\s]*semanas?\b", re.I)  # aspas ou parênteses antes também
SEM_ACENTO_RE = re.compile(r"\b(?:nao|voce|voces|tambem|entao|sao|ate|alem|porem|apos|codigo|versao|licenca|"
                           r"inferencia|decisao|ja|ha|so|area|unico|unica)\b", re.I)


class BuildError(ValueError):
    pass


# ---------------------------------------------------------------- validação


def _controle(c: str) -> bool:
    """Caractere que o texto de uma linha não aceita: controles C0 e C1 (tabulação e quebras incluídas), separadores
    de linha e parágrafo Unicode, substitutos, os dois não caracteres que o XML 1.0 (RSS) também recusa e os de
    formatação invisíveis (categoria Cf: espaço de largura zero, BOM, hífen condicional), fora os que são parte de
    emoji (a junção U+200D e as tags de bandeira), que a trava de emoji recusa com a mensagem dela."""
    o = ord(c)
    return (o < 32 or 0x7F <= o <= 0x9F or 0xD800 <= o <= 0xDFFF or c in "\u2028\u2029\uFFFE\uFFFF"
            or (unicodedata.category(c) == "Cf" and not EMOJI_RE.match(c)))


def _texto(v: object, onde: str) -> str:
    if not isinstance(v, str) or not v.strip():
        raise BuildError(f"{onde}: texto vazio ou ausente")
    if any(_controle(c) for c in v):
        raise BuildError(f"{onde}: caractere de controle ou quebra de linha no texto")
    if unicodedata.normalize("NFC", v) != v:
        raise BuildError(f"{onde}: texto fora da forma Unicode NFC (acento como caractere combinante)")
    if v != v.strip() or "  " in v:
        raise BuildError(f"{onde}: texto com espaço sobrando")
    if any(t in v for t in TRAVESSOES):
        raise BuildError(f"{onde}: travessão no texto (use dois-pontos, vírgula ou parênteses)")
    if EMOJI_RE.search(v):
        raise BuildError(f"{onde}: emoji no texto")
    m = INTERNOS_RE.search(v)
    if m:
        raise BuildError(f"{onde}: nome interno {m.group(0)!r} num texto público")
    if v.count("`") % 2:
        raise BuildError(f"{onde}: crase sem par")
    if "``" in v or any(not m.group(1).strip() for m in CODE_RE.finditer(v)):
        raise BuildError(f"{onde}: crases duplas ou trecho de código vazio")
    # O código sai com um espaço no lugar: as palavras dos dois lados não se colam e a borda de palavra continua valendo.
    m = SEM_ACENTO_RE.search(CODE_RE.sub(" ", v))
    if m:
        raise BuildError(f"{onde}: {m.group(0)!r} sem acento (o texto público é PT-BR acentuado)")
    m = DATA_SEM_ANO_RE.search(CODE_RE.sub("\x00", v))
    if m:
        raise BuildError(f"{onde}: data {m.group(0)!r} sem o ano (escreva \"{m.group(0)} de AAAA\")")
    return v


def _lista(v: object, onde: str, minimo: int = 0) -> list:
    if not isinstance(v, list) or len(v) < minimo:
        raise BuildError(f"{onde}: esperava uma lista com ao menos {minimo} item(ns)")
    return v


def _chaves(v: object, campos: set, onde: str) -> dict:
    if not isinstance(v, dict) or set(v) != campos:
        got = sorted(v) if isinstance(v, dict) else type(v).__name__
        raise BuildError(f"{onde}: campos {got}, esperado {sorted(campos)}")
    return v


def _url(v: object, onde: str) -> str:
    if not isinstance(v, str) or not v or any(c.isspace() or _controle(c) or c in '"<>\\' for c in v):
        raise BuildError(f"{onde}: URL inválida {v!r}")
    try:
        p = urlsplit(v)
    except ValueError as e:
        raise BuildError(f"{onde}: URL inválida {v!r}: {e}") from e
    if p.scheme != "https" or "@" in p.netloc:
        raise BuildError(f"{onde}: a fonte precisa ser uma URL https pública, sem usuário: {v!r}")
    hp = NETLOC_RE.fullmatch(p.netloc)
    if not hp or (hp.group(2) and int(hp.group(2)) > 65535):
        raise BuildError(f"{onde}: URL inválida {v!r}: host ou porta")
    host = hp.group(1).lower()
    rotulos = host.split(".")
    if (len(rotulos) < 2 or not all(ROTULO_RE.fullmatch(r) for r in rotulos) or not TLD_RE.fullmatch(rotulos[-1])
            or rotulos[-1] in TLDS_RESERVADOS or len(host) > 253):
        raise BuildError(f"{onde}: a fonte precisa estar num domínio público: {v!r}")
    d = unquote(v)
    m = INTERNOS_URL_RE.search(d) or INTERNOS_RE.search(d)
    if m:
        raise BuildError(f"{onde}: nome interno {m.group(0)!r} na URL da fonte")
    return v


def _int(v: object, onde: str) -> int:
    if type(v) is not int or v < 0:
        raise BuildError(f"{onde}: esperava inteiro >= 0, veio {v!r}")
    return v


QUANDO_RE = re.compile(r"\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:00-03:00", re.ASCII)


def _chave_url(v: str) -> str:
    """A fonte para a deduplicação: host em minúsculas, porta 443 igual a nenhuma, caminho vazio igual a "/" e "?" ou
    "#" vazios fora. A URL publicada continua a original."""
    p = urlsplit(v)
    host, _, porta = p.netloc.lower().partition(":")
    porta = "" if porta in ("", "443") else ":" + porta
    return f"{host}{porta}{p.path or '/'}" + (f"?{p.query}" if p.query else "") + (f"#{p.fragment}" if p.fragment else "")


def _quando(v: object, onde: str) -> datetime:
    if not isinstance(v, str) or not QUANDO_RE.fullmatch(v):
        raise BuildError(f"{onde}: data e hora fora do formato AAAA-MM-DDTHH:MM:00-03:00 (BRT): {v!r}")
    try:
        return datetime.fromisoformat(v)
    except ValueError as e:
        raise BuildError(f"{onde}: data e hora inválidas {v!r}") from e


def publicado(ed: dict) -> str:
    """O instante editorial da edição: 07:00 BRT do dia dela."""
    return f"{ed['data']}T07:00:00-03:00"


NOME_PALAVRAS = (5, 7)


def _nome(v: object, onde: str) -> str:
    """O nome da edição: de 5 a 7 palavras separadas pelo espaço comum (nenhum outro espaço, nem o duro), sem
    pontuação no fim (qualquer categoria Unicode P: ponto, reticências, aspas, parênteses) e sem código."""
    _texto(v, onde)
    if any(c.isspace() and c != " " for c in v):
        raise BuildError(f"{onde}: só o espaço comum separa as palavras do nome")
    n = len(v.split(" "))
    if not NOME_PALAVRAS[0] <= n <= NOME_PALAVRAS[1]:
        raise BuildError(f"{onde}: {n} palavras, esperado de {NOME_PALAVRAS[0]} a {NOME_PALAVRAS[1]}")
    if unicodedata.category(v[-1]).startswith("P") or "`" in v:
        raise BuildError(f"{onde}: sem pontuação no fim e sem código")
    if len(v) > NOME_MAX_CHARS:
        raise BuildError(f"{onde}: {len(v)} caracteres, o máximo é {NOME_MAX_CHARS} (o nome é o título da página)")
    return v


def _resumo(v: object, onde: str) -> str:
    """O resumo da edição (meta description, og, arquivo e RSS): de 70 a 160 caracteres, termina em ponto final, sem
    reticências em lugar nenhum e sem código (a meta description não tem <code>)."""
    _texto(v, onde)
    if not RESUMO_CHARS[0] <= len(v) <= RESUMO_CHARS[1]:
        raise BuildError(f"{onde}: {len(v)} caracteres, esperado de {RESUMO_CHARS[0]} a {RESUMO_CHARS[1]}")
    if not v.endswith(".") or ".." in v or "\u2026" in v or "`" in v:
        raise BuildError(f"{onde}: termina em ponto final, sem reticências e sem código")
    return v


def campos_sinal(data: str) -> set:
    """Os campos de um sinal na edição do dia `data` (AAAA-MM-DD): `acao` entra a partir de ACAO_DESDE."""
    return CAMPOS_SINAL | {"acao"} if data >= ACAO_DESDE else CAMPOS_SINAL


def _acao(v: object, onde: str) -> str:
    """A ação do sinal no email: uma frase só, de ACAO_MIN a ACAO_MAX caracteres, terminada em ponto final. Antes dele,
    fora do código, nenhuma pontuação de fim de frase (FIM_DE_FRASE), salvo o ponto de número de versão (_outra_frase)."""
    _texto(v, onde)
    # O código pode ter qualquer pontuação (`../settings.json`, `v1.2.3`) e sai com um separador que não é dígito nem
    # letra: ponto colado antes do código ("Atualize.`O servidor`") continua abrindo outra frase.
    sem_codigo = CODE_RE.sub("\x00", v)
    if not v.endswith(".") or _outra_frase(sem_codigo[:-1]):
        raise BuildError(f"{onde}: uma frase só, terminada em ponto final, sem reticências, exclamação nem interrogação; "
                         "ponto no meio só entre dígitos (versão); arquivo, domínio e nome com ponto vão entre crases")
    if not ACAO_MIN <= len(v) <= ACAO_MAX:
        raise BuildError(f"{onde}: {len(v)} caracteres, esperado de {ACAO_MIN} a {ACAO_MAX} (a ação é uma linha do email)")
    return v


def _ancora(v: object, onde: str) -> str:
    """O id do sinal na página (link direto para ele): minúsculas, dígitos e hífens, de 3 a 60 caracteres."""
    if (not isinstance(v, str) or not ANCORA_RE.fullmatch(v) or not ANCORA_CHARS[0] <= len(v) <= ANCORA_CHARS[1]):
        raise BuildError(f"{onde}: âncora {v!r} fora do formato (minúsculas, dígitos e hífens, de {ANCORA_CHARS[0]} a "
                         f"{ANCORA_CHARS[1]} caracteres)")
    if v in IDS_RESERVADOS or re.fullmatch(r"sinal-\d+", v):
        raise BuildError(f"{onde}: âncora {v!r} já é um id da página")
    m = INTERNOS_URL_RE.search(v) or INTERNOS_RE.search(v)  # a âncora vai para o id, os links e o RSS: mesma regra da URL
    if m:
        raise BuildError(f"{onde}: nome interno {m.group(0)!r} na âncora")
    return v


def _entidades(v: object, onde: str) -> list:
    """As entidades do sinal (produtos, empresas, projetos), para o JSON-LD e para páginas por tema no futuro: de 1 a 8,
    cada uma um texto curto, sem repetir (sem diferença de caixa)."""
    if not isinstance(v, list) or not ENTIDADES[0] <= len(v) <= ENTIDADES[1]:
        raise BuildError(f"{onde}: esperava uma lista de {ENTIDADES[0]} a {ENTIDADES[1]} entidades")
    vistas = set()
    for j, x in enumerate(v, 1):
        _texto(x, f"{onde} {j}")
        if len(x) > ENTIDADE_MAX or "`" in x:
            raise BuildError(f"{onde} {j}: entidade com mais de {ENTIDADE_MAX} caracteres ou com código")
        if chave_nome(x) in vistas:
            raise BuildError(f"{onde} {j}: entidade repetida no sinal")
        vistas.add(chave_nome(x))
    return v


def chave_nome(v: str) -> str:
    """O nome para a comparação entre edições, sem diferença de caixa. O nome já chega em NFC (validate), e o NFC é
    refeito depois do casefold, que pode desfazer a composição (como em ΐ)."""
    return unicodedata.normalize("NFC", v.casefold())


def validate(ed: object, nome_arquivo: str) -> dict:
    """A edição como veio do JSON, conferida; levanta BuildError no primeiro problema."""
    m = ARQUIVO_RE.fullmatch(nome_arquivo)
    if not m:
        raise BuildError(f"{nome_arquivo}: o arquivo da edição se chama AAAA-MM-DD.json")
    ed = _chaves(ed, CAMPOS, nome_arquivo)
    if type(ed["schema"]) is not int or ed["schema"] != SCHEMA:
        raise BuildError(f"{nome_arquivo}: schema {ed['schema']!r}, esperado {SCHEMA}")
    if ed["data"] != m.group(1) or not DATA_RE.fullmatch(str(ed["data"])):
        raise BuildError(f"{nome_arquivo}: data {ed['data']!r} diferente do nome do arquivo")
    try:
        date.fromisoformat(ed["data"])
    except ValueError as e:
        raise BuildError(f"{nome_arquivo}: data inválida {ed['data']!r}") from e
    w = nome_arquivo
    _nome(ed["nome"], f"{w}: nome")
    _resumo(ed["resumo"], f"{w}: resumo")
    _texto(ed["abertura"], f"{w}: abertura")
    if ABERTURA_SEMANA_RE.match(ed["abertura"]):
        raise BuildError(f"{w}: abertura começa pela semana; a edição é diária")
    titulos, ancoras = set(), set()
    for i, s in enumerate(_lista(ed["sinais"], f"{w}: sinais"), 1):
        o = f"{w}: sinal {i}"
        _chaves(s, campos_sinal(ed["data"]), o)
        if "acao" in s:
            _acao(s["acao"], f"{o}: acao")
        for k in CAMPOS_SINAL - {"por_que_importa", "fontes", "ancora", "entidades"}:
            _texto(s[k], f"{o}: {k}")
        if s["titulo"] in titulos:
            raise BuildError(f"{o}: título repetido na edição")
        titulos.add(s["titulo"])
        if len(s["titulo"]) > TITULO_SINAL_MAX:
            raise BuildError(f"{o}: título com {len(s['titulo'])} caracteres, o máximo é {TITULO_SINAL_MAX}")
        if _ancora(s["ancora"], f"{o}: ancora") in ancoras:
            raise BuildError(f"{o}: âncora repetida na edição")
        ancoras.add(s["ancora"])
        _entidades(s["entidades"], f"{o}: entidade")
        for j, p in enumerate(_lista(s["por_que_importa"], f"{o}: por_que_importa", 1), 1):
            _chaves(p, {"perfil", "texto"}, f"{o}: por_que_importa {j}")
            _texto(p["perfil"], f"{o}: por_que_importa {j}: perfil")
            _texto(p["texto"], f"{o}: por_que_importa {j}: texto")
        urls = set()
        for j, f in enumerate(_lista(s["fontes"], f"{o}: fontes", 1), 1):
            _chaves(f, {"nome", "url"}, f"{o}: fonte {j}")
            _texto(f["nome"], f"{o}: fonte {j}: nome")
            if _chave_url(_url(f["url"], f"{o}: fonte {j}")) in urls:
                raise BuildError(f"{o}: fonte {j} repetida")
            urls.add(_chave_url(f["url"]))
    pe = ed["para_entender"]
    if pe is not None:
        _chaves(pe, CAMPOS_PARA_ENTENDER, f"{w}: para_entender")
        _texto(pe["titulo"], f"{w}: para_entender: titulo")
        _texto(pe["subtitulo"], f"{w}: para_entender: subtitulo")
        for j, p in enumerate(_lista(pe["paragrafos"], f"{w}: para_entender: paragrafos", 1), 1):
            _texto(p, f"{w}: para_entender: parágrafo {j}")
    for j, r in enumerate(_lista(ed["ruido"], f"{w}: ruido"), 1):
        _texto(r, f"{w}: ruído {j}")
    met = _chaves(ed["metodo"], CAMPOS_METODO, f"{w}: metodo")
    _texto(met["fontes"], f"{w}: metodo: fontes")
    c = _chaves(met["contagem"], set(CAMPOS_CONTAGEM), f"{w}: metodo: contagem")
    n = [_int(c[k], f"{w}: contagem: {k}") for k in CAMPOS_CONTAGEM]
    if not n[0] >= n[1] >= n[2] >= n[3]:
        raise BuildError(f"{w}: contagem fora de ordem (brutos >= novos >= candidatos >= publicados): {c}")
    if n[3] != len(ed["sinais"]):
        raise BuildError(f"{w}: contagem diz {n[3]} publicados, a edição tem {len(ed['sinais'])} sinais")
    for j, li in enumerate(_lista(met["limitacoes"], f"{w}: metodo: limitacoes"), 1):
        _texto(li, f"{w}: limitação {j}")
    ultima = datetime.fromisoformat(publicado(ed))
    for j, c in enumerate(_lista(ed["correcoes"], f"{w}: correcoes"), 1):
        _chaves(c, {"quando", "texto"}, f"{w}: correção {j}")
        d = _quando(c["quando"], f"{w}: correção {j}")
        if d <= ultima:
            raise BuildError(f"{w}: correção {j} precisa ser depois da publicação (07:00) e da correção anterior")
        ultima = d
        _texto(c["texto"], f"{w}: correção {j}: texto")
    return ed


def carregar(dados: Path = DADOS) -> list[dict]:
    """As edições, da mais recente para a mais antiga. Arquivo estranho na pasta é erro, não silêncio."""
    if not dados.is_dir():
        raise BuildError(f"{dados}: pasta das edições ausente")
    eds = []
    for p in sorted(dados.iterdir()):
        if p.name.startswith(".") and p.is_file():
            raise BuildError(f"{p.name}: arquivo oculto na pasta das edições")
        if not p.is_file():
            raise BuildError(f"{p.name}: só arquivos AAAA-MM-DD.json na pasta das edições")
        try:
            ed = json.loads(p.read_text(encoding="utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as e:
            raise BuildError(f"{p.name}: JSON ilegível: {e}") from e
        eds.append(validate(ed, p.name))
    if not eds:
        raise BuildError(f"{dados}: nenhuma edição")
    nomes: dict[str, str] = {}
    for e in eds:
        k = chave_nome(e["nome"])
        if k in nomes:
            raise BuildError(f"{e['data']}.json: nome {e['nome']!r} igual ao da edição de {nomes[k]}")
        nomes[k] = e["data"]
    return sorted(eds, key=lambda e: e["data"], reverse=True)


# ---------------------------------------------------------------- texto


def data_extenso(d: str) -> str:
    x = date.fromisoformat(d)
    dia = "1º" if x.day == 1 else str(x.day)
    return f"{dia} de {MESES[x.month - 1]} de {x.year}"


def atualizado(ed: dict) -> str:
    """Valor da meta dados-publicados-em e do dateModified: o instante da correção mais nova, ou o da publicação."""
    return ed["correcoes"][-1]["quando"] if ed["correcoes"] else publicado(ed)


def quando_extenso(q: str) -> str:
    return f"{data_extenso(q[:10])}, {q[11:13]}h{q[14:16]}"


def titulo_edicao(ed: dict) -> str:
    """Título completo (JSON-LD e RSS): o nome da edição, o do radar e a data."""
    return f"{ed['nome']}: {NOME}, {data_extenso(ed['data'])}"


def url_edicao(ed: dict) -> str:
    return f"{BASE}{ed['data']}/"


def inline(text: str) -> str:
    """Texto escapado, com `código` em <code>."""
    out, last = [], 0
    for m in CODE_RE.finditer(text):
        out.append(E(text[last:m.start()]))
        out.append(f"<code>{E(m.group(1))}</code>")
        last = m.end()
    out.append(E(text[last:]))
    return "".join(out)


def plural(n: int, um: str, varios: str) -> str:
    return f"{n} {um if n == 1 else varios}"


# ---------------------------------------------------------------- partes compartilhadas


def _one(pattern: str, text: str, what: str, flags: int = re.S) -> str:
    found = re.findall(pattern, text, flags)
    if len(found) != 1:
        raise BuildError(f"cursos/index.html: esperado 1 {what}, achei {len(found)}")
    return found[0]


def shared_parts(index_html: str) -> dict:
    """Pedaços do cursos/index.html que as páginas do radar repetem (o GA4 com content_group radar) e o rodapé único."""
    analytics = _one(r'(  <script async src="https://www\.googletagmanager\.com/gtag/js\?id=G-K7Y87QNCX8"></script>\n'
                     r'.*?window\.guifavClarity=.*?</script>)\n', index_html, "bloco do GA4 e do Clarity")
    if analytics.count("content_group:'cursos'") != 1:
        raise BuildError("cursos/index.html: esperado 1 content_group:'cursos' no bloco do GA4")
    parts = {
        "css": _one(r'(<link rel="stylesheet" href="/assets/site\.css\?v=\d{12}">)', index_html, "CSS do site"),
        "analytics": analytics.replace("content_group:'cursos'", f"content_group:'{CONTENT_GROUP}'"),
        "icons": _one(r'(  <link rel="icon" href="/favicon\.ico" sizes="any">\n.*?<link rel="apple-touch-icon" href="/apple-touch-icon\.png">)',
                      index_html, "bloco de ícones"),
        "nav": _one(r'(    <nav aria-label="Principal">.*?</nav>)', index_html, "menu principal"),
        "scripts": _one(r'(  <script src="/assets/site\.js\?v=\d{12}"></script>\n  <script src="/assets/track\.js\?v=\d{12}"></script>\n'
                        r'  <script src="/assets/consent\.js\?v=\d{12}"></script>)', index_html, "bloco de scripts"),
    }
    parts["footer"] = "    " + rodape()
    return parts


CSS = """
    .radar{max-width:760px;padding-bottom:64px}
    .crumbs{font-size:13px;color:var(--text-secondary);padding:22px 0 0}
    .crumbs a{color:var(--text-secondary);text-decoration:none}.crumbs a:hover{color:var(--hl-text)}
    .radar h1{font-size:32px;font-weight:800;letter-spacing:-.8px;line-height:1.2;margin:18px 0 8px}
    .radar .meta{font-size:14px;color:var(--text-secondary);margin-bottom:22px}
    .radar .meta a{color:var(--hl-text)}
    .radar .lead{font-size:18px;line-height:1.7;margin-bottom:28px}
    .radar h2{font-size:22px;font-weight:750;letter-spacing:-.4px;margin:40px 0 14px;padding-top:18px;border-top:1px solid var(--border)}
    .radar h3{font-size:19px;font-weight:700;line-height:1.4;margin:30px 0 12px}
    .radar p,.radar li{font-size:16px;line-height:1.7}
    .radar p{margin-bottom:12px}
    .radar ul{padding-left:22px;margin-bottom:14px}.radar li{margin-bottom:6px}
    .radar code{font-size:.9em;background:var(--tag-bg);border-radius:4px;padding:1px 5px}
    .radar .sinal{scroll-margin-top:16px}
    .radar .fontes{font-size:14px;color:var(--text-secondary)}
    .radar .fontes a,.radar .desc a,.radar .lista a,.radar .inscricao a{color:var(--hl-text)}
    .radar .sub{color:var(--text-secondary)}
    .radar .lista{list-style:none;padding:0}
    .radar .lista li{border-bottom:1px solid var(--border);padding:16px 0;margin:0}
    .radar .lista a{font-weight:700;font-size:17px;text-decoration:none}
    .radar .lista time{display:block;font-size:13px;color:var(--text-secondary);margin-bottom:2px}
    .radar-assinar{margin:28px 0 8px;padding:20px 22px;border:1px solid var(--border);border-radius:12px}
    .radar .radar-assinar h2{margin:0 0 12px;padding:0;border:0;font-size:19px}
    .radar-form{max-width:560px}.radar-form label{display:block;font-size:14px;color:var(--text-secondary);margin-bottom:6px}
    .radar-row{display:flex;gap:8px;flex-wrap:wrap}.radar-row input{flex:1 1 180px;min-width:0;font:inherit;font-size:16px;padding:10px 12px;border:1px solid var(--border);border-radius:8px;background:transparent;color:var(--text)}
    .radar-row button{font:inherit;font-size:15px;font-weight:600;padding:10px 18px;border:0;border-radius:8px;background:var(--hl);color:#171717;cursor:pointer}.radar-row button:hover{background:var(--hl-hover)}
    .radar-assinar .cf-turnstile{margin-top:12px}
    .radar .radar-nota{font-size:13px;color:var(--text-secondary);margin:12px 0 0;line-height:1.6}.radar-nota a{color:inherit;text-decoration:underline}
    .form-error{display:none;max-width:560px;padding:12px 14px;margin:0 0 16px;border:1px solid var(--hl);border-radius:8px;font-size:14px}.form-error:target{display:block}
    .radar .lista p{font-size:15px;color:var(--text-secondary);margin:6px 0 0}
    .radar-destaque{margin:8px 0 0}
    .radar .radar-destaque h3{margin:4px 0 8px;font-size:21px}.radar-destaque h3 a{color:var(--text);text-decoration:none}.radar-destaque h3 a:hover{color:var(--hl-text)}
    .radar .radar-destaque .meta{margin-bottom:0}
    .radar .destaque-sinais a{color:var(--hl-text)}
    .pager{display:flex;justify-content:space-between;gap:12px;margin-top:36px;padding-top:20px;border-top:1px solid var(--border)}
    .pager a{font-size:14px;color:var(--text);text-decoration:none;max-width:48%}
    .pager a.next{text-align:right;margin-left:auto}
    .pager a small{display:block;font-size:12px;color:var(--text-secondary)}
    .pager a:hover{color:var(--hl-text)}
    @media (max-width:700px){.radar h1{font-size:26px}.radar .lead{font-size:17px}}
"""


def head(parts: dict, title: str, desc: str, url: str, ld: object, og_type: str, data: str | None,
         noindex: bool = False, form: bool = False, artigo: tuple[str, str] | None = None) -> str:
    # "<" vira \\u003c: nenhum texto da edição fecha o <script> nem abre tag dentro do JSON-LD.
    ld_json = json.dumps(ld, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    t, d, u = E(title, quote=True), E(desc, quote=True), E(url, quote=True)
    meta = f'\n  <meta name="{DATA_META}" content="{data}">' if data else ""
    robots = '\n  <meta name="robots" content="noindex, follow">' if noindex else ""
    turnstile = f"\n  {TURNSTILE_SCRIPT}" if form else ""
    # Open Graph de artigo (edições): publicação, última mudança e a seção, que é o próprio radar.
    art = (f'\n  <meta property="article:published_time" content="{artigo[0]}">'
           f'\n  <meta property="article:modified_time" content="{artigo[1]}">'
           f'\n  <meta property="article:section" content="{E(NOME, quote=True)}">') if artigo else ""
    return f"""<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <meta name="description" content="{d}"/>{robots}
  <title>{E(title)}</title>
  <meta name="author" content="Guilherme Favaron">
  <meta property="og:title" content="{t}">
  <meta property="og:description" content="{d}">
  <meta property="og:url" content="{u}"/>
  <meta property="og:image" content="{OG_IMAGE}"/>
  <meta property="og:image:width" content="1200"/>
  <meta property="og:image:height" content="630"/>
  <meta property="og:type" content="{og_type}">{art}
  <meta property="og:locale" content="pt_BR">
  <meta property="og:site_name" content="Guilherme Favaron">
  <meta name="twitter:card" content="summary_large_image"/>
  <meta name="twitter:title" content="{t}"/>
  <meta name="twitter:description" content="{d}"/>
  <meta name="twitter:image" content="{OG_IMAGE}"/>
  <link rel="canonical" href="{u}">
  <link rel="alternate" type="application/rss+xml" title="{E(NOME, quote=True)}" href="{RSS}">{meta}
  {parts['css']}
  <style>{CSS}  </style>
  <script type="application/ld+json">{ld_json}</script>{turnstile}
{parts['analytics']}
{parts['icons']}
</head>
"""


def page(parts: dict, title: str, desc: str, url: str, ld: object, body: str, og_type: str = "website",
         data: str | None = None, noindex: bool = False, artigo: tuple[str, str] | None = None) -> str:
    form = 'class="radar-assinar"' in body
    return head(parts, title, desc, url, ld, og_type, data, noindex, form, artigo) + f"""<body>
  <div class="container">
{parts['nav']}

    <main class="radar">
{body}    </main>

{parts['footer']}
  </div>
{parts['scripts']}
</body>
</html>
"""


def series_ld() -> dict:
    """A série: autor e publisher são a Person da home; os princípios editoriais são a Como funciona."""
    return {"@type": "CreativeWorkSeries", "@id": SERIES_ID, "name": NOME, "url": SITE + BASE, "inLanguage": "pt-BR",
            "author": {"@id": PERSON_ID}, "publisher": {"@id": PERSON_ID}, "publishingPrinciples": SITE + COMO,
            "isPartOf": {"@id": WEBSITE_ID}}


def person_ld() -> dict:
    """A Person mínima, igual à dos posts do blog (#105): o Google lê uma página por vez e resolve o autor sem seguir
    o @id até a home, onde fica a Person completa."""
    return {"@type": "Person", "@id": PERSON_ID, "name": PERSON_NOME, "url": SITE + "/"}


def trilha_ld(url: str, depois: list[tuple[str, str]]) -> dict:
    """BreadcrumbList: Guilherme Favaron (home), AI Intelligence Radar e o que vier depois (nome, URL)."""
    trilha = [(PERSON_NOME, SITE + "/"), (NOME, SITE + BASE), *depois]
    return {"@type": "BreadcrumbList", "@id": url + "#trilha",
            "itemListElement": [{"@type": "ListItem", "position": i, "name": n, "item": u}
                                for i, (n, u) in enumerate(trilha, 1)]}


def grafo(principal: dict, url: str, depois: list[tuple[str, str]]) -> dict:
    """O JSON-LD de uma página indexável do radar: o nó da página, a série, a trilha e a Person."""
    return {"@context": "https://schema.org", "@graph": [principal, series_ld(), trilha_ld(url, depois), person_ld()]}


def entidades(ed: dict) -> list[str]:
    """As entidades dos sinais da edição, na ordem, sem repetir (sem diferença de caixa)."""
    out, vistas = [], set()
    for s in ed["sinais"]:
        for x in s["entidades"]:
            if chave_nome(x) not in vistas:
                vistas.add(chave_nome(x))
                out.append(x)
    return out


# ---------------------------------------------------------------- páginas


def _p(rotulo: str, texto: str) -> str:
    return f"<p><strong>{E(rotulo)}</strong> {inline(texto)}</p>"


def render_sinal(i: int, s: dict) -> str:
    # <div>, não <section>: o site.css dá padding e borda a todo <section> (seções da home).
    rows = [f'          <div class="sinal" id="{s["ancora"]}">', f"            <h3>{i}. {inline(s['titulo'])}</h3>"]
    for k, rotulo in ROTULOS:
        if k == "por_que_importa":
            itens = "".join(f"<li><strong>{inline(p['perfil'])}:</strong> {inline(p['texto'])}</li>" for p in s[k])
            rows.append(f"            <p><strong>{E(rotulo)}</strong></p><ul>{itens}</ul>")
        else:
            rows.append("            " + _p(rotulo, s[k]))
    fontes = " · ".join(f'<a href="{E(f["url"], quote=True)}" target="_blank" rel="noopener">{inline(f["nome"])}</a>'
                        for f in s["fontes"])
    rows.append(f'            <p class="fontes">Fontes: {fontes}</p>')
    rows.append("          </div>")
    return "\n".join(rows) + "\n"


def render_metodo(ed: dict) -> str:
    met, c = ed["metodo"], ed["metodo"]["contagem"]
    itens = [
        f"Fontes consultadas nesta edição: {inline(met['fontes'])}",
        E(f"{plural(c['brutos'], 'item bruto', 'itens brutos')}, {plural(c['novos'], 'novo', 'novos')} depois de remover "
          f"repetidos, {plural(c['candidatos'], 'candidato avaliado', 'candidatos avaliados')}, "
          f"{plural(c['publicados'], 'publicado', 'publicados')}."),
    ] + [f"Limitação: {inline(li)}" for li in met["limitacoes"]]
    lis = "".join(f"<li>{x}</li>" for x in itens)
    return f"""          <h2 id="fontes-e-metodo">Fontes e método</h2>
          <p class="desc">{E(DECLARACAO)} <a href="{COMO}">Como funciona</a>.</p>
          <ul>{lis}</ul>
"""


def edicao_ld(ed: dict) -> dict:
    url = SITE + url_edicao(ed)
    art = {
        "@type": "NewsArticle",
        "@id": url + "#edicao",
        "headline": titulo_edicao(ed),
        "description": ed["resumo"],
        "url": url,
        "mainEntityOfPage": {"@type": "WebPage", "@id": url, "breadcrumb": {"@id": url + "#trilha"}},
        "inLanguage": "pt-BR",
        "datePublished": publicado(ed),
        "dateModified": atualizado(ed),
        "image": {"@type": "ImageObject", "url": OG_IMAGE, "width": 1200, "height": 630},
        "author": {"@id": PERSON_ID},
        "publisher": {"@id": PERSON_ID},
        "isPartOf": {"@id": SERIES_ID},
    }
    cites = [f["url"] for s in ed["sinais"] for f in s["fontes"]]
    if cites:
        art["citation"] = cites
    ents = entidades(ed)
    if ents:
        art["about"] = [{"@type": "Thing", "name": x} for x in ents]
        art["keywords"] = ", ".join(ents)
    return grafo(art, url, [(ed["nome"], url)])


def render_form() -> str:
    """O <form> da inscrição, do "<form" ao "</form>". O check_site exige este texto exato no formulário ativo de cada
    página com caixa (r5 do #264): qualquer mudança no HTML do formulário passa pelo gerador e pelos testes."""
    return f"""<form class="radar-form" data-site-form data-clarity-mask="true" method="post" action="{WORKER_SUBSCRIBE}">
            <input type="hidden" name="lista" value="radar">
            <label for="radar-email">{E(ASSINAR_ROTULO)}</label>
            <div class="radar-row">
              <input id="radar-email" type="email" name="email" required autocomplete="email" maxlength="254" placeholder="voce@exemplo.com">
              <button type="submit">{E(ASSINAR_BOTAO)}</button>
            </div>
            <div class="cf-turnstile" data-sitekey="{TURNSTILE_SITEKEY}" data-language="pt-br"></div>
            <p class="radar-nota">{E(ASSINAR_NOTA)} <a href="{ASSINAR_PRIVACIDADE}">Como seus dados são usados</a>.</p>
          </form>"""


def render_assinar(com_erro: bool) -> str:
    """Caixa de inscrição no Radar (uma por página: o id do campo é fixo). O aviso de verificação reprovada, que o
    Worker abre por #erro-verificacao, só no /radar/, para onde o Worker devolve."""
    erro = f'          <p id="erro-verificacao" class="form-error">{E(ERRO_VERIFICACAO)}</p>\n' if com_erro else ""
    return f"""        <div id="assinar" class="radar-assinar">
          <h2>{E(ASSINAR_TITULO)}</h2>
{erro}          {render_form()}
        </div>
"""


def render_inscricao(parts: dict, slug: str, mais_nova: dict) -> str:
    titulo, texto, (ltexto, destino, antes, depois) = INSCRICAO[slug]
    href = url_edicao(mais_nova) if destino is None else destino
    ld = {"@context": "https://schema.org", "@type": "WebPage", "@id": SITE + BASE + slug + "/", "name": titulo,
          "url": SITE + BASE + slug + "/", "inLanguage": "pt-BR", "about": series_ld()}
    body = f"""      <div class="crumbs"><a href="{BASE}">{E(NOME)}</a></div>
      <article class="inscricao">
        <h1>{E(titulo)}</h1>
        <p>{E(texto)}</p>
        <p>{E(antes)}<a href="{E(href, quote=True)}">{E(ltexto)}</a>{E(depois)}</p>
      </article>
"""
    return page(parts, f"{titulo}: {NOME} | Guilherme Favaron", texto, SITE + BASE + slug + "/", ld, body, noindex=True)


def render_edicao(parts: dict, ed: dict, anterior: dict | None, seguinte: dict | None) -> str:
    # A trilha leva o nome da edição (a data está logo abaixo do título); a assinatura fica na linha de meta, abaixo do
    # título (auditoria de 05/12; a linha de assinatura acima do título continua fora, decisão do Gui de 05/12).
    body = [f"""      <div class="crumbs"><a href="{BASE}">{E(NOME)}</a> / {E(ed['nome'])}</div>
      <article>
        <h1>{E(ed['nome'])}</h1>
        <p class="meta"><time datetime="{ed['data']}">{E(data_extenso(ed['data']))}</time> · {E(CURADORIA)} <a href="/">{E(PERSON_NOME)}</a> · <a href="{COMO}">Como funciona</a></p>
        <p class="lead">{inline(ed['abertura'])}</p>
        <h2 id="top-sinais">Top sinais</h2>
"""]
    if ed["sinais"]:
        body.extend(render_sinal(i, s) for i, s in enumerate(ed["sinais"], 1))
    else:
        body.append(f"        <p>{E(SEM_SINAIS)}</p>\n")
    pe = ed["para_entender"]
    if pe:
        pars = "".join(f"<p>{inline(p)}</p>" for p in pe["paragrafos"])
        body.append(f"""          <h2 id="para-entender">Para entender: {inline(pe['titulo'])}</h2>
          <p class="sub">{inline(pe['subtitulo'])}</p>
          {pars}
""")
    if ed["ruido"]:
        lis = "".join(f"<li>{inline(r)}</li>" for r in ed["ruido"])
        body.append(f"""          <h2 id="ruido-do-dia">Ruído do dia</h2>
          <ul>{lis}</ul>
""")
    body.append(render_metodo(ed))
    if ed["correcoes"]:
        lis = "".join(f'<li><time datetime="{c["quando"]}">{E(quando_extenso(c["quando"]))}</time>: {inline(c["texto"])}</li>'
                      for c in ed["correcoes"])
        body.append(f"""          <h2 id="correcoes">Correções</h2>
          <ul>{lis}</ul>
""")
    # Paginação: o nome da edição vizinha é o texto do link, com a data no rótulo (auditoria de 05/12).
    pager = []
    if anterior:
        pager.append(f'<a class="prev" href="{url_edicao(anterior)}"><small>&#8592; Edição anterior, '
                     f'{E(data_extenso(anterior["data"]))}</small>{E(anterior["nome"])}</a>')
    if seguinte:
        pager.append(f'<a class="next" href="{url_edicao(seguinte)}"><small>Próxima edição, '
                     f'{E(data_extenso(seguinte["data"]))} &#8594;</small>{E(seguinte["nome"])}</a>')
    nav = f"""        <nav class="pager" aria-label="Edições">{''.join(pager)}</nav>
""" if pager else ""
    body.append(render_assinar(com_erro=False))
    body.append(f"""{nav}      </article>
""")
    # Título "<nome> | Guilherme Favaron" (padrão do site, #57); edição sem sinal fica fora da busca (noindex, e por
    # isso fora do sitemap) e do RSS: uma frase não é página.
    return page(parts, f"{ed['nome']} | {PERSON_NOME}", ed["resumo"], SITE + url_edicao(ed), edicao_ld(ed),
                "".join(body), og_type="article", data=atualizado(ed), noindex=not ed["sinais"],
                artigo=(publicado(ed), atualizado(ed)))


def render_destaque(ed: dict) -> str:
    """A edição mais recente no topo do arquivo: data, nome (o link da edição), resumo e os sinais, cada um com link
    para a âncora dele (auditoria de 05/12)."""
    sinais = "".join(f'<li><a href="{url_edicao(ed)}#{s["ancora"]}">{inline(s["titulo"])}</a></li>' for s in ed["sinais"])
    lista = f'\n        <ul class="destaque-sinais">{sinais}</ul>' if sinais else ""
    return f"""      <div class="radar-destaque">
        <h2 id="edicao-mais-recente">{E(DESTAQUE_TITULO)}</h2>
        <p class="meta"><time datetime="{ed['data']}">{E(data_extenso(ed['data']))}</time></p>
        <h3><a href="{url_edicao(ed)}">{E(ed['nome'])}</a></h3>
        <p>{E(ed['resumo'])}</p>{lista}
      </div>
"""


def render_indice(parts: dict, eds: list[dict]) -> str:
    # A mais recente vai no destaque; a lista leva as anteriores (cada edição é ligada uma vez no arquivo).
    itens = "".join(f'<li><time datetime="{e["data"]}">{E(data_extenso(e["data"]))}</time>'
                    f'<a href="{url_edicao(e)}">{E(e["nome"])}</a>'
                    f'<p>{E(e["resumo"])}</p></li>' for e in eds[1:])
    anteriores = f"""      <h2 id="edicoes">{E(ANTERIORES_TITULO)}</h2>
      <ul class="lista">{itens}</ul>
""" if itens else ""
    url = SITE + BASE
    principal = {
        "@type": "CollectionPage",
        "@id": url,
        "name": NOME,
        "description": SUB,
        "url": url,
        "inLanguage": "pt-BR",
        "about": {"@id": SERIES_ID},
        "isPartOf": {"@id": WEBSITE_ID},
        "breadcrumb": {"@id": url + "#trilha"},
        "hasPart": [{"@type": "NewsArticle", "@id": SITE + url_edicao(e) + "#edicao", "headline": titulo_edicao(e),
                     "url": SITE + url_edicao(e), "datePublished": publicado(e)} for e in eds],
    }
    ld = grafo(principal, url, [])
    body = f"""      <header>
        <h1>{E(NOME)}</h1>
        <p class="lead">{E(SUB)}</p>
        <p class="meta"><a href="{COMO}">Como funciona</a> · <a href="{RSS}">RSS</a></p>
      </header>
{render_destaque(eds[0])}{render_assinar(com_erro=True)}{anteriores}"""
    return page(parts, f"{NOME} | Guilherme Favaron", SUB, SITE + BASE, ld, body,
                data=max((ARQUIVO_ATUALIZADO, *(atualizado(e) for e in eds)), key=datetime.fromisoformat))


def render_como(parts: dict) -> str:
    escolha = "".join(f"<li>{E(x)}</li>" for x in COMO_ESCOLHA)
    escrita = "".join(f"<li>{E(x)}</li>" for x in COMO_ESCRITA)
    principal = {"@type": "WebPage", "@id": SITE + COMO, "name": COMO_TITULO, "description": COMO_DESC, "url": SITE + COMO,
                 "inLanguage": "pt-BR", "about": {"@id": SERIES_ID}, "isPartOf": {"@id": WEBSITE_ID},
                 "breadcrumb": {"@id": SITE + COMO + "#trilha"}, "dateModified": COMO_ATUALIZADO}
    ld = grafo(principal, SITE + COMO, [("Como funciona", SITE + COMO)])
    body = f"""      <div class="crumbs"><a href="{BASE}">{E(NOME)}</a> / Como funciona</div>
      <article>
        <h1>{E(COMO_TITULO)}</h1>
        <p class="lead">{E(COMO_ABERTURA)}</p>
        <h2 id="quem-faz">Quem faz</h2>
        <p>{E(COMO_QUEM)}</p>
        <h2 id="como-os-sinais-sao-escolhidos">Como os sinais são escolhidos</h2>
        <ul>{escolha}</ul>
        <h2 id="como-e-escrito">Como é escrito</h2>
        <ul>{escrita}</ul>
        <h2 id="correcoes">Correções</h2>
        <p>{E(COMO_CORRECOES)}</p>
        <p><a class="btn btn-primary" href="{BASE}">Ver as edições &#8594;</a></p>
      </article>
"""
    return page(parts, f"{COMO_TITULO} | Guilherme Favaron", COMO_DESC, SITE + COMO, ld, body, data=COMO_ATUALIZADO)


def rss_date(d: str) -> str:
    x = date.fromisoformat(d)
    return f"{DIAS_RSS[x.weekday()]}, {x.day:02d} {MESES_RSS[x.month - 1]} {x.year} {HORA_UTC} +0000"


def rss_instante(q: str) -> str:
    """Um instante AAAA-MM-DDTHH:MM:SS-03:00 no formato RFC 822 do RSS, em UTC."""
    x = datetime.fromisoformat(q).astimezone(timezone.utc)
    return f"{DIAS_RSS[x.weekday()]}, {x.day:02d} {MESES_RSS[x.month - 1]} {x.year} {x:%H:%M:%S} +0000"


def rss_conteudo(e: dict) -> str:
    """O HTML do item no RSS (content:encoded): a abertura e os sinais completos, com as fontes."""
    return f'<p>{inline(e["abertura"])}</p>\n' + "".join(render_sinal(i, s) for i, s in enumerate(e["sinais"], 1))


def _x(s: str) -> str:
    return E(s, quote=False)


def com_sinais(eds: list[dict]) -> list[dict]:
    """As edições que entram no RSS e na busca: as que têm ao menos um sinal."""
    return [e for e in eds if e["sinais"]]


def render_rss(eds: list[dict]) -> str:
    """RSS 2.0 das edições mais recentes com sinal (edição sem sinal fica fora, como fica fora da busca). Sem relógio:
    lastBuildDate é o instante mais recente (publicação ou correção) entre os itens, ou o da edição mais nova quando
    nenhuma tem sinal (saída determinística)."""
    items, no_rss = [], com_sinais(eds)[:RSS_MAX]
    for e in no_rss:
        url = SITE + url_edicao(e)
        items.append(f"""    <item>
      <title>{_x(titulo_edicao(e))}</title>
      <link>{_x(url)}</link>
      <guid isPermaLink="true">{_x(url)}</guid>
      <pubDate>{rss_date(e['data'])}</pubDate>
      <dc:creator>{_x(PERSON_NOME)}</dc:creator>
      <description>{_x(e['resumo'])}</description>
      <content:encoded>{_x(rss_conteudo(e))}</content:encoded>
    </item>
""")
    ultimo = max((atualizado(e) for e in (no_rss or eds[:1])), key=datetime.fromisoformat)
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>{_x(NOME)}</title>
    <link>{SITE}{BASE}</link>
    <description>{_x(SUB)}</description>
    <language>pt-BR</language>
    <lastBuildDate>{rss_instante(ultimo)}</lastBuildDate>
    <atom:link href="{SITE}{RSS}" rel="self" type="application/rss+xml"/>
{''.join(items)}  </channel>
</rss>
"""


class _Ids(HTMLParser):
    """Os ids das tags de uma página (texto de <script> e <style> não vira tag no HTMLParser)."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.ids: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.ids += [v for k, v in attrs if k == "id" and v is not None]


def ids(html_text: str) -> list[str]:
    p = _Ids()
    p.feed(html_text)
    p.close()
    return p.ids


def build(dados: Path = DADOS, index: Path = COURSES_INDEX) -> dict[str, str]:
    """{caminho relativo a radar/: conteúdo}."""
    eds = carregar(dados)
    parts = shared_parts(index.read_text(encoding="utf-8"))
    pages = {"index.html": render_indice(parts, eds), "como-funciona/index.html": render_como(parts),
             "rss.xml": render_rss(eds)}
    for slug in INSCRICAO:
        pages[f"{slug}/index.html"] = render_inscricao(parts, slug, eds[0])
    for i, e in enumerate(eds):
        anterior = eds[i + 1] if i + 1 < len(eds) else None  # lista da mais nova para a mais antiga
        seguinte = eds[i - 1] if i > 0 else None
        pages[f"{e['data']}/index.html"] = render_edicao(parts, e, anterior, seguinte)
    for k, v in pages.items():
        vistos = ids(v) if k.endswith(".html") else []
        repetidos = sorted({x for x in vistos if vistos.count(x) > 1})
        if repetidos:
            raise BuildError(f"radar/{k}: id repetido na página: {', '.join(repetidos)} (âncora de sinal igual a um id do site?)")
    return pages


def existing(out: Path) -> dict[str, bytes]:
    """Bytes (não texto): um arquivo estranho que não é UTF-8 vira diferença no --check, não exceção."""
    if not out.is_dir():
        return {}
    return {p.relative_to(out).as_posix(): p.read_bytes() for p in sorted(out.rglob("*")) if p.is_file()}


def write_tree(out: Path, pages: dict[str, str]) -> None:
    """Grava tudo numa árvore temporária ao lado e só então troca pela atual: uma falha no meio deixa a árvore antiga
    intacta (nada de página apagada nem gravada pela metade)."""
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=f".{out.name}.novo-", dir=out.parent))
    umask = os.umask(0)
    os.umask(umask)
    tmp.chmod(0o777 & ~umask)  # mkdtemp cria 0700; a árvore final segue a umask, como um mkdir comum
    old = out.parent / f".{out.name}.velho-{os.getpid()}"
    try:
        for k, text in pages.items():
            p = tmp / k
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text, encoding="utf-8")
        if out.exists():
            shutil.rmtree(old, ignore_errors=True)
            out.rename(old)
        tmp.rename(out)
    except BaseException:
        if old.exists() and not out.exists():
            old.rename(out)
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    shutil.rmtree(old, ignore_errors=True)


def main(argv: list[str] | None = None, out: Path = OUT, **kw) -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    ap.add_argument("--check", action="store_true", help="só confere; falha se radar/ diferir do gerador")
    a = ap.parse_args(argv)
    try:
        pages = build(**kw)
        have = existing(out)
    except (BuildError, OSError) as e:
        print(f"build_radar: {e}", file=sys.stderr)
        return 1
    if a.check:
        want = {k: v.encode("utf-8") for k, v in pages.items()}
        diff = sorted(k for k in set(want) | set(have) if want.get(k) != have.get(k))
        if diff:
            print(f"build_radar: {len(diff)} arquivo(s) de radar/ diferente(s) do gerador "
                  f"(rode scripts/build_radar.py): {', '.join(diff[:5])}", file=sys.stderr)
            return 1
        print(f"build_radar: {len(pages)} arquivos iguais ao gerador")
        return 0
    try:
        write_tree(out, pages)
    except OSError as e:
        print(f"build_radar: {e}; a árvore anterior ficou como estava", file=sys.stderr)
        return 1
    print(f"build_radar: {len(pages)} arquivos em {out.relative_to(ROOT) if out.is_relative_to(ROOT) else out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
