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
SLOTS = {"jobTitle", "workplace"}
SANDBOX = {f.name: f.read_text() for f in DATA.iterdir() if f.suffix in {".md", ".csv"}}
TRACKS = {"people-heavy", "produto-ops", "comercial"}
SEM_JS = ("Sem JavaScript, selecione o texto do prompt, copie pelo navegador e anote as aulas que terminou. "
          "O site só guarda o progresso com o JavaScript ativo.")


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


def lacunas(text):
    """Destaca o que o aluno troca pelo próprio caso. O texto copiado não muda."""
    return re.sub(r"\[[^\[\]\n]+\]", lambda m: f'<span class="campo">{m[0]}</span>', text)


def prompt(b, level=3):
    fields(b, "type label body" + "".join(f" {key}" for key in ("slots",) if key in b))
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
    text = "".join(x if i % 2 else lacunas(inline(x, links=False)) for i, x in enumerate(parts))
    return (f'<section class="prompt" data-clarity-mask="true"><h{level}>{plain(b["label"])}</h{level}>'
            f'<div class="prompt-body">{text}</div>'
            '<span role="status" aria-atomic="true"></span></section>')


def manual_help(text):
    # O navegador com JS habilitado ignora noscript mesmo quando o cliente falha.
    message = plain(text)
    return f'<noscript><p>{message}</p></noscript><p data-manual>{message}</p>'


def diagnostic(b, level=3):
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


def block(b, download=None, *, level=3):
    kind = b["type"]
    if kind == "paragraph":
        fields(b, "type content")
        return f'<p>{inline(b["content"], download=download)}</p>'
    if kind == "numbered":
        fields(b, "type steps")
        return "<ol>" + "".join(f"<li>{inline(s, download=download)}</li>" for s in b["steps"]) + "</ol>"
    if kind == "prompt-fillable":
        return prompt(b, level)
    if kind == "ready-case":
        # O caso pronto da aula, para quem não tem um trabalho seu à mão.
        fields(b, "type blocks")
        check(all(x.get("type") in ("paragraph", "numbered", "prompt-fillable") for x in b["blocks"]),
              "Caso pronto só aceita texto, passos e pedidos")
        inner = "".join(block(x, download, level=level) for x in b["blocks"])
        return f'<details class="pronto"><summary>Sem um caso à mão? Use este</summary>{inner}</details>'
    if kind == "diagnostic":
        return diagnostic(b, level)
    if kind in {"callout", "track-callout"}:
        attr = ""
        fields(b, "type title body" + (" tracks" if kind == "track-callout" else ""))
        if kind == "track-callout":
            check(b["tracks"] and set(b["tracks"]) <= TRACKS, "Trilha desconhecida")
            attr = f' data-for="{" ".join(b["tracks"])}"'
        return (f'<aside class="dica"{attr}><h{level}>{inline(b["title"])}</h{level}>'
                f'<p>{inline(b["body"], download=download)}</p></aside>')
    raise ValueError(f"Bloco desconhecido {kind}")


def compare(c):
    """O antes e o depois com texto de verdade, e uma frase que diz o que mudou."""
    fields(c, "before after note")
    panels = []
    for key, name in (("before", "Antes"), ("after", "Depois")):
        fields(c[key], "label body")
        panels.append(f'<section class="{key}"><h3><span>{name}</span> {plain(c[key]["label"])}</h3>'
                      f'<p>{plain(c[key]["body"])}</p></section>')
    return f'<div class="comparar">{"".join(panels)}</div><p class="mudou">{inline(c["note"])}</p>'


def answer_key(c):
    """O curso define a régua. Cada sinal de erro vem com o conserto."""
    fields(c, "right fix")
    check(len(c["right"]) >= 2 and len(c["fix"]) >= 1, "Gabarito incompleto")
    right = "".join(f"<li>{inline(x)}</li>" for x in c["right"])
    fix = []
    for item in c["fix"]:
        fields(item, "sign do")
        fix.append(f'<div><dt>{inline(item["sign"])}</dt><dd>{inline(item["do"])}</dd></div>')
    return (f'<div class="certo"><h3>Acertou se</h3><ul>{right}</ul></div>'
            f'<div class="conserto"><h3>Se deu errado</h3><dl>{"".join(fix)}</dl></div>')


def path(day):
    return BASE + "dia/" + day["id"] + "/"


def minutes(day):
    return f'{day["durationMinutes"]} min'


