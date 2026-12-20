#!/usr/bin/env python3
"""Gera o ChatGPT no dia a dia a partir de dados/. Use --check no CI."""
from __future__ import annotations

import argparse
import hashlib
from html import escape as esc
import json
from pathlib import Path
import re

from rodape import rodape
from build_msai import description, existing, shared_parts, write_tree

ROOT = Path(__file__).resolve().parents[1]
SLUG = "chatgpt-no-dia-a-dia"
BASE = "/cursos/" + SLUG + "/"
OUT = ROOT / "cursos" / SLUG
DATA = ROOT / "dados" / SLUG
SITE = "https://guifav.dev"
NAME = "ChatGPT no dia a dia"
AUTHOR = "Guilherme Favaron"
COURSE_ID = SITE + BASE + "#curso"
COVER = SITE + f"/assets/cursos/{SLUG}-capa.png"
COVER_ALT = f"{NAME}, 31 aulas gratuitas em texto com {AUTHOR}"
OS = {"mac": "Mac", "windows": "Windows"}
SLOTS = {"jobTitle", "workplace"}
SANDBOX = {f.name: f.read_text() for f in DATA.iterdir() if f.suffix in {".md", ".csv"}}
TRACKS = {"people-heavy", "produto-ops", "comercial"}


def asset(name):
    path = ROOT / "assets" / name
    return "/assets/" + name + "?v=" + hashlib.sha256(path.read_bytes()).hexdigest()[:12]


def check(ok, message):
    if not ok:
        raise ValueError(message)


def fields(obj, names):
    check(isinstance(obj, dict) and set(obj) == set(names.split()), f"Campos inesperados, esperado {names}")


def plain(s):
    check(isinstance(s, str) and s.strip(), "Texto vazio")
    check(not re.search(r"~~|[*{}\x60]|\]\(|<(?!(?:destinatário>))|(?:^|\n)\s*#{1,6}\s|__|(?<!\w)_(?=\S)", s), "Marcação desconhecida")
    return esc(s)


def download_link(name, file):
    fmt = {".md": "Markdown", ".csv": "CSV"}[Path(name).suffix]
    return f'<a href="{BASE}sandbox/{esc(name)}" download>{plain(file["label"])} ({fmt})</a>'


def inline(s, *, links=True, download=None):
    def link(m):
        name = m[1].rstrip(".")
        check(name in SANDBOX and download is not None, "Arquivo desconhecido ou fora da prática")
        return download(name) + m[1][len(name):]

    parts = s.split("**")
    check(len(parts) % 2 == 1, "Negrito sem fechamento")
    result = []
    for i, part in enumerate(parts):
        if i % 2:
            check(part.strip(), "Negrito vazio")
        text = plain(part) if part.strip() else part
        if links:
            text = re.sub(BASE + r"sandbox/([a-zA-Z0-9_.-]+)", link, text)
            # Só o endereço completo e isolado, depois de validar e escapar a prosa.
            text = re.sub(r"(?<!\S)https://chatgpt\.com/(?=[.,!?]?(?:\s|$))",
                          '<a href="https://chatgpt.com/">https://chatgpt.com/</a>', text)
        result.append(f"<strong>{text}</strong>" if i % 2 else text)
    return "".join(result)


def prompt(b, level=2):
    fields(b, "type label body" + (" slots" if "slots" in b else ""))
    slots = {}
    for slot in b.get("slots", []):
        fields(slot, "key label default")
        key = slot["key"]
        check(key in SLOTS and key not in slots, "Campo de prompt desconhecido")
        slots[key] = slot
    parts = re.split(r"\{\{([a-zA-Z]+)\}\}", b["body"])
    check(set(parts[1::2]) == set(slots), "Campos do prompt divergentes")
    for i in range(1, len(parts), 2):
        slot = slots[parts[i]]
        # Só um campo declarado vira input. O texto entre colchetes continua literal.
        default = plain(slot["default"])
        parts[i] = (f'<mark>{default}</mark>'
                    f'<input data-slot="{slot["key"]}" aria-label="{plain(slot["label"])}" autocomplete="off" '
                    f'placeholder="{default}" size="{min(24,len(slot["default"])+2)}" hidden>')
    text = "".join(x if i % 2 else inline(x, links=False) for i, x in enumerate(parts))
    return (f'<section class="prompt" data-clarity-mask="true"><h{level}>{plain(b["label"])}</h{level}>'
            f'<div class="prompt-body">{text}</div>'
            '<span role="status" aria-atomic="true"></span></section>')


