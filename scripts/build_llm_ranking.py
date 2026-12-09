"""Gera no build o HTML do /ferramentas/llm-ranking/ a partir do snapshot dos rankings da Arena (issue #113).

A página tem um card por ranking da Arena (arena.ai, antiga LMArena): a pergunta que o ranking responde, uma frase que
explica o que ela mede e os 5 primeiros com pontos, intervalo de 95% e amostra. São os RANKINGS abaixo, em cinco grupos,
que um filtro no topo mostra um de cada vez (sem JavaScript, aparecem todos). Fontes:

- 19 rankings: o dataset oficial `lmarena-ai/leaderboard-dataset` no Hugging Face (CC BY 4.0), um par config/categoria
  por ranking (RANKINGS[i].config e .categoria). O Steering Index vem como taxa e o snapshot o converte para a escala de
  pontos que a Arena mostra (RANKINGS[i].ancora vale 1.000);
- o Alignment Index, que não está no dataset: o snapshot o lê da própria página da Arena.

O snapshot vem do repositório privado guifav/llm-ranking-data (arquivo arena-rankings-top5.json), gravado na KVM por
scripts/llm_ranking_snapshot.py; o build não chama fonte nenhuma nem guarda chave.

O template é ferramentas/llm-ranking/index.html, copiado para o _site pelo assemble_site.py. Cada bloco gerado entra no
lugar de um marcador <!--LLM:nome--> que aparece uma vez no template. O resultado é legível sem JavaScript e leva:

- a data mais recente entre os rankings na meta DATA_META, que o build_sitemaps.py usa como lastmod da página (o
  IndexNow só avisa quando algum ranking muda), e o JSON-LD (CollectionPage, ItemList, FAQPage, BreadcrumbList) com a
  mesma data em dateModified;
- a data em que a KVM conferiu a fonte (verificado_em), no topo, sem mexer no lastmod;
- empate técnico quando o intervalo de 95% de algum dos outros do top cruza o do 1º; a página não afirma ordem dentro
  do empate;
- aviso no card quando a fonte passa de PARADO_DIAS dias sem publicar;
- a versão do conteúdo (sha256 do snapshot) na meta VERSAO_META, que o llm_ranking_snapshot.py da KVM compara com o
  repositório de dados para pedir o deploy quando a página no ar está atrás.

Uso (depois do assemble_site.py, antes do build_sitemaps.py):
    python3 scripts/build_llm_ranking.py --snapshot _dados/llm-ranking/arena-rankings-top5.json [--site _site]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
from dataclasses import dataclass
from datetime import date, timedelta
from html import escape
from pathlib import Path

PAGE = "ferramentas/llm-ranking/index.html"
URL = "https://guifav.dev/ferramentas/llm-ranking/"
PERSON_ID = "https://guifav.dev/#person"
DATASET = "lmarena-ai/leaderboard-dataset"
DATASET_URL = "https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset"
LICENSE_URL = "https://creativecommons.org/licenses/by/4.0/"
ARENA = "https://arena.ai/leaderboard/"
ALINHAMENTO = "agent-alignment"
ALINHAMENTO_PESQUISA = "https://arena.ai/blog/ai-alignment-index"
DATA_META = "dados-publicados-em"
VERSAO_META = "dados-versao"  # sha256 de serializar(snapshot): o snapshot da KVM compara com o repositório de dados
SCHEMA = 3
TOP = 5
PARADO_DIAS = 21
MARKER = re.compile(r"<!--LLM:([a-z-]+)-->")
DATA_RE = re.compile(r"\d{4}-\d{2}-\d{2}")
CAMPOS = ("posicao", "modelo", "organizacao", "licenca", "nota", "inferior", "superior", "amostra")
PRECO = "Por que a página não mostra preço?"
PLANILHA = "planilha de custos de IA em produção"


@dataclass(frozen=True)
class Ranking:
    slug: str         # âncora do card na página e chave no snapshot; nunca mudar depois de publicado
    grupo: str
    nome: str         # nome oficial na Arena
    pergunta: str     # a pergunta da página da Arena, em português
    tarefa: str       # rótulo curto (tabela resumo, resumo rápido, perguntas frequentes)
    caminho: str      # arena.ai/leaderboard/<caminho>
    config: str | None  # config do dataset (None: lido da página da Arena)
    categoria: str
    explica: str = ""        # o que a pergunta mede, numa frase sem números (aparece no card e no JSON-LD)
    escala: str = "pontos"   # "pontos" (escala da Arena, estilo Elo) ou "indice" (0 a 100)
    amostra: str = "votos"   # "votos" ou "sessões"
    marca: str = "Arena"     # o que vai entre parênteses depois do nome na frase-resposta (perguntas frequentes)
    ancora: str | None = None  # Steering Index: o modelo que vale 1.000 pontos (o dataset traz a taxa; ver o snapshot)

    @property
    def url(self) -> str:
        return ARENA + self.caminho


GRUPOS = (
    ("agentes", "Agentes", "Modelos trabalhando como agentes: executam tarefas de várias etapas, usam ferramentas e "
                           "recebem correções. Os pontos vêm de sessões reais de usuários avaliadas pela Arena."),
    ("codigo", "Código", "Criar aplicações web a partir de um pedido em texto ou de uma imagem. Os pontos vêm de votos "
                         "às cegas entre duas aplicações geradas."),
    ("chat", "Chat", "Conversa, busca na internet, imagens e documentos. Os pontos vêm de votos às cegas entre dois "
                     "modelos anônimos."),
    ("imagem", "Imagem", "Gerar e editar imagens. Os pontos vêm de votos às cegas entre duas imagens."),
    ("video", "Vídeo", "Gerar e editar vídeos. Os pontos vêm de votos às cegas entre dois vídeos."),
)

_S = "sessões"
ANCORA_STEERING = "Gemini 3.7 Flash (High)"
RANKINGS = (
    Ranking("agent", "agentes", "Agent Arena Index", "Qual é o melhor modelo para agentes?", "Agentes (índice geral)",
            "agent", "agent_capability", "overall", amostra=_S,
            explica="Junta todas as sessões reais do modo agente da Arena, em programação, conversa e trabalho, num "
                    "índice só."),
    Ranking("agent-code", "agentes", "Coding Index", "Qual agente é o melhor em programação de verdade?",
            "Programação com agente", "agent/code", "agent_capability", "code", amostra=_S,
            explica="Só as sessões de programação: escrever, rodar e depurar código ao longo da sessão."),
    Ranking("agent-work", "agentes", "Work Index",
            "Qual modelo é o melhor em análise, pesquisa e trabalho do conhecimento?",
            "Análise e trabalho do conhecimento", "agent/work", "agent_capability", "work", amostra=_S,
            explica="Só as sessões de trabalho do conhecimento: pesquisa, redação de documentos e tarefas de várias "
                    "etapas."),
    Ranking("agent-chat", "agentes", "Chat Index", "Qual é o melhor modelo para chat com agente?", "Chat com agente",
            "agent/chat", "agent_capability", "chat", amostra=_S,
            explica="Só as sessões de conversa aberta, com idas e vindas até resolver um problema."),
    Ranking("agent-task-feedback", "agentes", "Task Outcome Index", "Qual modelo conclui melhor as tarefas pedidas?",
            "Concluir tarefas", "agent/task-feedback", "agent_task_outcome", "overall", amostra=_S,
            explica="Combina se o agente concluiu a tarefa com o que o usuário disse do resultado, elogio ou "
                    "reclamação."),
    Ranking("agent-steerability", "agentes", "Steering Index", "Qual modelo segue melhor as correções do usuário?",
            "Aceitar correções", "agent/steerability", "agent_steerability", "overall", amostra=_S,
            ancora=ANCORA_STEERING,
            explica="A cada correção do usuário no meio da sessão, verifica se o agente mudou o rumo como foi pedido."),
    Ranking("agent-tool-efficiency", "agentes", "Tool Use Index",
            "Qual modelo usa melhor ferramentas externas (tool use)?", "Usar ferramentas", "agent/tool-efficiency",
            "agent_tool_efficiency", "overall", amostra=_S,
            explica="Mede se o agente roda comandos no terminal sem falhar."),
    Ranking(ALINHAMENTO, "agentes", "Alignment Index",
            "Qual agente respeita melhor a sua intenção e relata o que fez com honestidade?",
            "Alinhamento e honestidade", "agent/alignment", None, "overall", escala="indice", amostra=_S,
            explica="Conta ações feitas sem autorização, distorções do que o usuário pediu, forneceu ou disse e "
                    "tarefas dadas como prontas sem estar."),
    Ranking("code-webdev", "codigo", "Code Arena | WebDev", "Qual modelo cria melhor aplicações web?",
            "Criar aplicação web", "code/webdev", "webdev", "overall",
            explica="O usuário pede uma aplicação web, como um site, um jogo ou um painel, e vota na melhor entre duas "
                    "versões geradas."),
    Ranking("code-image-to-webdev", "codigo", "Code Arena | Image-to-WebDev",
            "Qual modelo cria melhor aplicações web a partir de uma imagem?", "Aplicação web a partir de imagem",
            "code/image-to-webdev", "webdev", "image_to_webdev",
            explica="O pedido parte de uma imagem, como uma captura de tela ou um design, que precisa virar código "
                    "funcionando."),
    Ranking("chat-text", "chat", "Text Arena", "Qual modelo é o melhor para conversas do dia a dia?",
            "Conversa do dia a dia", "chat/text", "text_style_control", "overall", marca="antiga LMArena",
            explica="O ranking que ficou conhecido como LMArena: dois modelos anônimos respondem ao mesmo pedido e o "
                    "usuário vota na melhor resposta."),
    Ranking("chat-search", "chat", "Search Arena", "Qual modelo é o melhor em busca na internet?", "Busca na internet",
            "chat/search", "search", "overall",
            explica="Modelos com acesso à internet: o voto vai para a resposta mais correta e com as melhores fontes."),
    Ranking("chat-vision", "chat", "Vision Arena", "Qual é o melhor modelo para entender imagens?", "Entender imagens",
            "chat/vision", "vision_style_control", "overall",
            explica="Pedidos que trazem uma imagem: ler texto, interpretar diagramas, descrever cenas e outras tarefas "
                    "visuais."),
    Ranking("chat-document", "chat", "Document Arena", "Qual modelo analisa melhor documentos?", "Analisar documentos",
            "chat/document", "document", "overall",
            explica="Perguntas sobre documentos longos, como contratos, PDFs e relatórios."),
    Ranking("image-text-to-image", "imagem", "Text-to-Image Arena", "Qual é o melhor modelo para gerar imagens?",
            "Gerar imagem", "image/text-to-image", "text_to_image", "overall",
            explica="Gerar uma imagem a partir de um texto, em estilos como foto realista, arte, anime, retrato e "
                    "design de produto."),
    Ranking("image-image-edit-single-image", "imagem", "Image Edit Arena",
            "Qual é o melhor modelo para editar uma imagem?", "Editar uma imagem", "image/image-edit/single-image",
            "image_edit", "overall",
            explica="Editar uma imagem pronta: retocar, mudar o estilo ou limpar elementos."),
    Ranking("image-image-edit-multi-image", "imagem", "Multi-Image Edit Arena",
            "Qual é o melhor modelo para editar várias imagens juntas?", "Editar várias imagens",
            "image/image-edit/multi-image", "image_edit", "multi_image_edit",
            explica="Editar várias imagens de uma vez, mantendo a consistência entre elas."),
    Ranking("video-text-to-video", "video", "Text-to-Video Arena", "Qual é o melhor modelo para gerar vídeos?",
            "Gerar vídeo", "video/text-to-video", "text_to_video", "overall",
            explica="Gerar um vídeo a partir de um texto; contam o movimento, o realismo e a fidelidade ao pedido."),
    Ranking("video-image-to-video", "video", "Image-to-Video Arena", "Qual modelo transforma melhor uma imagem em vídeo?",
            "Transformar imagem em vídeo", "video/image-to-video", "image_to_video", "overall",
            explica="Dar movimento a uma imagem parada, com consistência e realismo."),
    Ranking("video-video-edit", "video", "Video Edit Arena", "Qual modelo edita melhor vídeos?", "Editar vídeo",
            "video/video-edit", "video_edit", "overall",
            explica="Editar um vídeo existente: cortes, efeitos e consistência entre as cenas."),
)
POR_SLUG = {r.slug: r for r in RANKINGS}

# Organizações como a fonte grafa (minúsculas no dataset) -> nome na página. Uma que não está aqui sai como veio.
ORGS = {"anthropic": "Anthropic", "google": "Google", "openai": "OpenAI", "amazon": "Amazon", "alibaba": "Alibaba",
        "meta": "Meta", "moonshot": "Moonshot", "xai": "xAI", "deepseek": "DeepSeek", "minimax": "MiniMax",
        "bytedance": "ByteDance", "mistral": "Mistral", "nvidia": "NVIDIA", "tencent": "Tencent", "zai": "Z.ai",
        "xiaomi": "Xiaomi", "kling": "Kling", "microsoft-ai": "Microsoft AI"}
DO = {"Google", "Alibaba"}  # "do Google"; o resto, "da Anthropic", "da OpenAI"
# Sufixos de nível de esforço: viram etiqueta. Outro parêntese ("720p", "High, 20260813") fica no nome.
ESFORCOS = {"Max", "xHigh", "High", "Medium", "Low", "Minimal", "Thinking"}
# Licenças que a fonte usa, comparadas sem caixa (lista fechada, como no main: valor novo falha no snapshot e no build,
# para alguém decidir se é de pesos abertos; o último dado bom fica no ar e o wrapper da KVM manda o alerta).
# Só ABERTAS conta como pesos abertos na FAQ; FECHADAS e SEM_INFORMACAO, não.
FECHADAS = {"proprietary"}
SEM_INFORMACAO = {"", "other"}  # vazio: a fonte não informa (o Alignment Index não traz licença)
ABERTAS = {s.lower() for s in (
    "AI2 ImpACT Low-risk", "Apache 2.0", "Apache-2.0", "CC-BY-NC-4.0", "CC-BY-NC-SA-4.0", "DBRX LICENSE", "DeepSeek",
    "DeepSeek License", "Falcon-180B TII License", "Gemma", "Gemma license", "Jamba Open", "Kimi K3 license",
    "Kimi K3.1 Pro License", "Llama", "Llama 2 Community", "Llama 3 Community", "Llama 3.1", "Llama 3.1 Community",
    "Llama 3.2", "Llama 4", "Llama-3.3", "MiniMax Community License", "minimax-h3-community-license-agreement",
    "Mistral Research", "MIT", "Modified MIT", "MRL", "NexusFlow", "Non-commercial", "Nvidia", "Nvidia Open",
    "Nvidia Open Model", "NVIDIA Open Model", "OpenMDW-1.1", "Qianwen LICENSE", "Qwen", "tencent-hunyuan-community",
    "Yi License",
)}
LICENCAS = FECHADAS | SEM_INFORMACAO | ABERTAS


class RankingError(Exception):
    """Snapshot inválido ou template sem os marcadores esperados."""


# ---------------------------------------------------------------- validação


def _dia(s, campo: str) -> date:
    if not isinstance(s, str) or not DATA_RE.fullmatch(s):
        raise RankingError(f"{campo}: data fora do formato AAAA-MM-DD: {s!r}")
    try:
        return date.fromisoformat(s)
    except ValueError as e:
        raise RankingError(f"{campo}: data inválida: {s!r}") from e


def _num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def validar_top(top, onde: str) -> None:
    """Os TOP primeiros de um ranking: posições 1..TOP em ordem, nota dentro do intervalo e sem subir, amostra inteira."""
    if not isinstance(top, list) or len(top) != TOP:
        raise RankingError(f"{onde}: esperava {TOP} modelos")
    nomes = set()
    for i, m in enumerate(top, 1):
        if not isinstance(m, dict) or set(m) != set(CAMPOS):
            raise RankingError(f"{onde}[{i}]: campos {sorted(m) if isinstance(m, dict) else m!r}, esperado {list(CAMPOS)}")
        if type(m["posicao"]) is not int or m["posicao"] != i:
            raise RankingError(f"{onde}[{i}]: posição {m['posicao']!r} fora da ordem 1..{TOP}")
        if not isinstance(m["modelo"], str) or not m["modelo"].strip():
            raise RankingError(f"{onde}[{i}]: modelo sem nome")
        if m["modelo"] in nomes:
            raise RankingError(f"{onde}[{i}]: modelo repetido {m['modelo']!r}")
        nomes.add(m["modelo"])
        if not isinstance(m["organizacao"], str) or not isinstance(m["licenca"], str):
            raise RankingError(f"{onde}[{i}]: organização ou licença inválida")
        if _licenca(m) not in LICENCAS:
            raise RankingError(f"{onde}[{i}]: licença desconhecida {m['licenca']!r} (classifique em build_llm_ranking.py)")
        if not all(_num(m[k]) for k in ("nota", "inferior", "superior")):
            raise RankingError(f"{onde}[{i}]: nota ou intervalo não numérico")
        if not m["inferior"] <= m["nota"] <= m["superior"]:
            raise RankingError(f"{onde}[{i}]: nota fora do intervalo")
        if i > 1 and m["nota"] > top[i - 2]["nota"]:
            raise RankingError(f"{onde}[{i}]: nota maior que a da posição anterior")
        if type(m["amostra"]) is not int or m["amostra"] < 0:
            raise RankingError(f"{onde}[{i}]: amostra inválida")


def validar(snap, hoje: date | None = None) -> dict:
    """Confere o snapshot inteiro e devolve-o. Qualquer desvio é erro: a página não sai com dado duvidoso."""
    hoje = hoje or date.today()
    if not isinstance(snap, dict) or set(snap) != {"schema", "verificado_em", "rankings"}:
        raise RankingError(f"snapshot com campos {sorted(snap) if isinstance(snap, dict) else snap!r}, esperado "
                           "['rankings', 'schema', 'verificado_em']")
    if type(snap["schema"]) is not int or snap["schema"] != SCHEMA:
        raise RankingError(f"schema {snap['schema']!r}, esperado {SCHEMA}")
    ver = _dia(snap["verificado_em"], "verificado_em")
    if ver > hoje + timedelta(days=1):
        raise RankingError(f"verificado_em {ver} no futuro")
    rk = snap["rankings"]
    if not isinstance(rk, dict) or set(rk) != set(POR_SLUG):
        faltam = sorted(set(POR_SLUG) - set(rk)) if isinstance(rk, dict) else sorted(POR_SLUG)
        sobram = sorted(set(rk) - set(POR_SLUG)) if isinstance(rk, dict) else []
        raise RankingError(f"rankings: faltam {faltam}, sobram {sobram}")
    for slug, r in rk.items():
        validar_ranking(slug, r, ver)
    return snap


def validar_ranking(slug: str, r, ver: date) -> None:
    """Um ranking do snapshot, conferido contra o dia da conferência (o snapshot também usa isto antes de aceitar um
    Alignment Index novo, para que um dado ruim caia no reaproveitamento do anterior, e não na falha da rodada)."""
    if not isinstance(r, dict) or set(r) != {"publicacao", "total", "top"}:
        raise RankingError(f"rankings.{slug}: esperado {{publicacao, total, top}}")
    pub = _dia(r["publicacao"], f"rankings.{slug}.publicacao")
    # Folga de 1 dia: a data da fonte não é a de Brasília (uma publicação com a data de amanhã é normal).
    if pub > ver + timedelta(days=1):
        raise RankingError(f"rankings.{slug}.publicacao {pub} mais de 1 dia depois da conferência {ver}")
    if type(r["total"]) is not int or r["total"] < TOP:
        raise RankingError(f"rankings.{slug}.total inválido: {r['total']!r}")
    validar_top(r["top"], f"rankings.{slug}.top")
    rk = POR_SLUG.get(slug)
    if rk and rk.escala == "indice" and not all(0 <= m["inferior"] and m["superior"] <= 100 for m in r["top"]):
        raise RankingError(f"rankings.{slug}.top: índice ou intervalo fora de 0 a 100")


# ---------------------------------------------------------------- cálculos


def sobrepoe(a: dict, b: dict) -> bool:
    return a["inferior"] <= b["superior"] and b["inferior"] <= a["superior"]


def empatados(top: list[dict]) -> list[dict]:
    """O 1º e os do top cujo intervalo cruza o dele; lista vazia quando o 1º lidera sem empate."""
    e = [m for m in top[1:] if sobrepoe(m, top[0])]
    return [top[0], *e] if e else []


def publicacao_mais_recente(snap: dict) -> date:
    return max(date.fromisoformat(r["publicacao"]) for r in snap["rankings"].values())


def _licenca(m: dict) -> str:
    return m["licenca"].strip().lower()


def aberto(m: dict) -> bool:
    return _licenca(m) in ABERTAS


# ---------------------------------------------------------------- formatação


def _n(x: float) -> str:
    """Inteiro arredondado (meio para cima), com ponto de milhar."""
    return f"{math.floor(x + 0.5):,}".replace(",", ".")


def _d1(x: float) -> str:
    """Uma casa decimal com vírgula (escala de 0 a 100)."""
    return f"{math.floor(x * 10 + 0.5) / 10:.1f}".replace(".", ",")


def nota(rk: Ranking, x: float) -> str:
    return _d1(x) if rk.escala == "indice" else _n(x)


def intervalo(rk: Ranking, m: dict) -> str:
    return f"{nota(rk, m['inferior'])} a {nota(rk, m['superior'])}"


def nome_e_esforco(modelo: str) -> tuple[str, str]:
    mo = re.fullmatch(r"(.*?)\s*\(([^()]*)\)", modelo)
    if mo and mo.group(2) in ESFORCOS:
        return mo.group(1), mo.group(2)
    return modelo, ""


def org(m: dict) -> str:
    o = m["organizacao"].strip()
    return ORGS.get(o.lower(), o) if o else ""


def de_org(m: dict) -> str:
    """", da Anthropic" / ", do Google" / "" quando a fonte não informa."""
    o = org(m)
    return f", {'do' if o in DO else 'da'} {o}" if o else ""


def sujeito(m: dict) -> tuple[str, str]:
    """O modelo e o que vem antes do verbo: ", da Anthropic," quando há organização; nada quando não há (sem vírgula
    entre sujeito e verbo)."""
    return m["modelo"], (de_org(m) + ",") if org(m) else ""


def _lista(itens: list[str]) -> str:
    """"a; e b" / "a; b; e c": itens que já têm vírgula por dentro."""
    return "; ".join(itens[:-1]) + "; e " + itens[-1]


def data_br(d: date) -> str:
    return f"{d.day:02d}/{d.month:02d}/{d.year}"


def unidade(rk: Ranking) -> str:
    return "pontos, numa escala de 0 a 100" if rk.escala == "indice" else "pontos"


# ---------------------------------------------------------------- texto (a mesma frase vai para o HTML e o JSON-LD)


class Texto:
    """Trechos de texto, alguns em negrito: o HTML (escapado, com <strong>) e o texto puro saem da mesma fonte."""

    def __init__(self):
        self.partes: list[tuple[str, bool]] = []

    def __call__(self, s: str, negrito: bool = False) -> "Texto":
        self.partes.append((s, negrito))
        return self

    def html(self) -> str:
        return "".join(f"<strong>{escape(s)}</strong>" if b else escape(s) for s, b in self.partes)

    def puro(self) -> str:
        return "".join(s for s, _ in self.partes)


def _amostra(rk: Ranking, m: dict) -> str:
    return f"{_n(m['amostra'])} {rk.amostra}"


def _com_nota(rk: Ranking, m: dict) -> str:
    return f"{nota(rk, m['nota'])} {unidade(rk)} (intervalo de 95%: {intervalo(rk, m)}; {_amostra(rk, m)})"


def resposta(rk: Ranking, r: dict) -> Texto:
    """Frase-resposta autocontida (ranking, data, modelo, organização, pontos, intervalo, amostra e total). Desde a
    revisão do Gui de 09/12/2026 ela não vai mais no card (repetia a tabela); só nas perguntas frequentes."""
    top, emp = r["top"], empatados(r["top"])
    t = Texto()(f"No {rk.nome} ({rk.marca}, dados de {data_br(date.fromisoformat(r['publicacao']))}), ")
    total = f"entre {r['total']} modelos"
    lider = top[0]
    nome, aposto = sujeito(lider)
    if not emp:
        dif = nota(rk, lider["nota"] - top[1]["nota"])
        return t(nome, True)(f"{aposto} lidera sem empate com {_com_nota(rk, lider)}, {dif} à frente do 2º, {total}.")
    t("há ")("empate técnico", True)(f" entre {_quem(emp)}: ")
    t(_lista([f"{m['modelo']}{de_org(m)}, com {_com_nota(rk, m)}" for m in emp]))
    return t(f". As margens de erro se cruzam, então a ordem entre eles não é conclusiva ({total}).")


def _quem(emp: list[dict]) -> str:
    """"os 2 primeiros", "os 3 primeiros" ou "o 1º e o 3º" (o 3º cruza o 1º e o 2º não): pelas posições empatadas."""
    pos = [m["posicao"] for m in emp]
    if pos == list(range(1, len(pos) + 1)):
        return f"os {len(pos)} primeiros"
    return ", ".join(f"o {p}º" for p in pos[:-1]) + f" e o {pos[-1]}º"


def _lider_curto(r: dict) -> str:
    """"Claude Fable 5.2 (Max) lidera sem empate" / "X e Y empatam" / "X, Y e Z empatam"."""
    emp = empatados(r["top"])
    if not emp:
        return f"{r['top'][0]['modelo']} lidera sem empate"
    nomes = [m["modelo"] for m in emp]
    return ", ".join(nomes[:-1]) + " e " + nomes[-1] + " empatam"


def faq(snap: dict) -> list[tuple[str, Texto]]:
    """As perguntas frequentes: o texto visível e o do FAQPage saem daqui (o JSON-LD espelha a página)."""
    rk = snap["rankings"]
    rec = data_br(publicacao_mais_recente(snap))
    n_emp = sum(1 for r in rk.values() if empatados(r["top"]))
    partes = [f"{POR_SLUG[s].tarefa.lower()}, {_lider_curto(rk[s])}" for s in
              ("agent", "agent-code", "code-webdev", "chat-text", "image-text-to-image", "video-text-to-video")]
    melhor = Texto()(f"Não há um vencedor único: o líder muda com a tarefa. Nos dados da Arena publicados até {rec}: "
                     + "; ".join(partes) + ".")
    programar = Texto()(resposta(POR_SLUG["agent-code"], rk["agent-code"]).puro() + " " +
                        resposta(POR_SLUG["code-webdev"], rk["code-webdev"]).puro())
    abertos: dict[str, list] = {}  # modelo -> [(modelo, ranking)], na ordem dos rankings: um modelo conta uma vez
    for r in RANKINGS:
        for m in rk[r.slug]["top"]:
            if aberto(m):
                abertos.setdefault(m["modelo"], []).append((m, r))
    lista = "; ".join(f"{v[0][0]['modelo']} ({v[0][0]['licenca']}), "
                      + _e([f"{m['posicao']}º em {r.tarefa.lower()}" for m, r in v]) for v in abertos.values())
    if len(abertos) == 1:
        pesos = Texto()(f"Só um. Nos {len(RANKINGS)} rankings, o único modelo entre os 5 primeiros com licença aberta "
                        f"informada pela fonte é {lista}. Nem toda licença aberta permite uso comercial.")
    elif abertos:
        pesos = Texto()(f"Poucos. Nos {len(RANKINGS)} rankings, os modelos entre os 5 primeiros com licença aberta informada pela fonte "
                        f"são: {lista}. Nem toda licença aberta permite uso comercial.")
    else:
        pesos = Texto()(f"Não. Nos {len(RANKINGS)} rankings, todos os modelos entre os 5 primeiros têm licença proprietária ou "
                        "não informada.")
    return [
        ("A LMArena mudou de nome?", Texto()(
            "Sim. A Chatbot Arena passou a se chamar LMArena em 2024 e, em 28 de janeiro de 2026, virou Arena, no "
            "endereço arena.ai. Os rankings desta página são os da Arena.")),
        ("Qual é o melhor modelo de IA hoje?", melhor),
        ("Qual é a melhor IA para programar?", programar),
        ("O que significa empate técnico?", Texto()(
            "Quando os intervalos de 95% de dois modelos se cruzam, a diferença de pontos pode ser ruído da amostra, e "
            f"não superioridade real. Hoje, {n_emp} dos {len(RANKINGS)} rankings têm empate técnico no 1º lugar.")),
        ("O que significam Max, xHigh, High e Medium nos nomes dos modelos?", Texto()(
            "Indicam o nível de esforço de raciocínio usado na avaliação. Mais esforço costuma aumentar os pontos, mas "
            "também o tempo de resposta e o custo em produção.")),
        ("Por que cada card tem uma data diferente?", Texto()(
            "A Arena publica cada ranking na sua própria cadência. A página mostra a data de publicação de cada um e "
            "confere a fonte todos os dias.")),
        ("Os rankings medem o desempenho em português?", Texto()(
            "Não. A fonte tem recortes por idioma, como espanhol, francês e alemão, mas não tem recorte de português. "
            "Use o ranking para escolher os finalistas e teste-os com os seus próprios pedidos em português.")),
        ("Há modelos de pesos abertos entre os 5 primeiros?", pesos),
        (PRECO, Texto()(
            "Porque a Arena mede preferência e desempenho, não custo, e o custo real depende do volume, do tamanho do "
            f"contexto e da infraestrutura. Para fazer essa conta, use a {PLANILHA} do site.")),
    ]


# ---------------------------------------------------------------- blocos


def serializar(snap: dict) -> str:
    """Forma canônica do snapshot: é o que o llm_ranking_snapshot.py grava no repositório de dados."""
    return json.dumps(snap, ensure_ascii=False, indent=1, sort_keys=True) + "\n"


def versao(snap: dict) -> str:
    """Versão do conteúdo dos dados: sha256 da forma canônica. Muda com qualquer mudança no snapshot, inclusive a
    conferência do dia; o snapshot da KVM a compara com a da página no ar para pedir o deploy."""
    return hashlib.sha256(serializar(snap).encode("utf-8")).hexdigest()


def bloco_meta(snap: dict) -> str:
    return (f'<meta name="{DATA_META}" content="{publicacao_mais_recente(snap).isoformat()}">\n  '
            f'<meta name="{VERSAO_META}" content="{versao(snap)}">')


def bloco_jsonld(snap: dict) -> str:
    pub = publicacao_mais_recente(snap).isoformat()
    itens = [{"@type": "ListItem", "position": i, "url": f"{URL}#{r.slug}", "name": f"{r.nome}: {r.pergunta}",
              "description": r.explica} for i, r in enumerate(RANKINGS, 1)]
    perguntas = [{"@type": "Question", "name": q, "acceptedAnswer": {"@type": "Answer", "text": a.puro()}}
                 for q, a in faq(snap)]
    doc = {
        "@context": "https://schema.org",
        "@graph": [
            {
                "@type": "CollectionPage",
                "@id": URL + "#webpage",
                "url": URL,
                "name": "Ranking de LLMs da Arena (LMArena): melhor IA por tarefa",
                "inLanguage": "pt-BR",
                "dateModified": pub,
                "author": {"@id": PERSON_ID},
                "mainEntity": {"@id": URL + "#rankings"},
                "isBasedOn": [
                    {
                        "@type": "Dataset",
                        "name": "Arena Leaderboard Dataset",
                        "description": "Conjunto de dados público de rankings e avaliações comparativas de modelos de linguagem e IA da Arena (antiga LMArena), publicado sob licença CC BY 4.0.",
                        "url": DATASET_URL,
                        "license": LICENSE_URL,
                        "creator": {"@type": "Organization", "name": "Arena",
                                    "alternateName": ["LMArena", "LM Arena", "Chatbot Arena"], "url": "https://arena.ai/"},
                    },
                    {"@type": "WebPage", "name": "Arena Alignment Index", "url": POR_SLUG[ALINHAMENTO].url},
                ],
            },
            {"@type": "ItemList", "@id": URL + "#rankings",
             "name": f"Os {len(RANKINGS)} rankings de LLMs e modelos de IA da Arena", "numberOfItems": len(itens),
             "itemListElement": itens},
            {"@type": "FAQPage", "@id": URL + "#faq", "mainEntity": perguntas},
            {
                "@type": "BreadcrumbList",
                "itemListElement": [
                    {"@type": "ListItem", "position": 1, "name": "Guilherme Favaron", "item": "https://guifav.dev/"},
                    {"@type": "ListItem", "position": 2, "name": "Ferramentas", "item": "https://guifav.dev/ferramentas/"},
                    {"@type": "ListItem", "position": 3, "name": "Ranking de LLMs", "item": URL},
                ],
            },
        ],
    }
    txt = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    return f'<script type="application/ld+json">{txt}</script>'


def bloco_datas(snap: dict) -> str:
    """O topo: a publicação mais recente da fonte e o dia em que a KVM a conferiu."""
    pub = publicacao_mais_recente(snap)
    ver = date.fromisoformat(snap["verificado_em"])
    return (f'última publicação da fonte: <time datetime="{pub.isoformat()}">{data_br(pub)}</time> · conferido em '
            f'<time datetime="{ver.isoformat()}">{data_br(ver)}</time>')


def _resumo_grupo(rks: list[Ranking], snap: dict) -> str:
    rk = snap["rankings"]
    lideres = [nome_e_esforco(rk[r.slug]["top"][0]["modelo"])[0] for r in rks]
    n_emp = sum(1 for r in rks if empatados(rk[r.slug]["top"]))
    contagem = {n: lideres.count(n) for n in lideres}
    dom = max(contagem, key=lambda n: (contagem[n], -lideres.index(n)))
    k, n = contagem[dom], len(rks)
    if k == n:
        frase = f"{dom} em 1º nos {n}" if n > 1 else f"{dom} em 1º"
    elif k > 1:
        outros = [x for i, x in enumerate(lideres) if x != dom and x not in lideres[:i]]
        frase = f"{dom} em 1º em {k} de {n} ({'o outro' if len(outros) == 1 else 'os outros'}: {', '.join(outros)})"
    else:
        frase = "; ".join(f"{x} em {r.tarefa.lower()}" for x, r in zip(lideres, rks))
    if n_emp:
        frase += f"; {n_emp} de {n} com empate técnico" if n > 1 else ", em empate técnico"
    return escape(frase) + "."


def bloco_resumo(snap: dict) -> str:
    lis = []
    for g, titulo, _ in GRUPOS:
        rks = [r for r in RANKINGS if r.grupo == g]
        lis.append(f'<li><a href="#{g}">{titulo}</a>: {_resumo_grupo(rks, snap)}</li>')
    return "\n".join(lis)


def card(rk: Ranking, r: dict, ver: date) -> str:
    top = r["top"]
    emp = {m["modelo"] for m in empatados(top)}
    linhas = []
    for m in top:
        nome, esf = nome_e_esforco(m["modelo"])
        etq = f' <span class="lc-esf">{escape(esf)}</span>' if esf else ""
        o = f'<span class="lc-org">{escape(org(m))}</span>' if org(m) else ""
        tag = ' <span class="lc-emp">empate</span>' if m["modelo"] in emp else ""
        linhas.append(f'<tr><td class="lc-pos">{m["posicao"]}º{tag}</td><td class="lc-mod">{escape(nome)}{etq}{o}</td>'
                      f'<td class="lc-pts">{nota(rk, m["nota"])} <span class="lc-ic">{intervalo(rk, m)}</span></td>'
                      f'<td class="lc-n">{_n(m["amostra"])}</td></tr>')
    obs = ""
    if rk.slug == ALINHAMENTO:
        obs = ('<p class="lc-obs">Aqui os pontos vão de 0 a 100, e não seguem a escala dos outros cards. Índice '
               'preliminar, citado da página da Arena (não faz parte do dataset aberto); veja a '
               f'<a href="{ALINHAMENTO_PESQUISA}" rel="noopener">pesquisa da Arena</a>.</p>\n')
    pub = date.fromisoformat(r["publicacao"])
    dias = (ver - pub).days
    parado = (f'<p class="lc-parado">Sem nova publicação da Arena desde {data_br(pub)} ({dias} dias).</p>\n'
              if dias > PARADO_DIAS else "")
    selo = ' <span class="lc-selo">Preliminar</span>' if rk.slug == ALINHAMENTO else ""
    return (f'<article class="lc" id="{rk.slug}">\n'
            f'<p class="lc-head"><span class="lc-arena">{escape(rk.nome)}</span>{selo} · '
            f'<time datetime="{pub.isoformat()}">{data_br(pub)}</time> · {r["total"]} modelos</p>\n'
            f'<h3 class="lc-q"><a href="#{rk.slug}">{escape(rk.pergunta)}</a></h3>\n'
            f'<p class="lc-explica">{escape(rk.explica)}</p>\n'
            f'<table class="lc-top"><thead><tr><th scope="col">Posição</th><th scope="col">Modelo</th>'
            f'<th scope="col" class="lc-pts">Pontos (IC 95%)</th>'
            f'<th scope="col" class="lc-n">{rk.amostra.capitalize()}</th></tr></thead>\n'
            f'<tbody>{"".join(linhas)}</tbody></table>\n'
            f"{obs}{parado}"
            f"</article>")


def bloco_grupos(snap: dict) -> str:
    ver = date.fromisoformat(snap["verificado_em"])
    secs = []
    for g, titulo, intro in GRUPOS:
        cards = "\n".join(card(r, snap["rankings"][r.slug], ver) for r in RANKINGS if r.grupo == g)
        secs.append(f'<section class="lc-grupo" id="{g}">\n<h2>{titulo}</h2>\n<p class="section-intro">{escape(intro)}'
                    f'</p>\n<div class="lc-grid">\n{cards}\n</div>\n</section>')
    return "\n\n".join(secs)


def bloco_tabela(snap: dict) -> str:
    rk = snap["rankings"]
    linhas = []
    titulos = {g: t for g, t, _ in GRUPOS}
    for r in RANKINGS:
        d = rk[r.slug]
        lider = d["top"][0]
        emp = empatados(d["top"])
        quem = escape(lider["modelo"]) + (f'<span class="rs-org">{escape(org(lider))}</span>' if org(lider) else "")
        if emp:
            quem += ('<span class="rs-emp">empate técnico com ' + escape(_e([m["modelo"] for m in emp[1:]]))
                     + "</span>")
        pts = f'{nota(r, lider["nota"])} <span class="lc-ic">{intervalo(r, lider)}</span>'
        pub = date.fromisoformat(d["publicacao"])
        linhas.append(f'<tr><td class="rs-g">{titulos[r.grupo]}</td><th scope="row"><a href="#{r.slug}">'
                      f'{escape(r.tarefa)}</a><span class="rs-org">{escape(r.nome)}</span></th><td>{quem}</td>'
                      f'<td class="lc-pts">{pts}</td><td><time datetime="{pub.isoformat()}">{data_br(pub)}</time></td></tr>')
    n_emp = sum(1 for d in rk.values() if empatados(d["top"]))
    return (f'<p class="section-intro">Só o 1º colocado de cada ranking, para comparar as {len(RANKINGS)} tarefas de '
            f"uma vez. Em {n_emp} dos {len(RANKINGS)} rankings o 1º está em empate técnico: a diferença para algum dos "
            f'outros 4 do top 5 fica dentro da margem de erro.</p>\n<div class="tabela" role="region" '
            f'aria-label="Os líderes dos {len(RANKINGS)} rankings" tabindex="0"><table class="rs"><caption>O 1º '
            f"colocado de cada um dos {len(RANKINGS)} rankings da Arena, com os pontos, o intervalo de 95% e a data dos "
            'dados</caption><thead><tr><th scope="col" class="rs-g">Grupo</th><th scope="col">Tarefa</th>'
            '<th scope="col">1º colocado</th><th scope="col">Pontos (IC 95%)</th><th scope="col">Dados de</th></tr>'
            "</thead>\n<tbody>\n" + "\n".join(linhas) + "\n</tbody></table></div>")


def _e(nomes: list[str]) -> str:
    """"a" / "a e b" / "a, b e c"."""
    return nomes[0] if len(nomes) == 1 else ", ".join(nomes[:-1]) + " e " + nomes[-1]


def bloco_faq(snap: dict) -> str:
    out = []
    for q, a in faq(snap):
        html = a.html()
        if q == PRECO:
            html = html.replace(PLANILHA, f'<a href="/ferramentas/planilha-custos-ia/">{PLANILHA}</a>', 1)
        out.append(f"<h3>{escape(q)}</h3>\n<p>{html}</p>")
    return "\n".join(out)


def blocos(snap: dict) -> dict[str, str]:
    return {
        "meta": bloco_meta(snap),
        "jsonld": bloco_jsonld(snap),
        "datas": bloco_datas(snap),
        "resumo": bloco_resumo(snap),
        "grupos": bloco_grupos(snap),
        "tabela": bloco_tabela(snap),
        "faq": bloco_faq(snap),
    }


def render(template: str, snap: dict) -> str:
    """Troca cada marcador pelo bloco. Marcador faltando, repetido ou desconhecido é erro."""
    bl = blocos(snap)
    achados = MARKER.findall(template)
    faltam = [k for k in bl if achados.count(k) != 1]
    sobram = sorted(set(achados) - set(bl))
    if faltam or sobram:
        raise RankingError(f"template: marcadores que não aparecem uma vez: {faltam}; desconhecidos: {sobram}")
    return MARKER.sub(lambda mo: bl[mo.group(1)], template)


def build(snapshot: Path, site: Path, hoje: date | None = None) -> tuple[int, str]:
    try:
        snap = json.loads(snapshot.read_text(encoding="utf-8"))
    except FileNotFoundError as e:
        raise RankingError(f"snapshot não encontrado: {snapshot} (o checkout do guifav/llm-ranking-data falhou?)") from e
    except json.JSONDecodeError as e:
        raise RankingError(f"snapshot não é JSON válido: {e}") from e
    validar(snap, hoje)
    page = site / PAGE
    if not page.is_file():
        raise RankingError(f"{page} não existe: rode o assemble_site.py antes")
    page.write_text(render(page.read_text(encoding="utf-8"), snap), encoding="utf-8")
    return len(snap["rankings"]), publicacao_mais_recente(snap).isoformat()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Gera o HTML do /ferramentas/llm-ranking/ no _site a partir do snapshot da Arena.")
    ap.add_argument("--snapshot", required=True, type=Path)
    ap.add_argument("--site", default="_site", type=Path)
    args = ap.parse_args(argv)
    try:
        n, pub = build(args.snapshot, args.site)
    except RankingError as e:
        print(f"build_llm_ranking: ERRO: {e}", file=sys.stderr)
        return 1
    print(f"build_llm_ranking: {n} rankings, publicação mais recente de {pub}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
