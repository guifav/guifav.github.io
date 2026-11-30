#!/usr/bin/env python3
"""Gera as páginas do curso Sutskever 30 (issue #221) a partir de dados/sutskever-30.json.

    python3 scripts/build_sutskever30.py           # reescreve cursos/sutskever-30/
    python3 scripts/build_sutskever30.py --check   # falha se as páginas commitadas diferirem do gerador (CI)

Saída: cursos/sutskever-30/index.html (abertura do curso, com a capa do curso no alto, imagem estática servida pelo
site, e o convite para a aula 01) e
cursos/sutskever-30/<NN-slug>/index.html (uma por aula). As páginas são a fonte publicada; não edite à mão.

O cabeçalho do GA4, do consentimento e do Clarity, o menu, o rodapé, o CSS do site e os scripts com versão vêm do
cursos/index.html, para as páginas do curso ficarem iguais ao resto do site. O /assets/curso.js entra com ?v= dos
12 primeiros hex do sha256 do arquivo: mudou o script, as páginas mudam e o --check acusa.

Decisões do Gui na #221: player com fachada e login no clique (assets/curso.js + window.guifavAuthGate do
assets/auth.js); material com link direto ao arquivo na origem (nunca cópia no site); páginas indexáveis, com JSON-LD
Course na abertura e VideoObject em cada aula; descrição do vídeo sem o rodapé da série e sem hashtags.
Decisão do Gui de 30/11: a abertura mostra a capa do curso (CAPA), não o player clicável da aula 01, e a mesma capa é
a imagem de compartilhamento (og:image e twitter:image) da abertura; as aulas seguem com a capa do vídeo.
"""
from __future__ import annotations

import argparse
import hashlib
import html
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SNAPSHOT = ROOT / "dados" / "sutskever-30.json"
COURSES_INDEX = ROOT / "cursos" / "index.html"
CURSO_JS = ROOT / "assets" / "curso.js"
OUT = ROOT / "cursos" / "sutskever-30"

SITE = "https://guifav.dev"
BASE = "/cursos/sutskever-30/"
PERSON_ID = SITE + "/#person"
COURSE_ID = SITE + BASE + "#curso"
NIVEL = "Avançado"
DESCRIPTION_MAX = 160

# Textos da página (ok do Gui na #221).
SUB = "Os artigos da lista de leitura atribuída a Ilya Sutskever, explicados em português, na ordem dos pré-requisitos."
LOGIN_HINT = "Para assistir e baixar o material, entre com sua conta Google."
NOTA_SERIE = ("Narração em voz sintética (ElevenLabs). Animações geradas por código a partir do roteiro, com revisão "
              "factual contra o texto original. Implementações em NumPy de todos os artigos, por Paul Pajo:")
IMPL_URL = "https://github.com/pageman/sutskever-30-implementations"
# Progresso da pessoa (#221, parte 2; 4B). Os textos ficam no HTML ou no curso.js e vão para o ok do Gui.
CURSO_SLUG = "sutskever-30"  # igual ao catálogo do Worker (CURSOS_PROGRESSO) e a CURSOS no heating_sync.py
BADGE_ASSISTIDA = "Aula assistida"
# Capa do curso (ok do Gui em 30/11): arquivo em assets/cursos/, texto da imagem no alt.
CAPA = "/assets/cursos/sutskever-30-capa.png"
CAPA_ALT = "Sutskever 30, leituras de IA: a lista de Ilya, explicada em português"

E = html.escape


VIDEO_ID_RE = re.compile(r"[A-Za-z0-9_-]{11}")


class BuildError(ValueError):
    pass


def _one(pattern: str, text: str, what: str, flags: int = re.S) -> str:
    found = re.findall(pattern, text, flags)
    if len(found) != 1:
        raise BuildError(f"cursos/index.html: esperado 1 {what}, achei {len(found)}")
    return found[0]


FERRAMENTAS_LINK = '<a href="/ferramentas/">Ferramentas</a> &middot; '
CURSOS_LINK = '<a href="/cursos/">Cursos</a> &middot; '