def manual_help(text):
    # O navegador com JS habilitado ignora noscript mesmo quando o cliente falha.
    message = plain(text)
    return f'<noscript><p>{message}</p></noscript><p data-manual>{message}</p>'


def diagnostic(b, level=2):
    fields(b, "type tracks instructions actions noScript")
    tasks, options = [], []
    check(isinstance(b["tracks"], list) and len(b["tracks"]) == len(TRACKS), "Trilhas incompletas")
    for track in b["tracks"]:
        fields(track, "id name task")
        check(isinstance(track["id"], str) and track["id"] in TRACKS, "Trilha desconhecida")
        name = plain(track["name"])
        tasks.append(f'<p><strong>{name}</strong> · {plain(track["task"])}</p>')
        options.append(f'<option value="{esc(track["id"])}">{name}</option>')
    check({t["id"] for t in b["tracks"]} == TRACKS, "Trilha repetida")
    return (f'<section class="trilha" data-clarity-mask="true"><h{level}>Sua trilha</h{level}>{"".join(tasks)}'
            f'{manual_help(b["noScript"])}'
            f'<form id="diagnostico" autocomplete="off" hidden><p>{inline(b["instructions"])}</p>'
            '<label>Trilha<select name="track" required><option value="">Escolha uma trilha</option>'
            f'{"".join(options)}</select></label><button type="submit">Salvar minha trilha</button>'
            f'<p id="resultado" role="status" aria-atomic="true"></p><p>{inline(b["actions"])}</p></form></section>')


def block(b, download=None, *, level=2):
    kind = b["type"]
    if kind == "paragraph":
        fields(b, "type content")
        return f'<p>{inline(b["content"], download=download)}</p>'
    if kind == "subheading":
        fields(b, "type text")
        return f'<h{level}>{inline(b["text"])}</h{level}>'
    if kind == "numbered":
        fields(b, "type steps")
        return "<ol>" + "".join(f"<li>{inline(s, download=download)}</li>" for s in b["steps"]) + "</ol>"
    if kind == "prompt-fillable":
        return prompt(b, level)
    if kind == "diagnostic":
        return diagnostic(b, level)
    if kind in {"callout", "track-callout"}:
        attr = ""
        fields(b, "type variant title body" + (" tracks" if kind == "track-callout" else ""))
        if kind == "track-callout":
            check(set(b["tracks"]) <= TRACKS, "Trilha desconhecida")
            attr = f' data-for="{" ".join(b["tracks"])}"'
        check(b["variant"] in ("warning", "info", "tip"), "Destaque desconhecido")
        return (f'<aside class="dica {b["variant"]}"{attr}><h{level}>{inline(b["title"])}</h{level}>'
                f'<p>{inline(b["body"])}</p></aside>')
    if kind == "rubric":
        fields(b, "type title criteria")
        items = []
        for c in b["criteria"]:
            fields(c, "criterion good bad")
            items.append(f'<section><h{level+1}>{inline(c["criterion"])}</h{level+1}><p><b>Bom</b> {inline(c["good"])}</p>'
                         f'<p><b>Ruim</b> {inline(c["bad"])}</p></section>')
        return f'<section class="rubrica"><h{level}>{inline(b["title"])}</h{level}>{"".join(items)}</section>'
    if kind == "comparison":
        fields(b, "type panels")
        panels = []
        for p in b["panels"]:
            fields(p, "label blocks")
            panels.append(f'<section><h{level}>{inline(p["label"])}</h{level}>'
                          f'{blocks(p["blocks"], download, level=level+1)}</section>')
        return '<div class="comparar">' + "".join(panels) + "</div>"
    if kind == "os-tabs":
        fields(b, "type tabs")
        buttons, panels = [], []
        for tab in b["tabs"]:
            fields(tab, "os blocks")
            os = tab["os"]
            label = OS[os]
            buttons.append(f'<button type="button" id="tab-{os}" role="tab" aria-controls="os-{os}">{label}</button>')
            panels.append(f'<section role="tabpanel" tabindex="0" aria-labelledby="tab-{os}" id="os-{os}">'
                          f'<h{level}>{label}</h{level}>{blocks(tab["blocks"], download, level=level+1)}</section>')
        return f'<div role="tablist" aria-label="Sistema operacional" hidden>{"".join(buttons)}</div>{"".join(panels)}'
    raise ValueError(f"Bloco desconhecido {kind}")


