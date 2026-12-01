#!/usr/bin/env python3
"""Gera as páginas do curso Matemática e Estatística para IA (issue #246) a partir de
dados/matematica-e-estatistica-para-ia.json (scripts/msai_snapshot.py).

    python3 scripts/build_msai.py           # reescreve cursos/matematica-e-estatistica-para-ia/
    python3 scripts/build_msai.py --check   # falha se as páginas commitadas diferirem do gerador (CI)

Saída: cursos/matematica-e-estatistica-para-ia/index.html (abertura: capa, convite para a aula 01, sobre o curso e as
trilhas) e cursos/matematica-e-estatistica-para-ia/<endereço>/index.html (uma por notebook). As páginas são a fonte
publicada; não edite à mão.

O cabeçalho do GA4, do consentimento e do Clarity, o menu, o CSS do site e os scripts com versão vêm do
cursos/index.html, como nas páginas do Sutskever 30; o rodapé vem da fonte única do site (scripts/rodape.py).

Decisões do Gui na #246: formato 2A (card, abertura e uma página por notebook, conteúdo só no repositório), acesso
livre (3a: sem login, Colab e GitHub abertos), progresso na fase 2 (sem curso.js), chips Intermediário, Gratuito e
58 aulas em notebooks; capa A (os 7 módulos como caminho); endereço da aula pelo nome do notebook, em URL amigável.
Os textos para o leitor são os 14 itens aprovados ("ok textos", 01/12).
"""
from __future__ import annotations

import argparse
import html
import json
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path

from rodape import rodape

ROOT = Path(__file__).resolve().parent.parent
SNAPSHOT = ROOT / "dados" / "matematica-e-estatistica-para-ia.json"
COURSES_INDEX = ROOT / "cursos" / "index.html"
OUT = ROOT / "cursos" / "matematica-e-estatistica-para-ia"

SITE = "https://guifav.dev"
SLUG = "matematica-e-estatistica-para-ia"
BASE = f"/cursos/{SLUG}/"
PERSON_ID = SITE + "/#person"
COURSE_ID = SITE + BASE + "#curso"
NOME = "Matemática e Estatística para IA"
NIVEL = "Intermediário"
REPO = "guifav/math-statistics-for-ai"
REPO_URL = f"https://github.com/{REPO}"
COLAB = f"https://colab.research.google.com/github/{REPO}/blob/main/"
GITHUB_BLOB = f"{REPO_URL}/blob/main/"
RAW = f"https://raw.githubusercontent.com/{REPO}/main/"
LICENCA = "https://opensource.org/licenses/MIT"
DESCRIPTION_MAX = 160

# Capa A (decisão do Gui de 01/12): arquivo em assets/cursos/, texto da imagem no alt (item 13). A capa desenha o
# número de aulas de cada módulo; se o catálogo mudar, o build falha até a capa ser refeita.
CAPA = f"/assets/cursos/{SLUG}-capa.png"
CAPA_ALT = "Matemática e Estatística para IA: 58 aulas em notebooks, da matemática ao MLOps, em português"
CAPA_MODULOS = {"00": 9, "01": 5, "02": 4, "03": 7, "04": 6, "05": 23, "06": 4}

# Textos aprovados pelo Gui (itens numerados do email de 01/12, "ok textos").
SUB = "Matemática, estatística e machine learning em notebooks executáveis, do pré-cálculo ao MLOps, em português."  # 2
SOBRE = (  # 3 e 4
    "Matemática e Estatística para IA é um currículo aberto, com licença MIT, para quem já escreve código e quer "
    "entender o que acontece dentro dos modelos. São 58 notebooks Jupyter em sete módulos: matemática, estatística, "
    "data science, machine learning, deep learning, domínios aplicados (visão computacional, NLP, IA generativa e "
    "séries temporais) e MLOps.",
    "Cada notebook é uma aula, com teoria intercalada com código que roda. Os exercícios vêm marcados como TAREFA DO "
    "ALUNO, com a solução em célula separada, para você tentar antes de conferir; algumas aulas divididas em duas "
    "partes deixam os exercícios para a segunda. Todos abrem no Google Colab sem instalar nada; para rodar na sua máquina, siga o README "
    "do repositório.",
)
COMECAR = ("Não é preciso seguir as 58 aulas em ordem. Escolha a trilha mais próxima do seu objetivo; cada aula "
           "mostra os pré-requisitos dela.")  # 5