def shared_parts(index_html: str) -> dict:
    """Pedaços do cursos/index.html que as páginas do curso repetem byte a byte.

    O rodapé do /cursos/ não tem o link para ele mesmo; nas páginas do curso, "Cursos" entra logo depois de
    "Ferramentas", como nas outras páginas do site (#166)."""
    parts = {
        "css": _one(r'(<link rel="stylesheet" href="/assets/site\.css\?v=\d{12}">)', index_html, "CSS do site"),
        "analytics": _one(r'(  <script async src="https://www\.googletagmanager\.com/gtag/js\?id=G-K7Y87QNCX8"></script>\n'
                          r'.*?window\.guifavClarity=.*?</script>)\n', index_html, "bloco do GA4 e do Clarity"),
        "icons": _one(r'(  <link rel="icon" href="/favicon\.ico" sizes="any">\n.*?<link rel="apple-touch-icon" href="/apple-touch-icon\.png">)',
                      index_html, "bloco de ícones"),
        "nav": _one(r'(    <nav aria-label="Principal">.*?</nav>)', index_html, "menu principal"),
        "footer": _one(r'(    <footer>.*?</footer>)', index_html, "rodapé"),
        "scripts": _one(r'(  <script src="/assets/site\.js\?v=\d{12}"></script>\n  <script src="/assets/track\.js\?v=\d{12}"></script>\n'
                        r'  <script src="/assets/consent\.js\?v=\d{12}"></script>)', index_html, "bloco de scripts"),
    }
    if parts["footer"].count(FERRAMENTAS_LINK) != 1 or CURSOS_LINK in parts["footer"]:
        raise BuildError("cursos/index.html: rodapé sem o link Ferramentas (uma vez) ou já com o link Cursos")
    parts["footer"] = parts["footer"].replace(FERRAMENTAS_LINK, FERRAMENTAS_LINK + CURSOS_LINK)
    return parts


def curso_js_version(src: bytes) -> str:
    return hashlib.sha256(src).hexdigest()[:12]


def minutes(seconds: int) -> str:
    return f"{round(seconds / 60)} min"


def total_label(seconds: int) -> str:
    h, rest = divmod(seconds, 3600)
    m = round(rest / 60)
    if m == 60:
        h, m = h + 1, 0
    return f"{h} h {m} min" if m else f"{h} h"


def iso_duration(seconds: int) -> str:
    h, rest = divmod(seconds, 3600)
    m, s = divmod(rest, 60)
    return "PT" + (f"{h}H" if h else "") + (f"{m}M" if m else "") + (f"{s}S" if s or not (h or m) else "")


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


def material_label(aula: dict) -> str:
    m = aula["material"]
    if m["tipo"] == "pdf":
        veiculo = aula["referencia"]["veiculo"]
        if veiculo.startswith("Livro"):
            return "Baixar o livro (PDF)"
        if veiculo.startswith("Tese"):
            return "Baixar a tese (PDF)"
        return "Baixar o artigo (PDF)"
    if m["host"] == "cs231n.github.io":
        return "Abrir as notas do curso"
    return "Ler o post original"


def thumb(video_id: str) -> str:
    if not VIDEO_ID_RE.fullmatch(video_id):
        raise BuildError(f"video_id inválido: {video_id!r}")
    return f"https://i.ytimg.com/vi/{video_id}/maxresdefault.jpg"