def blocks(items, download=None, *, level=2):
    rendered = []
    child_level = level
    for b in items:
        if b["type"] == "subheading":
            rendered.append(block(b, download, level=level))
            child_level = level + 1
        else:
            rendered.append(block(b, download, level=child_level))
    return "\n".join(rendered)


def path(day):
    return BASE + "dia/" + day["id"] + "/"


def measured_time(day):
    if "durationMinutes" not in day:
        return ""
    return f'{day["durationMinutes"]} min no teste em voz alta'


def practice_time(day, *, in_index=False):
    time = measured_time(day)
    if not time:
        return ""
    label = f'Prática principal · {time}'
    return f'<span class="tempo">{label}</span>' if in_index else f"<p>{label}</p>"


def preparation(program, day):
    mode = plain(program["practiceModes"][day["mode"]])
    return f'<span class="preparo"><strong>{mode}.</strong> {plain(day["preparation"])}</span>'


def index(program):
    weeks = []
    for w in program["weeks"]:
        optional = "".join(f" {key}" for key in ("notice", "noScript", "sharedPrompt", "durationNote") if key in w)
        fields(w, "id weekLabel theme summary requirements days" + optional)
        timing = ""
        if "durationNote" in w:
            note = plain(w["durationNote"])
            if any("durationMinutes" in d for d in w["days"]):
                timing = f"<p>{note}</p>"
        summary = "O que preparar" + (" e como medimos o tempo" if timing else "")
        links = "".join(f'<li><a href="{path(d)}" data-aula="{d["aula"]}">'
                        f'<span>{plain(d["weekdayLabel"])}</span><span><b>{plain(d["title"])}</b>'
                        f'{practice_time(d, in_index=True)}{preparation(program, d)}</span>'
                        '<span class="feito" hidden>Concluída</span></a></li>' for d in w["days"])
        weeks.append(f'<section class="semana"><span class="rotulo">{plain(w["weekLabel"])}</span>'
                     f'<h2>{plain(w["theme"])}</h2><details><summary>{summary}</summary>'
                     f'<p>{inline(w["summary"])}</p><p>{plain(w["requirements"])}</p>{timing}</details>'
                     f'<ol>{links}</ol></section>')
    return '<div id="aulas">' + "\n".join(weeks) + '</div>'


def optin():
    key, = re.findall(r'data-sitekey="([A-Za-z0-9_-]+)"', (ROOT / "index.html").read_text())
    return f"""<section class="emails" id="emails" aria-label="Emails do curso" data-clarity-mask="true">
<div id="convite" hidden>
<h2>Uma aula por email</h2>
<p>Receba as aulas e os lembretes do curso. Você pode parar quando quiser, aqui ou pelo link em cada email.</p>
</div>
<form id="email-curso" hidden>
<label>Seu email <input name="email" type="email" autocomplete="email" required maxlength="254"></label>
<div data-turnstile="{key}"></div>
<button>Receber as aulas por email</button>
</form>
<button type="button" id="preferencia" hidden>Receber as aulas por email</button>
<p role="status" tabindex="-1"></p><a href="/privacidade/#cursos">Como uso seus dados</a>
</section>"""