TRILHAS = (  # 5, do README do repositório
    ("Base matemática e estatística", "Entender a mecânica dos algoritmos.", "Módulos 00 e 01 (0_1 a 1_5)"),
    ("Dados e machine learning clássico", "Análise, SQL, APIs e modelos tabulares.", "Módulos 02 e 03, depois 5D_1 e 5D_3"),
    ("Deep learning, visão, NLP e IA generativa", "PyTorch, Transformers, RAG e LoRA.",
     "0_2, 0_3, 0_4 e 0_8; módulo 04 (4_1 a 4_5); depois 05A, 05B ou 05C"),
    ("Séries temporais e MLOps", "Previsão, deploy, tracking e pipelines.", "1_2 e 1_4; 05D (5D_1 a 5D_4); módulo 06"),
)
NOTEBOOK_NOTA = "Roda no Colab sem instalar nada; para rodar na sua máquina, siga o README do repositório."  # 10
ORIGEM = f"Arquivo original em github.com/{REPO}"  # 10
DESCRICAO_CURSO = ("58 aulas em notebooks Jupyter executáveis, em português, do pré-cálculo ao MLOps: matemática, "
                   "estatística, machine learning e deep learning, cada aula aberta no Google Colab.")  # 14

E = html.escape
SLUG_RE = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
ARQUIVO_RE = re.compile(r"notebooks/[0-9A-Za-z_./-]+\.ipynb")
CODE_RE = re.compile(r"`([^`]+)`")


class BuildError(ValueError):
    pass


def _one(pattern: str, text: str, what: str, flags: int = re.S) -> str:
    found = re.findall(pattern, text, flags)
    if len(found) != 1:
        raise BuildError(f"cursos/index.html: esperado 1 {what}, achei {len(found)}")
    return found[0]


def shared_parts(index_html: str) -> dict:
    """Pedaços do cursos/index.html que as páginas do curso repetem byte a byte, e o rodapé único do site (#240)."""
    parts = {
        "css": _one(r'(<link rel="stylesheet" href="/assets/site\.css\?v=\d{12}">)', index_html, "CSS do site"),
        "analytics": _one(r'(  <script async src="https://www\.googletagmanager\.com/gtag/js\?id=G-K7Y87QNCX8"></script>\n'
                          r'.*?window\.guifavClarity=.*?</script>)\n', index_html, "bloco do GA4 e do Clarity"),
        "icons": _one(r'(  <link rel="icon" href="/favicon\.ico" sizes="any">\n.*?<link rel="apple-touch-icon" href="/apple-touch-icon\.png">)',
                      index_html, "bloco de ícones"),
        "nav": _one(r'(    <nav aria-label="Principal">.*?</nav>)', index_html, "menu principal"),
        "scripts": _one(r'(  <script src="/assets/site\.js\?v=\d{12}"></script>\n  <script src="/assets/track\.js\?v=\d{12}"></script>\n'
                        r'  <script src="/assets/consent\.js\?v=\d{12}"></script>)', index_html, "bloco de scripts"),
    }
    parts["footer"] = "    " + rodape()
    return parts


def description(text: str, limit: int = DESCRIPTION_MAX) -> str:
    """Meta description: as frases inteiras que cabem no limite; sem nenhuma, corta na palavra e fecha com reticências."""
    text = " ".join(text.split())
    if len(text) <= limit:
        return text
    out = ""
    for sent in re.split(r"(?<=[.!?])\s+", text):
        cand = (out + " " + sent).strip()
        if len(cand) > limit:
            break
        out = cand
    if out:
        return out
    cut = text[: limit - 3].rsplit(" ", 1)[0].rstrip(",;:")
    return cut + "..."