def page_url(aula: dict | None) -> str:
    return SITE + BASE + (f"{aula['slug']}/" if aula else "")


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
    .player{position:relative;aspect-ratio:16/9;border-radius:12px;overflow:hidden;background:#000;box-shadow:var(--shadow)}
    .player img,.player iframe{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border:0}
    .player button{position:absolute;inset:0;width:100%;height:100%;background:transparent;border:0;cursor:pointer}
    .player .play{position:absolute;left:50%;top:50%;width:76px;height:76px;margin:-38px 0 0 -38px;border-radius:50%;background:var(--hl);display:flex;align-items:center;justify-content:center;box-shadow:0 8px 24px rgba(0,0,0,.35);transition:transform .15s}
    .player button:hover .play,.player button:focus-visible .play{transform:scale(1.06)}
    .player .play svg{width:30px;height:30px;margin-left:5px;fill:#171717}
    .aula-login,.aula-status{font-size:13px;color:var(--text-secondary);margin-top:10px}
    .curso-progresso{font-size:13px;font-weight:650;color:var(--hl-text);margin-top:6px}
    .aula-assistida{color:var(--hl-text);font-weight:650}.aula-assistida::before{content:"\\2713\\00a0"}
    .ep.assistida .dur::before{content:"\\2713\\00a0";color:var(--hl-text);font-weight:700}
    .sr-assistida{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
    .aula-status{color:var(--text);font-weight:600}
    .lesson-eyebrow{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1.4px;color:var(--hl-text);margin:22px 0 8px}
    .lesson-title{font-size:26px;font-weight:750;letter-spacing:-.6px;line-height:1.25;margin-bottom:10px}
    .lesson-title.convite{margin:22px 0 4px}
    .lesson-title a{color:var(--text);text-decoration:none}.lesson-title a:hover{color:var(--hl-text)}
    .lesson-meta{font-size:14px;color:var(--text-secondary);display:flex;flex-wrap:wrap;gap:6px 16px;margin-bottom:20px}
    .material{border:1px solid var(--border);border-left:4px solid var(--hl);border-radius:10px;background:var(--bg-card);padding:18px 20px;margin-bottom:28px;display:grid;grid-template-columns:44px minmax(0,1fr) auto;grid-template-areas:"doc k btns" "doc ref btns" "doc src btns";gap:2px 16px;align-items:center}
    .material .doc{grid-area:doc;align-self:start;width:44px;height:52px;border:1px solid var(--border);border-radius:6px;display:flex;align-items:flex-end;justify-content:center;padding-bottom:6px;font-size:10px;font-weight:800;color:var(--hl-text);background:var(--tag-bg)}
    .material .k{grid-area:k;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1.2px;color:var(--text-secondary)}
    .material .ref{grid-area:ref;font-size:15px;line-height:1.45}
    .material .ref strong{font-weight:650}
    .material .btns{grid-area:btns;display:flex;flex-direction:column;gap:8px}
    .material .src{grid-area:src;font-size:12px;color:var(--text-secondary)}
    .desc h2{font-size:17px;font-weight:700;margin:26px 0 10px}
    .desc p{font-size:16px;line-height:1.7;margin-bottom:12px}
    .desc ul{padding-left:20px}.desc li{font-size:15px;line-height:1.6;margin-bottom:6px}
    .desc .btn{margin-top:8px}
    .chapters{list-style:none;padding:0!important;display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:2px 18px}
    .chapters li{margin:0}
    .chapters button{background:none;border:0;padding:6px 0;font:inherit;font-size:14px;color:var(--text);cursor:pointer;text-align:left;display:flex;gap:10px}
    .chapters button span{font-variant-numeric:tabular-nums;color:var(--hl-text);font-weight:650;min-width:44px}
    .chapters button:hover{color:var(--hl-text)}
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
    .ep .dur{font-size:12px;color:var(--text-secondary);font-variant-numeric:tabular-nums}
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
      .player{border-radius:0;margin:0 -24px}
    }
    @media (max-width:700px){.player{margin:0 -16px}}
"""


def head(parts: dict, title: str, desc: str, url: str, og_type: str, image: str, ld: object) -> str:
    # "<" vira \u003c: nenhum texto do snapshot fecha o <script> nem abre tag dentro do JSON-LD.
    ld_json = json.dumps(ld, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")
    t, d = E(title, quote=True), E(desc, quote=True)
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
  <meta property="og:image" content="{E(image, quote=True)}"/>
  <meta property="og:image:width" content="1280"/>
  <meta property="og:image:height" content="720"/>
  <meta property="og:type" content="{og_type}">
  <meta property="og:locale" content="pt_BR">
  <meta property="og:site_name" content="Guilherme Favaron">
  <meta name="twitter:card" content="summary_large_image"/>
  <meta name="twitter:title" content="{t}"/>
  <meta name="twitter:description" content="{d}"/>
  <meta name="twitter:image" content="{E(image, quote=True)}"/>
  <link rel="canonical" href="{E(url, quote=True)}">
  {parts['css']}
  <style>{CSS}  </style>
  <script type="application/ld+json">{ld_json}</script>
{parts['analytics']}
{parts['icons']}
</head>
"""


def course_head(snap: dict, total: str, landing: bool) -> str:
    name = ('<h1 class="course-name">Sutskever 30</h1>' if landing
            else f'<p class="course-name"><a href="{BASE}">Sutskever 30</a></p>')
    return f"""      <div class="crumbs"><a href="/cursos/">Cursos</a> / {'Sutskever 30' if landing else f'<a href="{BASE}">Sutskever 30</a>'}</div>
      <header class="course-head">
        <div>
          {name}
          <p class="sub">{E(SUB)}</p>
          <p class="curso-progresso" id="curso-progresso" role="status" hidden></p>
        </div>
        <div class="course-chips"><span class="pill">{NIVEL}</span><span class="pill">Gratuito</span><span class="pill">{len(snap['aulas'])} aulas</span><span class="pill">{total}</span></div>
      </header>
"""


def player(aula: dict) -> str:
    return f"""          <div class="player" id="aula-player" data-video="{E(aula['video_id'])}" data-curso="{CURSO_SLUG}" data-aula="{aula['n']}" data-titulo="{E(f"Aula {aula['n']:02d}: {aula['nome_curto']}", quote=True)}">
            <img src="https://i.ytimg.com/vi/{E(aula['video_id'])}/hqdefault.jpg" srcset="https://i.ytimg.com/vi/{E(aula['video_id'])}/hqdefault.jpg 480w, {E(thumb(aula['video_id']), quote=True)} 1280w" sizes="(max-width: 900px) 100vw, 800px" alt="" width="1280" height="720">
            <button type="button" aria-label="{E(f"Assistir à aula {aula['n']:02d}: {aula['nome_curto']}", quote=True)}"><span class="play"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 4l15 8-15 8z"/></svg></span></button>
          </div>
          <p class="aula-login" id="aula-login">{E(LOGIN_HINT)}</p>
          <p class="aula-status" id="aula-status" role="status" hidden></p>
"""


def capa() -> str:
    """Capa estática da abertura: sem botão nem player (nada do YouTube carrega aqui). O data-curso deixa o curso.js
    ler o progresso da pessoa logada (lista e contador), sem inscrição nem medição."""
    return f"""          <div class="player capa" id="curso-capa" data-curso="{CURSO_SLUG}">
            <img src="{CAPA}" alt="{E(CAPA_ALT, quote=True)}" width="1280" height="720">
          </div>
"""


def convite(aula: dict) -> str:
    """'Comece pela aula 01: CS231n, como uma rede neural aprende a ver' (texto aprovado pelo Gui em 30/11)."""
    nome, sep, resto = aula["titulo"].partition(": ")
    if not sep or not nome.strip() or not resto.strip():
        raise BuildError(f"título da aula {aula['n']} sem o formato 'Nome: assunto': {aula['titulo']!r}")
    return f"Comece pela aula {aula['n']:02d}: {nome}, {resto}"


def sidebar(snap: dict, by_n: dict, total: str, current: int | None) -> str:
    rows = []
    for act in snap["atos"]:
        rows.append(f'<div class="act">{E(act["nome"])}</div>')
        for n in act["aulas"]:
            a = by_n[n]
            cur = ' aria-current="page"' if n == current else ""
            rows.append(f'<a class="ep" href="{BASE}{a["slug"]}/" data-aula-num="{n}"{cur}><span class="num">{n:02d}</span>'
                        f'<span>{E(a["nome_curto"])}</span><span class="dur">{minutes(a["duracao_s"])}</span></a>')
    return f"""        <aside>
          <details class="aula-lista" open>
            <summary><b>Todas as aulas</b><span>{len(snap['aulas'])} aulas · {total}</span></summary>
            <div class="aula-scroll">{''.join(rows)}</div>
            <p class="about">{E(NOTA_SERIE)} <a href="{IMPL_URL}" target="_blank" rel="noopener">repositório no GitHub &#8599;</a></p>
          </details>
        </aside>
"""


def material(aula: dict) -> str:
    m, r = aula["material"], aula["referencia"]
    doc = "PDF" if m["tipo"] == "pdf" else "WEB"
    origem = ("Arquivo original em " if m["tipo"] == "pdf" else "Página original em ") + m["host"]
    veiculo = r["veiculo"]
    extra = f", {E(veiculo)}" if veiculo and not veiculo.startswith("arXiv") else ""
    return f"""          <section class="material" aria-label="Material da aula">
            <div class="doc" aria-hidden="true">{doc}</div>
            <div class="k">Material da aula</div>
            <div class="btns"><a class="btn btn-primary" href="{E(m['url'], quote=True)}" target="_blank" rel="noopener" data-aula-material>{E(material_label(aula))} {'&#8595;' if m['tipo'] == 'pdf' else '&#8599;'}</a></div>
            <div class="ref"><strong>{E(r['titulo'])}</strong>. {E(r['autores'])}, {r['ano']}{extra}.</div>
            <div class="src">{E(origem)}</div>
          </section>
"""


def lesson_ld(aula: dict) -> dict:
    url = page_url(aula)
    return {
        "@context": "https://schema.org",
        "@type": "VideoObject",
        "@id": url + "#video",
        "name": aula["titulo"],
        "description": " ".join(aula["abertura"]),
        "thumbnailUrl": [thumb(aula["video_id"]), f"https://i.ytimg.com/vi/{aula['video_id']}/hqdefault.jpg"],
        "uploadDate": aula["publicado_em"],
        "duration": iso_duration(aula["duracao_s"]),
        "embedUrl": f"https://www.youtube-nocookie.com/embed/{aula['video_id']}",
        "inLanguage": "pt-BR",
        "url": url,
        "author": {"@id": PERSON_ID},
        "isPartOf": {"@id": COURSE_ID},
        "learningResourceType": "Aula em vídeo",
        "position": aula["n"],
    }


def course_ld(snap: dict) -> dict:
    total = sum(a["duracao_s"] for a in snap["aulas"])
    return {
        "@context": "https://schema.org",
        "@type": "Course",
        "@id": COURSE_ID,
        "name": "Sutskever 30",
        "description": " ".join(snap["sobre"]),
        "url": SITE + BASE,
        "inLanguage": "pt-BR",
        "educationalLevel": NIVEL,
        "isAccessibleForFree": True,
        "image": SITE + CAPA,
        "provider": {"@id": PERSON_ID},
        "author": {"@id": PERSON_ID},
        "offers": {"@type": "Offer", "price": 0, "priceCurrency": "BRL", "category": "Free"},
        "hasCourseInstance": {"@type": "CourseInstance", "courseMode": "Online", "courseWorkload": iso_duration(total)},
        "hasPart": [{"@type": "VideoObject", "@id": page_url(a) + "#video", "name": a["titulo"], "url": page_url(a)}
                    for a in snap["aulas"]],
    }


def render(snap: dict, parts: dict, js_version: str, aula: dict | None) -> str:
    by_n = {a["n"]: a for a in snap["aulas"]}
    total = total_label(sum(a["duracao_s"] for a in snap["aulas"]))
    landing = aula is None
    shown = by_n[1] if landing else aula
    if landing:
        title = "Sutskever 30: os artigos da lista de leitura de Ilya Sutskever, explicados em português | Guilherme Favaron"
        desc = description(SUB + " " + snap["sobre"][0])
        ld: object = course_ld(snap)
        og_type = "website"
    else:
        title = f"{aula['titulo']} | Sutskever 30 | Guilherme Favaron"
        desc = description(" ".join(aula["abertura"]))
        ld = lesson_ld(aula)
        og_type = "video.other"
    image = SITE + CAPA if landing else thumb(shown["video_id"])
    out = [head(parts, title, desc, page_url(aula), og_type, image, ld)]
    out.append(f"""<body>
  <div class="container wide">
{parts['nav']}

    <main>
{course_head(snap, total, landing)}      <div class="course-layout">
        <article>
""")
    if landing:
        about = "".join(f"<p>{E(p)}</p>" for p in snap["sobre"])
        out.append(f"""{capa()}          <h2 class="lesson-title convite"><a href="{BASE}{shown['slug']}/">{E(convite(shown))}</a></h2>
          <div class="desc">
            <h2>Sobre o curso</h2>
            {about}
            <a class="btn btn-primary" href="{BASE}{shown['slug']}/">Começar pela aula 01 &#8594;</a>
          </div>
        </article>
""")
    else:
        intro = "".join(f"<p>{E(p)}</p>" for p in aula["abertura"])
        topics = "".join(f"<li>{E(t)}</li>" for t in aula["topicos"])
        chapters = "".join(f'<li><button type="button" data-aula-capitulo data-t="{c["t"]}"><span>{E(c["rotulo"])}</span>'
                           f'{E(c["nome"])}</button></li>' for c in aula["capitulos"])
        prev_a, next_a = by_n.get(aula["n"] - 1), by_n.get(aula["n"] + 1)
        pager = []
        if prev_a:
            pager.append(f'<a href="{BASE}{prev_a["slug"]}/"><small>&#8592; Aula anterior</small>{prev_a["n"]:02d} {E(prev_a["nome_curto"])}</a>')
        if next_a:
            pager.append(f'<a class="next" href="{BASE}{next_a["slug"]}/"><small>Próxima aula &#8594;</small>{next_a["n"]:02d} {E(next_a["nome_curto"])}</a>')
        out.append(f"""{player(aula)}          <div class="lesson-eyebrow">Aula {aula['n']:02d} de {len(snap['aulas'])} · {E(aula['ato'])}</div>
          <h1 class="lesson-title">{E(aula['titulo'])}</h1>
          <div class="lesson-meta"><span>{minutes(aula['duracao_s'])}</span><span>Original de {aula['ano']}</span><span class="aula-assistida" id="aula-assistida" hidden>{BADGE_ASSISTIDA}</span></div>
{material(aula)}          <div class="desc">
            {intro}
            <h2>Nesta aula</h2>
            <ul>{topics}</ul>
            <h2>Capítulos</h2>
            <ul class="chapters">{chapters}</ul>
          </div>
          <nav class="pager" aria-label="Aulas">{''.join(pager)}</nav>
        </article>
""")
    out.append(sidebar(snap, by_n, total, None if landing else aula["n"]))
    out.append(f"""      </div>
    </main>

{parts['footer']}
  </div>
{parts['scripts']}
  <script src="/assets/curso.js?v={js_version}"></script>
</body>
</html>
""")
    return "".join(out)


def build(snapshot: Path = SNAPSHOT, index: Path = COURSES_INDEX, curso_js: Path = CURSO_JS) -> dict[str, str]:
    """{caminho relativo a cursos/sutskever-30/: html}."""
    snap = json.loads(snapshot.read_text(encoding="utf-8"))
    parts = shared_parts(index.read_text(encoding="utf-8"))
    v = curso_js_version(curso_js.read_bytes())
    pages = {"index.html": render(snap, parts, v, None)}
    for a in snap["aulas"]:
        if not re.fullmatch(r"\d{2}-[a-z0-9-]+", a["slug"]):
            raise BuildError(f"slug inválido: {a['slug']!r}")
        if not VIDEO_ID_RE.fullmatch(a.get("video_id", "")):
            raise BuildError(f"video_id inválido na aula {a.get('n')}: {a.get('video_id')!r}")
        pages[f"{a['slug']}/index.html"] = render(snap, parts, v, a)
    return pages


def existing(out: Path) -> dict[str, str]:
    if not out.is_dir():
        return {}
    return {p.relative_to(out).as_posix(): p.read_text(encoding="utf-8") for p in sorted(out.rglob("*")) if p.is_file()}


def main(argv: list[str] | None = None, out: Path = OUT, **kw) -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    ap.add_argument("--check", action="store_true", help="só confere; falha se cursos/sutskever-30/ diferir do gerador")
    a = ap.parse_args(argv)
    try:
        pages = build(**kw)
    except (BuildError, OSError, KeyError, ValueError) as e:
        print(f"build_sutskever30: {e}", file=sys.stderr)
        return 1
    have = existing(out)
    if a.check:
        diff = sorted(k for k in set(pages) | set(have) if pages.get(k) != have.get(k))
        if diff:
            print(f"build_sutskever30: {len(diff)} arquivo(s) de cursos/sutskever-30/ diferente(s) do gerador "
                  f"(rode scripts/build_sutskever30.py): {', '.join(diff[:5])}", file=sys.stderr)
            return 1
        print(f"build_sutskever30: {len(pages)} páginas iguais ao gerador")
        return 0
    for k in sorted(set(have) - set(pages)):
        (out / k).unlink()
    for k, text in pages.items():
        p = out / k
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    for d in sorted((p for p in out.rglob("*") if p.is_dir()), reverse=True):
        if not any(d.iterdir()):
            d.rmdir()
    print(f"build_sutskever30: {len(pages)} páginas em {out.relative_to(ROOT) if out.is_relative_to(ROOT) else out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