def lesson_blocks(day, week, files):
    pending = {name for name, file in files.items() if day["id"] in file.get("uses", {})}

    def download(name):
        check(name in pending, f'{day["id"]} tem download repetido ou sem uso declarado para {name}')
        pending.remove(name)
        return download_link(name, files[name])

    items = []
    references = 0
    for position, b in enumerate(day["blocks"], 1):
        check(isinstance(b, dict) and isinstance(b.get("type"), str),
              f'{day["id"]} tem um bloco sem tipo válido na posição {position}')
        if b["type"] == "shared-prompt":
            fields(b, "type")
            check("sharedPrompt" in week, f'{day["id"]} usa shared-prompt sem sharedPrompt na semana')
            b = week["sharedPrompt"]
            references += 1
        items.append(b)
    if "sharedPrompt" in week:
        check(references == 1, f'{day["id"]} precisa de exatamente um bloco shared-prompt')
    html = blocks(items, download)
    check(not pending, f'{day["id"]} sem link para {sorted(pending)}')
    return html


def lesson_index(days, current):
    items = []
    for day in days:
        here = ' aria-current="page"' if day == current else ""
        items.append(f'<li><a href="{path(day)}" data-aula="{day["aula"]}"{here}>'
                     f'<b>{plain(day["weekdayLabel"])}</b> {plain(day["title"])}'
                     ' <span class="feito" hidden>Concluída</span></a></li>')
    return (f'<details class="indice"><summary>Índice das {len(days)} aulas</summary>'
            '<nav aria-label="Índice do curso"><ol>' + "\n".join(items) + '</ol></nav></details>')


def neighbor(day, rel, label):
    time = measured_time(day)
    duration = f'<span class="tempo">{time}</span>' if time else ""
    return (f'<a rel="{rel}" href="{path(day)}"><span>{label} · {plain(day["weekdayLabel"])}</span>'
            f'<strong>{plain(day["title"])}</strong>{duration}</a>')


def completion(days, current=None):
    last = days[-1]
    action = (f'<a href="{BASE}#aulas">Escolher uma aula para praticar de novo</a>' if current == last else
              f'<a href="{path(last)}">Rever a atividade do {plain(last["weekdayLabel"])}</a>')
    return f"""<section id="curso-concluido" hidden>
<h2>Você concluiu o curso <span>{len(days)}/{len(days)}</span></h2>
<p>Guarde o exemplo que você montou para consultar quando repetir a tarefa.</p>
{action}
<p id="certificado-emitir" hidden><a class="acao" href="/conta/#cursos">Emitir ou ver seu certificado</a></p>
<p id="certificado-entrar">Entre com a sua conta nesta página para salvar as 31 aulas e emitir o certificado.</p>
</section>"""


def lesson(program, day, days, week):
    n = day["aula"]
    manual = manual_help(week.get("noScript", "Sem JavaScript, selecione e copie o texto pelo navegador. "
                                  "Ao terminar, anote a conclusão da aula na sua nota."))
    notice = ""
    if "notice" in week:
        notice = f'<aside class="dica warning" aria-label="Aviso da semana"><p>{plain(week["notice"])}</p></aside>\n'
    notes = []
    for item in day.get("explainers", []):
        fields(item, "title body")
        notes.append(f'<details><summary>{inline(item["title"])}</summary><p>{inline(item["body"])}</p></details>')
    prev = neighbor(days[n-2], "prev", "Anterior") if n > 1 else ""
    nxt = (neighbor(days[n], "next", "Próxima") if n < len(days)
           else f'<a href="{BASE}">Voltar ao curso</a>')
    return f"""<div class="aula">
{lesson_index(days, day)}
<article class="dia">
<header><span class="rotulo">{plain(day["weekdayLabel"])} de 30</span>
<h1>{plain(day["title"])}</h1>{practice_time(day)}<p>{inline(day["subtitle"])}</p>
{preparation(program, day)}{manual}</header>
{notice}{lesson_blocks(day, week, program["files"])}
<section class="resumo"><h2>Para lembrar</h2><p>{inline(day["takeaway"])}</p></section>
{''.join(notes)}
<div class="concluir" hidden>
<button type="button" data-marcar="{n}" aria-describedby="estado-aula" disabled>Carregando progresso…</button>
<p id="estado-aula" role="status" aria-atomic="true"></p>
<button type="button" id="tentar-aula" aria-describedby="estado-aula" hidden>Tentar de novo</button>
</div>
</article>
<a id="continuar" hidden></a>
{completion(days, day)}
<nav class="paginacao" aria-label="Aulas vizinhas">{prev}{nxt}</nav>
</div>"""