def inline(text: str) -> str:
    """Texto escapado, com `código` em <code>."""
    out, last = [], 0
    for m in CODE_RE.finditer(text):
        out.append(E(text[last:m.start()]))
        out.append(f"<code>{E(m.group(1))}</code>")
        last = m.end()
    out.append(E(text[last:]))
    return "".join(out)


def plain(text: str) -> str:
    return text.replace("`", "")


def horas(t: list[int]) -> str:
    return f"{t[0]} h" if t[0] == t[1] else f"{t[0]} a {t[1]} h"


def titulo_curto(t: str) -> str:
    return re.sub(r"\s*\(Parte (\d)\)", r" (parte \1)", t)


def page_url(aula: dict | None) -> str:
    return SITE + BASE + (f"{aula['slug']}/" if aula else "")


def colab_url(aula: dict) -> str:
    return COLAB + aula["arquivo"]


def github_url(aula: dict) -> str:
    return GITHUB_BLOB + aula["arquivo"]


def topo(modulos: dict, mid: str) -> str:
    """O módulo de primeiro nível (05A -> 05)."""
    return cadeia(modulos, mid)[-1]


def cadeia(modulos: dict, mid: str) -> list[str]:
    """O módulo e os pais dele (05A -> [05A, 05])."""
    out = [mid]
    while modulos[out[-1]].get("pai"):
        if modulos[out[-1]]["pai"] in out:
            raise BuildError(f"módulo {mid} em ciclo de modulo_pai")
        out.append(modulos[out[-1]]["pai"])
    return out


def mod_label(modulos: dict, mid: str) -> str:
    return f"{mid} · {modulos[mid]['titulo']}"


def validate(snap: dict) -> None:
    aulas, modulos = snap["aulas"], {m["id"]: m for m in snap["modulos"]}
    if [a["n"] for a in aulas] != list(range(1, len(aulas) + 1)):
        raise BuildError("as aulas precisam vir numeradas de 1 a N, em ordem")
    for mid, m in modulos.items():
        if m.get("pai") and m["pai"] not in modulos:
            raise BuildError(f"módulo {mid} com modulo_pai {m['pai']!r} fora do snapshot")
    for mid in modulos:  # só depois de todos os pais existirem: a cadeia anda por mais de um salto
        cadeia(modulos, mid)  # ciclo de modulo_pai
    slugs = [a["slug"] for a in aulas]
    if len(set(slugs)) != len(slugs):
        raise BuildError("endereço de aula repetido")
    for a in aulas:
        if not SLUG_RE.fullmatch(a["slug"]):
            raise BuildError(f"endereço inválido na aula {a['n']}: {a['slug']!r}")
        if not ARQUIVO_RE.fullmatch(a["arquivo"]) or ".." in a["arquivo"]:
            raise BuildError(f"arquivo inválido na aula {a['n']}: {a['arquivo']!r}")
        if a["modulo"] not in modulos:
            raise BuildError(f"módulo {a['modulo']!r} da aula {a['n']} fora do snapshot")
        if not a["topicos"]:
            raise BuildError(f"aula {a['n']} sem tópicos")
    # Pré-requisitos só depois de todas as aulas terem módulo válido: a regra de módulo percorre a lista inteira.
    for a in aulas:
        before = set(slugs[: a["n"] - 1])
        for p in a["pre"]:
            if not isinstance(p, dict) or len(p) != 1 or not ({"aula", "modulo"} & set(p)):
                raise BuildError(f"pré-requisito da aula {a['n']} precisa ser {{'aula': ...}} ou {{'modulo': ...}}: {p!r}")
            if "aula" in p and p["aula"] not in before:
                raise BuildError(f"pré-requisito {p['aula']!r} da aula {a['n']} não é uma aula anterior")
            if "modulo" in p:
                mid = p["modulo"]
                if mid not in modulos:
                    raise BuildError(f"pré-requisito de módulo {mid!r} da aula {a['n']} fora do snapshot")
                dentro = [x["n"] for x in aulas if mid in cadeia(modulos, x["modulo"])]
                if not dentro or max(dentro) >= a["n"]:
                    raise BuildError(f"pré-requisito de módulo {mid!r} da aula {a['n']} precisa estar inteiro antes dela")
    contagem: dict[str, int] = {}
    for a in aulas:
        k = topo(modulos, a["modulo"])
        contagem[k] = contagem.get(k, 0) + 1
    if contagem != CAPA_MODULOS or len(aulas) != sum(CAPA_MODULOS.values()):
        raise BuildError(f"aulas por módulo {contagem} diferente da capa {CAPA_MODULOS}: refaça a capa e os textos")