def index(program):
    weeks = []
    for w in program["weeks"]:
        links = "".join(f'<li><a href="{path(d)}" data-aula="{d["aula"]}">'
                        f'<span class="dia-n">{plain(d["weekdayLabel"])}</span><b>{plain(d["title"])}</b>'
                        f'<span class="tempo">{minutes(d)}</span>'
                        '<span class="feito" hidden>Concluída</span></a></li>' for d in w["days"])
        weeks.append(f'<section class="semana"><header><span class="rotulo">{plain(w["weekLabel"])}</span>'
                     f'<h2>{plain(w["theme"])}</h2><p>{inline(w["promise"])}</p>'
                     f'<p class="preciso">{plain(w["requirements"])}</p></header><ol>{links}</ol></section>')
    return '<div id="aulas">' + "\n".join(weeks) + '</div>'


def optin():
    key, = re.findall(r'data-sitekey="([A-Za-z0-9_-]+)"', (ROOT / "index.html").read_text())
    return f"""<section class="emails" id="emails" aria-label="Emails do curso" data-clarity-mask="true">
<div id="convite" hidden>
<h2>Receba uma aula por email</h2>
<p>A próxima aula chega na sua caixa de entrada. Para sair, basta um clique em qualquer email.</p>
</div>
<form id="email-curso" hidden>
<label>Seu email <input name="email" type="email" autocomplete="email" required maxlength="254"></label>
<div data-turnstile="{key}"></div>
<button>Receber as aulas por email</button>
</form>
<button type="button" id="preferencia" hidden>Receber as aulas por email</button>
<p role="status" tabindex="-1"></p><a href="/privacidade/#cursos">Como uso seus dados</a>
</section>"""


def practice(day, files):
    pending = {name for name, file in files.items() if day["id"] in file.get("uses", {})}

    def download(name):
        check(name in pending, f'{day["id"]} tem download repetido ou sem uso declarado para {name}')
        pending.remove(name)
        return download_link(name, files[name])

    for position, b in enumerate(day["practice"], 1):
        check(isinstance(b, dict) and isinstance(b.get("type"), str),
              f'{day["id"]} tem um bloco sem tipo válido na posição {position}')
    html = "\n".join(block(b, download) for b in day["practice"])
    check(not pending, f'{day["id"]} sem link para {sorted(pending)}')
    return html


def lesson_index(program, current):
    weeks = []
    for w in program["weeks"]:
        items = []
        for day in w["days"]:
            here = ' aria-current="page"' if day == current else ""
            items.append(f'<li><a href="{path(day)}" data-aula="{day["aula"]}"{here}>'
                         f'<span class="dia-n">{day["aula"] - 1}</span> <span>{plain(day["title"])}</span>'
                         ' <span class="feito" hidden>Concluída</span></a></li>')
        opened = " open" if current in w["days"] else ""
        weeks.append(f'<details{opened}><summary>{plain(w["weekLabel"])} · {plain(w["theme"])}</summary>'
                     f'<ol>{"".join(items)}</ol></details>')
    return f'<nav class="indice" aria-label="Aulas do curso">{"".join(weeks)}</nav>'


def neighbor(day, rel, label):
    return (f'<a rel="{rel}" href="{path(day)}"><span>{label} · {plain(day["weekdayLabel"])}</span>'
            f'<strong>{plain(day["title"])}</strong></a>')


def completion(days, current=None):
    last = days[-1]
    action = (f'<a href="{BASE}#aulas">Voltar à lista de aulas</a>' if current == last else
              f'<a href="{path(last)}">Abrir a aula do {plain(last["weekdayLabel"])}</a>')
    return f"""<section id="curso-concluido" hidden>
<h2>Você concluiu o curso <span>{len(days)}/{len(days)}</span></h2>
<p>Agora é usar toda semana. Volte a qualquer aula quando precisar do prompt.</p>
{action}
<p id="certificado-emitir" hidden><a class="acao" href="/conta/#cursos">Emitir ou ver seu certificado</a></p>
<p id="certificado-entrar">Entre com a sua conta nesta página para salvar as 31 aulas e emitir o certificado.</p>
</section>"""