def landing(program, days):
    return f"""<header class="capa">
<div><span class="rotulo">Curso gratuito &nbsp; / &nbsp; 4 semanas</span>
<h1>{NAME}</h1><p>{plain(program['tagline'])}</p>
<a id="retomar" class="acao" hidden></a>
<a href="{path(days[0])}" class="acao" id="continuar">Começar pelo Dia 0</a>
<a href="#aulas">Ver as 31 aulas</a>
{completion(days)}</div>
<p class="orientacao">{plain(program["orientation"])}</p>
<p data-manual>Você pode abrir qualquer aula pelos links abaixo. Sem JavaScript, anote onde parou para continuar depois.</p>
</header>
{index(program)}"""


def progress_map(days):
    cells = "".join(f'<i data-ponto="{d["aula"]}">{d["aula"]-1:02}</i>' for d in days)
    return f'<div class="mapa" aria-hidden="true">{cells}<i>Fim</i></div>'


def breadcrumbs(current=None):
    links = ['<a href="/cursos/">Cursos</a>']
    if current:
        links.append(f'<a href="{BASE}">{NAME}</a>')
    links.append(f'<span aria-current="page">{plain(current or NAME)}</span>')
    trail = '<span aria-hidden="true">/</span>'.join(links)
    return f'<nav class="trilha-topo" aria-label="Caminho da página">{trail}</nav>'


def structured_data(days, day, url, desc):
    person = {"@type": "Person", "@id": SITE + "/#person", "name": AUTHOR, "url": SITE + "/"}
    data = {
        "@context": "https://schema.org",
        "@type": "LearningResource" if day else "Course",
        "@id": url + "#aula" if day else COURSE_ID,
        "url": url, "name": day["title"] if day else NAME, "description": desc,
        "inLanguage": "pt-BR", "isAccessibleForFree": True, "image": COVER, "author": person,
    }
    if day:
        data["position"] = day["aula"]
        data["learningResourceType"] = "Aula em texto"
        data["isPartOf"] = {"@type": "Course", "@id": COURSE_ID, "name": NAME, "url": SITE + BASE}
    else:
        data["provider"] = person
        data["hasPart"] = [
            {"@type": "LearningResource", "@id": SITE + path(d) + "#aula", "url": SITE + path(d),
             "name": d["title"], "position": d["aula"]}
            for d in days
        ]
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("<", "\\u003c")