CSS = """
    .container.wide{max-width:1180px}
    .crumbs{font-size:13px;color:var(--text-secondary);padding:22px 0 0}
    .crumbs a{color:var(--text-secondary);text-decoration:none}.crumbs a:hover{color:var(--hl-text)}
    .course-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:10px 24px;padding:10px 0 20px;border-bottom:1px solid var(--border);margin-bottom:24px}
    .course-name{font-size:28px;font-weight:800;letter-spacing:-.8px;line-height:1.2}
    .course-name a{color:var(--text);text-decoration:none}
    .course-head .sub{font-size:14px;color:var(--text-secondary);max-width:640px;margin-top:4px}
    .course-chips{display:flex;flex-wrap:wrap;gap:6px}.course-chips .pill{margin:0}
    .course-layout{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:28px;align-items:start;padding-bottom:64px}
    .capa{position:relative;aspect-ratio:16/9;border-radius:12px;overflow:hidden;background:#000;box-shadow:var(--shadow)}
    .capa img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border:0}
    .lesson-eyebrow{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1.4px;color:var(--hl-text);margin:0 0 8px}
    .lesson-title{font-size:26px;font-weight:750;letter-spacing:-.6px;line-height:1.25;margin-bottom:10px}
    .lesson-title.convite{margin:22px 0 4px}
    .lesson-title a{color:var(--text);text-decoration:none}.lesson-title a:hover{color:var(--hl-text)}
    .lesson-meta{font-size:14px;color:var(--text-secondary);display:flex;flex-wrap:wrap;gap:6px 16px;margin-bottom:20px}
    .material{border:1px solid var(--border);border-left:4px solid var(--hl);border-radius:10px;background:var(--bg-card);padding:18px 20px;margin-bottom:28px;display:grid;grid-template-columns:44px minmax(0,1fr) auto;grid-template-areas:"doc k btns" "doc ref btns" "doc src btns";gap:2px 16px;align-items:center}
    .material .doc{grid-area:doc;align-self:start;width:44px;height:52px;border:1px solid var(--border);border-radius:6px;display:flex;align-items:flex-end;justify-content:center;padding-bottom:6px;font-size:9px;font-weight:800;color:var(--hl-text);background:var(--tag-bg)}
    .material .k{grid-area:k;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--text-secondary)}
    .material .ref{grid-area:ref;font-size:15px;line-height:1.45}
    .material .ref strong{font-weight:650;overflow-wrap:anywhere}
    .material .btns{grid-area:btns;display:flex;flex-direction:column;gap:8px}
    .material .src{grid-area:src;font-size:12px;color:var(--text-secondary)}
    .desc h2{font-size:17px;font-weight:700;margin:26px 0 10px}
    .desc p{font-size:16px;line-height:1.7;margin-bottom:12px}
    .desc ul{padding-left:20px}.desc li{font-size:15px;line-height:1.6;margin-bottom:6px}
    .desc code{font-size:.9em;background:var(--tag-bg);border-radius:4px;padding:1px 5px}
    .desc .btn{margin-top:8px}
    .pre-list{list-style:none;padding:0!important}.pre-list li{margin-bottom:6px}
    .pre-list a{color:var(--text);text-decoration:none;border-bottom:1px solid var(--border)}.pre-list a:hover{color:var(--hl-text);border-color:var(--hl)}
    .pre-list .c{font-variant-numeric:tabular-nums;color:var(--text-secondary);font-size:13px;margin-right:8px}
    .trilhas{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:6px 0 16px}
    .trilha{border:1px solid var(--border);border-radius:10px;background:var(--bg-card);padding:14px 16px}
    .trilha b{display:block;font-size:15px;margin-bottom:4px}.trilha p{font-size:14px!important;line-height:1.55!important;margin:0 0 6px!important;color:var(--text-secondary)}
    .trilha .seq{font-size:13px;color:var(--text)}
    .pager{display:flex;justify-content:space-between;gap:12px;margin-top:32px;padding-top:20px;border-top:1px solid var(--border)}
    .pager a{font-size:14px;color:var(--text);text-decoration:none;max-width:48%}
    .pager a.next{text-align:right;margin-left:auto}
    .pager a small{display:block;font-size:12px;color:var(--text-secondary)}
    .pager a:hover{color:var(--hl-text)}
    .aula-lista{position:sticky;top:16px;border:1px solid var(--border);border-radius:12px;background:var(--bg-card);overflow:hidden}
    .aula-lista summary{list-style:none;cursor:default;padding:14px 16px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:baseline;gap:8px}
    .aula-lista summary::-webkit-details-marker{display:none}
    .aula-lista summary b{font-size:15px}.aula-lista summary span{font-size:12px;color:var(--text-secondary)}
    .aula-scroll{max-height:calc(100vh - 120px);overflow:auto}
    .act{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--text-secondary);padding:14px 16px 6px}
    .ep{display:grid;grid-template-columns:28px minmax(0,1fr) auto;gap:8px;align-items:baseline;padding:8px 16px;text-decoration:none;color:var(--text);font-size:14px;border-left:3px solid transparent}
    .ep:hover{background:var(--tag-bg)}
    .ep .num{font-variant-numeric:tabular-nums;color:var(--text-secondary);font-size:13px}
    .ep .dur{font-size:12px;color:var(--text-secondary);font-variant-numeric:tabular-nums;white-space:nowrap}
    .ep[aria-current="page"]{background:var(--tag-bg);border-left-color:var(--hl);font-weight:650}
    .ep[aria-current="page"] .num{color:var(--hl-text)}
    .about{font-size:13px;color:var(--text-secondary);padding:14px 16px;border-top:1px solid var(--border);line-height:1.55}
    .about a{color:var(--hl-text)}
    @media (max-width:900px){
      .course-layout{grid-template-columns:minmax(0,1fr)}
      .aula-lista{position:static}.aula-lista summary{cursor:pointer}
      .aula-lista summary b::after{content:" \\25BE";color:var(--hl-text)}.aula-lista[open] summary b::after{content:" \\25B4"}
      .aula-scroll{max-height:none}
      .material{grid-template-columns:44px minmax(0,1fr);grid-template-areas:"doc k" "doc ref" "src src" "btns btns"}
      .material .btns{margin-top:12px}.material .btns .btn{justify-content:center}
      .course-name{font-size:24px}.lesson-title{font-size:22px}
      .capa{border-radius:0;margin:0 -24px}
    }
    @media (max-width:700px){.capa{margin:0 -16px}.trilhas{grid-template-columns:minmax(0,1fr)}}
"""