def lesson(program, day, days, week):
    n = day["aula"]
    doubts = []
    for item in day["explainers"]:
        fields(item, "title body")
        doubts.append(f'<details><summary>{inline(item["title"])}</summary><p>{inline(item["body"])}</p></details>')
    why = "".join(f"<p>{inline(p)}</p>" for p in day["why"])
    prev = neighbor(days[n-2], "prev", "Anterior") if n > 1 else ""
    nxt = (neighbor(days[n], "next", "Próxima") if n < len(days)
           else f'<a href="{BASE}"><span>Fim do curso</span><strong>Voltar à lista de aulas</strong></a>')
    return f"""<div class="aula">
<article class="dia">
<header><p class="rotulo">{plain(week["weekLabel"])} · {plain(day["weekdayLabel"])}</p>
<h1>{plain(day["title"])}</h1><p class="sub">{inline(day["subtitle"])}</p>
<p class="ficha"><span>{minutes(day)}</span><span>{plain(day["needs"])}</span></p>{manual_help(SEM_JS)}</header>
<section class="regra"><h2>A regra</h2><p>{inline(day["rule"])}</p></section>
<section class="porque">{why}</section>
<section class="exemplo"><h2>Antes e depois</h2>{compare(day["compare"])}</section>
<section class="agora"><h2>Faça agora</h2>{practice(day, program["files"])}</section>
<section class="gabarito"><h2>Gabarito</h2>{answer_key(day["check"])}</section>
<section class="resumo"><h2>Para guardar</h2><p>{inline(day["takeaway"])}</p></section>
<section class="duvidas"><h2>Dúvidas comuns</h2>{''.join(doubts)}</section>
<div class="concluir" hidden>
<button type="button" data-marcar="{n}" aria-describedby="estado-aula" disabled>Carregando progresso…</button>
<a id="continuar" class="acao" hidden></a>
<p id="estado-aula" role="status" aria-atomic="true"></p>
<button type="button" id="tentar-aula" aria-describedby="estado-aula" hidden>Tentar de novo</button>
</div>
</article>
{completion(days, day)}
<nav class="paginacao" aria-label="Aulas vizinhas">{prev}{nxt}</nav>
</div>"""


def landing(program, days):
    total = sum(d["durationMinutes"] for d in days)
    return f"""<header class="capa">
<p class="rotulo">Curso gratuito</p>
<h1>{NAME}</h1><p class="sub">{plain(program['tagline'])}</p>
<p class="ficha"><span>{len(days)} aulas em texto</span><span>{round(total / len(days))} min por aula, em média</span><span>Sem cadastro para ler</span><span>Certificado ao concluir</span></p>
<p class="acoes"><a href="{path(days[0])}" class="acao" id="continuar">Começar pelo Dia 0</a>
<a id="retomar" hidden></a></p>
<p class="orientacao">{plain(program["orientation"])}</p>
<p class="orientacao">O certificado é gratuito. Entre com a sua conta, marque as {len(days)} aulas como concluídas e emita em <a href="/conta/#cursos">guifav.dev/conta</a>.</p>
{completion(days)}
<p data-manual>{SEM_JS}</p>
</header>
{index(program)}"""


def progress_map(days):
    cells = "".join(f'<i data-ponto="{d["aula"]}">{d["aula"]-1}</i>' for d in days)
    return f'<div class="mapa" aria-hidden="true">{cells}</div>'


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
    manual = '<noscript><style>[data-manual] { display: none }</style></noscript>' if day else ""
    # O índice fica depois da aula no HTML e ao lado dela na tela larga.
    lista = lesson_index(program, day) if day else ""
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
          {lista}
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
<p>São os casos prontos do curso, com uma empresa, uma equipe e números inventados. Use quando não tiver um caso seu à mão.</p>
<p>O título baixa o arquivo. O dia abre a aula em que ele é usado.</p>
<div class="arquivos">{''.join(cards)}</div>
<a href="{BASE}">Voltar ao curso</a></main>
{parts["footer"]}</div>
{parts["scripts"]}
</body></html>
"""


def build(program=None):
    if program is None:
        program = json.loads(DATA.with_suffix(".json").read_text())
    fields(program, "version productName tagline orientation files weeks")
    check(program["productName"] == NAME and len(program["weeks"]) == 4, "Curso inesperado")
    days = []
    for i, w in enumerate(program["weeks"], 1):
        fields(w, "id weekLabel theme promise requirements days")
        for d in w["days"]:
            # A anatomia é obrigatória. Aula sem regra, exemplo ou gabarito não gera página.
            fields(d, "id weekdayLabel aula title subtitle durationMinutes needs "
                      "rule why compare practice check takeaway explainers")
            minutos = d["durationMinutes"]
            check(type(minutos) is int and minutos > 0, f'{d["id"]} exige durationMinutes inteiro positivo')
            check(d["why"] and d["explainers"], f'{d["id"]} sem explicação ou dúvidas')
            check(sum(b.get("type") == "ready-case" for b in d["practice"]) == 1, f'{d["id"]} exige um caso pronto')
            check(any(b.get("type") in ("prompt-fillable", "diagnostic") for b in d["practice"]),
                  f'{d["id"]} sem o que fazer')
            check(d["aula"] == len(days)+1 and d["id"] == f"week-{i}-day-{len(days)}", "Endereço inválido")
            days.append(d)
    check(len(days) == 31, "Conteúdo incompleto")
    parts = shared_parts((ROOT / "cursos/index.html").read_text())
    # Só este curso precisa das versões por conteúdo para o login e o card de cookies.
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
    print(f"{NAME} — 31 aulas, {len(pages)} arquivos")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