def render(parts, program, days, day=None, week=None):
    title = (day["title"] + " | " if day else "") + NAME + " | " + AUTHOR
    desc = description(day["subtitle"] if day else program["tagline"])
    url = SITE + (path(day) if day else BASE)
    ids = " ".join(d["id"] for d in days)
    body = lesson(program, day, days, week) if day else landing(program, days)
    # Na aula, só a região junto ao botão anuncia a atualização.
    live = '' if day else ' role="status" aria-atomic="true"'
    manual = ""
    if week and week["id"] == "week-1":
        manual = '<noscript><style>[data-copy], .concluir, .progresso, #emails { display: none }</style></noscript>'
    if day:
        manual += '<noscript><style>[data-manual] { display: none }</style></noscript>'
    return f"""<!DOCTYPE html>
<html lang="pt-BR" data-curso-texto="{SLUG}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{esc(title)}</title>
  <meta name="description" content="{esc(desc)}">
  <meta name="author" content="{AUTHOR}">
  <meta property="og:site_name" content="{AUTHOR}">
  <meta property="og:title" content="{esc(title)}">
  <meta property="og:description" content="{esc(desc)}">
  <meta property="og:url" content="{url}">
  <meta property="og:type" content="website">
  <meta property="og:locale" content="pt_BR">
  <meta property="og:image" content="{COVER}">
  <meta property="og:image:type" content="image/png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="{esc(COVER_ALT)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="{esc(title)}">
  <meta name="twitter:description" content="{esc(desc)}">
  <meta name="twitter:image" content="{COVER}">
  <meta name="twitter:image:alt" content="{esc(COVER_ALT)}">
  <link rel="canonical" href="{url}">
  <script type="application/ld+json">{structured_data(days, day, url, desc)}</script>
  {parts['css']}
  <link rel="stylesheet" href="{asset('curso-texto.css')}">{manual}
{parts['analytics']}
{parts['icons']}
</head>
<body>
  <div class="container wide">
{parts['nav']}
    <main class="curso-texto" data-dias="{ids}">
      {breadcrumbs(day["weekdayLabel"] if day else None)}
      <div class="leitura{'' if day else ' abertura'}">
        {body}
        <aside class="apoio">
          <section class="progresso" hidden>
            <h2>Seu progresso</h2>
            <p id="contagem" tabindex="-1">Carregando progresso…</p>
            <progress max="31" aria-labelledby="contagem"></progress>{'' if day else progress_map(days)}
            <p id="estado"{live}></p>
            <button type="button" id="tentar" aria-describedby="estado" hidden>Tentar de novo</button>
            <button type="button" id="entrar" aria-describedby="estado-login" hidden>Entrar com Google ou LinkedIn</button>
            <p id="estado-login" role="status"></p>
          </section>
          {optin()}
          <a href="{BASE}sandbox/">Arquivos para praticar</a>
        </aside>
      </div>
    </main>
{parts['footer']}
  </div>
{parts['scripts']}
  <script src="{asset('curso-texto.js')}"></script>
</body>
</html>
"""


def private_page(parts, action):
    signup = action == "confirmar"
    title = "Confirmar meu email" if signup else "Parar de receber as aulas"
    message = ("Confirme para receber as aulas e os lembretes do curso por email." if signup else
               "Você pode parar de receber os emails do curso e continuar fazendo as aulas. Seu progresso fica salvo.")
    return f"""<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title} | {NAME} | Guilherme Favaron</title>
{parts['css']}
<link rel="stylesheet" href="{asset('curso-texto.css')}">
</head>
<body>
<main class="container curso-texto" data-opcao="{action}">
<p class="rotulo">{NAME}</p>
<h1>{title}</h1>
<p>{message}</p>
<p data-manual>Para continuar, ative o JavaScript e abra de novo o link do email.</p>
<button type="button" hidden>{title}</button>
<p role="status"></p>
<a href="{BASE}">Voltar ao curso</a>
</main>
<div class="container">{rodape(False)}</div>
<script src="{asset('curso-texto.js')}"></script>
</body>
</html>
"""


def sandbox_page(parts, files, days):
    check(isinstance(files, dict) and len(files) == 7 and "README.md" in files and files.keys() == SANDBOX.keys(),
          "Catálogo de arquivos divergente")
    lessons = {d["id"]: d for d in days}
    cards = []
    for name, file in files.items():
        if name == "README.md":
            fields(file, "label description")
            kind = "arquivo guia"
            usage = f'<p>{plain(file["description"])}</p>'
        else:
            fields(file, "label uses")
            kind = "arquivo"
            uses = file["uses"]
            check(isinstance(uses, dict) and uses and uses.keys() <= lessons.keys(), f'Uso inválido de {name}')
            links = "".join(f'<li><a href="{path(d)}">{plain(d["weekdayLabel"])} · {plain(uses[key])}</a></li>'
                            for key, d in lessons.items() if key in uses)
            usage = f'<ul>{links}</ul>'
        cards.append(f'<article class="{kind}"><header><h2>{download_link(name, file)}</h2>'
                     f'<code>{esc(name)}</code></header>{usage}</article>')
    return f"""<!DOCTYPE html>
<html lang="pt-BR" data-curso-texto="{SLUG}"><head>
<meta charset="utf-8">
<meta name="robots" content="noindex">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Arquivos para praticar | {NAME} | Guilherme Favaron</title>
{parts["css"]}
<link rel="stylesheet" href="{asset('curso-texto.css')}">
{parts["analytics"]}
{parts["icons"]}</head>
<body><div class="container wide">
{parts["nav"]}
<main class="curso-texto sandbox">
{breadcrumbs("Arquivos para praticar")}
<h1>Arquivos para praticar</h1>
<p>Use só os exemplos fictícios do curso. Na Semana 2, os pedidos já incluem os trechos.
Na Semana 4, se for usar o Codex no computador, baixe só os arquivos indicados na aula.
No celular, faça a conferência em uma nota com os trechos da aula, sem baixar nem enviar nada.</p>
<p>Escolha o título para baixar o arquivo ou o dia para abrir a aula. Mantenha os nomes dos arquivos.</p>
<div class="arquivos">{''.join(cards)}</div>
<a href="{BASE}">Voltar ao curso</a></main>
{parts["footer"]}</div>
{parts["scripts"]}
</body></html>
"""