def head(parts: dict, title: str, desc: str, url: str, ld: object) -> str:
    # "<" vira \\u003c: nenhum texto do snapshot fecha o <script> nem abre tag dentro do JSON-LD.
    ld_json = json.dumps(ld, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    t, d, img = E(title, quote=True), E(desc, quote=True), E(SITE + CAPA, quote=True)
    return f"""<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <meta name="description" content="{d}"/>
  <title>{E(title)}</title>
  <meta name="author" content="Guilherme Favaron">
  <meta property="og:title" content="{t}">
  <meta property="og:description" content="{d}">
  <meta property="og:url" content="{E(url, quote=True)}"/>
  <meta property="og:image" content="{img}"/>
  <meta property="og:image:width" content="1280"/>
  <meta property="og:image:height" content="720"/>
  <meta property="og:type" content="website">
  <meta property="og:locale" content="pt_BR">
  <meta property="og:site_name" content="Guilherme Favaron">
  <meta name="twitter:card" content="summary_large_image"/>
  <meta name="twitter:title" content="{t}"/>
  <meta name="twitter:description" content="{d}"/>
  <meta name="twitter:image" content="{img}"/>
  <link rel="canonical" href="{E(url, quote=True)}">
  {parts['css']}
  <style>{CSS}  </style>
  <script type="application/ld+json">{ld_json}</script>
{parts['analytics']}
{parts['icons']}
</head>
"""


def course_head(n_aulas: int, landing: bool) -> str:
    name = (f'<h1 class="course-name">{E(NOME)}</h1>' if landing
            else f'<p class="course-name"><a href="{BASE}">{E(NOME)}</a></p>')
    crumb = E(NOME) if landing else f'<a href="{BASE}">{E(NOME)}</a>'
    chips = "".join(f'<span class="pill">{E(c)}</span>' for c in (NIVEL, "Gratuito", f"{n_aulas} aulas em notebooks"))
    return f"""      <div class="crumbs"><a href="/cursos/">Cursos</a> / {crumb}</div>
      <header class="course-head">
        <div>
          {name}
          <p class="sub">{E(SUB)}</p>
        </div>
        <div class="course-chips">{chips}</div>
      </header>
"""


def sidebar(snap: dict, modulos: dict, current: int | None) -> str:
    rows, last = [], None
    for a in snap["aulas"]:
        if a["modulo"] != last:
            rows.append(f'<div class="act">{E(mod_label(modulos, a["modulo"]))}</div>')
            last = a["modulo"]
        cur = ' aria-current="page"' if a["n"] == current else ""
        rows.append(f'<a class="ep" href="{BASE}{a["slug"]}/"{cur}><span class="num">{a["n"]:02d}</span>'
                    f'<span>{E(titulo_curto(a["titulo"]))}</span><span class="dur">{E(horas(a["tempo_h"]))}</span></a>')
    n_top = len({topo(modulos, a["modulo"]) for a in snap["aulas"]})
    return f"""        <aside>
          <details class="aula-lista" open>
            <summary><b>Todas as aulas</b><span>{len(snap['aulas'])} aulas · {n_top} módulos</span></summary>
            <div class="aula-scroll">{''.join(rows)}</div>
            <p class="about">Notebooks do repositório aberto <a href="{REPO_URL}" target="_blank" rel="noopener">{E(REPO)}</a>, licença MIT.</p>
          </details>
        </aside>
"""


def material(aula: dict) -> str:
    nome = aula["arquivo"].rsplit("/", 1)[1]
    return f"""          <section class="material" aria-label="Notebook da aula">
            <div class="doc" aria-hidden="true">IPYNB</div>
            <div class="k">Notebook da aula</div>
            <div class="btns"><a class="btn btn-primary" href="{E(colab_url(aula), quote=True)}" target="_blank" rel="noopener" data-aula-colab>Abrir no Google Colab &#8599;</a><a class="btn" href="{E(github_url(aula), quote=True)}" target="_blank" rel="noopener" data-aula-github>Ver no GitHub</a></div>
            <div class="ref"><strong>{E(nome)}</strong>. {E(NOTEBOOK_NOTA)}</div>
            <div class="src">{E(ORIGEM)}</div>
          </section>
"""


def pre_list(aula: dict, by_slug: dict, modulos: dict, first_of: dict) -> str:
    items = []
    for p in aula["pre"]:
        if "aula" in p:
            a = by_slug[p["aula"]]
            items.append(f'<li><a href="{BASE}{a["slug"]}/"><span class="c">{E(a["codigo"])}</span> {E(a["titulo"])}</a></li>')
        else:
            mid = p["modulo"]
            items.append(f'<li><a href="{BASE}{first_of[mid]["slug"]}/"><span class="c">Módulo {E(mid)}</span> '
                         f'{E(modulos[mid]["titulo"])}</a></li>')
    return "".join(items)


def meta_line(aula: dict) -> str:
    spans = [f"{horas(aula['tempo_h'])} de estudo", f"{aula['celulas']} células"]
    ex = aula["exercicios"]
    if ex:
        spans.append(f"{ex} exercício com solução" if ex == 1 else f"{ex} exercícios com solução")
    return "".join(f"<span>{E(s)}</span>" for s in spans)


def lesson_ld(aula: dict) -> dict:
    url = page_url(aula)
    return {
        "@context": "https://schema.org",
        "@type": "LearningResource",
        "@id": url + "#aula",
        "name": aula["titulo"],
        "description": aula["descricao"],
        "url": url,
        "inLanguage": "pt-BR",
        "learningResourceType": "Notebook Jupyter",
        "educationalLevel": NIVEL,
        "isAccessibleForFree": True,
        "license": LICENCA,
        "image": SITE + CAPA,
        "timeRequired": f"PT{aula['tempo_h'][0]}H",
        "teaches": [plain(t) for t in aula["topicos"]],
        "author": {"@id": PERSON_ID},
        "isPartOf": {"@id": COURSE_ID},
        "position": aula["n"],
        # contentUrl são os bytes do notebook (raw), não a página HTML do GitHub.
        "associatedMedia": {"@type": "MediaObject", "name": aula["arquivo"].rsplit("/", 1)[1],
                            "contentUrl": RAW + aula["arquivo"], "encodingFormat": "application/x-ipynb+json"},
    }


def course_ld(snap: dict) -> dict:
    total = sum(a["tempo_h"][0] for a in snap["aulas"])
    return {
        "@context": "https://schema.org",
        "@type": "Course",
        "@id": COURSE_ID,
        "name": NOME,
        "description": DESCRICAO_CURSO,
        "url": SITE + BASE,
        "inLanguage": "pt-BR",
        "educationalLevel": NIVEL,
        "isAccessibleForFree": True,
        "license": LICENCA,
        "image": SITE + CAPA,
        "provider": {"@id": PERSON_ID},
        "author": {"@id": PERSON_ID},
        "offers": {"@type": "Offer", "price": 0, "priceCurrency": "BRL", "category": "Free"},
        "hasCourseInstance": {"@type": "CourseInstance", "courseMode": "Online", "courseWorkload": f"PT{total}H"},
        "hasPart": [{"@type": "LearningResource", "@id": page_url(a) + "#aula", "name": a["titulo"], "url": page_url(a)}
                    for a in snap["aulas"]],
    }


def render(snap: dict, parts: dict, aula: dict | None) -> str:
    aulas = snap["aulas"]
    modulos = {m["id"]: m for m in snap["modulos"]}
    by_slug = {a["slug"]: a for a in aulas}
    first_of: dict[str, dict] = {}
    for a in aulas:
        mid = a["modulo"]
        while True:
            first_of.setdefault(mid, a)
            if not modulos[mid].get("pai"):
                break
            mid = modulos[mid]["pai"]
    landing = aula is None
    primeira = aulas[0]
    if landing:
        title = f"{NOME} | Guilherme Favaron"
        desc = DESCRICAO_CURSO
        ld: object = course_ld(snap)
    else:
        title = f"{aula['titulo']} | {NOME} | Guilherme Favaron"
        desc = description(aula["descricao"])
        ld = lesson_ld(aula)
    out = [head(parts, title, desc, page_url(aula), ld)]
    out.append(f"""<body>
  <div class="container wide">
{parts['nav']}

    <main>
{course_head(len(aulas), landing)}      <div class="course-layout">
        <article>
""")
    if landing:
        sobre = "".join(f"<p>{E(p)}</p>" for p in SOBRE)
        trilhas = "".join(f'<div class="trilha"><b>{E(t)}</b><p>{E(o)}</p><div class="seq">{E(s)}</div></div>'
                          for t, o, s in TRILHAS)
        out.append(f"""          <div class="capa" id="curso-capa">
            <img src="{CAPA}" alt="{E(CAPA_ALT, quote=True)}" width="1280" height="720">
          </div>
          <h2 class="lesson-title convite"><a href="{BASE}{primeira['slug']}/">{E(f"Comece pela aula 01: {primeira['titulo']}")}</a></h2>
          <div class="desc">
            <h2>Sobre o curso</h2>
            {sobre}
            <h2>Por onde começar</h2>
            <p>{E(COMECAR)}</p>
            <div class="trilhas">{trilhas}</div>
            <a class="btn btn-primary" href="{BASE}{primeira['slug']}/">Começar pela aula 01 &#8594;</a>
          </div>
        </article>
""")
    else:
        n = aula["n"]
        prev_a = aulas[n - 2] if n > 1 else None
        next_a = aulas[n] if n < len(aulas) else None
        pager = []
        if prev_a:
            pager.append(f'<a class="prev" href="{BASE}{prev_a["slug"]}/"><small>&#8592; Aula anterior</small>{E(prev_a["titulo"])}</a>')
        if next_a:
            pager.append(f'<a class="next" href="{BASE}{next_a["slug"]}/"><small>Próxima aula &#8594;</small>{E(next_a["titulo"])}</a>')
        pre = pre_list(aula, by_slug, modulos, first_of)
        antes = f"""
            <h2>Antes desta aula</h2>
            <ul class="pre-list">{pre}</ul>""" if pre else ""
        topicos = "".join(f"<li>{inline(t)}</li>" for t in aula["topicos"])
        out.append(f"""          <div class="lesson-eyebrow">Aula {n:02d} de {len(aulas)} · Módulo {E(mod_label(modulos, aula['modulo']))}</div>
          <h1 class="lesson-title">{E(aula['titulo'])}</h1>
          <div class="lesson-meta">{meta_line(aula)}</div>
{material(aula)}          <div class="desc">
            <p>{E(aula['descricao'])}</p>{antes}
            <h2>Nesta aula</h2>
            <ul>{topicos}</ul>
          </div>
          <nav class="pager" aria-label="Aulas">{''.join(pager)}</nav>
        </article>
""")
    out.append(sidebar(snap, modulos, None if landing else aula["n"]))
    out.append(f"""      </div>
    </main>

{parts['footer']}
  </div>
{parts['scripts']}
</body>
</html>
""")
    return "".join(out)


def build(snapshot: Path = SNAPSHOT, index: Path = COURSES_INDEX) -> dict[str, str]:
    """{caminho relativo a cursos/matematica-e-estatistica-para-ia/: html}."""
    snap = json.loads(snapshot.read_text(encoding="utf-8"))
    validate(snap)
    parts = shared_parts(index.read_text(encoding="utf-8"))
    pages = {"index.html": render(snap, parts, None)}
    for a in snap["aulas"]:
        pages[f"{a['slug']}/index.html"] = render(snap, parts, a)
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
            # Com a árvore atual no lugar, uma sobra de execução interrompida é lixo e bloquearia o rename. Sem a
            # árvore atual, a sobra é a única cópia da versão anterior: fica até a troca dar certo (ou volta na falha).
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
    ap.add_argument("--check", action="store_true", help=f"só confere; falha se cursos/{SLUG}/ diferir do gerador")
    a = ap.parse_args(argv)
    try:
        pages = build(**kw)
    except (BuildError, OSError, KeyError, ValueError, TypeError) as e:
        print(f"build_msai: {e}", file=sys.stderr)
        return 1
    try:
        have = existing(out)
    except OSError as e:
        print(f"build_msai: {e}", file=sys.stderr)
        return 1
    if a.check:
        want = {k: v.encode("utf-8") for k, v in pages.items()}
        diff = sorted(k for k in set(want) | set(have) if want.get(k) != have.get(k))
        if diff:
            print(f"build_msai: {len(diff)} arquivo(s) de cursos/{SLUG}/ diferente(s) do gerador "
                  f"(rode scripts/build_msai.py): {', '.join(diff[:5])}", file=sys.stderr)
            return 1
        print(f"build_msai: {len(pages)} páginas iguais ao gerador")
        return 0
    try:
        write_tree(out, pages)
    except OSError as e:
        print(f"build_msai: {e}; a árvore anterior ficou como estava", file=sys.stderr)
        return 1
    print(f"build_msai: {len(pages)} páginas em {out.relative_to(ROOT) if out.is_relative_to(ROOT) else out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