def build(program=None):
    if program is None:
        program = json.loads(DATA.with_suffix(".json").read_text())
    fields(program, "version productName tagline orientation practiceModes files weeks")
    check(program["productName"] == NAME and len(program["weeks"]) == 4, "Curso inesperado")
    modes = program["practiceModes"]
    check(isinstance(modes, dict), "Modos de prática inválidos")
    days = []
    for i, w in enumerate(program["weeks"], 1):
        if "sharedPrompt" in w:
            shared = w["sharedPrompt"]
            fields(shared, "type label body")
            check(shared["type"] == "prompt-fillable", "sharedPrompt deve ser um prompt-fillable")
            check(isinstance(shared["body"], str) and shared["body"].strip(), "Texto vazio em sharedPrompt")
        for d in w["days"]:
            optional = "".join(f" {key}" for key in ("explainers", "durationMinutes") if key in d)
            fields(d, "id weekdayLabel title subtitle blocks takeaway aula mode preparation" + optional)
            check(isinstance(d["mode"], str) and d["mode"] in modes, f'{d["id"]} sem modo de prática válido')
            if "durationMinutes" in d:
                minutes = d["durationMinutes"]
                check(type(minutes) is int and minutes > 0, f'{d["id"]} exige durationMinutes inteiro positivo')
            check(d["aula"] == len(days)+1 and d["id"] == f"week-{i}-day-{len(days)}", "Endereço inválido")
            days.append(d)
    check(len(days) == 31 and sum(len(d.get("explainers", [])) for d in days) == 61, "Conteúdo incompleto")
    check({d["mode"] for d in days} == modes.keys(), "Modo de prática sem aula")
    parts = shared_parts((ROOT / "cursos/index.html").read_text())
    # Só este curso precisa das versões por conteúdo para o login e a barra de cookies.
    for name in ("track.js", "consent.js"):
        parts["scripts"], count = re.subn(
            rf'<script src="/assets/{re.escape(name)}\?v=\d{{12}}"></script>',
            f'<script src="{asset(name)}"></script>', parts["scripts"])
        check(count == 1, f"Esperado um único script de {name} no bloco compartilhado")
    parts["scripts"] += f'\n  <script src="{asset("curso-texto-tema.js")}"></script>'
    pages = {"index.html": render(parts, program, days),
             "sandbox/index.html": sandbox_page(parts, program["files"], days)}
    for w in program["weeks"]:
        for d in w["days"]:
            pages[f'dia/{d["id"]}/index.html'] = render(parts, program, days, d, w)
    for action in ("unsubscribe", "confirmar"):
        pages[action + "/index.html"] = private_page(parts, action)
    pages.update({"sandbox/" + name: text for name, text in SANDBOX.items()})
    return pages


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    pages = build()
    current = existing(OUT)
    if args.check:
        diff = sorted(k for k in set(pages) | set(current) if k not in pages or pages[k].encode() != current.get(k))
        if diff:
            print("Páginas divergentes", diff)
            return 1
    else:
        check(not (set(current) - set(pages)), "A árvore contém arquivos fora do gerador")
        write_tree(OUT, pages)
    print(f"{NAME} — 31 aulas, 61 explicações, {len(pages)} arquivos")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
