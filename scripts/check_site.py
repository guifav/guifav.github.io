"""Verifica o site montado em _site/ antes do deploy.

- Todo link interno (href, src, srcset, poster, inclusive URLs absolutas de guifav.dev) aponta para
  um arquivo publicado. Pega base errado no blog e links para pastas fora do site
  (docs/, _next/, _mockups/).
- Antes do cutover (PRE_CUTOVER_NOINDEX em blog-src/src/consts.ts): toda página do blog
  tem meta robots com noindex, e nenhuma página fora do blog aponta para ele.
- rss.xml e sitemap.xml do blog são XML válido; o sitemap só lista páginas que existem e
  não lista posts com index: false nem as páginas da newsletter. Depois do cutover, esses
  posts e as páginas da newsletter continuam precisando de noindex.
- Sob /blog/ só há .html, .xml, mídia da lista e o catálogo de posts (blog/catalogo.json, #193).
- Ferramentas e guias (#104, #151, #166, #240): a home (seção e rodapé) e o rodapé do blog levam os links das ferramentas e do /ferramentas/, e /ferramentas/ lista as 4 ferramentas com CollectionPage.
- Rodapé (#240): toda página tem o rodapé da fonte única (blog-src/src/partials/rodape.html).
- Home (#240): cada tema mostra o número de artigos da página dele, cada curso de /cursos/ tem link e os números do
  portfólio batem com os projetos.
- /ferramentas/llm-ranking/ (#113, #166): a página sai com os 20 cards e a tabela resumo gerados no build, a data dos dados, o JSON-LD e a atribuição.
- Alarme secundário de conteúdo ativo nas páginas do blog (ver blog-src/CONTRATO-DE-CONTEUDO.md:
  a barreira de segurança é a limpeza no render e a lista de extensões, não este verificador).

Toda URL é resolvida pelo parser WHATWG do Node (scripts/resolve_urls.mjs), em lote. Sem Node,
o verificador falha fechado.

Uso:
    python3 scripts/check_site.py [--site _site] [--posts blog-src/src/content/posts]
                                  [--consts blog-src/src/consts.ts]
"""
from __future__ import annotations

import argparse
import colorsys
import functools
import json
import os
import re
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from html import unescape
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urljoin, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_sitemaps import canonical_is_self, robots_blocks, robots_disallow  # noqa: E402
import rodape as _rodape  # noqa: E402
import build_radar as _radar  # noqa: E402

SITE_HOST = "guifav.dev"
# Domínio antigo do Substack (#24): depois do cutover, nada no site aponta para ele.
OLD_DOMAIN = "guilhermefavaron.com.br"
OLD_HOSTS = {OLD_DOMAIN, "www." + OLD_DOMAIN}
BLOG_PREFIX = "/blog/"
# Toda página com o GA4 do site também carrega o Microsoft Clarity (mesmo escopo de medição).
GA4_TAG = "googletagmanager.com/gtag/js?id=G-K7Y87QNCX8"
CLARITY_MARKERS = ('"https://www.clarity.ms/tag/"+i', "zcs8f7r329")
SITE_ORIGIN = "https://" + SITE_HOST
SITEMAP_NS = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
RESOLVER = Path(__file__).resolve().parent / "resolve_urls.mjs"
# Atributos cujo alvo precisa existir quando o link é interno.
URL_ATTRS = {"href", "src", "poster"}
ACTIVE_PROTOCOLS = {"javascript:", "vbscript:", "data:"}
ACTIVE_URL_ATTRS = {"href", "src", "srcset", "data", "action", "formaction", "poster", "xlink:href", "cite", "background"}
# Nunca aparecem numa página do blog (nem no template).
FORBIDDEN_TAGS = {"object", "embed", "applet", "base", "frame", "frameset"}
# O único formulário do blog é o de inscrição da newsletter (#21), que vem do template: marcado com
# data-site-form, POST e com destino no Worker. Fora disso, e dentro do conteúdo do post, é alarme.
SITE_FORM_ATTR = "data-site-form"
SITE_FORM_ACTIONS = {"https://insights.guifav.dev/subscribe"}
# Páginas de tema (#104), /blog/tema/<id>/: indexáveis, com canonical próprio e no sitemap do blog.
TOPIC_PAGE = re.compile(r"blog/tema/[a-z0-9][a-z0-9-]*/index\.html")
# Páginas da newsletter (#21): noindex e fora do sitemap sempre, também depois do cutover (A10).
BLOG_PRIVATE_PAGES = frozenset({"assinar", "inscricao-enviada", "inscricao-confirmada", "inscricao-invalida"})
IFRAME_HOSTS = {
    "open.spotify.com", "creators.spotify.com", "podcasters.spotify.com",
    "www.youtube.com", "www.youtube-nocookie.com", "player.vimeo.com",
}
# Os scripts do template levam este atributo; script sem ele veio do conteúdo.
SITE_SCRIPT_ATTR = "data-site-script"
# Sob /blog/ (contrato, barreira 2): páginas, RSS e sitemap, mídia e a única exceção JSON abaixo.
BLOG_EXACT_SUFFIXES = {".html", ".xml"}
BLOG_MEDIA_SUFFIXES = {".webp", ".png", ".jpg", ".jpeg", ".gif", ".avif", ".mp4", ".webm"}
# Única exceção fora dessas extensões: gerado pelo template blog-src/src/pages/catalogo.json.ts (issue #193).
BLOG_CATALOG_PATH = "blog/catalogo.json"
# Rotas sob guifav.dev servidas por Workers na Cloudflare, fora do _site/ do GitHub Pages (#305).
WORKER_PATH_PREFIXES = ("/certificados/",)


class ResolverError(Exception):
    """Node ou o resolvedor de URL não rodou: o verificador falha fechado."""


def resolve_urls(pairs: list[tuple[str, str]]) -> list[dict | None]:
    """Resolve [base, ref] pelo URL do Node (WHATWG). Mesma ordem; None para URL inválida."""
    if not pairs:
        return []
    node = os.environ.get("CHECK_SITE_NODE") or shutil.which("node")
    if not node:
        raise ResolverError("node não encontrado no PATH")
    try:
        r = subprocess.run([node, str(RESOLVER)], input=json.dumps(pairs), capture_output=True,
                           text=True, timeout=120, check=False)
    except OSError as e:
        raise ResolverError(f"não foi possível rodar {node}: {e}") from e
    if r.returncode != 0:
        raise ResolverError(f"resolve_urls.mjs saiu com {r.returncode}: {r.stderr.strip()[:300]}")
    try:
        out = json.loads(r.stdout)
    except json.JSONDecodeError as e:
        raise ResolverError(f"resolve_urls.mjs devolveu algo que não é JSON: {r.stdout[:120]!r}") from e
    if not isinstance(out, list) or len(out) != len(pairs):
        raise ResolverError("resolve_urls.mjs devolveu uma lista de tamanho diferente")
    for item in out:
        # Cada item é null (URL inválida) ou {protocol, hostname, pathname}, todos strings.
        if item is None:
            continue
        if not isinstance(item, dict) or not all(isinstance(item.get(k), str) for k in ("protocol", "hostname", "pathname")):
            raise ResolverError(f"resolve_urls.mjs devolveu um item malformado: {item!r}"[:200])
    return out


def _old_host(res: dict | None) -> bool:
    """A URL resolvida aponta para o domínio antigo do Substack (com ou sem www e ponto final DNS)?"""
    return bool(res) and (res.get("hostname") or "").rstrip(".") in OLD_HOSTS


def _internal(res: dict | None) -> str | None:
    """Caminho no disco (sem percent-encoding) se a URL resolvida for deste site; senão None."""
    if not res or res["protocol"] not in ("http:", "https:"):
        return None
    if res["hostname"].rstrip(".") != SITE_HOST:
        return None
    return unquote(res["pathname"]) or "/"


def refresh_url(content: str) -> str | None:
    """URL de um <meta http-equiv="refresh">, pelos passos do HTML (shared declarative refresh steps): o tempo,
    depois ";", "," ou espaço, e a URL com ou sem "url=" e aspas. None se não há URL ou o conteúdo é inválido."""
    ws, i, n = " \t\n\f\r", 0, len(content)
    while i < n and content[i] in ws:
        i += 1
    j = i
    while i < n and content[i].isascii() and content[i].isdigit():
        i += 1
    if i == j and not (i < n and content[i] == "."):
        return None
    while i < n and (content[i] == "." or (content[i].isascii() and content[i].isdigit())):
        i += 1
    if i >= n:
        return None
    if content[i] not in ";," + ws:
        return None
    while i < n and content[i] in ws:
        i += 1
    if i < n and content[i] in ";,":
        i += 1
    while i < n and content[i] in ws:
        i += 1
    if i >= n:
        return None
    url = content[i:]
    k = i
    if content[k:k + 1].lower() == "u":
        k += 1
        if content[k:k + 1].lower() == "r":
            k += 1
            if content[k:k + 1].lower() == "l":
                k += 1
                while k < n and content[k] in ws:
                    k += 1
                if content[k:k + 1] == "=":
                    k += 1
                    while k < n and content[k] in ws:
                        k += 1
                    i = k
                    quote = content[i] if i < n and content[i] in "'\"" else ""
                    url = content[i + len(quote):]
                    if quote and quote in url:
                        url = url[:url.index(quote)]
    elif content[k:k + 1] in ("'", '"'):
        quote = content[k]
        url = content[k + 1:]
        if quote in url:
            url = url[:url.index(quote)]
    url = url.strip(ws)
    return url or None


def parse_srcset(value: str) -> list[str]:
    """URLs de um srcset, pela regra do HTML: a URL vai até um espaço; vírgula no fim da URL encerra o candidato."""
    urls: list[str] = []
    i, n = 0, len(value)
    ws = " \t\n\f\r"
    while i < n:
        while i < n and (value[i] in ws or value[i] == ","):
            i += 1
        if i >= n:
            break
        j = i
        while j < n and value[j] not in ws:
            j += 1
        url = value[i:j]
        i = j
        if url.endswith(","):
            url = url.rstrip(",")
        else:
            depth = 0
            while i < n:
                c = value[i]
                if c == "(":
                    depth += 1
                elif c == ")":
                    depth = max(0, depth - 1)
                elif c == "," and depth == 0:
                    break
                i += 1
        if url:
            urls.append(url)
    return urls


class _Page(HTMLParser):
    """Lê a página inteira: links, meta robots e conteúdo ativo (sem recortar por texto).

    URLs só são coletadas aqui; a interpretação é do resolvedor WHATWG, depois.
    """

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.refs: list[str] = []
        self.robots: list[str] = []
        self.active: list[str] = []
        # (descrição, url) de atributos que podem carregar esquema ativo, todas as ocorrências.
        self.url_values: list[tuple[str, str]] = []
        self.iframes: list[str] = []
        self.canonicals: list[str] = []
        self.main_depth = 0
        self.divs: list[bool] = []  # pilha de <div>: True para o div.post-body (conteúdo do post)
        self.post_body_links: list[str] = []  # hrefs de <a> dentro de div.post-body

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag: str) -> None:
        if tag == "main":
            self.main_depth = max(0, self.main_depth - 1)
        elif tag == "div" and self.divs:
            self.divs.pop()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "main":
            self.main_depth += 1
        # Atributo repetido: o navegador usa a primeira ocorrência.
        a: dict[str, str] = {}
        for k, v in attrs:
            a.setdefault(k, v or "")
        if tag == "meta" and a.get("name", "").lower() == "robots":
            self.robots.append(a.get("content", "").lower())
        if tag == "link" and "canonical" in a.get("rel", "").lower().split():
            self.canonicals.append(a.get("href", "").strip())
        if tag == "meta" and a.get("http-equiv", "").lower() == "refresh":
            # O navegador navega para essa URL: conta como link (destino, blog antes do cutover).
            u = refresh_url(a.get("content", ""))
            if u:
                self.refs.append(u)
        for k in URL_ATTRS:
            if k in a and a[k].strip():
                self.refs.append(a[k].strip())
        if "srcset" in a:
            self.refs.extend(parse_srcset(a["srcset"]))
        if tag == "iframe":
            self.iframes.append(a.get("src", "").strip())
        # Conteúdo ativo
        if tag == "div":
            self.divs.append("post-body" in a.get("class", "").split())
        if tag == "a" and any(self.divs):
            href = a.get("href", "").strip()
            if href:
                self.post_body_links.append(href)
        if tag in FORBIDDEN_TAGS:
            self.active.append(f"<{tag}>")
        if tag == "form" and not (
            SITE_FORM_ATTR in a and a.get("method", "").lower() == "post" and a.get("action", "") in SITE_FORM_ACTIONS
            and "formaction" not in a and not any(self.divs)
        ):
            self.active.append("<form>")
        if tag == "script" and SITE_SCRIPT_ATTR not in a:
            self.active.append("<script> fora do template")
        elif tag == "script" and self.main_depth > 0:
            # O template não tem script dentro de <main>; ali só há conteúdo.
            self.active.append("<script> dentro de <main>")
        # Todas as ocorrências, inclusive repetidas: qualquer uma ativa é problema.
        for k, v in ((k, v or "") for k, v in attrs):
            if k.startswith("on"):
                self.active.append(f"<{tag} {k}>")
            elif k == "srcdoc":
                self.active.append(f"<{tag} srcdoc>")
            elif k == "formaction":
                self.active.append(f"<{tag} formaction>")
                # Também é destino: fora do blog o conteúdo ativo não é barrado, mas o domínio antigo é (#50 r2).
                if v.strip():
                    self.url_values.append((f"<{tag} formaction={v[:40]!r}>", v.strip()))
            elif k in ACTIVE_URL_ATTRS:
                for u in (parse_srcset(v) if k == "srcset" else [v]):
                    if u.strip():
                        self.url_values.append((f"<{tag} {k}={v[:40]!r}>", u.strip()))


def frontmatter(text: str) -> dict[str, str]:
    """Campos simples (chave: valor) do bloco --- inicial de um markdown."""
    m = re.match(r"^---\r?\n(.*?)\r?\n---\r?\n", text, re.S)
    if not m:
        return {}
    out: dict[str, str] = {}
    for line in m.group(1).splitlines():
        km = re.match(r"^([A-Za-z_][\w-]*):\s*(.*)$", line)
        if km:
            out[km.group(1)] = _yaml_scalar(km.group(2))
    return out


def _yaml_scalar(raw: str) -> str:
    """Valor escalar simples: entre aspas (com escapes \\" e ''), ou sem aspas e sem o comentário ' #...'."""
    raw = raw.strip()
    if raw[:1] == '"':
        out: list[str] = []
        i = 1
        while i < len(raw):
            ch = raw[i]
            if ch == "\\" and i + 1 < len(raw):
                out.append(raw[i + 1])
                i += 2
                continue
            if ch == '"':
                return "".join(out)
            out.append(ch)
            i += 1
    elif raw[:1] == "'":
        out = []
        i = 1
        while i < len(raw):
            ch = raw[i]
            if ch == "'":
                if i + 1 < len(raw) and raw[i + 1] == "'":
                    out.append("'")
                    i += 2
                    continue
                return "".join(out)
            out.append(ch)
            i += 1
    return re.sub(r"\s+#.*$", "", raw).strip()


def read_pre_cutover(consts: Path) -> bool:
    m = re.search(r"export const PRE_CUTOVER_NOINDEX\s*=\s*(true|false)\s*;", consts.read_text(encoding="utf-8"))
    if not m:
        raise ValueError(f"PRE_CUTOVER_NOINDEX não encontrado em {consts}")
    return m.group(1) == "true"


def _robots_noindex(content: str) -> bool:
    directives = {d.strip() for d in content.lower().split(",")}
    return bool(directives & {"noindex", "none"})


# O Pages serve estas extensões como HTML (com script), em qualquer caixa.
HTML_SUFFIXES = {".html", ".htm", ".xhtml"}


def html_files(site: Path) -> list[Path]:
    return sorted(p for p in site.rglob("*") if p.is_file() and p.suffix.lower() in HTML_SUFFIXES)


def _page_url(site: Path, f: Path) -> str:
    rel = f.relative_to(site).as_posix()
    if rel == "index.html":
        return "/"
    if rel.endswith("/index.html"):
        return "/" + rel[: -len("index.html")]
    return "/" + rel


def _resolve(site: Path, path: str) -> tuple[bool, bool]:
    """(existe, existe_só_como_pasta_sem_barra)."""
    target = site / path.lstrip("/")
    if path.endswith("/"):
        return (target / "index.html").is_file(), False
    if target.is_file():
        return True, False
    if (target / "index.html").is_file():
        return False, True
    return False, False


def check(site: Path, posts: Path, pre_cutover: bool) -> list[str]:
    problems: list[str] = []
    noindex_slugs: set[str] = set()
    seen: dict[str, str] = {}
    indexable_slugs: set[str] = set()
    for md in sorted(posts.glob("**/*.md")):
        fm = frontmatter(md.read_text(encoding="utf-8"))
        slug = fm.get("slug") or md.stem
        rel_md = md.relative_to(posts).as_posix()
        if slug in seen:
            problems.append(f"posts: slug duplicado {slug!r}: {seen[slug]}, {rel_md}")
        seen[slug] = rel_md
        if not (site / "blog" / slug / "index.html").is_file():
            problems.append(f"posts: {rel_md} sem página publicada em /blog/{slug}/")
        if fm.get("index") == "false":
            noindex_slugs.add(slug)
        else:
            indexable_slugs.add(slug)

    # Contrato, barreira 2: sob /blog/ só páginas, RSS, sitemap, mídia da lista e o catálogo de posts (#193).
    for f in sorted((site / "blog").rglob("*")):
        if not f.is_file():
            continue
        rel_blog = f.relative_to(site).as_posix()
        if rel_blog == BLOG_CATALOG_PATH:
            continue
        if f.suffix not in BLOG_EXACT_SUFFIXES and f.suffix.lower() not in BLOG_MEDIA_SUFFIXES:
            problems.append(f"{rel_blog}: extensão fora da lista do blog "
                            f"(só .html, .xml, mídia {', '.join(sorted(BLOG_MEDIA_SUFFIXES))} e {BLOG_CATALOG_PATH})")

    pages = []
    for f in html_files(site):
        p = _Page()
        text = f.read_text(encoding="utf-8")
        if GA4_TAG in text and not _has_clarity(text):
            problems.append(f"{f.relative_to(site).as_posix()}: tem o GA4 mas não o Microsoft Clarity")
        problems += check_titles_and_groups(f.relative_to(site).as_posix(), text)
        problems += check_ga_everywhere(f.relative_to(site).as_posix(), text)
        problems += check_tracking(f.relative_to(site).as_posix(), text)
        problems += check_ga_host_guard(f.relative_to(site).as_posix(), text)
        problems += check_consent(f.relative_to(site).as_posix(), text)
        problems += check_tools(f.relative_to(site).as_posix(), text)
        p.feed(text)
        p.close()
        url = _page_url(site, f)
        pages.append((f.relative_to(site).as_posix(), url, url.startswith(BLOG_PREFIX), p))

    sm = site / "blog" / "sitemap.xml"
    sitemap_locs: list[str] | None = None
    try:
        sitemap_locs = [(loc.text or "").strip() for loc in ET.parse(sm).getroot().iter(f"{SITEMAP_NS}loc")]
    except (ET.ParseError, FileNotFoundError) as e:
        problems.append(f"blog/sitemap.xml inválido: {e}")

    # Uma única interpretação de URL para tudo: links, valores ativos, iframes e sitemap.
    pairs: list[tuple[str, str]] = []
    for _, url, _, p in pages:
        base = SITE_ORIGIN + url
        pairs += [(base, r) for r in p.refs] + [(base, u) for _, u in p.url_values] + [(base, i) for i in p.iframes]
    pairs += [(SITE_ORIGIN + "/", loc) for loc in sitemap_locs or []]
    unique = list(dict.fromkeys(pairs))  # sem repetição, mantendo a ordem
    resolved = dict(zip(unique, resolve_urls(unique)))

    topic_urls: list[str] = []
    for rel, url, in_blog, p in pages:
        base = SITE_ORIGIN + url
        if in_blog:
            active = list(p.active)
            active += [desc for desc, u in p.url_values if (resolved[(base, u)] or {}).get("protocol") in ACTIVE_PROTOCOLS]
            for src in p.iframes:
                res = resolved[(base, src)]
                if not res or res["protocol"] != "https:" or res["hostname"] not in IFRAME_HOSTS:
                    active.append(f"<iframe src={src[:60]!r}>")
            for bad in dict.fromkeys(active):
                problems.append(f"{rel}: conteúdo ativo: {bad}")
        has_noindex = any(_robots_noindex(r) for r in p.robots)
        if in_blog and pre_cutover and not has_noindex:
            problems.append(f"{rel}: página do blog sem noindex antes do cutover")
        if in_blog and not pre_cutover:
            parts = url[len(BLOG_PREFIX):].strip("/").split("/")
            if len(parts) == 1 and parts[0] in noindex_slugs and not has_noindex:
                problems.append(f"{rel}: post com index: false sem noindex")
            if len(parts) == 1 and parts[0] in BLOG_PRIVATE_PAGES and not has_noindex:
                problems.append(f"{rel}: página da newsletter sem noindex")
        # Páginas de tema (#104): no sitemap (completude, abaixo), com canonical para si mesmas, sem link para
        # post fora do índice (#107) e, depois do cutover, indexáveis.
        if TOPIC_PAGE.fullmatch(rel):
            topic_urls.append(url)
            if not pre_cutover and has_noindex:
                problems.append(f"{rel}: página de tema com noindex")
            if not p.canonicals or not canonical_is_self(p.canonicals, url):
                problems.append(f"{rel}: página de tema sem canonical para si mesma: {p.canonicals}")
            bad_topic_posts: set[str] = set()
            for ref in p.refs:
                path = _internal(resolved[(base, ref)])
                if path and path.startswith(BLOG_PREFIX):
                    parts = path[len(BLOG_PREFIX):].strip("/").split("/")
                    if len(parts) == 1 and parts[0] in noindex_slugs and parts[0] not in bad_topic_posts:
                        bad_topic_posts.add(parts[0])
                        problems.append(f"{rel}: página de tema lista post com index: false: {parts[0]}")
        if not pre_cutover:
            # Fora do blog, qualquer menção literal conta (inclusive JSON-LD e texto): o código é do site.
            if not in_blog and OLD_DOMAIN in (site / rel).read_text(encoding="utf-8").lower():
                problems.append(f"{rel}: menciona o domínio antigo ({OLD_DOMAIN})")
            # Em todo o site, links e embeds pela URL resolvida: pega entidade HTML, percent-encoding e ponto final,
            # que a busca literal não vê. No blog, menção em texto corrido de post importado fica, mas todo link ou
            # embed para o domínio antigo é apontado, sem exceção (a lista de links mortos da importação saiu na #105).
            for u in dict.fromkeys(list(p.refs) + [v for _, v in p.url_values]):
                if _old_host(resolved[(base, u)]):
                    problems.append(f"{rel}: link para o domínio antigo: {u[:80]}")
        for ref in p.refs:
            path = _internal(resolved[(base, ref)])
            if path is None:
                continue
            if pre_cutover and not in_blog and (path == "/blog" or path.startswith(BLOG_PREFIX)):
                problems.append(f"{rel}: aponta para o blog antes do cutover: {ref}")
                continue
            if path.startswith(WORKER_PATH_PREFIXES):
                continue
            ok, dir_without_slash = _resolve(site, path)
            if dir_without_slash:
                problems.append(f"{rel}: link para pasta sem barra final: {ref}")
            elif not ok:
                problems.append(f"{rel}: link interno quebrado: {ref}")

    rss = site / "blog" / "rss.xml"
    try:
        ET.parse(rss)
    except (ET.ParseError, FileNotFoundError) as e:
        problems.append(f"blog/rss.xml inválido: {e}")

    for href in sitemap_locs or []:
        res = resolved[(SITE_ORIGIN + "/", href)]
        path = _internal(res)
        if not res or res["protocol"] != "https:" or path is None or not path.startswith(BLOG_PREFIX):
            problems.append(f"sitemap: URL fora do blog: {href}")
            continue
        ok, _ = _resolve(site, path)
        if not ok:
            problems.append(f"sitemap: página inexistente: {href}")
        if path[len(BLOG_PREFIX):].strip("/") in noindex_slugs:
            problems.append(f"sitemap: lista post com index: false: {href}")
        if path[len(BLOG_PREFIX):].strip("/") in BLOG_PRIVATE_PAGES:
            problems.append(f"sitemap: lista página da newsletter: {href}")
        if path.startswith(BLOG_PREFIX + "pagina/"):
            problems.append(f"sitemap: lista página de paginação: {href}")
    # Completude do blog: a capa, toda página de tema (#104) e todo post indexável, uma vez cada.
    if sitemap_locs is not None:
        want_blog = {SITE_ORIGIN + BLOG_PREFIX} | {f"{SITE_ORIGIN}{BLOG_PREFIX}{s}/" for s in indexable_slugs}
        want_blog |= {SITE_ORIGIN + u for u in topic_urls}
        for loc in sorted(want_blog - set(sitemap_locs)):
            problems.append(f"sitemap: falta página indexável do blog: {loc}")
        if len(sitemap_locs) != len(set(sitemap_locs)):
            problems.append("sitemap: URL repetida no sitemap do blog")
    problems += check_root_sitemaps(site, [(rel, url, p) for rel, url, in_blog, p in pages if not in_blog])
    return problems


_W3C_DATETIME = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)")


def _valid_datetime(s: str) -> bool:
    """Data e hora completas com fuso (a forma W3C que o gerador usa), num instante que existe."""
    if not _W3C_DATETIME.fullmatch(s):
        return False
    try:
        datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


# Tipos de <script> clássico que o navegador executa: os "JavaScript MIME type essence" do HTML. O type é comparado
# sem os espaços das pontas; "module" é comparado sem tirar espaços (o Chromium não roda type=" module ").
_JS_TYPES = frozenset((
    "text/javascript", "application/javascript", "application/ecmascript", "application/x-ecmascript",
    "application/x-javascript", "text/ecmascript", "text/javascript1.0", "text/javascript1.1", "text/javascript1.2",
    "text/javascript1.3", "text/javascript1.4", "text/javascript1.5", "text/jscript", "text/livescript",
    "text/x-ecmascript", "text/x-javascript",
))
_HTML_NS = "{http://www.w3.org/1999/xhtml}"
_ASCII_WS = " \t\n\f\r"


def _script_runs(attrs: dict[str, str]) -> bool:
    """O navegador executa este <script> do HTML? Regras do "prepare the script element": type, language, nomodule e
    o par legado for/event."""
    if "type" in attrs:
        t = attrs["type"]
        if t.lower() == "module":
            return True
        classic = t == "" or t.strip(_ASCII_WS).lower() in _JS_TYPES
    else:
        lang = attrs.get("language", "")
        classic = not lang or ("text/" + lang).lower() in _JS_TYPES
    if not classic or "nomodule" in attrs:
        return False
    if "for" in attrs and "event" in attrs:
        return (attrs["for"].strip(_ASCII_WS).lower() == "window"
                and attrs["event"].strip(_ASCII_WS).lower() in ("onload", "onload()"))
    return True


@functools.lru_cache(maxsize=4)
def _live_scripts(html: str) -> tuple[tuple[dict[str, str], str], ...]:
    """(atributos, corpo) dos <script> que rodam, na ordem do documento.

    O documento é lido pelo html5lib, que monta a árvore como o navegador (HTML5, com scripts ligados): comentários,
    elementos de texto (style, textarea, title, noscript...), conteúdo estrangeiro (svg, math e os pontos de volta ao
    HTML), template, tags autofechadas e atributos repetidos (vale o primeiro) seguem a especificação (rodada 5 do
    #228). Ficam de fora os <script> do svg/math, os de dentro de <template> e o <script> que o documento não fecha."""
    try:
        import html5lib
    except ImportError as e:  # pragma: no cover - mensagem para quem roda sem a dependência
        raise SystemExit("check_site: falta o html5lib (python3 -m pip install html5lib==1.1)") from e
    parser = html5lib.HTMLParser(namespaceHTMLElements=True)
    # O <script> que o documento não fecha vai até o fim e o navegador não o executa. É o elemento aberto quando o
    # html5lib chega ao fim do documento dentro de um <script> (fase "text"); com foster parenting, não é
    # necessariamente o último da árvore.
    unclosed = []

    class _Text(type(parser.phases["text"])):
        __slots__ = ()

        def processEOF(self):  # noqa: N802 - nome da API do html5lib
            node = self.tree.openElements[-1] if self.tree.openElements else None
            if node is not None and node.name == "script" and node.namespace in (None, _HTML_NS[1:-1]):
                unclosed.append(node._element)
            return super().processEOF()

    parser.phases["text"] = _Text(parser, parser.tree)
    root = parser.parse(html, scripting=True)
    out = []
    base = None  # o primeiro <base href> do documento, fora de template, vale para os scripts que vêm depois
    stack = [(root, False)]
    while stack:
        el, inert = stack.pop()
        tag = el.tag if isinstance(el.tag, str) else ""
        if not inert and base is None and tag == _HTML_NS + "base" and "href" in el.attrib:
            base = el.attrib["href"]
        if tag == _HTML_NS + "script" and not inert and not any(el is u for u in unclosed):
            attrs = dict(el.attrib)
            if _script_runs(attrs):
                if base is not None:
                    attrs[_BASE_KEY] = base
                out.append((attrs, "".join(el.itertext())))
        child_inert = inert or tag == _HTML_NS + "template"
        stack.extend((c, child_inert) for c in reversed(list(el)))
    return tuple(out)


def _exec_scripts(html: str) -> list[str]:
    """Corpo dos <script> que rodam."""
    return [body for _, body in _live_scripts(html)]


def _has_clarity(html: str) -> bool:
    """O snippet do Clarity está num <script> que roda."""
    return any(all(k in body for k in CLARITY_MARKERS) for body in _exec_scripts(html))


# Títulos (Gui, 13/11/2026, PR #57): "Página | Guilherme Favaron"; a home leva o nome primeiro, "Guilherme Favaron | ...".
# Desde 23/11/2026 (#103) o post sai sem o sufixo: o Google já mostra o nome do site, que vem do WebSite da home.
# As telas de exemplo do portfólio (portfolio/mockups) aparecem dentro do portfólio e ficam fora da regra.
SITE_NAME = "Guilherme Favaron"
TITLE_SEP = " | "
TITLE_EXEMPT_PREFIXES = ("portfolio/mockups/",)
# Nome do radar no título de cada item do RSS ("<nome da edição>: AI Intelligence Radar, <data>"), espelha build_radar.NOME.
RADAR_NOME = "AI Intelligence Radar"
# Grupos de conteúdo do GA4 (content_group), um por tipo de página; espelha CONTENT_GROUPS do consts.ts do blog.
CONTENT_GROUPS = ("home", "portfolio", "insights-lista", "insights-artigo", "expert-insights", "materiais", "consultoria", "ferramentas", "legal", "cursos", "radar", "conta")
# Páginas dos materiais (issues #99 e #183): o formulário e a página de enviado de cada material do catálogo do Worker.
BOOK_ID = "livro-desbloqueando-a-inteligencia-artificial"
BOOK_URL = f"/materiais/{BOOK_ID}/"
BOOK_PAGE = f"materiais/{BOOK_ID}/index.html"
BOOK_ASIN = "B0D8H13BYN"
BOOK_AMAZON_URL = f"https://www.amazon.com.br/dp/{BOOK_ASIN}"
MATERIALS = {
    "planilha-custos-ia": "ferramentas/planilha-custos-ia",
    "mapa-decisao-ia": "ferramentas/mapa-decisao-ia",
    BOOK_ID: f"materiais/{BOOK_ID}",
}
MATERIAL_PAGES = {f"{path}/{p}index.html" for path in MATERIALS.values() for p in ("", "enviado/")}
# Página /materiais/ (decisão do Gui de 30/11): indexável e no sitemap, lista só os materiais que moram em /materiais/;
# os de /ferramentas/ continuam lá e não entram na lista. Fica nos rodapés e na home, fora do menu principal.
MATERIALS_INDEX_PAGE = "materiais/index.html"
MATERIALS_INDEX_URL = "/materiais/"
MATERIALS_INDEX_TITLE = "Materiais" + TITLE_SEP + SITE_NAME
MATERIALS_INDEX_LINKS = tuple(f"/{p}/" for p in MATERIALS.values() if p.startswith("materiais/"))
# Nada abaixo de /ferramentas/ entra na lista de /materiais/ (o que mora lá continua lá); o link para o índice
# /ferramentas/ em si é permitido.
TOOLS_PREFIX = "/ferramentas/"
# Ferramentas sem material para baixar (issues #113, #151 e #166): grupo próprio, para não misturar com o funil dos materiais.
TOOLS_INDEX_PAGE = "ferramentas/index.html"
LLM_RANKING_PAGE = "ferramentas/llm-ranking/index.html"
TOOLS_PAGES = {TOOLS_INDEX_PAGE, LLM_RANKING_PAGE}
# Página de cursos (#166): indexável e no sitemap desde a #221 (decisão 3A do Gui, 29/11), com o card de cada curso.
COURSES_PAGE = "cursos/index.html"
COURSES_URL = "/cursos/"
COURSES_TITLE = "Cursos" + TITLE_SEP + SITE_NAME
CHATGPT_COURSE_URL = "/cursos/chatgpt-no-dia-a-dia/"
# Curso Sutskever 30 (#221): páginas geradas por scripts/build_sutskever30.py a partir de dados/sutskever-30.json.
SUTSKEVER_URL = "/cursos/sutskever-30/"
SUTSKEVER_DIR = "cursos/sutskever-30"
SUTSKEVER_SNAPSHOT = Path(__file__).resolve().parent.parent / "dados" / "sutskever-30.json"
# Capa do curso na abertura e na imagem de compartilhamento (decisão do Gui de 30/11).
SUTSKEVER_CAPA = "/assets/cursos/sutskever-30-capa.png"
# Curso Matemática e Estatística para IA (#246): páginas geradas por scripts/build_msai.py a partir de
# dados/matematica-e-estatistica-para-ia.json (snapshot do repositório guifav/math-statistics-for-ai num commit fixo).
MSAI_URL = "/cursos/matematica-e-estatistica-para-ia/"
MSAI_DIR = "cursos/matematica-e-estatistica-para-ia"
MSAI_SNAPSHOT = Path(__file__).resolve().parent.parent / "dados" / "matematica-e-estatistica-para-ia.json"
MSAI_CAPA = "/assets/cursos/matematica-e-estatistica-para-ia-capa.png"
MSAI_COLAB = "https://colab.research.google.com/github/guifav/math-statistics-for-ai/blob/main/"
MSAI_GITHUB = "https://github.com/guifav/math-statistics-for-ai/blob/main/"
COURSE_LINKS = (CHATGPT_COURSE_URL, SUTSKEVER_URL, MSAI_URL)
# AI Intelligence Radar (#261): páginas geradas por scripts/build_radar.py a partir de dados/radar/AAAA-MM-DD.json.
RADAR_URL = "/radar/"
RADAR_DIR = "radar"
RADAR_DADOS = Path(__file__).resolve().parent.parent / "dados" / "radar"
RADAR_COMO = "radar/como-funciona/index.html"
RADAR_RSS = "radar/rss.xml"
RADAR_EDICAO_RE = re.compile(r"radar/(\d{4}-\d{2}-\d{2})/index\.html")
RADAR_PAGE_RE = re.compile(r"radar/(?:index|como-funciona/index|inscricao-(?:enviada|confirmada|invalida)/index|"
                           r"\d{4}-\d{2}-\d{2}/index)\.html")
# Páginas da inscrição no Radar (#261, corte 2): noindex e fora do sitemap, como as do blog.
RADAR_PRIVADAS = frozenset(f"radar/{s}/index.html" for s in ("inscricao-enviada", "inscricao-confirmada", "inscricao-invalida"))
# Formulário de inscrição no Radar: no arquivo e em cada edição, uma vez, com a lista e o Turnstile.
RADAR_FORM_ACTION = "https://insights.guifav.dev/subscribe"
RADAR_TURNSTILE_JS = "https://challenges.cloudflare.com/turnstile/v0/api.js"
RADAR_TURNSTILE_SITEKEY = "0x4AAAAAAF8raRhCn4ciudgW"  # a mesma do formulário do blog (blog-src/src/consts.ts)
COURSE_SUBPAGE_RE = re.compile(r"cursos/(?:sutskever-30/(?:[0-9]{2}-[a-z0-9][a-z0-9-]*/)?"
                               r"|chatgpt-no-dia-a-dia/(?:(?:sandbox|dia/week-[1-4]-day-[0-9]{1,2})/)?"
                               r"|matematica-e-estatistica-para-ia/(?:[a-z0-9]+(?:-[a-z0-9]+)*/)?)index\.html")
# Link de YouTube nos rodapés (#166): todo link de YouTube dentro de <footer> aponta para @ia-para-leigos.
YOUTUBE_FOOTER_URL = "https://www.youtube.com/@ia-para-leigos"
YOUTUBE_HOSTS = ("youtube.com", "youtu.be", "youtube-nocookie.com")
# Handle antigo do YouTube (#105): substituído por @guifav e @ia-para-leigos, proibido em qualquer HTML do site.
OLD_YOUTUBE_HANDLE = "ia-aplicada-guilhermefavaron"
# Páginas legais na raiz (#146): Política de privacidade e Termos de uso, públicas, indexáveis e no sitemap.
LEGAL_PAGES = ("privacidade/index.html", "termos/index.html")
LEGAL_SPECS = (
    ("privacidade/index.html", "/privacidade/", "Política de privacidade" + TITLE_SEP + SITE_NAME, "Política de privacidade"),
    ("termos/index.html", "/termos/", "Termos de uso" + TITLE_SEP + SITE_NAME, "Termos de uso"),
)
PRIVACY_ANCHORS = ("cookies", "materiais", "origem", "prioridade", "cursos", "conta", "quem-processa", "radar")
LEGAL_FOOTER_HREFS = ("/privacidade/", "/termos/", "/privacidade/#cookies")
# Área logada /conta/ (#284): noindex/nofollow, fora dos sitemaps e do llms.txt, content_group 'conta' e mascarada no Clarity.
ACCOUNT_PAGE = "conta/index.html"
ACCOUNT_URL = "/conta/"
ACCOUNT_TITLE = "Minha conta" + TITLE_SEP + SITE_NAME
ACCOUNT_CSS = "/assets/conta.css"
ACCOUNT_JS = "/assets/conta.js"
LINKEDIN_CALLBACK_PAGE = "conta/linkedin/index.html"
ACCOUNT_UNIR_PAGE = "conta/unir/index.html"
ACCOUNT_UNIR_TITLE = "Unir contas" + TITLE_SEP + SITE_NAME
ACCOUNT_UNIR_JS = "/assets/conta-unir.js"
# Página de oposição ao heating (#197) removida por decisão do Gui (2026-11-28): a oposição é pedida por email
# (contact@guifav.dev). O caminho não pode voltar ao site montado, aos sitemaps nem a links das páginas.
REMOVED_PRIORITY_PAGE = "prioridade/index.html"
REMOVED_PRIORITY_PATH = "/prioridade"
# Marcador de data pendente (#197): nenhuma página publicada pode sair com "[DATA]" literal.
DATE_PLACEHOLDER = "[DATA]"
EXPERT_INSIGHTS_PAGES = {f"blog/{p}/index.html" for p in
                         ("assinar", "inscricao-enviada", "inscricao-confirmada", "inscricao-invalida")}


def expected_content_group(rel: str) -> str | None:
    if rel == "index.html":
        return "home"
    if rel == "portfolio/index.html":
        return "portfolio"
    if rel == "consultoria/index.html":
        return "consultoria"
    if rel in LEGAL_PAGES:
        return "legal"
    if rel == ACCOUNT_PAGE:
        return "conta"
    if (rel == "blog/index.html" or re.fullmatch(r"blog/pagina/\d+/index\.html", rel)
            or re.fullmatch(r"blog/tema/[a-z0-9][a-z0-9-]*/index\.html", rel)):
        return "insights-lista"
    if rel in EXPERT_INSIGHTS_PAGES:
        return "expert-insights"
    if rel in MATERIAL_PAGES or rel == MATERIALS_INDEX_PAGE:
        return "materiais"
    if rel in TOOLS_PAGES or rel == FRAMEWORK_PAGE:
        return "ferramentas"
    if rel == COURSES_PAGE or COURSE_SUBPAGE_RE.fullmatch(rel):
        return "cursos"
    if RADAR_PAGE_RE.fullmatch(rel):
        return "radar"
    if re.fullmatch(r"blog/[a-z0-9][a-z0-9-]*/index\.html", rel):
        return "insights-artigo"
    return None


def _js_mask(js: str, keep_strings: bool = False) -> str:
    """Código JS com comentários (e, por padrão, strings) mascarados, preservando posições e novas linhas."""
    out = list(js)
    i, quote = 0, None
    while i < len(js):
        if quote:
            if js[i] != "\n" and not keep_strings:
                out[i] = " "
            if js[i] == "\\" and i + 1 < len(js):
                if js[i + 1] != "\n" and not keep_strings:
                    out[i + 1] = " "
                i += 2
                continue
            if js[i] == quote:
                quote = None
            i += 1
            continue
        if js.startswith(("//", "/*"), i):
            end = js.find("\n", i) if js.startswith("//", i) else js.find("*/", i + 2)
            end = len(js) if end < 0 else end + (0 if js.startswith("//", i) else 2)
            for j in range(i, end):
                if js[j] != "\n":
                    out[j] = " "
            i = end
            continue
        if js[i] in "'\"`":
            quote = js[i]
            if not keep_strings:
                out[i] = " "
        i += 1
    return "".join(out)


def _content_groups(html: str) -> list[str]:
    """Um valor por content_group de cada gtag('config', ...) ativo; configs sem grupo também contam."""
    found = []
    group_re = re.compile(r"""(['"]?)\bcontent_group\1\s*:\s*(?:(["'])(.*?)\2|([A-Za-z_$][\w$]*))""")
    for body in _exec_scripts(html):
        mask = _js_mask(body)
        code = _js_mask(body, keep_strings=True)  # sem comentários, com strings
        for call in re.finditer(r"\bgtag\s*\(", mask):
            if not re.match(r"""gtag\s*\(\s*(['"])config\1\s*,""", code[call.start():]):
                continue
            open_paren = mask.find("(", call.start(), call.end())
            depth, end = 0, None
            for i in range(open_paren, len(mask)):
                if mask[i] == "(":
                    depth += 1
                elif mask[i] == ")":
                    depth -= 1
                    if depth == 0:
                        end = i + 1
                        break
            if end is None:
                found.append("<config sem fechamento>")
                continue
            args, depth, start = [], 0, open_paren + 1
            for i in range(start, end - 1):
                if mask[i] in "({[":
                    depth += 1
                elif mask[i] in ")}]":
                    depth -= 1
                elif mask[i] == "," and depth == 0:
                    args.append((start, i))
                    start = i + 1
            args.append((start, end - 1))
            call_groups = []
            if len(args) >= 3:
                a, b = args[2]
                third = code[a:b]
                for m in group_re.finditer(third):
                    colon = third.find(":", m.start(), m.end())
                    if mask[a + colon] != ":":
                        continue
                    # Só propriedade de primeiro nível do objeto do config: aninhada não é o content_group do GA4.
                    level = sum(1 if c in "({[" else -1 if c in ")}]" else 0 for c in mask[a:a + m.start()])
                    if level != 1:
                        continue
                    if m.group(4) is None:
                        call_groups.append(m.group(3))
                        continue
                    name = m.group(4)
                    assignment = None
                    assign_re = re.compile(r"(?:const|let|var)\s+" + re.escape(name) + r"\s*=\s*([\"'])(.*?)\1")
                    for candidate in assign_re.finditer(body):
                        equals = body.find("=", candidate.start(), candidate.end())
                        if mask[candidate.start()] != " " and mask[equals] == "=":
                            assignment = candidate
                            break
                    call_groups.append(assignment.group(2) if assignment else f"<{name} sem valor>")
            found.extend(call_groups or ["<config sem content_group>"])
    return found


# Formulário de inscrição do radar (#261, corte 2). Desde a r5 do #264 a regra não modela o HTML possível: exige, no
# documento ativo, o texto exato que o gerador emite (build_radar.render_form e build_radar.TURNSTILE_SCRIPT) e
# nada mais que monte formulário, widget ou script do Turnstile fora dele. Qualquer variação, hostil ou não, falha.
_INERTES = {"template", "noscript"}


class _RadarFormScan(HTMLParser):
    """Documento ativo pelo parser de HTML: comentários e o corpo de <script> não viram tags, e o conteúdo de
    <template> ou <noscript> não conta (como no HTML5, `<template/>` também abre o container). Guarda o trecho-fonte
    de cada <form> ativo, quantos <form> abrem, os scripts que apontam para o Turnstile, os elementos com a classe
    cf-turnstile e os associados a formulário por atributo `form`."""

    def __init__(self, html: str) -> None:
        super().__init__(convert_charrefs=False)
        self.html = html
        self._linhas = [0]
        for m in re.finditer("\n", html):
            self._linhas.append(m.end())
        self.inerte = 0
        self.abertos = 0
        self.forms: list[str] = []
        self._inicio: int | None = None
        self.scripts: list[str] = []  # trecho-fonte de cada <script> que aponta para o Turnstile
        self.widgets = 0
        self.form_attr = 0

    def _pos(self) -> int:
        linha, col = self.getpos()
        return self._linhas[linha - 1] + col

    def handle_starttag(self, tag, attrs):
        if tag in _INERTES:
            self.inerte += 1
            return
        if self.inerte:
            return
        if any(n == "form" for n, _ in attrs):
            self.form_attr += 1
        if any(n == "class" and "cf-turnstile" in (v or "").split() for n, v in attrs):
            self.widgets += 1
        if tag == "script" and any(n == "src" and "challenges.cloudflare.com" in (v or "").lower() for n, v in attrs):
            ini = self._pos()
            fim = self.html.find("</script>", ini)
            self.scripts.append(self.html[ini:fim + len("</script>")] if fim >= 0 else self.html[ini:])
        if tag == "form":
            self.abertos += 1
            if self._inicio is None:  # <form> dentro de <form> é ignorado pelo navegador; conta só em `abertos`
                self._inicio = self._pos()

    # A barra final não fecha elemento não vazio no HTML5: <template/> e <noscript/> abrem o container, e o trecho de
    # um <script .../> vai até o próximo </script>, o que nunca é igual a build_radar.TURNSTILE_SCRIPT.
    handle_startendtag = handle_starttag

    def handle_endtag(self, tag):
        if tag in _INERTES:
            self.inerte = max(0, self.inerte - 1)
        elif tag == "form" and not self.inerte and self._inicio is not None:
            fim = self.html.find(">", self._pos()) + 1
            self.forms.append(self.html[self._inicio:fim])
            self._inicio = None


def _visible_html(html: str) -> str:
    """HTML fora de comentários e containers cujo conteúdo não vira título/metadado da página."""
    html = re.sub(r"<!--.*?-->", "", html, flags=re.S)
    html = re.sub(r"<(template|noscript)\b[^>]*>.*?</\1\s*>", "", html, flags=re.S | re.I)
    return re.sub(r"<script\b[^>]*>.*?</script\s*>", "", html, flags=re.S | re.I)


class _MetaTags(HTMLParser):
    """Atributos de cada <meta>, pelo parser de HTML: um ">" literal dentro das aspas não corta a tag (r1, agy P2)."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.tags: list[dict[str, str]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "meta":
            a: dict[str, str] = {}
            for k, v in attrs:
                a.setdefault(k, v or "")  # atributo repetido: vale o primeiro, como no navegador
            self.tags.append(a)

    handle_startendtag = handle_starttag


def _meta_contents(html: str, prop: str, *, attrs: tuple[str, ...] = ("property", "name")) -> list[str]:
    """content de cada <meta> cujo atributo em attrs é prop (sem diferença de caixa); '' quando falta o content."""
    p = _MetaTags()
    p.feed(html)
    p.close()
    want = prop.lower()
    return [t.get("content", "").strip() for t in p.tags
            if any(t.get(attr, "").lower() == want for attr in attrs)]


def check_titles_and_groups(rel: str, html: str) -> list[str]:
    """Títulos e content_group das páginas montadas.

    Contrato (Gui, 13/11/2026, PR #57): esta regra é alarme de integridade sobre o HTML que os três templates
    geram (Base.astro do blog, index.html e portfolio/index.html), não barreira contra HTML ou JS forjado. Ela lê
    os snippets nas formas que esses templates usam; construções JS ou HTML que nenhum template produz (regex
    literal, interpolação de template literal, expressão no valor, template aninhado, atributo sem aspas) ficam
    fora do escopo e estão listadas na issue de follow-up.
    """
    problems = []
    if not rel.startswith(TITLE_EXEMPT_PREFIXES):
        visible = _visible_html(html)
        m = re.search(r"<title[^>]*>(.*?)</title\s*>", visible, flags=re.S | re.I)
        if not m:
            problems.append(f"{rel}: página sem <title>")
        else:
            title = unescape(m.group(1)).strip()
            if rel == "index.html":
                home_title = SITE_NAME + TITLE_SEP + "Builder e CTO"
                if title != home_title:
                    problems.append(f"{rel}: o título da home precisa ser {home_title!r}: {title!r}")
            elif expected_content_group(rel) == "insights-artigo":
                if not title:
                    problems.append(f"{rel}: título do post vazio")
                elif title.endswith(TITLE_SEP + SITE_NAME) or title.startswith(SITE_NAME + TITLE_SEP):
                    problems.append(f"{rel}: o título do post vai sem o nome do site ('{TITLE_SEP}{SITE_NAME}'): {title!r}")
            elif not title.endswith(TITLE_SEP + SITE_NAME):
                problems.append(f"{rel}: o título precisa terminar em '{TITLE_SEP}{SITE_NAME}': {title!r}")
            for prop in ("og:title", "twitter:title"):
                for v in _meta_contents(visible, prop):
                    if v != title:
                        problems.append(f"{rel}: {prop} diferente do <title>: {v!r}")
    if GA4_TAG in html:
        expected, groups = expected_content_group(rel), _content_groups(html)
        if expected is None:
            problems.append(f"{rel}: página com GA4 sem grupo de conteúdo previsto no check_site")
        elif groups != [expected]:
            problems.append(f"{rel}: content_group do GA4 {groups}, esperado [{expected!r}]")
    return problems


# Eventos próprios do GA4 (issue #60): assets/track.js. Contrato igual ao de check_titles_and_groups: alarme de
# integridade sobre o HTML dos três templates (index.html, portfolio/index.html e Base.astro do blog).
TRACK_PATH = "/assets/track.js"
AUTH_PATH = "/assets/auth.js"
GIS_CLIENT_URL = "accounts.google.com/gsi/client"
NO_ONE_TAP_PAGES = ("404.html", "privacidade/index.html", "termos/index.html", ACCOUNT_PAGE, LINKEDIN_CALLBACK_PAGE)
NO_ONE_TAP_AUTH_PREFIXES = ("/privacidade", "/termos", "/404", "/conta")
CTA_LOCATIONS = ("hero", "projetos", "consultoria", "chamada-final", "consultoria-pagina", "como-contratar")  # as duas últimas: #136
SIGNUP_PAGE = "blog/inscricao-confirmada/index.html"
CONTACT_EMAIL = "contact@guifav.dev"
SCHEDULE_HOST = "calendar.app.google"


def cta_event(href: str) -> str | None:
    """O evento que o track.js manda para um link: contact_click, schedule_click ou nenhum."""
    try:
        u = urlsplit(href.strip())
    except ValueError:
        return None
    if u.scheme.lower() == "mailto":
        return "contact_click" if unquote(u.path).lower() == CONTACT_EMAIL else None
    if u.scheme.lower() == "https" and (u.hostname or "") == SCHEDULE_HOST:
        return "schedule_click"
    return None


def _track_loads(html: str, path: str = TRACK_PATH) -> int:
    """Quantos <script> que rodam carregam o arquivo do site em `path` (relativo ou https://guifav.dev)."""
    n = 0
    for attrs, _ in _live_scripts(html):
        src = attrs.get("src")
        if src is None:
            continue
        try:
            u = urlsplit(src.strip())
        except ValueError:
            continue
        if (u.scheme, u.netloc) in (("", ""), ("https", SITE_HOST)) and u.path == path:
            n += 1
    return n


class _Tracking(HTMLParser):
    """CTAs (evento, onde, data-cta-location) e marcadores data-ga-event da página."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.depth = {"nav": 0, "footer": 0}
        self.divs: list[bool] = []  # pilha de <div>: True para o div.post-body
        self.ctas: list[tuple[str, str, str | None]] = []
        self.ga_events: list[str] = []

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a: dict[str, str | None] = {}
        for k, v in attrs:
            a.setdefault(k, v)
        if tag in self.depth:
            self.depth[tag] += 1
        if tag == "div":
            self.divs.append("post-body" in (a.get("class") or "").split())
        if "data-ga-event" in a:
            self.ga_events.append(a["data-ga-event"] or "")
        if tag == "a" and a.get("href"):
            ev = cta_event(a["href"] or "")
            if ev:
                where = ("menu" if self.depth["nav"] else "rodape" if self.depth["footer"]
                         else "post" if any(self.divs) else "pagina")
                self.ctas.append((ev, where, a.get("data-cta-location")))

    def handle_endtag(self, tag: str) -> None:
        if tag in self.depth:
            self.depth[tag] = max(0, self.depth[tag] - 1)
        elif tag == "div" and self.divs:
            self.divs.pop()


CONSENT_PATH = "/assets/consent.js"
CONSENT_KEYS = ("ad_storage", "ad_user_data", "ad_personalization", "analytics_storage")
CLARITY_GUARD = "if(window.guifavConsent==='granted')window.guifavClarity();"


class _ConsentFooter(HTMLParser):
    """Links com data-consent-open: (dentro do <footer>, tem href)."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.footer = 0
        self.links: list[tuple[bool, bool]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a = dict(attrs)
        if tag == "footer":
            self.footer += 1
        if "data-consent-open" in a:
            self.links.append((self.footer > 0, bool((a.get("href") or "").strip())))

    def handle_endtag(self, tag: str) -> None:
        if tag == "footer":
            self.footer = max(0, self.footer - 1)


def check_consent(rel: str, html: str) -> list[str]:
    """#68: em página com GA4, Consent Mode v2 com tudo negado por padrão (uma vez, antes do primeiro config), o
    consent.js uma vez, o Clarity só pela guarda de consentimento e o link "Cookies" (data-consent-open) no rodapé.
    Página sem GA4 não carrega o consent.js. Só conta código: fora de comentário, de string e de <script> de dado."""
    problems = []
    n = _track_loads(html, CONSENT_PATH)
    if GA4_TAG not in html:
        return [f"{rel}: página sem GA4 não carrega o {CONSENT_PATH}"] if n else []
    if n != 1:
        problems.append(f"{rel}: página com GA4 precisa carregar o {CONSENT_PATH} uma vez, carrega {n}")
    defaults, first_config, bad = [], None, []
    for i, body in enumerate(_exec_scripts(html)):
        mask = _js_mask(body)
        code = _js_mask(body, keep_strings=True)
        for call in re.finditer(r"\bgtag\s*\(", mask):
            rest = code[call.start():]
            if first_config is None and re.match(r"""gtag\s*\(\s*(['"])config\1\s*,""", rest):
                first_config = (i, call.start())
            m = re.match(r"""gtag\s*\(\s*(['"])consent\1\s*,\s*(['"])default\2\s*,\s*\{([^{}]*)\}\s*\)""", rest)
            if m:
                defaults.append((i, call.start()))
                obj = m.group(3)
                for k in CONSENT_KEYS:
                    if not re.search(r"""(?:^|[,{\s])(['"]?)%s\1\s*:\s*(['"])denied\2""" % k, obj):
                        bad.append(k)
                if re.search(r"""(['"])granted\1""", obj):
                    bad.append("granted")
    if len(defaults) != 1 or bad or (first_config is not None and defaults[0] > first_config):
        problems.append(f"{rel}: página com GA4 precisa do gtag('consent','default', {{...}}) uma vez, antes do "
                        f"primeiro config e com {', '.join(CONSENT_KEYS)} 'denied' (achados: {len(defaults)}, "
                        f"problemas: {', '.join(sorted(set(bad))) or 'ordem'})")
    for body in _exec_scripts(html):
        if all(k in body for k in CLARITY_MARKERS):
            code = re.sub(r"\s+", "", _js_mask(body, keep_strings=True))
            if "window.guifavClarity=function(){" not in code or CLARITY_GUARD not in code:
                problems.append(f"{rel}: o Microsoft Clarity só pode carregar pela guarda de consentimento "
                                f"(window.guifavClarity e {CLARITY_GUARD})")
    f = _ConsentFooter()
    f.feed(re.sub(r"<!--.*?-->", "", html, flags=re.S))
    if f.links != [(True, True)]:
        problems.append(f"{rel}: página com GA4 precisa de um link Cookies (data-consent-open, com href) no rodapé, "
                        f"tem {f.links}")
    return problems


GA_HOST = "guifav.dev"
# Sem o ponto final do FQDN: https://guifav.dev./ é o mesmo site (r1, Kimi P2).
GA_HOST_GUARD = "window['ga-disable-G-K7Y87QNCX8']=location.hostname.replace(/\\.$/,'')!=='guifav.dev';"


def check_ga_host_guard(rel: str, html: str) -> list[str]:
    """#66: em página com GA4, a desativação oficial do gtag.js fora de guifav.dev, uma vez e antes do config.

    A linha só conta como código: fora de comentário (HTML ou JS), fora de string e num <script> que roda.
    """
    if GA4_TAG not in html:
        return []
    shape = re.compile(r"\bwindow\s*\[\s*\]\s*=\s*location\s*\.\s*hostname\s*\.\s*replace\s*\(\s*/\\\.\$/\s*,\s*\)\s*!==\s*;")
    guards, first_config = [], None
    for i, body in enumerate(_exec_scripts(html)):
        mask = _js_mask(body)  # sem comentários e sem strings
        code = _js_mask(body, keep_strings=True)  # sem comentários, com strings
        for m in shape.finditer(mask):
            if re.sub(r"\s+", "", code[m.start():m.end()]) == GA_HOST_GUARD:
                guards.append((i, m.start()))
        for call in re.finditer(r"\bgtag\s*\(", mask):
            if first_config is None and re.match(r"""gtag\s*\(\s*(['"])config\1\s*,""", code[call.start():]):
                first_config = (i, call.start())
    if len(guards) != 1:
        return [f"{rel}: página com GA4 precisa de {GA_HOST_GUARD} uma vez (ga-disable fora de {GA_HOST}), tem {len(guards)}"]
    if first_config is not None and guards[0] > first_config:
        return [f"{rel}: o ga-disable fora de {GA_HOST} precisa vir antes do primeiro gtag('config', ...)"]
    return []


# Medição em toda página (#223): toda página HTML do site montado leva o GA4 (e, pelas regras acima, o consent.js, o
# track.js, a guarda de host e o Clarity só depois do aceite), para uma página nova não ficar sem medição. Fora da regra:
# a 404 (noindex, fora de grupo de conteúdo), o retorno OAuth do LinkedIn (#304 e #305, sem rastreamento), a
# confirmação da união de contas (#304, o endereço traz o token) e as telas de exemplo do portfólio, que aparecem dentro
# do portfólio.
GA_EXEMPT_PAGES = frozenset({"404.html", LINKEDIN_CALLBACK_PAGE, ACCOUNT_UNIR_PAGE})
COURSE_SIGNED_PAGES = frozenset({
    "cursos/chatgpt-no-dia-a-dia/unsubscribe/index.html",
    "cursos/chatgpt-no-dia-a-dia/confirmar/index.html",
})


def check_ga_everywhere(rel: str, html: str) -> list[str]:
    """#223: página do site sem o GA4 (fora da 404 e das telas de exemplo do portfólio)."""
    if rel in COURSE_SIGNED_PAGES:
        # Só o script local que remove os parâmetros e faz o POST explícito.
        scripts = _live_scripts(html)
        if (len(scripts) != 1 or not re.fullmatch(r"/assets/curso-texto\.js\?v=[0-9a-f]{12}", scripts[0][0].get("src", ""))
                or scripts[0][1].strip() or GA4_TAG in html or "clarity" in html.lower()
                or _meta_contents(html, "referrer") != ["no-referrer"]
                or not _robots_noindex_nofollow(_meta_contents(html, "robots"))):
            return [f"{rel}: link assinado requer noindex, no-referrer e somente o script local do curso"]
        return []
    if rel in GA_EXEMPT_PAGES or rel.startswith(TITLE_EXEMPT_PREFIXES):
        return []
    if not _has_live_gtag(html):
        return [f"{rel}: página sem o GA4 (toda página do site mede a visita, #223)"]
    return []


GTAG_SRC = "https://www.googletagmanager.com/gtag/js?id=G-K7Y87QNCX8"


def _has_live_gtag(html: str) -> bool:
    """O gtag.js de G-K7Y87QNCX8 num <script> que roda (veja _live_scripts), com o src que o navegador busca."""
    return any(_script_src_url(attrs) == GTAG_SRC for attrs, _ in _live_scripts(html))


def _script_src_url(attrs: dict[str, str]) -> str | None:
    """A URL que o navegador busca, serializada como o Chromium: src resolvido contra o <base href> (ou a página),
    sem tab/quebra de linha, barra invertida como barra antes da query, esquema e host em minúsculas, sem a porta
    padrão e sem segmentos . e .. no caminho. URL que não se resolve devolve None."""
    src = attrs.get("src")
    if src is None:
        return None
    page = f"https://{SITE_HOST}/"
    base = _resolve_url(page, attrs[_BASE_KEY]) if _BASE_KEY in attrs else None
    return _resolve_url(base or page, src)


_BASE_KEY = "\x00base"  # chave interna dos atributos de _live_scripts: o <base href> em vigor para o script
_DEFAULT_PORTS = {"http": 80, "https": 443}


def _resolve_url(base: str, ref: str) -> str | None:
    # Tab e quebra de linha no meio somem no urlsplit (Python 3.9.5+), como no navegador.
    ref = ref.strip("".join(chr(i) for i in range(33)))
    # Nos esquemas http(s), a barra invertida antes da query vale como barra (outro esquema devolve None adiante).
    m = re.search(r"[?#]", ref)
    head, rest = (ref[:m.start()], ref[m.start():]) if m else (ref, "")
    try:
        u = urlsplit(urljoin(base, head.replace("\\", "/") + rest))
        port = u.port
    except ValueError:
        return None
    scheme = u.scheme.lower()
    host = u.hostname or ""  # o urlsplit já devolve o host em minúsculas
    if not host or scheme not in _DEFAULT_PORTS:
        return None
    netloc = host if port in (None, _DEFAULT_PORTS[scheme]) else f"{host}:{port}"
    if "@" in u.netloc:
        netloc = u.netloc.rsplit("@", 1)[0] + "@" + netloc
    segs: list[str] = []
    raw = (u.path or "/").split("/")[1:]
    for seg in raw:
        if seg.lower() in (".", "%2e"):
            continue
        if seg.lower() in ("..", ".%2e", "%2e.", "%2e%2e"):
            if segs:
                segs.pop()
            continue
        segs.append(seg)
    if raw and raw[-1].lower() in (".", "..", "%2e", ".%2e", "%2e.", "%2e%2e"):
        segs.append("")  # /a/. e /a/b/.. terminam em barra
    return f"{scheme}://{netloc}/" + "/".join(segs) + (f"?{u.query}" if u.query else "")


def check_tracking(rel: str, html: str) -> list[str]:
    """track.js uma vez em toda página com GA4 (e em nenhuma outra), CTAs com posição e o marcador do sign_up."""
    problems = []
    has_ga = GA4_TAG in html
    n = _track_loads(html)
    if has_ga and n != 1:
        problems.append(f"{rel}: página com GA4 precisa carregar o {TRACK_PATH} uma vez, carrega {n}")
    if not has_ga and n:
        problems.append(f"{rel}: página sem GA4 não carrega o {TRACK_PATH}")
    t = _Tracking()
    t.feed(html)
    t.close()
    if has_ga:
        seen: set[tuple[str, str]] = set()
        for ev, where, loc in t.ctas:
            if where in ("menu", "rodape"):
                if loc is not None:
                    problems.append(f"{rel}: {ev} no {where} não leva data-cta-location (a posição vem da estrutura)")
                continue
            if where == "post" and loc is None:
                continue  # link de dentro de um post: "conteudo"
            if loc not in CTA_LOCATIONS:
                problems.append(f"{rel}: {ev} fora do menu e do rodapé sem data-cta-location da lista "
                                f"{', '.join(CTA_LOCATIONS)}: {loc!r}")
            elif (ev, loc) in seen:
                problems.append(f"{rel}: {ev} com data-cta-location={loc!r} repetido na página")
            else:
                seen.add((ev, loc))
    # generate_lead parte só do Worker após Turnstile, email, limites e lista de bloqueio (nunca no HTML de /enviado/).
    expected = ["sign_up"] if rel == SIGNUP_PAGE else []
    if t.ga_events != expected:
        problems.append(f"{rel}: data-ga-event {t.ga_events}, esperado {expected}")
    # Formulário de material (issues #99 e #183): data-ga-client-id e os campos ocultos ga_cid e ga_sid, preenchidos pelo track.js.
    if any(rel == f"{path}/index.html" for path in MATERIALS.values()):
        # Só HTML visível: formulário ou campo dentro de comentário não conta.
        forms = [f for f in re.findall(r"<form\b[^>]*>.*?</form>", _visible_html(html), flags=re.S | re.I)
                 if 'action="https://insights.guifav.dev/material"' in f]
        if len(forms) != 1:
            problems.append(f"{rel}: esperado um formulário de material, achados {len(forms)}")
        elif not re.match(r"<form\b[^>]*\sdata-ga-client-id[\s>=]", forms[0]) or \
                forms[0].count('<input type="hidden" name="ga_cid" value="">') != 1 or \
                forms[0].count('<input type="hidden" name="ga_sid" value="">') != 1:
            problems.append(f"{rel}: formulário de material sem data-ga-client-id ou sem os campos ocultos ga_cid e ga_sid")
    return problems


# "Ferramentas e guias" (issues #104, #151 e #166): as ferramentas no caminho do rastreador e do leitor. A home leva os
# links na seção própria e no rodapé; toda página do blog, no rodapé (o mesmo da home, do Base.astro). A página
# /ferramentas/ lista as 4 ferramentas e traz CollectionPage com isPartOf para o WebSite da home. Alarme de integridade
# dos templates, como os de cima: só nas páginas com GA4, que são as que os templates geram.
TOOLS_INDEX_LINKS = ("/ferramentas/mapa-decisao-ia/", "/ferramentas/planilha-custos-ia/",
                     "/ferramentas/llm-ranking/",
                     "/ferramentas/seo-geo-aeo-framework/framework-seo-aeo.html")
TOOLS_LINKS = ("/ferramentas/", "/ferramentas/mapa-decisao-ia/", "/ferramentas/planilha-custos-ia/",
               "/ferramentas/llm-ranking/",
               BOOK_URL,
               "/ferramentas/seo-geo-aeo-framework/framework-seo-aeo.html",
               COURSES_URL, MATERIALS_INDEX_URL)
# Seção da home (#240, versão 4): "Aprenda comigo" junta Cursos e Ferramentas e guias. Leva as 4 ferramentas,
# /ferramentas/ e /materiais/, uma vez cada; o livro passou para /materiais/ (#237) e sai da seção. Desde 05/12
# (#261), também o AI Intelligence Radar em destaque no topo da grade, com o link para o arquivo e o da inscrição.
TOOLS_SECTION_ID = "aprenda"
HOME_RADAR_LINKS = ("/radar/", "/radar/#assinar")
HOME_TOOLS_LINKS = ("/ferramentas/", *TOOLS_INDEX_LINKS, MATERIALS_INDEX_URL, *HOME_RADAR_LINKS)
# A página /ferramentas/ leva as 4 ferramentas e, desde 05/12 (#261), o AI Intelligence Radar em destaque no topo.
TOOLS_PAGE_LINKS = (*TOOLS_INDEX_LINKS, "/radar/")
HOME_TOOLS_GONE = (BOOK_URL,)


# Elementos sem fechamento: não entram na pilha de abertos do _ToolsLinks.
VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}


class _ToolsLinks(HTMLParser):
    """hrefs dentro do <footer>, da <section id="ferramentas"> e do <main>.

    Não contam: link em comentário, dentro de <template> ou de elemento com hidden, ou com hidden no próprio <a>
    (follow-up do PR #116). O rel de cada link fica guardado para a regra recusar nofollow.
    """

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        # Pilha dos elementos abertos: (tag, bloco que ele abre ou None, se ele torna o conteúdo inerte).
        self.stack: list[tuple[str, str | None, bool]] = []
        self.found: dict[str, list[str]] = {"footer": [], "section": [], "main": []}
        self.rels: dict[str, list[tuple[str, str]]] = {"footer": [], "section": [], "main": []}

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        if tag not in VOID_TAGS:
            self.handle_endtag(tag)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a = dict(attrs)
        inert = any(i for _, _, i in self.stack) or tag == "template" or "hidden" in a
        if tag == "a" and a.get("href") and not inert:
            for where in dict.fromkeys(w for _, w, _ in self.stack if w):
                href = (a["href"] or "").strip()
                self.found[where].append(href)
                self.rels[where].append((href, (a.get("rel") or "").lower()))
        if tag in VOID_TAGS:
            return
        block = "footer" if tag == "footer" else (
            "main" if tag == "main" else (
                "section" if tag == "section" and a.get("id") == TOOLS_SECTION_ID else None))
        self.stack.append((tag, block, tag == "template" or "hidden" in a))

    def handle_endtag(self, tag: str) -> None:
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                del self.stack[i:]
                return


def check_tools(rel: str, html: str) -> list[str]:
    """#104, #151, #166 e #240: TOOLS_LINKS no rodapé da home e do blog, HOME_TOOLS_LINKS na seção Aprenda comigo da
    home (sem o livro); /ferramentas/ com as 4 ferramentas, o Radar e CollectionPage."""
    if GA4_TAG not in html:
        return []
    if rel == TOOLS_INDEX_PAGE:
        p = _ToolsLinks()
        p.feed(html)
        p.close()
        problems = []
        for href in TOOLS_PAGE_LINKS:
            n = p.found["main"].count(href)
            if n == 0:
                problems.append(f"{rel}: página de ferramentas sem o link {href}")
            elif n > 1:
                problems.append(f"{rel}: página de ferramentas com o link {href} {n} vezes")
            if any(h == href and "nofollow" in r.split() for h, r in p.rels["main"]):
                problems.append(f"{rel}: página de ferramentas com o link {href} em rel=nofollow")
        website_id = SITE_ORIGIN + "/#website"
        tools_url = SITE_ORIGIN + "/ferramentas/"
        if not any(n.get("@type") == "CollectionPage" and n.get("url") == tools_url
                   and isinstance(n.get("isPartOf"), dict) and n["isPartOf"].get("@id") == website_id
                   for n in _ld_nodes(html)):
            problems.append(f"{rel}: sem JSON-LD CollectionPage com url {tools_url} e isPartOf {website_id}")
        return problems
    if not (rel == "index.html" or rel.startswith("blog/")):
        return []
    p = _ToolsLinks()
    p.feed(html)
    p.close()
    section = f'seção id="{TOOLS_SECTION_ID}"'
    blocks = {"rodapé": (p.found["footer"], TOOLS_LINKS)}
    if rel == "index.html":
        blocks[section] = (p.found["section"], HOME_TOOLS_LINKS)
    problems = []
    rels = {"rodapé": p.rels["footer"], section: p.rels["section"]}
    for name, (hrefs, want) in blocks.items():
        for href in want:
            n = hrefs.count(href)
            if n == 0:
                problems.append(f"{rel}: {name} sem o link de Ferramentas e guias {href}")
            elif n > 1:
                problems.append(f"{rel}: {name} com o link de Ferramentas e guias {href} {n} vezes")
            if any(h == href and "nofollow" in r.split() for h, r in rels[name]):
                problems.append(f"{rel}: {name} com o link de Ferramentas e guias {href} em rel=nofollow")
    if rel == "index.html":
        for href in HOME_TOOLS_GONE:
            if href in p.found["section"]:
                problems.append(f"{rel}: {section} não leva mais {href} (#240)")
    return problems


# "Leia também" (issue #104): todo post indexável (fora os podcasts) leva o bloco <aside class="related"> com pelo
# menos RELATED_MIN posts indexáveis na lista (<ul>) e, quando o post tem tema, o link para a página do tema principal (o primeiro de
# topics). Podcast e post com index: false ficam sem o bloco. Alarme de integridade do [slug].astro, como as regras de
# cima; a lista e a ordem dos posts são do blog-src/src/lib/topics.ts, testadas lá.
RELATED_CLASS = "related"
RELATED_MIN = 3
TOPIC_PREFIX = "/blog/tema/"


class _RelatedBlocks(HTMLParser):
    """Os <aside class="related"> da página. De cada um: os hrefs dos links da lista (<ul>), que são os posts
    relacionados, e os de todos os links do bloco, que incluem o do tema no título. Comentário não conta."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.depth = 0  # profundidade de <aside> dentro do bloco aberto; 0 fora dele
        self.ul = 0  # profundidade de <ul> dentro do bloco aberto
        self.blocks: list[dict[str, list[str]]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a = dict(attrs)
        if tag == "aside":
            if self.depth:
                self.depth += 1
            elif RELATED_CLASS in (a.get("class") or "").split():
                self.depth, self.ul = 1, 0
                self.blocks.append({"posts": [], "links": []})
        elif tag == "ul" and self.depth:
            self.ul += 1
        elif tag == "a" and self.depth and (a.get("href") or "").strip():
            href = (a["href"] or "").strip()
            self.blocks[-1]["links"].append(href)
            if self.ul:
                self.blocks[-1]["posts"].append(href)

    def handle_endtag(self, tag: str) -> None:
        if tag == "aside" and self.depth:
            self.depth -= 1
        elif tag == "ul" and self.depth and self.ul:
            self.ul -= 1


def post_topics(fm: dict[str, str]) -> list[str]:
    """Os temas do frontmatter, no formato simples que o check-posts.ts exige: topics: [a, b]."""
    m = re.fullmatch(r"\[([a-z0-9-]+(?:, [a-z0-9-]+)*)\]", fm.get("topics", ""))
    return m.group(1).split(", ") if m else []


def check_related(site: Path, posts: Path) -> list[str]:
    """#104: o bloco "Leia também" em todo post indexável e em nenhum outro."""
    listed: dict[str, list[str]] = {}
    others: set[str] = set()
    for md in sorted(posts.glob("*.md")):
        fm = frontmatter(md.read_text(encoding="utf-8"))
        slug = fm.get("slug") or md.stem
        if fm.get("index") == "false" or fm.get("type") == "podcast":
            others.add(slug)
        else:
            listed[slug] = post_topics(fm)
    problems = []
    for slug in sorted(listed.keys() | others):
        f = site / "blog" / slug / "index.html"
        if not f.is_file():
            continue  # check() já acusa post sem página
        p = _RelatedBlocks()
        p.feed(f.read_text(encoding="utf-8"))
        p.close()
        rel = f.relative_to(site).as_posix()
        if slug in others:
            if p.blocks:
                problems.append(f"{rel}: podcast ou post com index: false com o bloco Leia também")
            continue
        if len(p.blocks) != 1:
            problems.append(f"{rel}: post indexável precisa de um bloco Leia também, tem {len(p.blocks)}")
            continue
        hrefs = p.blocks[0]["links"]
        linked = {m.group(1) for h in p.blocks[0]["posts"] if (m := re.fullmatch(r"/blog/([a-z0-9-]+)/", h))}
        good = {s for s in linked if s in listed and s != slug}
        if len(good) < RELATED_MIN:
            problems.append(f"{rel}: bloco Leia também com {len(good)} posts indexáveis, o mínimo é {RELATED_MIN}")
        for s in sorted(linked - good):
            problems.append(f"{rel}: bloco Leia também aponta para {s}, que é o próprio post ou está fora do índice")
        if listed[slug] and f"{TOPIC_PREFIX}{listed[slug][0]}/" not in hrefs:
            problems.append(f"{rel}: bloco Leia também sem o link para o tema {listed[slug][0]}")
    return problems


# "Em resumo" (issue #108): quando o post declara summary no frontmatter, a página renderiza um único bloco
# <section class="post-summary"> com o rótulo "Em resumo" e texto não vazio logo acima de <div class="post-body">.
# Quando não declara, o bloco não aparece. Alarme de integridade do [slug].astro.
SUMMARY_CLASS = "post-summary"
SUMMARY_LABEL = "Em resumo"
_YAML_BLOCK_INDICATOR = re.compile(r"^[>|](?:[+-]?\d?|\d[+-]?)(?:\s+#.*)?$")
# YAML 1.2 Core Schema (o mesmo do Astro): só estes quatro tokens sem aspas são nulos; "nUll" é string.
_YAML_NULLS = frozenset({"null", "Null", "NULL", "~"})


def _has_frontmatter_summary(text: str) -> bool:
    """True quando o frontmatter declara summary com valor não vazio, na mesma linha, na seguinte ou em bloco >/|."""
    m = re.match(r"^---\r?\n(.*?)\r?\n(?:---|\.\.\.)(?:\r?\n|$)", text, re.S)
    if not m:
        return False
    lines = m.group(1).splitlines()
    found: bool | None = None
    i = 0
    while i < len(lines):
        km = re.match(r"""^(?:summary|"summary"|'summary')[ \t]*:[ \t]*(.*)$""", lines[i])
        if not km:
            i += 1
            continue
        raw = km.group(1).strip()
        block = bool(_YAML_BLOCK_INDICATOR.fullmatch(raw))
        i += 1
        cont: list[str] = []
        while i < len(lines) and (lines[i] == "" or lines[i][0] in " \t"):
            cont.append(lines[i])
            i += 1
        if block:
            found = any(ln.strip() for ln in cont)
        elif raw and not raw.startswith("#"):
            val = _yaml_scalar(raw)
            if raw[0] in ("'", '"'):
                found = bool(val.strip())
            else:
                found = bool(val.strip()) and val.strip() not in _YAML_NULLS
        else:
            cleaned = [ln.strip() for ln in cont if ln.strip() and not ln.strip().startswith("#")]
            if not cleaned:
                found = False
            else:
                first = cleaned[0]
                if first[0] in ("'", '"'):
                    found = bool(_yaml_scalar(first).strip()) or len(cleaned) > 1
                else:
                    found = _yaml_scalar(first).strip() not in _YAML_NULLS or len(cleaned) > 1
    return bool(found)


class _SummaryBlocks(HTMLParser):
    """Blocos <section class="post-summary"> visíveis e sua posição relativa a <div class="post-body">."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.stack: list[tuple[str, bool, bool]] = []  # (tag, é post-summary visível, torna inerte)
        self.saw_body = False
        self.blocks: list[tuple[bool, str]] = []  # (antes de .post-body, texto coletado)
        self._buf: list[str] | None = None
        self._before = False

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        if tag not in VOID_TAGS:
            self.handle_endtag(tag)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a: dict[str, str] = {}
        for k, v in attrs:
            a.setdefault(k, v or "")
        classes = a.get("class", "").split()
        inert = any(i for _, _, i in self.stack) or tag in ("template", "noscript") or "hidden" in a
        if not inert and tag == "div" and "post-body" in classes:
            self.saw_body = True
        is_summary = not inert and tag == "section" and SUMMARY_CLASS in classes and self._buf is None
        if is_summary:
            self._buf = []
            self._before = not self.saw_body
        if tag not in VOID_TAGS:
            self.stack.append((tag, is_summary, tag in ("template", "noscript") or "hidden" in a))

    def handle_data(self, data: str) -> None:
        if self._buf is not None and not any(i for _, _, i in self.stack):
            self._buf.append(data)

    def handle_endtag(self, tag: str) -> None:
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                closed = self.stack[i:]
                del self.stack[i:]
                if any(is_s for _, is_s, _ in closed) and self._buf is not None:
                    self.blocks.append((self._before, " ".join("".join(self._buf).split())))
                    self._buf = None
                return


def check_summary(site: Path, posts: Path) -> list[str]:
    """#108: bloco 'Em resumo' acima de .post-body em todo post com summary, e em nenhum sem summary."""
    problems: list[str] = []
    for md in sorted(posts.glob("*.md")):
        md_text = md.read_text(encoding="utf-8")
        fm = frontmatter(md_text)
        slug = fm.get("slug") or md.stem
        rel = f"blog/{slug}/index.html"
        page = site / rel
        if not page.is_file():
            continue  # check() já acusa post sem página
        has_summary = _has_frontmatter_summary(md_text)
        p = _SummaryBlocks()
        p.feed(page.read_text(encoding="utf-8"))
        p.close()
        if not has_summary:
            if p.blocks:
                problems.append(f"{rel}: post sem summary com bloco {SUMMARY_CLASS}")
            continue
        if len(p.blocks) != 1:
            problems.append(f"{rel}: post com summary precisa de um bloco {SUMMARY_CLASS}, tem {len(p.blocks)}")
            continue
        before_body, text = p.blocks[0]
        if not before_body:
            problems.append(f"{rel}: bloco {SUMMARY_CLASS} precisa vir antes de .post-body")
        if not text.startswith(SUMMARY_LABEL) or not text[len(SUMMARY_LABEL):].strip():
            problems.append(f"{rel}: bloco {SUMMARY_CLASS} sem o rótulo {SUMMARY_LABEL!r} ou sem texto de resumo")
    return problems


ROOT_INDEX_CHILDREN = [
    SITE_ORIGIN + "/sitemap-site.xml",
    SITE_ORIGIN + "/blog/sitemap.xml",
]


def _sitemap(site: Path, rel: str, kind: str, item: str, problems: list[str]) -> list[tuple[str, str]] | None:
    """(loc, lastmod) de um sitemap do _site, ou None com o problema anotado."""
    try:
        root = ET.parse(site / rel).getroot()
    except (ET.ParseError, FileNotFoundError) as e:
        problems.append(f"{rel} inválido: {e}")
        return None
    if root.tag != f"{SITEMAP_NS}{kind}":
        problems.append(f"{rel}: precisa ser <{kind}>, é <{root.tag.split('}')[-1]}>")
        return None
    return [((e.findtext(f"{SITEMAP_NS}loc") or "").strip(), (e.findtext(f"{SITEMAP_NS}lastmod") or "").strip())
            for e in root.iter(f"{SITEMAP_NS}{item}")]


def check_root_sitemaps(site: Path, root_pages: list[tuple[str, str, "_Page"]]) -> list[str]:
    """Índice /sitemap.xml, /sitemap-site.xml completo e robots.txt citando só o índice."""
    problems: list[str] = []
    robots = site / "robots.txt"
    robots_txt = robots.read_text(encoding="utf-8") if robots.is_file() else ""
    cited = [ln.split(":", 1)[1].strip() for ln in robots_txt.splitlines() if ln.lower().startswith("sitemap:")]
    if cited != [SITE_ORIGIN + "/sitemap.xml"]:
        problems.append(f"robots.txt: precisa citar só o índice {SITE_ORIGIN}/sitemap.xml, cita {cited}")
    index = _sitemap(site, "sitemap.xml", "sitemapindex", "sitemap", problems)
    if index is not None and sorted(loc for loc, _ in index) != sorted(ROOT_INDEX_CHILDREN):
        problems.append(f"sitemap.xml: o índice precisa citar exatamente {ROOT_INDEX_CHILDREN}, cita {[l for l, _ in index]}")
    # Páginas do site que o buscador deve indexar: fora do blog, não a 404, liberadas no robots, sem noindex.
    want = set()
    for rel, url, p in root_pages:
        if rel == "404.html" or robots_blocks(robots_txt, url) or any(_robots_noindex(r) for r in p.robots):
            continue
        if not canonical_is_self(p.canonicals, url):
            problems.append(f"{rel}: canonical aponta para outra URL ({p.canonicals}); a página não entraria no sitemap")
            continue
        want.add(SITE_ORIGIN + url)
    entries = _sitemap(site, "sitemap-site.xml", "urlset", "url", problems)
    if entries is not None:
        got = [loc for loc, _ in entries]
        for loc in sorted(want - set(got)):
            problems.append(f"sitemap-site.xml: falta página indexável: {loc}")
        for loc in sorted(set(got) - want):
            problems.append(f"sitemap-site.xml: lista o que não deve ser indexado: {loc}")
        if len(got) != len(set(got)):
            problems.append("sitemap-site.xml: URL repetida")
        for loc, lm in entries:
            if not _valid_datetime(lm):
                problems.append(f"sitemap-site.xml: lastmod ausente ou inválido (data, hora e fuso, W3C): {loc} {lm!r}")
    # #174 (C.5): nenhuma URL listada nos sitemaps (site ou blog) pode ficar bloqueada pelo robots.txt.
    blog_entries = _sitemap(site, "blog/sitemap.xml", "urlset", "url", [])
    for sm_name, sm_entries in (("sitemap-site.xml", entries), ("blog/sitemap.xml", blog_entries)):
        for loc, _ in sm_entries or []:
            u = urlsplit(loc)
            if u.scheme != "https" or u.netloc != SITE_HOST:
                continue
            path = (u.path or "/") + (f"?{u.query}" if u.query else "")
            for agent in ("*", "googlebot", "bingbot"):
                if robots_blocks(robots_txt, path, agent):
                    problems.append(f"{sm_name}: URL bloqueada pelo robots.txt ({agent}): {loc}")
                    break
    return problems


# Busca (#103): o nome do site que o Google mostra vem do WebSite da home, e cada post tem description e título
# na medida. Falha só em post novo (date a partir do cutover) com description curta; o resto é aviso. Os posts
# importados (Substack e os restaurados do Wix, todos com date anterior) só recebem aviso, e só os indexáveis.
HOME_WEBSITE = {"name": SITE_NAME, "url": SITE_ORIGIN + "/"}
SCHEMA_CONTEXTS = ("https://schema.org", "https://schema.org/", "http://schema.org", "http://schema.org/")
PERSON_ID = SITE_ORIGIN + "/#person"
# Comparado em UTC, como o blog.ts e o schema.ts: date sem hora é meia-noite UTC; com fuso, convertida (r1, agy P3).
NEW_POST_SINCE = datetime(2026, 11, 12, tzinfo=timezone.utc)
DESCRIPTION_MIN_NEW = 70
DESCRIPTION_RANGE = (120, 160)
TITLE_MAX = 60


class _ArticleImages(HTMLParser):
    """Texto alternativo de cada <img> dentro de <article> (None quando falta o atributo)."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.depth = 0
        self.alts: list[str | None] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "article":
            self.depth += 1
        elif tag == "img" and self.depth:
            self.alts.append(dict(attrs).get("alt"))

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "img":
            self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag: str) -> None:
        if tag == "article" and self.depth:
            self.depth -= 1


def _ld_blocks(html: str) -> list[tuple[list, bool]]:
    """Cada raiz de JSON-LD com o @context do schema.org: (nós, se veio de um @graph).

    Ignora o que não roda na página: comentário, <template>, <noscript> e <script> com data-type em vez de type
    (#136). Vale para a home, para a /consultoria/ e para os posts (#105): JSON-LD só nesses lugares não conta."""
    html = re.sub(r"<!--.*?-->", "", html, flags=re.S)
    html = re.sub(r"<(template|noscript)\b[^>]*>.*?</\1\s*>", "", html, flags=re.S | re.I)
    scripts = re.findall(r"""<script\b[^>]*(?<![\w-])type\s*=\s*["']application/ld\+json["'][^>]*>(.*?)</script\s*>""",
                         html, flags=re.S | re.I)
    blocks: list[tuple[list, bool]] = []
    for body in scripts:
        try:
            data = json.loads(body)
        except ValueError:
            continue
        # r1 (agy P3): cada raiz traz o @context do schema.org; o @graph, quando existe, é lista.
        for root in data if isinstance(data, list) else [data]:
            if not isinstance(root, dict) or root.get("@context") not in SCHEMA_CONTEXTS:
                continue
            if "@graph" not in root:
                blocks.append(([root], False))
            elif isinstance(root["@graph"], list):
                blocks.append((root["@graph"], True))
    return blocks


def _ld_nodes(html: str) -> list[dict]:
    """Os nós dos JSON-LD da página: as raízes e os itens de @graph de _ld_blocks, só os objetos (#136)."""
    return [n for nodes, _ in _ld_blocks(html) for n in nodes if isinstance(n, dict)]


def _iter_ld_dicts(value: object):
    """Percorre todos os objetos (dict) contidos em value, em qualquer profundidade (dicts e listas aninhados)."""
    if isinstance(value, dict):
        yield value
        for v in value.values():
            yield from _iter_ld_dicts(v)
    elif isinstance(value, list):
        for item in value:
            yield from _iter_ld_dicts(item)


def _has_ld_type(node: dict, *types: str) -> bool:
    """True se @type do nó contiver algum dos tipos pedidos (string ou lista de strings)."""
    t = node.get("@type")
    if isinstance(t, str):
        return t in types
    if isinstance(t, list):
        return any(isinstance(x, str) and x in types for x in t)
    return False


def _is_zero_price(price: object) -> bool:
    """Preço exatamente a string '0' (decisão do Gui, 26/11/2026, #105: primeira conversa gratuita)."""
    return isinstance(price, str) and price == "0"


def _home_websites(html: str) -> list[dict]:
    """Os WebSite da home com HOME_WEBSITE (nome e URL); o WebSite não usa o @id da Person."""
    return [n for nodes, _ in _ld_blocks(html) for n in nodes
            if isinstance(n, dict) and n.get("@type") == "WebSite" and n.get("@id") != PERSON_ID
            and all(n.get(k) == v for k, v in HOME_WEBSITE.items())]


def _home_has_website(html: str) -> bool:
    """Algum JSON-LD da home (o que _ld_blocks lê) traz um WebSite com HOME_WEBSITE."""
    return bool(_home_websites(html))


def _home_website_id(html: str) -> str | None:
    """@id do WebSite da home, para o isPartOf dos posts e temas (#105)."""
    ids = [n["@id"] for n in _home_websites(html) if isinstance(n.get("@id"), str) and n["@id"].strip() != ""]
    return ids[0] if ids else None


# JSON-LD dos posts (#105): o @graph que o [slug].astro emite. A Person mínima (nome e URL) deixa o avaliador do
# Google, que lê uma página por vez, resolver author.name e author.url sem seguir o @id até a home.
POST_PERSON = {"@type": "Person", "@id": PERSON_ID, "name": SITE_NAME, "url": SITE_ORIGIN + "/"}
POST_LD_RULE = "post indexável sem o JSON-LD do post (#105)"
# Espelha BLOG_NAME de blog-src/src/consts.ts (conferido em TopicLdTest.test_blog_name_matches_consts).
BLOG_NAME = "Insights"
TOPIC_LD_RULE = "página de tema sem o JSON-LD do tema (#105)"
ITEM_LIST_ORDER = "https://schema.org/ItemListOrderAscending"
TOPIC_LIST_ITEM_KEYS = frozenset({"@type", "position", "name", "url"})


def post_ld_problems(html: str, url: str, website_id: str | None) -> list[str]:
    """Motivos pelos quais a página do post não traz o @graph do #105; vazio quando traz.

    Contrato: um único BlogPosting na página, dentro de um @graph com a BreadcrumbList (home, blog, post) e a Person
    mínima; author e publisher são a Person; isPartOf é o WebSite da home (website_id, lido do index.html; None
    quando a home não tem, caso acusado à parte). É alarme de integridade do template, não barreira contra HTML forjado.
    """
    postings = [(n, nodes, graph) for nodes, graph in _ld_blocks(html) for n in nodes
                if isinstance(n, dict) and n.get("@type") == "BlogPosting"]
    if not postings:
        return ["nenhum BlogPosting"]
    if len(postings) > 1:
        return [f"{len(postings)} BlogPosting na página"]
    post, nodes, graph = postings[0]
    if not graph:
        return ["o BlogPosting não está num @graph"]

    def ref(v: object) -> object:
        return v.get("@id") if isinstance(v, dict) else None

    why: list[str] = []
    if ref(post.get("author")) != PERSON_ID:
        why.append(f"author não aponta para {PERSON_ID}")
    if ref(post.get("publisher")) != PERSON_ID:
        why.append(f"publisher não aponta para {PERSON_ID}")
    if website_id is not None and ref(post.get("isPartOf")) != website_id:
        why.append(f"isPartOf não aponta para o WebSite da home ({website_id})")
    for k in ("url", "mainEntityOfPage"):
        if post.get(k) != url:
            why.append(f"{k} diferente de {url}")
    headline = post.get("headline")
    if not isinstance(headline, str) or not headline.strip():
        why.append("headline vazio")
    persons = [n for n in nodes if isinstance(n, dict) and n.get("@id") == PERSON_ID]
    if len(persons) != 1:
        why.append(f"{len(persons)} nós Person com @id {PERSON_ID} no @graph, em vez de 1")
    elif any(persons[0].get(k) != v for k, v in POST_PERSON.items()):
        why.append(f"a Person do @graph não tem @type, name e url {POST_PERSON}")
    lists = [n for n in nodes if isinstance(n, dict) and n.get("@type") == "BreadcrumbList"]
    want = [SITE_ORIGIN + "/", SITE_ORIGIN + BLOG_PREFIX, url]
    if len(lists) != 1:
        why.append(f"{len(lists)} BreadcrumbList no @graph, em vez de 1")
    else:
        items = lists[0].get("itemListElement")
        ok = isinstance(items, list) and len(items) == len(want) and all(
            isinstance(it, dict) and it.get("@type") == "ListItem" and type(it.get("position")) is int
            and it["position"] == i + 1 and it.get("item") == want[i]
            and isinstance(it.get("name"), str) and it["name"].strip() != ""
            for i, it in enumerate(items))
        if ok and items[-1]["name"] != headline:
            ok = False
        if not ok:
            why.append(f"BreadcrumbList fora da trilha {' > '.join(want)}, com o headline no último nível")
    return why


def check_post_ld(site: Path, posts: Path) -> list[str]:
    """#105: todo post indexável sai com o @graph de BlogPosting, BreadcrumbList e Person mínima."""
    problems: list[str] = []
    home = site / "index.html"
    website_id = _home_website_id(home.read_text(encoding="utf-8")) if home.is_file() else None
    if website_id is None:
        problems.append("index.html: sem o WebSite com @id para o isPartOf dos posts (#105)")
    for md in sorted(posts.glob("**/*.md")):
        fm = frontmatter(md.read_text(encoding="utf-8"))
        if fm.get("index") == "false":
            continue
        slug = fm.get("slug") or md.stem
        rel = f"blog/{slug}/index.html"
        page = site / rel
        if not page.is_file():
            continue  # check() já acusa post sem página
        why = post_ld_problems(page.read_text(encoding="utf-8"), f"{SITE_ORIGIN}{BLOG_PREFIX}{slug}/", website_id)
        if why:
            problems.append(f"{rel}: {POST_LD_RULE}: {'; '.join(why)}")
    return problems


class _TopicListLinks(HTMLParser):
    """Links <a> visíveis dentro de <ol class="... topic-list ...">, em ordem."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.stack: list[tuple[str, bool, bool]] = []  # (tag, é ol.topic-list visível, torna inerte)
        self.lists: list[list[str]] = []

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        if tag not in VOID_TAGS:
            self.handle_endtag(tag)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a: dict[str, str] = {}
        for k, v in attrs:
            a.setdefault(k, v or "")
        inert = any(i for _, _, i in self.stack) or tag in ("template", "noscript") or "hidden" in a
        in_list = any(is_l for _, is_l, _ in self.stack)
        is_topic_list = not inert and not in_list and tag == "ol" and "topic-list" in a.get("class", "").split()
        if is_topic_list:
            self.lists.append([])
        if tag == "a" and not inert and in_list:
            href = a.get("href", "").strip()
            if href:
                self.lists[-1].append(href)
        if tag not in VOID_TAGS:
            self.stack.append((tag, is_topic_list, tag in ("template", "noscript") or "hidden" in a))

    def handle_endtag(self, tag: str) -> None:
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                del self.stack[i:]
                return


def topic_ld_problems(html: str, url: str, website_id: str | None) -> list[str]:
    """Motivos pelos quais a página de tema não traz o @graph do #105; vazio quando traz.

    Contrato: um único CollectionPage na página, dentro de um @graph com BreadcrumbList (home, blog, tema) e a
    Person mínima; @id e url iguais à própria página; author é a Person; isPartOf é o WebSite da home; breadcrumb
    aponta para <url>#breadcrumb; mainEntity é um ItemList cujas URLs batem, na mesma ordem, com os links de
    ol.topic-list.
    """
    collections = [(n, nodes, graph) for nodes, graph in _ld_blocks(html) for n in nodes
                   if isinstance(n, dict) and n.get("@type") == "CollectionPage"]
    if not collections:
        return ["nenhum CollectionPage"]
    if len(collections) > 1:
        return [f"{len(collections)} CollectionPage na página"]
    col, nodes, graph = collections[0]
    if not graph:
        return ["o CollectionPage não está num @graph"]

    def ref(v: object) -> object:
        return v.get("@id") if isinstance(v, dict) else None

    why: list[str] = []
    for k in ("@id", "url"):
        if col.get(k) != url:
            why.append(f"{k} diferente de {url}")
    name = col.get("name")
    if not isinstance(name, str) or not name.strip():
        why.append("name vazio")
    desc = col.get("description")
    if not isinstance(desc, str) or not desc.strip():
        why.append("description vazio")
    if col.get("inLanguage") != "pt-BR":
        why.append("inLanguage diferente de 'pt-BR'")
    if ref(col.get("author")) != PERSON_ID:
        why.append(f"author não aponta para {PERSON_ID}")
    if website_id is not None and ref(col.get("isPartOf")) != website_id:
        why.append(f"isPartOf não aponta para o WebSite da home ({website_id})")
    crumb_id = f"{url}#breadcrumb"
    if ref(col.get("breadcrumb")) != crumb_id:
        why.append(f"breadcrumb não aponta para {crumb_id}")

    persons = [n for n in nodes if isinstance(n, dict) and n.get("@id") == PERSON_ID]
    if len(persons) != 1:
        why.append(f"{len(persons)} nós Person com @id {PERSON_ID} no @graph, em vez de 1")
    elif any(persons[0].get(k) != v for k, v in POST_PERSON.items()):
        why.append(f"a Person do @graph não tem @type, name e url {POST_PERSON}")

    lists = [n for n in nodes if isinstance(n, dict) and n.get("@type") == "BreadcrumbList"]
    want_crumbs = [
        (SITE_NAME, SITE_ORIGIN + "/"),
        (BLOG_NAME, SITE_ORIGIN + BLOG_PREFIX),
        (name, url),
    ]
    if len(lists) != 1:
        why.append(f"{len(lists)} BreadcrumbList no @graph, em vez de 1")
    else:
        bl = lists[0]
        if bl.get("@id") != crumb_id:
            why.append(f"BreadcrumbList com @id diferente de {crumb_id}")
        items = bl.get("itemListElement")
        ok = isinstance(items, list) and len(items) == len(want_crumbs) and all(
            isinstance(it, dict) and it.get("@type") == "ListItem" and type(it.get("position")) is int
            and it["position"] == i + 1 and it.get("item") == want_url
            and isinstance(it.get("name"), str) and it["name"].strip() != "" and it["name"] == want_name
            for i, (it, (want_name, want_url)) in enumerate(zip(items, want_crumbs)))
        if not ok:
            trail_desc = " > ".join(f"{n} ({u})" for n, u in want_crumbs[:2]) + f" > name ({url})"
            why.append(f"BreadcrumbList fora da trilha {trail_desc}")

    tl = _TopicListLinks()
    tl.feed(html)
    tl.close()
    visible_urls: list[str] | None = None
    if len(tl.lists) != 1:
        why.append(f"esperava uma lista ol.topic-list visível, achou {len(tl.lists)}")
    elif not tl.lists[0]:
        why.append("lista visível ol.topic-list vazia")
    else:
        visible_urls = [urljoin(url, h) for h in tl.lists[0]]

    main = col.get("mainEntity")
    if not isinstance(main, dict) or main.get("@type") != "ItemList":
        why.append("mainEntity sem ItemList")
    else:
        if main.get("itemListOrder") != ITEM_LIST_ORDER:
            why.append(f"ItemList com itemListOrder diferente de {ITEM_LIST_ORDER}")
        elems = main.get("itemListElement")
        if not isinstance(elems, list):
            why.append("ItemList sem itemListElement em lista")
        else:
            if type(main.get("numberOfItems")) is not int or main["numberOfItems"] != len(elems):
                why.append(f"ItemList com numberOfItems {main.get('numberOfItems')!r}, tamanho da lista é {len(elems)}")
            bad_item = any(
                not isinstance(it, dict) or set(it.keys()) != TOPIC_LIST_ITEM_KEYS
                or it.get("@type") != "ListItem" or type(it.get("position")) is not int
                or it["position"] != i + 1
                or not isinstance(it.get("name"), str) or not it["name"].strip()
                or not isinstance(it.get("url"), str) or not it["url"].strip()
                for i, it in enumerate(elems)
            )
            if bad_item:
                why.append("ItemList com ListItem inválido (esperado só @type, position, name e url)")
            elif visible_urls is not None:
                ld_urls = [it["url"] for it in elems]
                if ld_urls != visible_urls:
                    why.append(f"ItemList com URLs diferentes da lista visível ol.topic-list "
                               f"({len(ld_urls)} no JSON-LD, {len(visible_urls)} na lista)")
    return why


def check_topic_ld(site: Path) -> list[str]:
    """#105: toda página de tema sai com o @graph de CollectionPage, ItemList, BreadcrumbList e Person mínima."""
    problems: list[str] = []
    home = site / "index.html"
    website_id = _home_website_id(home.read_text(encoding="utf-8")) if home.is_file() else None
    if website_id is None:
        problems.append("index.html: sem o WebSite com @id para o isPartOf dos temas (#105)")
    for f in html_files(site):
        rel = f.relative_to(site).as_posix()
        if not TOPIC_PAGE.fullmatch(rel):
            continue
        url = SITE_ORIGIN + _page_url(site, f)
        why = topic_ld_problems(f.read_text(encoding="utf-8"), url, website_id)
        if why:
            problems.append(f"{rel}: {TOPIC_LD_RULE}: {'; '.join(why)}")
    return problems


# Framework SEO + AEO/GEO (#105, decisão 26/11/2026): documento gratuito (DigitalDocument), sem Product nem Offer.
FRAMEWORK_PAGE = "ferramentas/seo-geo-aeo-framework/framework-seo-aeo.html"
FRAMEWORK_URL = SITE_ORIGIN + "/" + FRAMEWORK_PAGE
FRAMEWORK_LD_RULE = "framework de SEO e AEO sem o JSON-LD DigitalDocument (#105)"
FRAMEWORK_FORBIDDEN_FIELDS = ("offers", "price", "brand", "productID")


def framework_ld_problems(html: str, url: str = FRAMEWORK_URL, website_id: str | None = None) -> list[str]:
    """Motivos pelos quais a página do framework não traz o JSON-LD DigitalDocument do #105; vazio quando traz.

    Contrato: exatamente um DigitalDocument (num @graph com a Person mínima), com isAccessibleForFree true, @id e url
    iguais à própria página, author e publisher na Person, isPartOf no WebSite da home, e nenhum nó Product ou Offer
    em qualquer profundidade.
    """
    blocks = _ld_blocks(html)
    why: list[str] = []

    forbidden: list[str] = []
    for nodes, _ in blocks:
        for node in nodes:
            for d in _iter_ld_dicts(node):
                for bad_type in ("Product", "Offer"):
                    if _has_ld_type(d, bad_type) and bad_type not in forbidden:
                        forbidden.append(bad_type)
    if forbidden:
        why.append(f"nó proibido no JSON-LD: {', '.join(forbidden)}")

    all_docs = [d for nodes, _ in blocks for node in nodes for d in _iter_ld_dicts(node)
                if _has_ld_type(d, "DigitalDocument")]
    top_docs = [(n, nodes, graph) for nodes, graph in blocks for n in nodes
                if isinstance(n, dict) and _has_ld_type(n, "DigitalDocument")]
    if not all_docs:
        why.append("nenhum DigitalDocument")
        return why
    if len(all_docs) > 1:
        why.append(f"{len(all_docs)} DigitalDocument na página")
        return why
    if len(top_docs) != 1:
        why.append("DigitalDocument aninhado fora do nível principal")
        return why

    doc, nodes, graph = top_docs[0]
    if not graph:
        why.append("o DigitalDocument não está num @graph")

    def ref(v: object) -> object:
        return v.get("@id") if isinstance(v, dict) else None

    if doc.get("isAccessibleForFree") is not True:
        why.append("isAccessibleForFree diferente de true")
    for k in ("@id", "url"):
        if doc.get(k) != url:
            why.append(f"{k} diferente de {url}")
    if ref(doc.get("author")) != PERSON_ID:
        why.append(f"author não aponta para {PERSON_ID}")
    if ref(doc.get("publisher")) != PERSON_ID:
        why.append(f"publisher não aponta para {PERSON_ID}")
    if website_id is not None and ref(doc.get("isPartOf")) != website_id:
        why.append(f"isPartOf não aponta para o WebSite da home ({website_id})")
    for bad_key in FRAMEWORK_FORBIDDEN_FIELDS:
        if bad_key in doc:
            why.append(f"campo proibido no DigitalDocument: {bad_key}")

    persons = [n for n in nodes if isinstance(n, dict) and n.get("@id") == PERSON_ID]
    if len(persons) != 1:
        why.append(f"{len(persons)} nós Person com @id {PERSON_ID} no @graph, em vez de 1")
    elif any(persons[0].get(k) != v for k, v in POST_PERSON.items()):
        why.append(f"a Person do @graph não tem @type, name e url {POST_PERSON}")
    return why


def check_framework_ld(site: Path) -> list[str]:
    """#105: a página do framework sai com @graph de DigitalDocument gratuito e Person mínima, sem Product nem Offer."""
    rel = FRAMEWORK_PAGE
    page = site / rel
    if not page.is_file():
        return [f"{rel}: página do framework ausente no site montado (site-manifest.txt)"]
    home = site / "index.html"
    website_id = _home_website_id(home.read_text(encoding="utf-8")) if home.is_file() else (SITE_ORIGIN + "/#website")
    problems: list[str] = []
    if home.is_file() and website_id is None:
        problems.append("index.html: sem o WebSite com @id para o isPartOf do framework (#105)")
    why = framework_ld_problems(page.read_text(encoding="utf-8"), FRAMEWORK_URL, website_id)
    if why:
        problems.append(f"{rel}: {FRAMEWORK_LD_RULE}: {'; '.join(why)}")
    return problems


def check_page_og_site_name(rel: str, html: str) -> list[str]:
    """#105: a home e toda página HTML sob blog/ levam exatamente um og:site_name igual a SITE_NAME."""
    if rel != "index.html" and not rel.startswith("blog/"):
        return []
    vals = _meta_contents(_visible_html(html), "og:site_name", attrs=("property",))
    if not vals:
        return [f"{rel}: sem meta og:site_name (esperado {SITE_NAME!r})"]
    if len(vals) > 1:
        return [f"{rel}: esperado 1 meta og:site_name, achados {len(vals)}: {vals!r}"]
    if vals[0] != SITE_NAME:
        return [f"{rel}: og:site_name com valor {vals[0]!r}, esperado {SITE_NAME!r}"]
    return []


def check_og_site_name(site: Path) -> list[str]:
    """#105: a home e toda página HTML sob blog/ saem com exatamente um og:site_name com SITE_NAME."""
    problems: list[str] = []
    for f in html_files(site):
        rel = f.relative_to(site).as_posix()
        problems += check_page_og_site_name(rel, f.read_text(encoding="utf-8"))
    return problems


# Resíduos legados nos posts indexáveis (critério de pronto da #105): busca na fonte sem comentários HTML
# na mesma linha (<!--...-->) e sem diferença de caixa.
POST_RESIDUE_TERMS = (
    "guilhermefavaron.com.br",
    "mindapps.ai",
    "VP de Tecnologia",
    "ia-aplicada.substack.com",
    "iaaplicada.substack.com",
    "guifav.github.io",
)
GITHUB_REPO_HOST_PREFIX = "github.com/guifav/"
_HTML_LINE_COMMENT = re.compile(r"<!--.*?-->")


def _has_forbidden_github_io(low: str) -> bool:
    """True quando a linha (em minúsculas) traz guifav.github.io fora da exceção github.com/guifav/guifav.github.io."""
    term = "guifav.github.io"
    prefix = GITHUB_REPO_HOST_PREFIX
    plen = len(prefix)
    for m in re.finditer(re.escape(term), low):
        start = m.start()
        if low[:start].endswith(prefix):
            before = start - plen - 1
            if before < 0 or not (low[before].isalnum() or low[before] in ".-"):
                continue
        return True
    return False


def check_post_residues(posts: Path) -> list[str]:
    """#105: posts indexáveis não podem conter resíduos legados na fonte (ignorando <!--...--> na linha e caixa)."""
    problems: list[str] = []
    for md in sorted(posts.glob("**/*.md")):
        text = md.read_text(encoding="utf-8")
        fm = frontmatter(text)
        if fm.get("index", "").lower() == "false":
            continue
        rel = md.relative_to(posts).as_posix()
        for lineno, line in enumerate(text.splitlines(), 1):
            low = _HTML_LINE_COMMENT.sub("", line).lower()
            for term in POST_RESIDUE_TERMS:
                term_low = term.lower()
                if term_low not in low:
                    continue
                if term_low == "guifav.github.io" and not _has_forbidden_github_io(low):
                    continue
                problems.append(f"{rel}:{lineno}: resíduo legado em post indexável (#105): {term!r}")
    return problems


def check_seo(site: Path, posts: Path) -> tuple[list[str], list[str], list[str]]:
    """(problemas, avisos dos posts novos, avisos dos posts importados) da #103, sobre o HTML montado.

    Description e título saem do HTML publicado (o que o buscador lê), não do frontmatter; a data sai do
    frontmatter, que o schema do blog já valida.
    """
    problems: list[str] = []
    warn_new: list[str] = []
    warn_old: list[str] = []
    home = site / "index.html"
    if not home.is_file() or not _home_has_website(home.read_text(encoding="utf-8")):
        problems.append(f"index.html: sem o JSON-LD WebSite com {HOME_WEBSITE} (nome do site no Google)")
    lo, hi = DESCRIPTION_RANGE
    for md in sorted(posts.glob("**/*.md")):
        fm = frontmatter(md.read_text(encoding="utf-8"))
        slug = fm.get("slug") or md.stem
        rel = f"blog/{slug}/index.html"
        page = site / rel
        if not page.is_file():
            continue  # check() já acusa post sem página
        try:
            date = datetime.fromisoformat(fm.get("date", ""))
        except ValueError:
            problems.append(f"{rel}: date do post ilegível no frontmatter: {fm.get('date', '')!r}")
            continue
        date = date.replace(tzinfo=timezone.utc) if date.tzinfo is None else date.astimezone(timezone.utc)
        new = date >= NEW_POST_SINCE
        if not new and fm.get("index") == "false":
            continue
        visible = _visible_html(page.read_text(encoding="utf-8"))
        descs = _meta_contents(visible, "description")
        desc = descs[0] if descs else ""
        m = re.search(r"<title[^>]*>(.*?)</title\s*>", visible, flags=re.S | re.I)
        title = unescape(m.group(1)).strip() if m else ""
        warns = warn_new if new else warn_old
        if len(desc) < DESCRIPTION_MIN_NEW and new:
            problems.append(f"{rel}: post novo com description de {len(desc)} caracteres; o mínimo é "
                            f"{DESCRIPTION_MIN_NEW} e o alvo, de {lo} a {hi}")
        elif not lo <= len(desc) <= hi:
            warns.append(f"{rel}: description com {len(desc)} caracteres, fora da faixa de {lo} a {hi}")
        if len(title) > TITLE_MAX:
            warns.append(f"{rel}: título com {len(title)} caracteres, acima de {TITLE_MAX}")
        imgs = _ArticleImages()
        imgs.feed(visible)
        imgs.close()
        no_alt = sum(1 for a in imgs.alts if not (a or "").strip())
        if no_alt:
            warns.append(f"{rel}: {no_alt} de {len(imgs.alts)} imagens sem texto alternativo")
    return problems, warn_new, warn_old


# Página de consultoria (#136, consulta 18 do mapa da #112) e regras dos R$ 500 (decisão do Gui, 26/11/2026, #105):
# a /consultoria/ existe com o título, o H1 aprovados e o JSON-LD Service do Gui (provider pelo @id da Person) com
# Offer gratuita (price "0" em BRL). Em todo o site, o link antigo da agenda paga não pode aparecer e nenhum Service
# pode trazer offers com price diferente da string "0".
CONSULTING_PAGE = "consultoria/index.html"
CONSULTING_TITLE = "Consultoria em IA para empresas" + TITLE_SEP + SITE_NAME
CONSULTING_H1 = "Consultoria em inteligência artificial para empresas"
OLD_PAID_SCHEDULE_ID = "DmYwGeyh67m2nBD39"


# Service, subtipos em https://schema.org/Service (BroadcastService, CableOrSatelliteService, FinancialProduct e seus
# subtipos de serviço CurrencyConversionService e PaymentService, FoodService, GovernmentService, TaxiService, WebAPI)
# e tipos de serviço sob https://schema.org/LocalBusiness usados com frequência para consultoria e serviços profissionais
# (ProfessionalService, FinancialService, AccountingService, LegalService).
SERVICE_TYPES = frozenset({
    "Service",
    "BroadcastService",
    "CableOrSatelliteService",
    "FinancialProduct",
    "CurrencyConversionService",
    "PaymentService",
    "FoodService",
    "GovernmentService",
    "TaxiService",
    "WebAPI",
    "ProfessionalService",
    "FinancialService",
    "AccountingService",
    "LegalService",
})
OFFER_TYPES = frozenset({"Offer", "AggregateOffer"})


def _check_price_spec(spec: object, why: list[str]) -> None:
    """Valida priceSpecification (objeto ou lista) de Offer de Service: todo preço precisa ser a string '0'."""
    if isinstance(spec, list):
        if not spec:
            why.append("Offer em Service com priceSpecification vazio")
            return
        for item in spec:
            _check_price_spec(item, why)
        return
    if not isinstance(spec, dict):
        why.append(f"Offer em Service com priceSpecification inválido {spec!r}, esperado objeto com price '0'")
        return
    if "price" not in spec:
        why.append("Offer em Service com priceSpecification sem price '0'")
    elif not _is_zero_price(spec["price"]):
        why.append(f"Offer em Service com priceSpecification de price {spec['price']!r}, esperado '0'")
    for bound in ("minPrice", "maxPrice"):
        if bound in spec and not _is_zero_price(spec[bound]):
            why.append(f"Offer em Service com priceSpecification de {bound} {spec[bound]!r}, esperado '0'")
    for nested_key in ("priceSpecification", "priceComponent"):
        if nested_key in spec:
            _check_price_spec(spec[nested_key], why)


def _check_service_offer_entry(entry: object, why: list[str], seen: set[int]) -> None:
    """Valida um objeto ou lista de Offer ligada a Service: price precisa ser '0' e sem priceSpecification paga."""
    if isinstance(entry, list):
        if not entry:
            why.append("offers vazio em Service")
            return
        for item in entry:
            _check_service_offer_entry(item, why, seen)
        return
    if not isinstance(entry, dict):
        why.append(f"offers em Service com valor inválido {entry!r}, esperado objeto com price '0'")
        return
    if id(entry) in seen:
        return
    seen.add(id(entry))
    if "price" not in entry:
        why.append("Offer em Service sem price '0'")
    elif not _is_zero_price(entry["price"]):
        why.append(f"Offer em Service com price {entry['price']!r}, esperado '0'")
    for bound in ("lowPrice", "highPrice"):
        if bound in entry and not _is_zero_price(entry[bound]):
            why.append(f"Offer em Service com {bound} {entry[bound]!r}, esperado '0'")
    if "priceSpecification" in entry:
        _check_price_spec(entry["priceSpecification"], why)
    if "offers" in entry:
        _check_service_offer_entry(entry["offers"], why, seen)


def _is_service_ref(value: object, service_ids: set[str]) -> bool:
    """True se value (objeto ou lista) for um nó de SERVICE_TYPES ou referência @id a um deles na página."""
    if isinstance(value, list):
        return any(_is_service_ref(item, service_ids) for item in value)
    if not isinstance(value, dict):
        return False
    if _has_ld_type(value, *SERVICE_TYPES):
        return True
    ref_id = value.get("@id")
    return isinstance(ref_id, str) and ref_id in service_ids


def _service_offer_problems(service: dict, checked: set[int] | None = None) -> list[str]:
    """Problemas de offers dentro de um nó Service ou subtipo (em qualquer profundidade): todo preço precisa ser '0'."""
    why: list[str] = []
    seen = checked if checked is not None else set()
    for sub in _iter_ld_dicts(service):
        if "offers" in sub:
            _check_service_offer_entry(sub["offers"], why, seen)
        if _has_ld_type(sub, *OFFER_TYPES):
            _check_service_offer_entry(sub, why, seen)
    return why


def _page_service_offer_problems(html: str) -> list[str]:
    """Problemas de offers em nós Service (e subtipos) ou em Offer cujo itemOffered é Service (em qualquer profundidade)."""
    why: list[str] = []
    checked: set[int] = set()
    all_dicts = [d for node in _ld_nodes(html) for d in _iter_ld_dicts(node)]
    service_ids = {
        d["@id"] for d in all_dicts
        if _has_ld_type(d, *SERVICE_TYPES) and isinstance(d.get("@id"), str) and d["@id"].strip()
    }
    for d in all_dicts:
        if _has_ld_type(d, *SERVICE_TYPES):
            why += _service_offer_problems(d, checked)
        if ("itemOffered" in d
                and ("@type" not in d or _has_ld_type(d, *OFFER_TYPES))
                and _is_service_ref(d["itemOffered"], service_ids)):
            _check_service_offer_entry(d, why, checked)
    return why


def check_page_paid_consulting(rel: str, html: str) -> list[str]:
    """#105 (decisão 26/11/2026): sem o link antigo da agenda paga (texto, atributo ou JSON-LD) e sem Service com price != '0'."""
    problems: list[str] = []
    needle = OLD_PAID_SCHEDULE_ID.lower()
    if needle in html.lower() or needle in unescape(html).lower():
        problems.append(f"{rel}: contém o link antigo da consultoria paga ({OLD_PAID_SCHEDULE_ID})")
    for reason in _page_service_offer_problems(html):
        problems.append(f"{rel}: {reason}")
    return problems


def check_paid_consulting(site: Path) -> list[str]:
    """#105 (decisão 26/11/2026): nenhuma página HTML do site montado traz o link antigo nem Service com price diferente de '0'."""
    problems: list[str] = []
    for f in html_files(site):
        rel = f.relative_to(site).as_posix()
        problems += check_page_paid_consulting(rel, f.read_text(encoding="utf-8"))
    return problems


def check_consulting(site: Path) -> list[str]:
    """#136 e #105: título, H1 único e JSON-LD Service (provider: a Person, com tipo, nome e url) com Offer gratuita
    (price '0' em BRL) na /consultoria/, sem FAQPage (#108)."""
    rel = CONSULTING_PAGE
    page = site / rel
    if not page.is_file():
        return [f"{rel}: a página de consultoria sumiu do site montado (site-manifest.txt)"]
    html = page.read_text(encoding="utf-8")
    visible = _visible_html(html)
    problems = []
    m = re.search(r"<title[^>]*>(.*?)</title\s*>", visible, flags=re.S | re.I)
    title = unescape(m.group(1)).strip() if m else None
    if title != CONSULTING_TITLE:
        problems.append(f"{rel}: o título precisa ser {CONSULTING_TITLE!r}: {title!r}")
    h1s = [re.sub(r"\s+", " ", unescape(re.sub(r"<[^>]+>", "", h))).strip()
           for h in re.findall(r"<h1\b[^>]*>(.*?)</h1\s*>", visible, flags=re.S | re.I)]
    if h1s != [CONSULTING_H1]:
        problems.append(f"{rel}: a página precisa de um H1 {CONSULTING_H1!r}, tem {h1s}")

    def offers(n: dict) -> list:
        o = n.get("offers")
        return o if isinstance(o, list) else [o]

    def priced(o) -> bool:
        return (isinstance(o, dict) and _has_ld_type(o, "Offer")
                and _is_zero_price(o.get("price")) and o.get("priceCurrency") == "BRL")

    def person(pr) -> bool:
        return (isinstance(pr, dict) and pr.get("@id") == PERSON_ID and pr.get("@type") == "Person"
                and isinstance(pr.get("name"), str) and bool(pr["name"].strip())
                and pr.get("url") in (SITE_ORIGIN, SITE_ORIGIN + "/"))

    nodes = _ld_nodes(html)
    if not any(n.get("@type") == "Service" and n.get("@id") != PERSON_ID and person(n.get("provider"))
               and any(priced(o) for o in offers(n)) and not _service_offer_problems(n) for n in nodes):
        problems.append(f"{rel}: sem o JSON-LD Service com provider Person ({PERSON_ID!r}, name e url) e Offer "
                        "gratuita com price '0' e priceCurrency BRL")
    if any(n.get("@type") == "FAQPage" for n in nodes):
        problems.append(f"{rel}: FAQPage fora da decisão da #108 (perguntas só em texto visível)")
    return problems


# Home como hub (#136, reorganizada na #240): a seção de temas linka cada página de tema publicada e mostra quantos
# artigos ela tem, número que o scripts/assemble_site.py escreve a partir do build do blog; aqui a contagem é refeita
# na própria página do tema montada (leitura independente do build: pega número velho, escrito à mão ou de tema que
# sumiu). A seção de cursos linka cada curso de /cursos/, e os números do portfólio batem com os projetos dele.
HOME_TOPICS_ID = "temas"
HOME_COURSES_ID = TOOLS_SECTION_ID
# Ordem da home pela narrativa (#240, versão 4, validada pelo Gui em 30/11): Sobre, Onde atuo, Para empresas, Aprenda
# comigo, Pesquisa e Acompanhe. O hero não é <section>; Por onde começar saiu.
HOME_SECTIONS = ("about", HOME_TOPICS_ID, "consulting", TOOLS_SECTION_ID, "research", "content")
HOME_SECTION_ID = re.compile(r"""<section\b[^>]*\sid\s*=\s*["']([^"']*)["']""", re.I)
HOME_TOPIC_COUNT = re.compile(r'<span data-tema-artigos="([^"]*)">([^<]*)</span>')
HOME_PORTFOLIO_COUNT = re.compile(r"\b(\d+) (?:projetos no portfólio|sistemas de dados e IA)\b")
HOME_PORTFOLIO_COUNT_EN = re.compile(r"\b(\d+) (?:projects in the portfolio|data and AI systems)\b")
PORTFOLIO_PAGE = "portfolio/index.html"
PORTFOLIO_PROJECT = re.compile(r"""<article\b[^>]*\bclass\s*=\s*["'](?:[^"']*\s)?project(?:\s[^"']*)?["']""", re.I)


def _home_section(html: str, sid: str) -> str | None:
    m = re.search(r"""<section\b[^>]*\bid\s*=\s*["']%s["'][^>]*>(.*?)</section\s*>""" % sid, html, flags=re.S | re.I)
    return m.group(1) if m else None


def _hrefs(html: str) -> list[str]:
    return re.findall(r"""<a\b[^>]*\bhref\s*=\s*["']([^"']*)["']""", html, flags=re.I)


def home_person_problems(html: str) -> list[str]:
    """#105: a Person da home (@id PERSON_ID) traz alternateName com SITE_NAME, knowsAbout e disambiguatingDescription."""
    persons = [n for n in _ld_nodes(html) if _has_ld_type(n, "Person") and n.get("@id") == PERSON_ID]
    if len(persons) != 1:
        return [f"{len(persons)} nós Person com @id {PERSON_ID}, em vez de 1"]
    person = persons[0]
    why: list[str] = []
    alt = person.get("alternateName")
    if isinstance(alt, list):
        if not (all(isinstance(x, str) and x.strip() for x in alt) and SITE_NAME in alt):
            why.append(f"alternateName precisa conter {SITE_NAME!r} (lista de strings não vazias)")
    elif not (isinstance(alt, str) and alt == SITE_NAME):
        why.append(f"alternateName precisa conter {SITE_NAME!r}")
    knows = person.get("knowsAbout")
    if not (isinstance(knows, list) and knows and all(isinstance(x, str) and x.strip() for x in knows)):
        why.append("knowsAbout precisa ser lista não vazia de strings")
    disamb = person.get("disambiguatingDescription")
    if not (isinstance(disamb, str) and disamb.strip()):
        why.append("disambiguatingDescription ausente ou vazio")
    return why


def check_home(site: Path) -> list[str]:
    """#105, #136 e #240: seções na ordem da narrativa, temas com a contagem da página do tema, cursos de /cursos/,
    números do portfólio e a Person completa na home montada."""
    rel = "index.html"
    page = site / rel
    if not page.is_file():
        return [f"{rel}: home ausente no site montado"]
    raw_html = page.read_text(encoding="utf-8")
    html = re.sub(r"<!--.*?-->", "", raw_html, flags=re.S)
    problems: list[str] = []
    order = HOME_SECTION_ID.findall(html)
    if order != list(HOME_SECTIONS):
        problems.append(f"{rel}: as seções da home precisam ser {list(HOME_SECTIONS)} nessa ordem (#240), são {order}")
    sec = _home_section(html, HOME_TOPICS_ID) or ""
    links = _hrefs(sec)
    counts: dict[str, list[str]] = {}
    for tid, n in HOME_TOPIC_COUNT.findall(sec):
        counts.setdefault(tid, []).append(n)
    if sec.count("data-tema-artigos") != sum(len(v) for v in counts.values()):
        problems.append(f'{rel}: data-tema-artigos fora do formato <span data-tema-artigos="<id>">N</span>')
    topics = sorted((site / "blog" / "tema").glob("*/index.html"))
    if not topics:
        problems.append("blog/tema/: nenhuma página de tema publicada para a home linkar")
    published = set()
    for t in topics:
        tid = t.parent.name
        published.add(tid)
        href = f"/blog/tema/{tid}/"
        if href not in links:
            problems.append(f'{rel}: a seção id="{HOME_TOPICS_ID}" precisa linkar {href}')
        want = str(len(re.findall(r'<li class="post-item">', re.sub(r"<!--.*?-->", "", t.read_text(encoding="utf-8"),
                                                                       flags=re.S))))
        got = counts.get(tid, [])
        if got != [want]:
            problems.append(f'{rel}: o tema {tid} precisa mostrar uma vez o número de artigos da página dele ({want}), '
                            f"mostra {got}")
    for tid in sorted(set(counts) - published):
        problems.append(f"{rel}: contagem de artigos do tema {tid}, que não tem página publicada")
    problems += _home_courses(site, html)
    problems += _home_portfolio_numbers(site, html)
    person_why = home_person_problems(raw_html)
    if person_why:
        problems.append(f"{rel}: Person da home ({PERSON_ID}) inválida (#105): {'; '.join(person_why)}")
    return problems


def _home_courses(site: Path, html: str) -> list[str]:
    """#240: cada curso que /cursos/ lista em <main> tem um link na seção Aprenda comigo da home."""
    page = site / COURSES_PAGE
    if not page.is_file():
        return []  # check_courses acusa a página ausente
    p = _CoursesLinks()
    p.feed(page.read_text(encoding="utf-8"))
    p.close()
    courses = list(dict.fromkeys(h for h, _ in p.found["main"] if h.startswith(COURSES_URL) and h != COURSES_URL))
    if not courses:
        return [f"{COURSES_PAGE}: nenhum curso em <main> para a home linkar"]
    sec = _home_section(html, HOME_COURSES_ID)
    if sec is None:
        return [f'index.html: sem a seção id="{HOME_COURSES_ID}" com os cursos de /cursos/']
    links = _hrefs(sec)
    return [f'index.html: a seção id="{HOME_COURSES_ID}" precisa linkar o curso {c}, que está em /cursos/'
            for c in courses if c not in links]


def _home_portfolio_numbers(site: Path, html: str) -> list[str]:
    """#240: "N projetos no portfólio" e "N sistemas de dados e IA" da home, e as traduções em inglês, batem com os projetos
    de /portfolio/."""
    page = site / PORTFOLIO_PAGE
    if not page.is_file():
        return [f"{PORTFOLIO_PAGE}: portfólio ausente no site montado"]
    want = len(PORTFOLIO_PROJECT.findall(re.sub(r"<!--.*?-->", "", page.read_text(encoding="utf-8"), flags=re.S)))
    got = [int(n) for n in HOME_PORTFOLIO_COUNT.findall(_visible_html(html))]
    if not got:
        return ["index.html: sem o número de projetos do portfólio (\"N projetos no portfólio\")"]
    # A tradução em inglês (#i18n-en) diz os mesmos números.
    en = [int(n) for block in re.findall(r'<script\b[^>]*\bid="i18n-en"[^>]*>(.*?)</script>', html, re.S)
          for n in HOME_PORTFOLIO_COUNT_EN.findall(block)]
    return ([f"index.html: a home diz {n} projetos, o portfólio tem {want}" for n in got if n != want]
            + [f"index.html: a tradução em inglês diz {n} projetos, o portfólio tem {want}" for n in en if n != want])


def _gh_escape(msg: str) -> str:
    return msg.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


# Contraste (#119): o botão "Assinar" do blog saiu com color e fundo iguais no modo escuro. Para cada página, as folhas
# de estilo entram na ordem do documento (<link rel="stylesheet"> internos e <style>, fora os só de impressão), os tokens
# de cor vêm de :root/html/body (tema claro) e do seletor do tema escuro ([data-theme=dark], com ou sem aspas, com ou
# sem body/html na frente: o site.js põe o atributo no body e o Astro minifica as aspas), e todo seletor que declara
# color e fundo opaco, nas suas regras ou nas do mesmo seletor sem o estado (:hover, :focus-visible etc. herdam do
# seletor base), precisa de CONTRAST_MIN nos dois temas. background e background-color são o mesmo fundo: vale o
# vencedor da cascata.
# Alarme de integridade sobre o CSS do próprio site: só entram as páginas que carregam SITE_CSS (os mockups do
# portfólio têm paleta própria e ficam de fora). Não avalia cor herdada de outro elemento, fundo
# translúcido, imagem ou gradiente, style="" inline, nem cores fora de hex, rgb(), hsl() e dos nomes de _CSS_NAMED.
# Cascata: !important, especificidade (aproximada: argumentos de :is()/:not() não contam) e ordem do texto, por
# propriedade (color, cor de fundo, imagem de fundo).
CONTRAST_MIN = 4.5
SITE_CSS = "/assets/site.css"
THEMES = ("claro", "escuro")
_CSS_COMMENT = re.compile(r"/\*.*?\*/", re.S)
_CSS_NAMED = {"white": (255, 255, 255), "black": (0, 0, 0), "red": (255, 0, 0), "green": (0, 128, 0),
              "blue": (0, 0, 255), "yellow": (255, 255, 0), "orange": (255, 165, 0), "gray": (128, 128, 128),
              "grey": (128, 128, 128), "silver": (192, 192, 192), "navy": (0, 0, 128), "purple": (128, 0, 128)}
_CSS_STATE = re.compile(r":(?:hover|focus-visible|focus-within|focus|active|visited)(?![\w-])")
_CSS_STATE_RUN = re.compile(r"(?::(?:hover|focus-visible|focus-within|focus|active|visited)(?![\w-])){2,}")
_CSS_THEME = re.compile(
    r"""(?:(?:html|:root)(?:\s*>\s*|\s+)(?P<tag_a>body)?|(?P<tag_b>html|body|:root)?)\[data-theme=(?:"(?P<a>dark|light)"|'(?P<b>dark|light)'|(?P<c>dark|light))\]"""
)
_THEME_OF = {"dark": "escuro", "light": "claro"}
_CSS_ROOTS = (":root", "html", "body")
_CSS_GROUPS = ("@media", "@supports", "@layer")


def _print_only(media: str) -> bool:
    """A lista de consultas só vale na impressão: toda consulta é print (com ou sem only) e nenhuma é negada."""
    qs = [q.strip().lower() for q in media.split(",") if q.strip()]
    return bool(qs) and all(re.match(r"(?:only\s+)?print\b", q) for q in qs)


def _css_selector(s: str) -> str:
    """Forma canônica de um seletor: espaços colapsados, sem espaço em volta de > + ~, valor de atributo sem aspas."""
    s = re.sub(r"\s+", " ", s.strip())
    s = re.sub(r"\s*([>+~])\s*", r"\1", s)
    return re.sub(r"""\[([\w-]+)([~|^$*]?=)(["'])([\w-]+)\3\]""", r"[\1\2\4]", s)


def _statement_end(css: str, i: int, stop: int) -> int | None:
    """Posição do ";" que encerra uma at-rule de uma linha antes de stop, fora de aspas e parênteses."""
    depth, quote, j = 0, "", i
    while j < stop:
        ch = css[j]
        if quote:
            if ch == "\\" and j + 1 < stop:
                j += 2
                continue
            if ch == quote:
                quote = ""
        elif ch in "\"'":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == ";" and depth == 0:
            return j
        j += 1
    return None


def _split_outside(s: str, sep: str) -> list[str]:
    """s partido em sep fora de aspas e parênteses (:is(.a, .b), content:"a;b", url(a;b))."""
    out, cur, depth, quote, i, n = [], [], 0, "", 0, len(s)
    while i < n:
        ch = s[i]
        if quote:
            if ch == "\\" and i + 1 < n:
                cur.append(s[i:i + 2])
                i += 2
                continue
            if ch == quote:
                quote = ""
        elif ch in "\"'":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == sep and depth == 0:
            out.append("".join(cur))
            cur = []
            i += 1
            continue
        cur.append(ch)
        i += 1
    out.append("".join(cur))
    return out


def _find_open_brace(css: str, i: int) -> int:
    """Posição do primeiro "{" a partir de i fora de aspas (respeitando escapes em strings), ou -1."""
    quote, n = "", len(css)
    while i < n:
        ch = css[i]
        if quote:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == quote:
                quote = ""
        elif ch in "\"'":
            quote = ch
        elif ch == "{":
            return i
        i += 1
    return -1


def _css_rules(css: str, theme: str | None = None) -> list[tuple[list[str], list[tuple[str, str, bool]], str | None]]:
    """(seletores canônicos, declarações em ordem, tema só) na ordem do texto. @media/@supports/@layer com bloco entram
    (fora os só de impressão); at-rules de uma linha (@charset, @import, @layer a, b;) e @keyframes e afins não."""
    css = _CSS_COMMENT.sub("", css)
    out: list[tuple[list[str], list[tuple[str, str, bool]], str | None]] = []
    i, n = 0, len(css)
    while i < n:
        b = _find_open_brace(css, i)
        if b < 0:
            break
        if css[i:b].lstrip().startswith("@"):
            semi = _statement_end(css, i, b)
            if semi is not None:
                i = semi + 1
                continue
        head, depth, j, quote = css[i:b].strip(), 0, b, ""
        while j < n:
            ch = css[j]
            if quote:
                if ch == "\\" and j + 1 < n:
                    j += 2
                    continue
                if ch == quote:
                    quote = ""
            elif ch in "\"'":
                quote = ch
            else:
                depth += {"{": 1, "}": -1}.get(ch, 0)
                if depth == 0:
                    break
            j += 1
        body = css[b + 1:j]
        if head.startswith("@"):
            if head.startswith(_CSS_GROUPS) and not (head.startswith("@media") and _print_only(head[6:])):
                only = theme
                m = re.search(r"prefers-color-scheme\s*:\s*(dark|light)", head)
                if m:
                    only = "escuro" if m.group(1) == "dark" else "claro"
                out += _css_rules(body, only)
        else:
            decls = []
            for d in _split_outside(body, ";"):
                if ":" in d:
                    k, v = d.split(":", 1)
                    k = k.strip()
                    imp = bool(re.search(r"!\s*important\s*$", v, re.I))
                    v = re.sub(r"!\s*important\s*$", "", v.strip(), flags=re.I).strip()
                    decls.append((k if k.startswith("--") else k.lower(), v, imp))
            out.append(([_css_selector(s) for s in _split_outside(head, ",") if s.strip()], decls, theme))
        i = j + 1
    return out


def _split_top(v: str) -> list[str]:
    """Tokens separados por espaço fora de parênteses."""
    out, depth, cur = [], 0, ""
    for ch in v:
        depth += {"(": 1, ")": -1}.get(ch, 0)
        if ch.isspace() and depth == 0:
            if cur:
                out.append(cur)
            cur = ""
        else:
            cur += ch
    return out + ([cur] if cur else [])


def _parse_var(v: str) -> tuple[str, str | None] | None:
    """Se v for uma única chamada var(--nome[, fallback]) com parênteses balanceados, devolve (nome, fallback)."""
    if v[:4].lower() != "var(" or not v.endswith(")"):
        return None
    depth, quote, i, n = 0, "", 3, len(v)
    while i < n:
        ch = v[i]
        if quote:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == quote:
                quote = ""
        elif ch in "\"'":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                if i != n - 1:
                    return None
                break
        i += 1
    if depth != 0:
        return None
    m = re.fullmatch(r"\s*(--[\w-]+)\s*(?:,\s*(.*))?", v[4:-1], re.S)
    if not m:
        return None
    return m.group(1), m.group(2)


def css_color(value: str | None, tokens: dict[str, str], _depth: int = 0) -> tuple[int, int, int] | None:
    """Cor opaca em RGB, resolvendo var() pelos tokens; None para translúcido, desconhecido ou não-cor."""
    if value is None or _depth > 16:
        return None
    v = value.strip()
    parsed = _parse_var(v)
    if parsed is not None:
        name, fallback = parsed
        if name in tokens:
            return css_color(tokens[name], tokens, _depth + 1)
        return css_color(fallback, tokens, _depth + 1)
    if v.lower() in _CSS_NAMED:
        return _CSS_NAMED[v.lower()]
    m = re.fullmatch(r"#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})", v)
    if m:
        h = m.group(1)
        if len(h) in (3, 4):
            h = "".join(c * 2 for c in h)
        if len(h) == 8:
            if h[6:].lower() != "ff":
                return None
            h = h[:6]
        return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))
    m = re.fullmatch(r"rgba?\(\s*(\d+)\s*,?\s*(\d+)\s*,?\s*(\d+)\s*(?:[,/]\s*(\d+(?:\.\d+)?|\.\d+)(%?))?\s*\)", v, re.I)
    if m:
        if m.group(4) is not None and float(m.group(4)) != (100.0 if m.group(5) else 1.0):
            return None
        return (int(m.group(1)), int(m.group(2)), int(m.group(3)))
    num = r"(\d+(?:\.\d+)?|\.\d+)"
    m = re.fullmatch(rf"hsla?\(\s*{num}(?:deg)?\s*,?\s*{num}%\s*,?\s*{num}%\s*(?:[,/]\s*{num}(%?))?\s*\)", v, re.I)
    if m:
        if m.group(4) is not None and float(m.group(4)) != (100.0 if m.group(5) else 1.0):
            return None
        h, s, l = float(m.group(1)) % 360 / 360, float(m.group(2)) / 100, float(m.group(3)) / 100
        return tuple(round(c * 255) for c in colorsys.hls_to_rgb(h, l, s))
    return None


def _css_background(raw: str, tokens: dict[str, str]) -> tuple[int, int, int] | None:
    """Cor do fundo de um valor de background/background-color (atalho com um só componente de cor)."""
    if "url(" in raw.lower() or "gradient(" in raw.lower():
        return None
    whole = css_color(raw, tokens)
    if whole is not None:
        return whole
    found = [c for c in (css_color(tok, tokens) for tok in _split_top(raw)) if c is not None]
    return found[0] if len(found) == 1 else None


def contrast_ratio(a: tuple[int, int, int], b: tuple[int, int, int]) -> float:
    """Razão de contraste da WCAG 2 entre duas cores RGB."""
    def lum(rgb):
        c = [x / 255 for x in rgb]
        c = [x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in c]
        return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
    hi, lo = sorted((lum(a), lum(b)), reverse=True)
    return (hi + 0.05) / (lo + 0.05)


def _theme_prefix(s: str) -> tuple[str | None, str, bool]:
    """(tema, elemento, só o elemento do tema) de um seletor:
    - [data-theme=X] Y (com ou sem ancestral html/:root antes): (X, Y, False);
    - [data-theme=X], body[data-theme=X], html[data-theme=X], :root[data-theme=X] ou html body[data-theme=X] sozinho:
      (X, "html" ou "body", True). É onde moram os tokens do tema;
    - [data-theme=X].y composto: (X, o seletor inteiro, False). O atributo está no próprio elemento, que só existe
      nesse tema e não se mistura com .y;
    - :root puro sem prefixo: (None, "html", False), na mesma chave que html e html[data-theme=X];
    - sem prefixo: (None, s, False)."""
    m = _CSS_THEME.match(s)
    if not m:
        return None, ("html" if s == ":root" else s), False
    theme = _THEME_OF[m.group("a") or m.group("b") or m.group("c")]
    rest = s[m.end():]
    if not rest:
        tag = m.group("tag_a") or m.group("tag_b") or "body"
        return theme, ("html" if tag == ":root" else tag), True
    if rest[0] not in " >+~":
        return theme, s, False
    return theme, rest.lstrip(" >+~"), False


def _specificity(sel: str) -> tuple[int, int, int]:
    """(ids, classes/atributos/pseudo-classes, tipos/pseudo-elementos). Aproximação: o argumento de :is()/:not()/
    :where()/:has() não conta, e a pseudo-classe conta como uma classe."""
    s = re.sub(r"\[[^\]]*\]", "[]", sel)
    while re.search(r"\([^()]*\)", s):
        s = re.sub(r"\([^()]*\)", "", s)
    ids = len(re.findall(r"#[\w-]+", s))
    cls = len(re.findall(r"\.[\w-]+|\[\]|(?<!:):(?!:)[\w-]+", s))
    types = len(re.findall(r"(?:^|[\s>+~])[a-zA-Z][\w-]*", s)) + len(re.findall(r"::[\w-]+", s))
    return ids, cls, types


def _bg_longhands(k: str, v: str) -> list[tuple[str, object]]:
    """O que cada declaração de fundo define: a cor ("bg", valor cru) e se há imagem ou gradiente ("img", bool).
    background define os dois (sem imagem, o background-image volta a none)."""
    low = v.lower()
    if k == "background":
        return [("bg", v), ("img", "url(" in low or "gradient(" in low)]
    if k == "background-image":
        return [("img", low.strip() not in ("none", "initial", "unset"))]
    return [("bg", v)]


def _canon_states(s: str) -> str:
    """Ordena e deduplica sequências contíguas de pseudo-classes de estado (:hover:active == :active:hover)."""
    return _CSS_STATE_RUN.sub(lambda m: "".join(sorted(dict.fromkeys(_CSS_STATE.findall(m.group(0))))), s)


def _state_subsets(s: str) -> list[str]:
    """Todos os seletores com subconjunto dos estados de s (base, intermediários e o próprio s)."""
    ms = list(_CSS_STATE.finditer(s))
    if not ms:
        return []
    if len(ms) > 6:
        return [_CSS_STATE.sub("", s), s]
    out = []
    for mask in range(1 << len(ms)):
        parts, pos = [], 0
        for idx, m in enumerate(ms):
            parts.append(s[pos:m.start()])
            if mask & (1 << idx):
                parts.append(m.group(0))
            pos = m.end()
        parts.append(s[pos:])
        out.append("".join(parts))
    return out


def _css_pairs(sheets: list[str]) -> dict[str, dict[str, tuple]]:
    """Por tema, os seletores com color e fundo opacos resolvidos: {tema: {seletor: (color, fundo, color cru, fundo cru)}}.
    Cascata do navegador para color, cor de fundo e imagem de fundo: !important, depois especificidade, depois ordem.
    Tokens seguem a mesma cascata por camada, com body vencendo :root/html (mais próximo do elemento).
    O seletor com estado (:hover, :hover:active etc.) herda do seletor base e dos estados intermediários."""
    rules = [r for css in sheets for r in _css_rules(css)]
    tok_won: dict[tuple[str, str], dict[str, tuple]] = {}
    tok_order = 0
    for sels, decls, only in rules:
        vs = [(k, v, imp) for k, v, imp in decls if k.startswith("--")]
        for s in sels if vs else ():
            theme, elem, root = _theme_prefix(s)
            if theme is None and s in _CSS_ROOTS:
                layer = "body" if s == "body" else "html"
                themes = THEMES if only is None else (only,)
            elif root and only in (None, theme):
                layer = elem
                themes = (theme,)
            else:
                continue
            spec = _specificity(s)
            for t in themes:
                slot = tok_won.setdefault((t, layer), {})
                for k, v, imp in vs:
                    tok_order += 1
                    cand = (imp, spec, tok_order, v)
                    if k not in slot or cand[:3] > slot[k][:3]:
                        slot[k] = cand
    html_tokens = {t: {k: c[3] for k, c in tok_won.get((t, "html"), {}).items()} for t in THEMES}
    tokens = {t: {**html_tokens[t], **{k: c[3] for k, c in tok_won.get((t, "body"), {}).items()}} for t in THEMES}
    # {(tema, elemento): {propriedade: (importante, especificidade, ordem, valor)}}, já com o vencedor de cada uma.
    won: dict[tuple[str, str], dict[str, tuple]] = {}
    order = 0
    for sels, decls, only in rules:
        props = []
        for k, v, imp in decls:
            if k == "color":
                props.append(("color", v, imp))
            elif k in ("background", "background-color", "background-image"):
                props += [(p, x, imp) for p, x in _bg_longhands(k, v)]
        for s in sels if props else ():
            theme, elem, _ = _theme_prefix(s)
            spec = _specificity(s)
            themes = THEMES if only is None else (only,)
            for t in themes if theme is None else tuple(x for x in themes if x == theme):
                slot = won.setdefault((t, elem), {})
                for p, x, imp in props:
                    order += 1
                    cand = (imp, spec, order, x)
                    if p not in slot or cand[:3] > slot[p][:3]:
                        slot[p] = cand
    by_canon: dict[tuple[str, str], list[dict[str, tuple]]] = {}
    for (t, s), d in won.items():
        by_canon.setdefault((t, _canon_states(s)), []).append(d)
    out: dict[str, dict[str, tuple]] = {t: {} for t in THEMES}
    for (t, s), d in won.items():
        subsets = _state_subsets(s)
        if subsets:
            full: dict[str, tuple] = {}
            for key in dict.fromkeys(_canon_states("html" if sub == ":root" else sub) for sub in subsets):
                for sub_d in by_canon.get((t, key), ()):
                    for p, cand in sub_d.items():
                        if p not in full or cand[:3] > full[p][:3]:
                            full[p] = cand
        else:
            full = d
        if "color" not in full or "bg" not in full or (full.get("img") and full["img"][3]):
            continue
        c_raw, b_raw = full["color"][3], full["bg"][3]
        base_sel = _CSS_STATE.sub("", s)
        toks = html_tokens[t] if base_sel in ("html", ":root") else tokens[t]
        fg, bg = css_color(c_raw, toks), _css_background(b_raw, toks)
        if fg is not None and bg is not None:
            out[t][s] = (fg, bg, c_raw, b_raw)
    return out


def css_cascade(sheets: list[str]) -> dict[str, dict[str, tuple[tuple[int, int, int], tuple[int, int, int]]]]:
    """Por tema, os seletores com color e fundo opacos resolvidos: {tema: {seletor: (color, fundo)}}."""
    return {t: {s: p[:2] for s, p in ps.items()} for t, ps in _css_pairs(sheets).items()}


def contrast_problems(sheets: list[str], minimum: float = CONTRAST_MIN) -> list[tuple[str, str, float, str, str]]:
    """(seletor, tema, razão, color, fundo) de cada par abaixo do mínimo, em ordem estável."""
    pairs = _css_pairs(sheets)
    out = []
    for t, s in sorted((t, s) for t in THEMES for s in pairs[t]):
        fg, bg, fg_raw, bg_raw = pairs[t][s]
        r = contrast_ratio(fg, bg)
        if r < minimum:
            out.append((s, t, r, fg_raw, bg_raw))
    return out


class _Sheets(HTMLParser):
    """<link rel="stylesheet"> (sem alternate) e <style>, em ordem, fora os só de impressão. O conteúdo de <script> é
    texto para o parser, então um "<style>" dentro de uma string de JS não conta."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.items: list[tuple[str, str]] = []  # ("link", href) ou ("style", css)
        self._style: list[str] | None = None

    def handle_starttag(self, tag, attrs):
        a: dict[str, str] = {}
        for k, v in attrs:
            a.setdefault(k, v or "")
        if _print_only(a.get("media", "") or "all"):
            return
        if tag == "link":
            rel = a.get("rel", "").lower().split()
            if "stylesheet" in rel and "alternate" not in rel and a.get("href"):
                self.items.append(("link", a["href"]))
        elif tag == "style":
            self._style = []

    def handle_data(self, data):
        if self._style is not None:
            self._style.append(data)

    def handle_endtag(self, tag):
        if tag == "style" and self._style is not None:
            self.items.append(("style", "".join(self._style)))
            self._style = None


def _page_sheets(site: Path, f: Path, html: str) -> tuple[list[str], bool]:
    """As folhas da página, na ordem do documento (<link rel=stylesheet> internos, lidos do _site, e <style>), e se
    uma delas é o SITE_CSS."""
    p = _Sheets()
    p.feed(html)
    p.close()
    sheets, uses_site_css = [], False
    for kind, value in p.items:
        if kind == "style":
            sheets.append(value)
            continue
        path = urlsplit(value)
        if path.scheme or path.netloc:
            continue
        target = (site / path.path.lstrip("/")) if path.path.startswith("/") else (f.parent / path.path)
        if target.is_file():
            sheets.append(target.read_text(encoding="utf-8"))
            uses_site_css |= target.resolve() == (site / SITE_CSS.lstrip("/")).resolve()
    return sheets, uses_site_css


def check_contrast(site: Path) -> list[str]:
    """Contraste de color sobre fundo nas páginas do _site que usam o SITE_CSS, uma mensagem por conjunto de folhas."""
    groups: dict[tuple[str, ...], list[str]] = {}
    for f in html_files(site):
        sheets, uses_site_css = _page_sheets(site, f, f.read_text(encoding="utf-8"))
        if uses_site_css:
            sheets = tuple(sheets)
            groups.setdefault(sheets, []).append(f.relative_to(site).as_posix())
    problems = []
    for sheets, pages in groups.items():
        extra = len(pages) - 1
        tail = f" (e mais {extra} página{'s' if extra > 1 else ''} com as mesmas folhas)" if extra else ""
        for sel, theme, r, fg, bg in contrast_problems(list(sheets)):
            problems.append(f"{pages[0]}: contraste {r:.2f}:1 abaixo de {CONTRAST_MIN}:1 no tema {theme} em "
                            f"'{sel}' (color {fg}, fundo {bg}){tail}")
    return problems


# /ferramentas/llm-ranking/ (issues #113 e #166): a página é gerada no build (scripts/build_llm_ranking.py) a partir do snapshot da Arena.
# O build já falha sem snapshot válido; esta regra é o alarme de que a página publicada saiu como deve: os
# LLM_RANKING_CARDS cards (um por ranking, com id único, data e a tabela dos 5 primeiros, com posição, modelo, pontos e
# amostra em toda linha, legível sem JavaScript), a
# tabela resumo com uma linha por ranking, a data dos dados (que é o lastmod do sitemap) igual à mais recente dos cards,
# o JSON-LD com a mesma data, a lista dos rankings e as perguntas frequentes, a atribuição da CC BY 4.0 e nenhum marcador
# do template sobrando.
LLM_RANKING_CARDS = 20
LLM_RANKING_TOP = 5
LLM_RANKING_COLS = 4  # posição, modelo, pontos (IC 95%), sessões ou votos
LLM_RANKING_RESUMO_COLS = 5
LLM_DATA_META = "dados-publicados-em"
LLM_VERSAO_META = "dados-versao"  # sha256 do snapshot; o snapshot da KVM o compara para saber se a página está atrás
LLM_DATASET_URL = "https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset"
LLM_LICENSE_PREFIX = "https://creativecommons.org/licenses/by/4.0/"
LLM_PAGE_TYPES = {"WebPage", "CollectionPage"}


def _tipos(n: dict) -> set:
    """O @type de um nó JSON-LD como conjunto (string ou lista de strings, ambos válidos em JSON-LD)."""
    t = n.get("@type")
    if isinstance(t, str):
        return {t}
    return {x for x in t if isinstance(x, str)} if isinstance(t, list) else set()


class _LlmRanking(HTMLParser):
    """Os cards (<article class="lc">) com a data e as linhas da tabela de cada um, as linhas da tabela resumo
    (table.rs), as metas DATA_META e VERSAO_META, os JSON-LD e os links da página."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.cards: list[dict] = []
        self.resumo: list[list[str]] = []
        self.resumos = 0
        self.data_dates: list[str] = []
        self.jsonld: list[str] = []
        self.links: list[tuple[str, str]] = []
        self.versions: list[str] = []
        self._card: dict | None = None
        self._card_depth = 0  # <article> abertos dentro do card (0 = fora de card)
        self._table: str | None = None  # "card" ou "rs" enquanto dentro da tabela, só a de fora
        self._table_depth = 0
        self._tbody = False
        self._cell: list[str] | None = None
        self._script: list[str] | None = None

    def handle_starttag(self, tag, attrs):
        a = {k: (v or "") for k, v in attrs}
        classes = a.get("class", "").split()
        if tag == "article":
            if self._card is not None:
                self._card_depth += 1
            elif "lc" in classes:
                self._card = {"id": a.get("id", ""), "times": [], "rows": [], "tables": 0}
                self.cards.append(self._card)
                self._card_depth = 1
        elif tag == "table":
            if self._table:
                self._table_depth += 1
            elif "rs" in classes:
                self._table, self._table_depth = "rs", 1
                self.resumos += 1
            elif self._card is not None and "lc-top" in classes:
                self._table, self._table_depth = "card", 1
                self._card["tables"] += 1
        elif self._table and self._table_depth == 1 and tag == "tbody":
            self._tbody = True
        elif self._table and self._table_depth == 1 and self._tbody and tag == "tr":
            (self._card["rows"] if self._table == "card" else self.resumo).append([])
        elif self._table and self._table_depth == 1 and self._tbody and tag in ("td", "th"):
            self._cell = []
        elif tag == "time" and self._card is not None and not self._table:
            self._card["times"].append(a.get("datetime", ""))
        elif tag == "meta" and a.get("name", "").lower() == LLM_DATA_META:
            self.data_dates.append(a.get("content", "").strip())
        elif tag == "meta" and a.get("name", "").lower() == LLM_VERSAO_META:
            self.versions.append(a.get("content", ""))
        elif tag == "script" and a.get("type", "").lower() == "application/ld+json":
            self._script = []
        if tag == "a":
            self.links.append((a.get("href", ""), a.get("rel", "")))

    def handle_startendtag(self, tag, attrs):
        if tag == "meta":
            self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag):
        if tag == "article" and self._card is not None:
            self._card_depth -= 1
            if not self._card_depth:
                self._card = None
                if self._table == "card":  # tabela do card sem </table>: não vaza para fora do card
                    self._table, self._table_depth, self._tbody, self._cell = None, 0, False, None
        elif tag == "table" and self._table:
            self._table_depth -= 1
            if not self._table_depth:
                self._table, self._tbody = None, False
        elif tag == "tbody" and self._table and self._table_depth == 1:
            self._tbody = False
        elif tag in ("td", "th") and self._table and self._table_depth == 1 and self._cell is not None:
            rows = self._card["rows"] if self._table == "card" else self.resumo
            if rows:
                rows[-1].append(" ".join("".join(self._cell).split()))
            self._cell = None
        elif tag == "script" and self._script is not None:
            self.jsonld.append("".join(self._script))
            self._script = None

    def handle_data(self, data):
        if self._cell is not None:
            self._cell.append(data)
        if self._script is not None:
            self._script.append(data)


def _iso(s: str) -> str | None:
    try:
        d = datetime.strptime(s, "%Y-%m-%d").date().isoformat()
    except (TypeError, ValueError):
        return None
    return d if d == s else None


def check_llm_ranking(site: Path) -> list[str]:
    rel = LLM_RANKING_PAGE
    f = site / rel
    if not f.is_file():
        return [f"{rel}: página não existe no _site"]
    html = f.read_text(encoding="utf-8")
    problems = []
    if "<!--LLM:" in html:
        problems.append(f"{rel}: marcador do template sobrando (<!--LLM:...-->): o build_llm_ranking.py não rodou?")
    p = _LlmRanking()
    p.feed(html)
    p.close()
    if len(p.cards) != LLM_RANKING_CARDS:
        problems.append(f"{rel}: esperava {LLM_RANKING_CARDS} cards (article.lc), achou {len(p.cards)}")
    ids = [c["id"] for c in p.cards]
    if any(not i for i in ids) or len(set(ids)) != len(ids):
        problems.append(f"{rel}: card sem id ou com id repetido: {ids}")
    datas_cards = []
    for c in p.cards:
        nome = c["id"] or "?"
        if len(c["times"]) != 1 or not _iso(c["times"][0]):
            problems.append(f"{rel}: card #{nome} sem uma data <time datetime=AAAA-MM-DD> (achou {c['times']})")
        else:
            datas_cards.append(c["times"][0])
        if c["tables"] != 1:
            problems.append(f"{rel}: card #{nome} com {c['tables']} tabelas dos primeiros, esperado 1")
        elif len(c["rows"]) != LLM_RANKING_TOP:
            problems.append(f"{rel}: card #{nome} com {len(c['rows'])} linhas na tabela, esperado {LLM_RANKING_TOP}")
        else:
            for i, row in enumerate(c["rows"], 1):
                if len(row) != LLM_RANKING_COLS or not all(row) or not row[0].startswith(f"{i}º"):
                    problems.append(f"{rel}: card #{nome}, linha {i} da tabela vazia ou fora da ordem: {row}")
                    break
    if p.resumos != 1:
        problems.append(f'{rel}: esperava uma tabela resumo (table.rs), achou {p.resumos}')
    elif len(p.resumo) != LLM_RANKING_CARDS:
        problems.append(f"{rel}: a tabela resumo tem {len(p.resumo)} linhas, esperado {LLM_RANKING_CARDS}")
    else:
        for i, row in enumerate(p.resumo, 1):
            if len(row) != LLM_RANKING_RESUMO_COLS or not all(row):
                problems.append(f"{rel}: linha {i} da tabela resumo com {len(row)} células ou célula vazia")
                break
    data = None
    if len(p.data_dates) != 1:
        problems.append(f"{rel}: esperava uma meta {LLM_DATA_META}, achou {len(p.data_dates)}")
    else:
        data = _iso(p.data_dates[0])
        if data is None:
            problems.append(f"{rel}: meta {LLM_DATA_META} inválida (esperado AAAA-MM-DD): {p.data_dates[0]!r}")
        elif datas_cards and data != max(datas_cards):
            problems.append(f"{rel}: meta {LLM_DATA_META} ({data}) diferente da data mais recente dos cards "
                            f"({max(datas_cards)})")
    if len(p.versions) != 1:
        problems.append(f"{rel}: esperava uma meta {LLM_VERSAO_META}, achou {len(p.versions)}")
    elif not re.fullmatch(r"[0-9a-f]{64}", p.versions[0]):
        problems.append(f"{rel}: meta {LLM_VERSAO_META} inválida (esperado sha256 em hexadecimal minúsculo): "
                        f"{p.versions[0]!r}")
    nodes = []
    for raw in p.jsonld:
        try:
            doc = json.loads(raw)
        except json.JSONDecodeError:
            problems.append(f"{rel}: JSON-LD inválido")
            continue
        g = doc.get("@graph", [doc]) if isinstance(doc, dict) else []
        nodes += [n for n in (g if isinstance(g, list) else []) if isinstance(n, dict)]
    pages = [n for n in nodes if _tipos(n) & LLM_PAGE_TYPES]
    if len(pages) != 1:
        problems.append(f"{rel}: esperava um WebPage ou CollectionPage no JSON-LD, achou {len(pages)}")
    else:
        if data and pages[0].get("dateModified") != data:
            problems.append(f"{rel}: dateModified do JSON-LD ({pages[0].get('dateModified')!r}) diferente da data dos "
                            f"dados ({data!r})")
        based = pages[0].get("isBasedOn")
        for ref in (based if isinstance(based, list) else [based] if isinstance(based, dict) else []):
            if isinstance(ref, dict) and "Dataset" in _tipos(ref):
                desc = ref.get("description")
                if not isinstance(desc, str) or len(desc.strip()) < 50:
                    problems.append(f"{rel}: Dataset no JSON-LD precisa de description com pelo menos 50 caracteres")
    listas = [n for n in nodes if "ItemList" in _tipos(n)]
    elementos = listas[0].get("itemListElement") if len(listas) == 1 else None
    if not isinstance(elementos, list) or len(elementos) != LLM_RANKING_CARDS:
        problems.append(f"{rel}: esperava um ItemList com {LLM_RANKING_CARDS} itens no JSON-LD")
    faqs = [n for n in nodes if "FAQPage" in _tipos(n)]
    if len(faqs) != 1 or not isinstance(faqs[0].get("mainEntity"), list) or not faqs[0]["mainEntity"]:
        problems.append(f"{rel}: esperava um FAQPage com perguntas no JSON-LD")
    hrefs = [h for h, _ in p.links]
    if LLM_DATASET_URL not in hrefs:
        problems.append(f"{rel}: sem o link da fonte ({LLM_DATASET_URL}), exigido pela CC BY 4.0")
    if not any(h.startswith(LLM_LICENSE_PREFIX) and "license" in r.lower().split() for h, r in p.links):
        problems.append(f'{rel}: sem o link rel="license" da CC BY 4.0')
    return problems


class _LiveIds(HTMLParser):
    """Atributos id fora de comentário, <template>, <noscript> e elementos hidden."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.stack: list[tuple[str, bool]] = []
        self.ids: set[str] = set()

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        if tag not in VOID_TAGS:
            self.handle_endtag(tag)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a: dict[str, str] = {}
        for k, v in attrs:
            a.setdefault(k, v or "")
        inert = any(i for _, i in self.stack) or tag in ("template", "noscript") or "hidden" in a
        if not inert and a.get("id", "").strip():
            self.ids.add(a["id"].strip())
        if tag not in VOID_TAGS:
            self.stack.append((tag, tag in ("template", "noscript") or "hidden" in a))

    def handle_endtag(self, tag: str) -> None:
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                del self.stack[i:]
                return


class _LegalFooter(HTMLParser):
    """Links <a> visíveis dentro de <footer>: (href, tem data-consent-open, tokens de rel)."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.stack: list[tuple[str, bool, bool]] = []  # (tag, é footer visível, torna inerte)
        self.footers = 0
        self.links: list[tuple[str, bool, list[str]]] = []

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        if tag not in VOID_TAGS:
            self.handle_endtag(tag)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a: dict[str, str] = {}
        for k, v in attrs:
            a.setdefault(k, v or "")
        inert = any(i for _, _, i in self.stack) or tag in ("template", "noscript") or "hidden" in a
        if tag == "footer" and not inert:
            self.footers += 1
        if tag == "a" and not inert and any(is_f for _, is_f, _ in self.stack):
            href = a.get("href", "").strip()
            if href:
                self.links.append((href, "data-consent-open" in a, a.get("rel", "").lower().split()))
        if tag not in VOID_TAGS:
            self.stack.append((tag, tag == "footer" and not inert, tag in ("template", "noscript") or "hidden" in a))

    def handle_endtag(self, tag: str) -> None:
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                del self.stack[i:]
                return


def check_legal_footer(rel: str, html: str) -> list[str]:
    """#146: todo rodapé (fora os mockups do portfólio) leva Privacidade, Termos e Cookies."""
    if rel.startswith(TITLE_EXEMPT_PREFIXES):
        return []
    p = _LegalFooter()
    p.feed(html)
    p.close()
    if p.footers == 0:
        return [f"{rel}: página sem <footer> com os links legais"]
    problems: list[str] = []
    has_ga = GA4_TAG in html
    for href in LEGAL_FOOTER_HREFS:
        matches = [(c, r) for h, c, r in p.links if h == href]
        if len(matches) != 1:
            problems.append(f"{rel}: rodapé precisa do link legal {href} uma vez, tem {len(matches)}")
            continue
        has_open, rels = matches[0]
        if "nofollow" in rels:
            problems.append(f"{rel}: rodapé com o link legal {href} em rel=nofollow")
        if href == "/privacidade/#cookies":
            if has_ga and not has_open:
                problems.append(f"{rel}: link Cookies no rodapé de página com GA4 precisa de data-consent-open")
            elif not has_ga and has_open:
                problems.append(f"{rel}: link Cookies no rodapé de página sem GA4 não leva data-consent-open")
        elif has_open:
            problems.append(f"{rel}: link legal {href} não leva data-consent-open")
    return problems


def check_legal(site: Path) -> list[str]:
    """#146: /privacidade/ e /termos/ existem no build, são indexáveis, estão no sitemap e todo rodapé tem os três links."""
    problems: list[str] = []
    entries = _sitemap(site, "sitemap-site.xml", "urlset", "url", problems)
    sitemap_locs = {loc for loc, _ in entries} if entries is not None else None
    for rel, url, want_title, want_h1 in LEGAL_SPECS:
        if sitemap_locs is not None and SITE_ORIGIN + url not in sitemap_locs:
            problems.append(f"sitemap-site.xml: falta página legal {SITE_ORIGIN}{url}")
        page = site / rel
        if not page.is_file():
            problems.append(f"{rel}: página legal ausente no site montado (site-manifest.txt)")
            continue
        html = page.read_text(encoding="utf-8")
        p = _Page()
        p.feed(html)
        p.close()
        if any(_robots_noindex(r) for r in p.robots):
            problems.append(f"{rel}: página legal não pode ter noindex")
        if not p.canonicals or not canonical_is_self(p.canonicals, url):
            problems.append(f"{rel}: página legal precisa de canonical próprio ({SITE_ORIGIN}{url}), tem {p.canonicals}")
        visible = _visible_html(html)
        m = re.search(r"<title[^>]*>(.*?)</title\s*>", visible, flags=re.S | re.I)
        title = unescape(m.group(1)).strip() if m else None
        if title != want_title:
            problems.append(f"{rel}: o título precisa ser {want_title!r}: {title!r}")
        h1s = [re.sub(r"\s+", " ", unescape(re.sub(r"<[^>]+>", "", h))).strip()
               for h in re.findall(r"<h1\b[^>]*>(.*?)</h1\s*>", visible, flags=re.S | re.I)]
        if h1s != [want_h1]:
            problems.append(f"{rel}: a página precisa de um H1 {want_h1!r}, tem {h1s}")
        if rel == "privacidade/index.html":
            ids = _LiveIds()
            ids.feed(html)
            ids.close()
            for anchor in PRIVACY_ANCHORS:
                if anchor not in ids.ids:
                    problems.append(f"{rel}: falta a âncora #{anchor}")
    for f in html_files(site):
        rel = f.relative_to(site).as_posix()
        problems += check_legal_footer(rel, f.read_text(encoding="utf-8"))
    return problems


LLMS_TXT_NAME = "llms.txt"
LLMS_REQUIRED_SECTIONS = ("Consultoria", "Ferramentas", "Cursos", "AI Intelligence Radar", "Temas", "Portfólio e Expert Insights")
_MD_LINK_RE = re.compile(r"\[((?:\\.|[^\]])+)\]\(([^)\s]+)\)")


def check_llms_txt(site: Path, posts: Path) -> list[str]:
    """#174: /llms.txt existe no _site, segue o formato e aponta só para páginas existentes e indexáveis."""
    llms = site / LLMS_TXT_NAME
    if llms.is_symlink():
        return [f"{LLMS_TXT_NAME}: link simbólico não permitido no _site"]
    if not llms.is_file():
        return [f"{LLMS_TXT_NAME}: arquivo ausente no _site (rode scripts/build_llms_txt.py)"]
    try:
        text = llms.read_text(encoding="utf-8")
    except UnicodeDecodeError as e:
        return [f"{LLMS_TXT_NAME}: UTF-8 inválido: {e}"]
    if not text.strip():
        return [f"{LLMS_TXT_NAME}: arquivo vazio"]

    problems: list[str] = []
    if OLD_DOMAIN in text.lower():
        problems.append(f"{LLMS_TXT_NAME}: menciona o domínio antigo ({OLD_DOMAIN})")

    lines = text.splitlines()
    if not lines or not lines[0].startswith("# ") or not lines[0][2:].strip():
        problems.append(f"{LLMS_TXT_NAME}: precisa abrir com título H1 (# ...)")
    if not any(ln.startswith("> ") and ln[2:].strip() for ln in lines):
        problems.append(f"{LLMS_TXT_NAME}: precisa de citação curta (> ...)")

    section_links: dict[str, list[str]] = {}
    current_section: str | None = None
    all_urls: list[str] = []
    for lineno, line in enumerate(lines, 1):
        if line.startswith("## "):
            current_section = line[3:].strip()
            section_links.setdefault(current_section, [])
            continue
        matches = list(_MD_LINK_RE.finditer(line))
        for m in matches:
            url = m.group(2)
            all_urls.append(url)
            if current_section is not None:
                section_links[current_section].append(url)
        stripped = line.lstrip()
        if stripped.startswith("- ") and matches:
            tail = line[matches[0].end():]
            if not tail.startswith(": ") or not tail[2:].strip():
                problems.append(f"{LLMS_TXT_NAME}:{lineno}: item sem descrição em uma linha")

    for req in LLMS_REQUIRED_SECTIONS:
        if req not in section_links:
            problems.append(f"{LLMS_TXT_NAME}: falta a seção obrigatória '## {req}'")
        elif not section_links[req]:
            problems.append(f"{LLMS_TXT_NAME}: seção '## {req}' sem links")
    if not all_urls:
        problems.append(f"{LLMS_TXT_NAME}: nenhum link encontrado")
        return problems

    # Frontmatter dos posts para dupla verificação de index: false e podcast.
    non_indexable_slugs: set[str] = set()
    if posts.is_dir():
        for md in sorted(posts.glob("**/*.md")):
            fm = frontmatter(md.read_text(encoding="utf-8"))
            slug = fm.get("slug") or md.stem
            if fm.get("index", "").lower() == "false" or fm.get("type", "").lower() == "podcast":
                non_indexable_slugs.add(slug)

    robots_path = site / "robots.txt"
    robots_txt = robots_path.read_text(encoding="utf-8") if robots_path.is_file() else ""

    pairs = [(SITE_ORIGIN + "/", u) for u in dict.fromkeys(all_urls)]
    resolved = dict(zip([u for _, u in pairs], resolve_urls(pairs)))

    for url in dict.fromkeys(all_urls):
        res = resolved[url]
        u = urlsplit(url)
        if _old_host(res):
            problems.append(f"{LLMS_TXT_NAME}: link para o domínio antigo: {url}")
            continue
        path = _internal(res)
        if not res or u.scheme != "https" or u.netloc != SITE_HOST or res["protocol"] != "https:" or path is None or u.query or u.fragment:
            problems.append(f"{LLMS_TXT_NAME}: URL precisa ser absoluta e canônica em {SITE_ORIGIN} (sem query/fragment): {url}")
            continue
        ok, dir_without_slash = _resolve(site, path)
        if dir_without_slash:
            problems.append(f"{LLMS_TXT_NAME}: link para pasta sem barra final: {url}")
            continue
        if not ok:
            problems.append(f"{LLMS_TXT_NAME}: aponta para página que não existe no _site: {url}")
            continue
        target = (site / path.lstrip("/") / "index.html") if path.endswith("/") else (site / path.lstrip("/"))
        rel = target.relative_to(site).as_posix()
        if target.suffix.lower() not in HTML_SUFFIXES:
            problems.append(f"{LLMS_TXT_NAME}: link não aponta para página HTML: {url}")
            continue
        if rel == "404.html":
            problems.append(f"{LLMS_TXT_NAME}: lista a página 404: {url}")
            continue
        for agent in ("*", "googlebot", "bingbot"):
            if robots_blocks(robots_txt, path, agent):
                problems.append(f"{LLMS_TXT_NAME}: página bloqueada pelo robots.txt ({agent}): {url}")
                break
        p = _Page()
        p.feed(target.read_text(encoding="utf-8"))
        p.close()
        if any(_robots_noindex(r) for r in p.robots):
            problems.append(f"{LLMS_TXT_NAME}: lista página com noindex: {url}")
        if not canonical_is_self(p.canonicals, path):
            problems.append(f"{LLMS_TXT_NAME}: página com canonical para outra URL: {url}")
        if path.startswith(BLOG_PREFIX):
            if path.startswith(BLOG_PREFIX + "pagina/"):
                problems.append(f"{LLMS_TXT_NAME}: lista página de paginação do blog: {url}")
            parts = path[len(BLOG_PREFIX):].strip("/").split("/")
            if len(parts) == 1 and parts[0]:
                if parts[0] in BLOG_PRIVATE_PAGES:
                    problems.append(f"{LLMS_TXT_NAME}: lista página privada da newsletter: {url}")
                if parts[0] in non_indexable_slugs:
                    problems.append(f"{LLMS_TXT_NAME}: lista post não indexável ou podcast: {url}")
    return problems


class _CoursesLinks(HTMLParser):
    """Agrupa links visíveis por navegação, migalha do curso, conteúdo principal e rodapé."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.stack: list[tuple[str, str | None, bool]] = []  # (tag, bloco, inerte)
        self.footers = 0
        self.found: dict[str, list[tuple[str, list[str]]]] = {"nav": [], "breadcrumb": [], "main": [], "footer": []}

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        if tag not in VOID_TAGS:
            self.handle_endtag(tag)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a: dict[str, str] = {}
        for k, v in attrs:
            a.setdefault(k, v or "")
        inert = any(i for _, _, i in self.stack) or tag in ("template", "noscript") or "hidden" in a
        in_footer = any(b == "footer" for _, b, _ in self.stack)
        if tag == "footer" and not inert:
            self.footers += 1
        if tag == "a" and not inert:
            href = a.get("href", "").strip()
            if href:
                rels = a.get("rel", "").lower().split()
                for where in dict.fromkeys(b for _, b, _ in self.stack if b):
                    self.found[where].append((href, rels))
        if tag not in VOID_TAGS:
            block = ("footer" if tag == "footer" else
                     "main" if tag == "main" else
                     "nav" if tag == "nav" and not in_footer else None)
            if (block == "nav" and "trilha-topo" in a.get("class", "").split()
                    and a.get("aria-label") == "Caminho da página"
                    and any(b == "main" for _, b, _ in self.stack)):
                block = "breadcrumb"
            self.stack.append((tag, block if not inert else None,
                               tag in ("template", "noscript") or "hidden" in a))

    def handle_endtag(self, tag: str) -> None:
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                del self.stack[i:]
                return


def _hub_footer(rel: str, html: str, url: str, own_page: str, *, allow_course_breadcrumb: bool = False) -> list[str]:
    """Link `url` uma vez (sem nofollow) no rodapé de toda página, fora a própria página do hub e os mockups, e nunca
    no menu principal."""
    if rel.startswith(TITLE_EXEMPT_PREFIXES):
        return []
    p = _CoursesLinks()
    p.feed(html)
    p.close()
    problems: list[str] = []
    navs = ("nav",) if allow_course_breadcrumb else ("nav", "breadcrumb")
    if any(h in (url, SITE_ORIGIN + url) for block in navs for h, _ in p.found[block]):
        problems.append(f"{rel}: {url} não entra no menu principal")
    if rel == own_page:
        return problems
    if p.footers == 0:
        return problems + [f"{rel}: página sem <footer> com o link {url}"]
    matches = [r for h, r in p.found["footer"] if h == url]
    if len(matches) != 1:
        problems.append(f"{rel}: rodapé precisa do link {url} uma vez, tem {len(matches)}")
    elif "nofollow" in matches[0]:
        problems.append(f"{rel}: rodapé com o link {url} em rel=nofollow")
    return problems


def check_courses_footer(rel: str, html: str) -> list[str]:
    """#166: /cursos/ entra em todos os rodapés (fora /cursos/ e mockups) e não entra no menu principal."""
    return _hub_footer(rel, html, COURSES_URL, COURSES_PAGE, allow_course_breadcrumb=True)


def check_materials_footer(rel: str, html: str) -> list[str]:
    """/materiais/ (30/11) entra em todos os rodapés (fora /materiais/ e mockups) e não entra no menu principal."""
    return _hub_footer(rel, html, MATERIALS_INDEX_URL, MATERIALS_INDEX_PAGE)


def check_courses(site: Path) -> list[str]:
    """#166 e #221: /cursos/ existe, indexável e no sitemap, com canonical próprio, título e um link (sem nofollow) para
    cada curso em <main>; /cursos/ está nos rodapés do site e fora do menu principal."""
    problems: list[str] = []
    entries = _sitemap(site, "sitemap-site.xml", "urlset", "url", problems)
    sitemap_locs = {loc for loc, _ in entries} if entries is not None else None
    if sitemap_locs is not None and SITE_ORIGIN + COURSES_URL not in sitemap_locs:
        problems.append(f"sitemap-site.xml: {SITE_ORIGIN}{COURSES_URL} é indexável e precisa estar no sitemap")
    page = site / COURSES_PAGE
    if not page.is_file():
        problems.append(f"{COURSES_PAGE}: página de cursos ausente no site montado (site-manifest.txt)")
    else:
        html = page.read_text(encoding="utf-8")
        p = _Page()
        p.feed(html)
        p.close()
        if any(_robots_noindex(r) for r in p.robots):
            problems.append(f"{COURSES_PAGE}: página de cursos não pode ter noindex (decisão 3A da #221)")
        if not p.canonicals or not canonical_is_self(p.canonicals, COURSES_URL):
            problems.append(f"{COURSES_PAGE}: página de cursos precisa de canonical próprio "
                            f"({SITE_ORIGIN}{COURSES_URL}), tem {p.canonicals}")
        visible = _visible_html(html)
        m = re.search(r"<title[^>]*>(.*?)</title\s*>", visible, flags=re.S | re.I)
        title = unescape(m.group(1)).strip() if m else None
        if title != COURSES_TITLE:
            problems.append(f"{COURSES_PAGE}: o título precisa ser {COURSES_TITLE!r}: {title!r}")
        links = _CoursesLinks()
        links.feed(html)
        links.close()
        for url in COURSE_LINKS:
            course = [r for h, r in links.found["main"] if h == url]
            if len(course) != 1:
                problems.append(f"{COURSES_PAGE}: página de cursos precisa do link {url} uma vez em <main>, "
                                f"tem {len(course)}")
            elif "nofollow" in course[0]:
                problems.append(f"{COURSES_PAGE}: link {url} em rel=nofollow")
    for f in html_files(site):
        rel = f.relative_to(site).as_posix()
        problems += check_courses_footer(rel, f.read_text(encoding="utf-8"))
    return problems


def check_footer(site: Path) -> list[str]:
    """#240: toda página do site montado, fora os mockups do portfólio, tem um <footer> só, igual à fonte única
    (blog-src/src/partials/rodape.html, via scripts/rodape.py), sem data-consent-open na página sem o GA4."""
    problems: list[str] = []
    for f in html_files(site):
        rel = f.relative_to(site).as_posix()
        if rel.startswith(TITLE_EXEMPT_PREFIXES):
            continue
        html = f.read_text(encoding="utf-8")
        found = _rodape.FOOTER_RE.findall(html)
        if found != [_rodape.rodape(GA4_TAG in html)]:
            problems.append(f"{rel}: rodapé diferente da fonte única (blog-src/src/partials/rodape.html; "
                            f"{len(found)} <footer> na página): rode scripts/rodape.py")
    return problems


def check_materials_index(site: Path) -> list[str]:
    """/materiais/ (decisão do Gui de 30/11): existe, indexável e no sitemap, com canonical próprio, título e um link
    (sem nofollow) em <main> para cada material que mora em /materiais/; não lista os materiais de /ferramentas/, que
    continuam lá; /materiais/ está nos rodapés do site e fora do menu principal."""
    page_rel, url = MATERIALS_INDEX_PAGE, MATERIALS_INDEX_URL
    problems: list[str] = []
    entries = _sitemap(site, "sitemap-site.xml", "urlset", "url", problems)
    if entries is not None and SITE_ORIGIN + url not in {loc for loc, _ in entries}:
        problems.append(f"sitemap-site.xml: {SITE_ORIGIN}{url} é indexável e precisa estar no sitemap")
    page = site / page_rel
    if not page.is_file():
        problems.append(f"{page_rel}: página de materiais ausente no site montado (site-manifest.txt)")
    else:
        html = page.read_text(encoding="utf-8")
        p = _Page()
        p.feed(html)
        p.close()
        if any(_robots_noindex(r) for r in p.robots):
            problems.append(f"{page_rel}: página de materiais não pode ter noindex")
        if not p.canonicals or not canonical_is_self(p.canonicals, url):
            problems.append(f"{page_rel}: página de materiais precisa de canonical próprio ({SITE_ORIGIN}{url}), "
                            f"tem {p.canonicals}")
        m = re.search(r"<title[^>]*>(.*?)</title\s*>", _visible_html(html), flags=re.S | re.I)
        title = unescape(m.group(1)).strip() if m else None
        if title != MATERIALS_INDEX_TITLE:
            problems.append(f"{page_rel}: o título precisa ser {MATERIALS_INDEX_TITLE!r}: {title!r}")
        links = _CoursesLinks()
        links.feed(html)
        links.close()
        main = links.found["main"]
        for link in MATERIALS_INDEX_LINKS:
            found = [r for h, r in main if h == link]
            if len(found) != 1:
                problems.append(f"{page_rel}: página de materiais precisa do link {link} uma vez em <main>, "
                                f"tem {len(found)}")
            elif "nofollow" in found[0]:
                problems.append(f"{page_rel}: link {link} em rel=nofollow")
        # Cada href resolvido como o navegador resolve (relativo, sem esquema, host em maiúsculas, ../, %2e), contra o
        # endereço da própria página; query e fragmento não contam, então /ferramentas/#x é o índice.
        site_host = urlsplit(SITE_ORIGIN).hostname
        for h, _ in main:
            resolved = _resolve_url(SITE_ORIGIN + url, h)
            if resolved is None:
                continue
            u = urlsplit(resolved)
            path = unquote(u.path)
            if u.hostname == site_host and path.startswith(TOOLS_PREFIX) and path != TOOLS_PREFIX:
                problems.append(f"{page_rel}: {path} continua em /ferramentas/ e não entra na lista de materiais")
    for f in html_files(site):
        rel = f.relative_to(site).as_posix()
        problems += check_materials_footer(rel, f.read_text(encoding="utf-8"))
    return problems


def sutskever_pages(snapshot: Path = SUTSKEVER_SNAPSHOT) -> dict[str, dict | None]:
    """{caminho no site: aula do snapshot (None na abertura)} das páginas do curso Sutskever 30 (#221)."""
    snap = json.loads(snapshot.read_text(encoding="utf-8"))
    pages: dict[str, dict | None] = {f"{SUTSKEVER_DIR}/index.html": None}
    for a in snap["aulas"]:
        pages[f"{SUTSKEVER_DIR}/{a['slug']}/index.html"] = a
    return pages


class _CoursePage(HTMLParser):
    """Player, material e scripts de uma página do curso (#221), fora de comentário, <template> e <noscript>."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.inert = 0
        self.players: list[dict[str, str]] = []
        self.materials: list[dict[str, str]] = []
        self.scripts: list[str] = []
        self.iframes: list[str] = []
        self.capas: list[dict[str, str]] = []
        self.imgs: list[str] = []
        self.colabs: list[dict[str, str]] = []
        self.githubs: list[dict[str, str]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        a: dict[str, str] = {}
        for k, v in attrs:
            a.setdefault(k, v or "")
        if tag in ("template", "noscript"):
            self.inert += 1
        if self.inert:
            return
        if a.get("id") == "aula-player":
            self.players.append(a)
        if a.get("id") == "curso-capa":
            self.capas.append(a)
        if tag == "img":
            self.imgs.append(a.get("src", ""))
        if tag == "a" and "data-aula-material" in a:
            self.materials.append(a)
        if tag == "a" and "data-aula-colab" in a:
            self.colabs.append(a)
        if tag == "a" and "data-aula-github" in a:
            self.githubs.append(a)
        if tag == "script" and "src" in a:
            self.scripts.append(a["src"])
        if tag == "iframe":
            self.iframes.append(a.get("src", ""))

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag: str) -> None:
        if tag in ("template", "noscript") and self.inert:
            self.inert -= 1


def check_course_sutskever(site: Path, snapshot: Path = SUTSKEVER_SNAPSHOT) -> list[str]:
    """#221 e atualização 3A (09/12): as páginas do curso Sutskever 30 batem com o snapshot e seguem as decisões do Gui.

    Cada página (abertura + uma por aula, nem mais nem menos) existe, é indexável, tem canonical próprio, está no
    sitemap e carrega /assets/curso.js uma vez com ?v= de 12 hex. Cada aula tem um único player com o id do vídeo do
    snapshot, um único iframe youtube-nocookie com enablejsapi=1 (player aberto, solução 3A), um único material com o
    link do snapshot (https, aba nova, noopener) e JSON-LD VideoObject com a URL da página, embedUrl e author Person.
    A abertura tem o Course (sem stubs VideoObject em hasPart) e, desde 30/11 (decisão do Gui), a capa do curso
    (SUTSKEVER_CAPA) no lugar do player: nenhum player, nenhum iframe, uma #curso-capa com data-curso, a imagem da
    capa, nenhuma imagem de i.ytimg.com, e og:image e twitter:image apontando para a capa, que precisa existir no site
    montado.
    Mesmo contrato das outras regras: alarme de integridade sobre o que o gerador produz, não barreira contra HTML
    forjado."""
    problems: list[str] = []
    try:
        pages = sutskever_pages(snapshot)
    except (OSError, ValueError, KeyError, TypeError) as e:
        return [f"{snapshot.name}: snapshot do curso ilegível: {e}"]
    built = {f.relative_to(site).as_posix() for f in html_files(site / SUTSKEVER_DIR)} if (site / SUTSKEVER_DIR).is_dir() else set()
    for rel in sorted(built - set(pages)):
        problems.append(f"{rel}: página do curso fora do snapshot (rode scripts/build_sutskever30.py)")
    entries = _sitemap(site, "sitemap-site.xml", "urlset", "url", problems)
    sitemap_locs = {loc for loc, _ in entries} if entries is not None else None
    if not (site / SUTSKEVER_CAPA.lstrip("/")).is_file():
        problems.append(f"{SUTSKEVER_CAPA.lstrip('/')}: capa do curso ausente no site montado")
    for rel, aula in pages.items():
        url = "/" + rel[: -len("index.html")]
        f = site / rel
        if not f.is_file():
            problems.append(f"{rel}: página do curso ausente no site montado")
            continue
        html = f.read_text(encoding="utf-8")
        p = _Page()
        p.feed(html)
        p.close()
        if any(_robots_noindex(r) for r in p.robots):
            problems.append(f"{rel}: página do curso não pode ter noindex (decisão 3A da #221)")
        if not p.canonicals or not canonical_is_self(p.canonicals, url):
            problems.append(f"{rel}: precisa de canonical próprio ({SITE_ORIGIN}{url}), tem {p.canonicals}")
        if sitemap_locs is not None and SITE_ORIGIN + url not in sitemap_locs:
            problems.append(f"sitemap-site.xml: falta {SITE_ORIGIN}{url}")
        c = _CoursePage()
        c.feed(re.sub(r"<!--.*?-->", "", html, flags=re.S))
        c.close()
        js = [s for s in c.scripts if s.split("?")[0] == "/assets/curso.js"]
        if len(js) != 1 or not re.fullmatch(r"/assets/curso\.js\?v=[0-9a-f]{12}", js[0]):
            problems.append(f"{rel}: precisa carregar /assets/curso.js uma vez com ?v= de 12 hex, tem {js}")
        vids = [a.get("data-video") for a in c.players]
        nodes = _ld_nodes(html)
        if aula is None:
            if c.iframes:
                problems.append(f"{rel}: iframe no HTML ({c.iframes[0]}); a abertura mostra a capa estática do curso")
            if vids:
                problems.append(f"{rel}: a abertura mostra a capa do curso, sem player (decisão de 30/11), tem {vids}")
            if [x.get("data-curso") for x in c.capas] != ["sutskever-30"]:
                problems.append(f"{rel}: precisa de uma #curso-capa com data-curso=sutskever-30, tem {c.capas}")
            if SUTSKEVER_CAPA not in c.imgs or any("i.ytimg.com" in s for s in c.imgs):
                problems.append(f"{rel}: a abertura mostra a capa {SUTSKEVER_CAPA} e nenhuma imagem de i.ytimg.com, tem {c.imgs}")
            for prop in ("og:image", "twitter:image"):
                got = _meta_contents(html, prop)
                if got != [SITE_ORIGIN + SUTSKEVER_CAPA]:
                    problems.append(f"{rel}: {prop} precisa ser {SITE_ORIGIN}{SUTSKEVER_CAPA}, tem {got}")
            if c.materials:
                problems.append(f"{rel}: a abertura do curso não tem material de aula")
            courses = [n for n in nodes if _has_ld_type(n, "Course") and n.get("url") == SITE_ORIGIN + url]
            if not courses:
                problems.append(f"{rel}: falta o JSON-LD Course com url {SITE_ORIGIN}{url}")
            else:
                parts = courses[0].get("hasPart")
                if isinstance(parts, list) and any(isinstance(x, dict) and _has_ld_type(x, "VideoObject") for x in parts):
                    problems.append(f"{rel}: Course.hasPart não pode conter stubs VideoObject (use LearningResource)")
            continue
        want_iframe = (f"https://www.youtube-nocookie.com/embed/{aula['video_id']}"
                       f"?rel=0&enablejsapi=1&origin=https%3A%2F%2Fguifav.dev")
        if c.iframes != [want_iframe]:
            problems.append(f"{rel}: precisa de um iframe do vídeo ({want_iframe}), tem {c.iframes}")
        if vids != [aula["video_id"]]:
            problems.append(f"{rel}: precisa de um player com data-video={aula['video_id']}, tem {vids}")
        mats = c.materials
        want = aula["material"]["url"]
        if len(mats) != 1 or mats[0].get("href") != want:
            problems.append(f"{rel}: precisa de um material com href {want}, tem {[m.get('href') for m in mats]}")
        elif (not want.startswith("https://") or mats[0].get("target") != "_blank"
              or "noopener" not in mats[0].get("rel", "").split()):
            problems.append(f"{rel}: material precisa de https, target=_blank e rel=noopener")
        videos = [n for n in nodes if _has_ld_type(n, "VideoObject") and n.get("url") == SITE_ORIGIN + url
                  and n.get("embedUrl") == f"https://www.youtube-nocookie.com/embed/{aula['video_id']}"]
        if not videos:
            problems.append(f"{rel}: falta o JSON-LD VideoObject com url {SITE_ORIGIN}{url} e o embedUrl do vídeo")
        else:
            author = videos[0].get("author")
            if not isinstance(author, dict) or not _has_ld_type(author, "Person") or not author.get("name"):
                problems.append(f"{rel}: VideoObject.author precisa de @type Person e name")
    return problems


def msai_pages(snapshot: Path = MSAI_SNAPSHOT) -> dict[str, dict | None]:
    """{caminho no site: aula do snapshot (None na abertura)} das páginas do curso Matemática e Estatística para IA (#246)."""
    snap = json.loads(snapshot.read_text(encoding="utf-8"))
    pages: dict[str, dict | None] = {f"{MSAI_DIR}/index.html": None}
    for a in snap["aulas"]:
        pages[f"{MSAI_DIR}/{a['slug']}/index.html"] = a
    return pages


def _new_tab_https(link: dict[str, str], want: str) -> bool:
    return (link.get("href") == want and want.startswith("https://") and link.get("target") == "_blank"
            and "noopener" in link.get("rel", "").split())


def check_course_msai(site: Path, snapshot: Path = MSAI_SNAPSHOT) -> list[str]:
    """#246: as páginas do curso Matemática e Estatística para IA batem com o snapshot e seguem as decisões do Gui.

    Cada página (abertura + uma por notebook, nem mais nem menos) existe, é indexável, tem canonical próprio, está no
    sitemap, não tem iframe nem /assets/curso.js (acesso livre e progresso só na fase 2: nada de login nem medição
    aqui) e usa a capa do curso (MSAI_CAPA, que precisa existir no site montado) em og:image e twitter:image. A
    abertura tem a #curso-capa com a imagem da capa, nenhum link de notebook e o JSON-LD Course com a URL da página.
    Cada aula tem um único "Abrir no Google Colab" e um único "Ver no GitHub" apontando para o notebook do snapshot
    em blob/main (https, aba nova, noopener) e o JSON-LD LearningResource com a URL da página, parte do Course.
    Mesmo contrato das outras regras: alarme de integridade sobre o que o gerador produz, não barreira contra HTML
    forjado."""
    problems: list[str] = []
    try:
        pages = msai_pages(snapshot)
    except (OSError, ValueError, KeyError, TypeError) as e:
        return [f"{snapshot.name}: snapshot do curso ilegível: {e}"]
    built = {f.relative_to(site).as_posix() for f in html_files(site / MSAI_DIR)} if (site / MSAI_DIR).is_dir() else set()
    for rel in sorted(built - set(pages)):
        problems.append(f"{rel}: página do curso fora do snapshot (rode scripts/build_msai.py)")
    entries = _sitemap(site, "sitemap-site.xml", "urlset", "url", problems)
    sitemap_locs = {loc for loc, _ in entries} if entries is not None else None
    if not (site / MSAI_CAPA.lstrip("/")).is_file():
        problems.append(f"{MSAI_CAPA.lstrip('/')}: capa do curso ausente no site montado")
    course_id = SITE_ORIGIN + MSAI_URL + "#curso"
    for rel, aula in pages.items():
        url = "/" + rel[: -len("index.html")]
        f = site / rel
        if not f.is_file():
            problems.append(f"{rel}: página do curso ausente no site montado")
            continue
        html = f.read_text(encoding="utf-8")
        p = _Page()
        p.feed(html)
        p.close()
        if any(_robots_noindex(r) for r in p.robots):
            problems.append(f"{rel}: página do curso não pode ter noindex (decisão 2A da #246)")
        if not p.canonicals or not canonical_is_self(p.canonicals, url):
            problems.append(f"{rel}: precisa de canonical próprio ({SITE_ORIGIN}{url}), tem {p.canonicals}")
        if sitemap_locs is not None and SITE_ORIGIN + url not in sitemap_locs:
            problems.append(f"sitemap-site.xml: falta {SITE_ORIGIN}{url}")
        c = _CoursePage()
        c.feed(re.sub(r"<!--.*?-->", "", html, flags=re.S))
        c.close()
        if c.iframes:
            problems.append(f"{rel}: iframe no HTML ({c.iframes[0]}); o curso não incorpora conteúdo de terceiros")
        if any(s.split("?")[0] == "/assets/curso.js" for s in c.scripts):
            problems.append(f"{rel}: /assets/curso.js fora da decisão 3a/4a da #246 (acesso livre, progresso na fase 2)")
        for prop in ("og:image", "twitter:image"):
            got = _meta_contents(html, prop)
            if got != [SITE_ORIGIN + MSAI_CAPA]:
                problems.append(f"{rel}: {prop} precisa ser {SITE_ORIGIN}{MSAI_CAPA}, tem {got}")
        nodes = _ld_nodes(html)
        if aula is None:
            if len(c.capas) != 1 or MSAI_CAPA not in c.imgs:
                problems.append(f"{rel}: a abertura mostra uma #curso-capa com {MSAI_CAPA}, tem {len(c.capas)} capa(s) e {c.imgs}")
            if c.colabs or c.githubs:
                problems.append(f"{rel}: a abertura do curso não tem link de notebook")
            if not any(_has_ld_type(n, "Course") and n.get("url") == SITE_ORIGIN + url for n in nodes):
                problems.append(f"{rel}: falta o JSON-LD Course com url {SITE_ORIGIN}{url}")
            continue
        for kind, links, base in (("Colab", c.colabs, MSAI_COLAB), ("GitHub", c.githubs, MSAI_GITHUB)):
            want = base + aula["arquivo"]
            if len(links) != 1 or links[0].get("href") != want:
                problems.append(f"{rel}: precisa de um link {kind} com href {want}, tem {[x.get('href') for x in links]}")
            elif not _new_tab_https(links[0], want):
                problems.append(f"{rel}: link {kind} precisa de https, target=_blank e rel=noopener")
        if not any(_has_ld_type(n, "LearningResource") and n.get("url") == SITE_ORIGIN + url
                   and isinstance(n.get("isPartOf"), dict) and n["isPartOf"].get("@id") == course_id for n in nodes):
            problems.append(f"{rel}: falta o JSON-LD LearningResource com url {SITE_ORIGIN}{url}, parte de {course_id}")
    return problems


def check_radar(site: Path, dados: Path | None = None) -> list[str]:
    """#261: a seção /radar/ bate com as edições de dados/radar/ e segue as decisões do Gui (seção própria, indexável,
    RSS próprio, Como funciona fixa).

    Cada edição (dados/radar/AAAA-MM-DD.json) tem a página /radar/AAAA-MM-DD/ e nenhuma página de edição existe sem o
    JSON; /radar/, a Como funciona e as edições com sinal são indexáveis, com canonical próprio, estão no sitemap e
    anunciam o RSS (edição sem sinal: noindex, fora do sitemap e do RSS, auditoria de 05/12); o /radar/ liga cada edição uma vez em <main>, com o nome dela como texto do link; o h1 da edição e o título
    do item no RSS são (ou começam por) o nome da edição; cada edição liga a Como funciona; a meta dados-publicados-em
    (lastmod do sitemap, que faz o IndexNow avisar) é o instante mais recente da edição (data e hora da última correção,
    ou a publicação, 07:00 BRT do dia) e, no /radar/, o mais recente de todos; o rss.xml é XML válido com um item por edição com sinal (até as 60 mais recentes), link e guid na URL
    da edição. Mesmo contrato das outras regras: alarme de integridade sobre o que o gerador produz, não barreira
    contra HTML forjado (as travas editoriais ficam no validate() do build_radar.py)."""
    problems: list[str] = []
    dados = dados or RADAR_DADOS  # resolvido na chamada: o teste de main() troca RADAR_DADOS
    try:
        datas = sorted((p.stem for p in dados.glob("*.json")), reverse=True)
        # data mais recente de cada edição: a da última correção ou a da própria edição (build_radar.atualizado)
        recente, nomes, vazias = {}, {}, set()
        for d in datas:
            ed = json.loads((dados / f"{d}.json").read_text(encoding="utf-8"))
            nomes[d] = ed["nome"]
            if not isinstance(nomes[d], str):
                raise TypeError(f"{d}.json: nome não é texto")
            if not isinstance(ed["sinais"], list):
                raise TypeError(f"{d}.json: sinais não é lista")
            if not ed["sinais"]:
                vazias.add(d)
            corr = ed.get("correcoes") or []
            recente[d] = corr[-1]["quando"] if corr else f"{d}T07:00:00-03:00"
        # o arquivo leva o mais recente entre as edições e a última mudança no molde dele (build_radar.ARQUIVO_ATUALIZADO)
        mais_nova = max((_radar.ARQUIVO_ATUALIZADO, *recente.values()), key=datetime.fromisoformat) if recente else None
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:
        return [f"{dados}: edições do radar ilegíveis: {e}"]
    if not datas:
        return [f"{dados}: nenhuma edição do radar"]
    want = {f"{RADAR_DIR}/index.html", RADAR_COMO} | RADAR_PRIVADAS | {f"{RADAR_DIR}/{d}/index.html" for d in datas}
    built = {f.relative_to(site).as_posix() for f in html_files(site / RADAR_DIR)} if (site / RADAR_DIR).is_dir() else set()
    for rel in sorted(built - want):
        problems.append(f"{rel}: página do radar sem edição em dados/radar/ (rode scripts/build_radar.py)")
    entries = _sitemap(site, "sitemap-site.xml", "urlset", "url", problems)
    sitemap_locs = {loc for loc, _ in entries} if entries is not None else None
    rss_href = SITE_ORIGIN + RADAR_URL + "rss.xml"
    for rel in sorted(want):
        url = "/" + rel[: -len("index.html")]
        f = site / rel
        if not f.is_file():
            problems.append(f"{rel}: página do radar ausente no site montado (site-manifest.txt e scripts/build_radar.py)")
            continue
        html = f.read_text(encoding="utf-8")
        p = _Page()
        p.feed(html)
        p.close()
        m = RADAR_EDICAO_RE.fullmatch(rel)
        # Edição sem sinal (auditoria de SEO de 05/12): noindex e fora do sitemap e do RSS, como as páginas privadas.
        privada = rel in RADAR_PRIVADAS or bool(m and m.group(1) in vazias)
        if privada and m:
            if not any(_robots_noindex(r) for r in p.robots):
                problems.append(f"{rel}: edição sem sinal precisa de noindex")
            if sitemap_locs is not None and SITE_ORIGIN + url in sitemap_locs:
                problems.append(f"sitemap-site.xml: a edição sem sinal {SITE_ORIGIN}{url} fica fora do sitemap")
        elif privada:
            if not any(_robots_noindex(r) for r in p.robots):
                problems.append(f"{rel}: página da inscrição no radar precisa de noindex")
            if sitemap_locs is not None and SITE_ORIGIN + url in sitemap_locs:
                problems.append(f"sitemap-site.xml: a página da inscrição {SITE_ORIGIN}{url} fica fora do sitemap")
        elif any(_robots_noindex(r) for r in p.robots):
            problems.append(f"{rel}: página do radar não pode ter noindex (decisão 5 da #261)")
        if not p.canonicals or not canonical_is_self(p.canonicals, url):
            problems.append(f"{rel}: precisa de canonical próprio ({SITE_ORIGIN}{url}), tem {p.canonicals}")
        if not privada and sitemap_locs is not None and SITE_ORIGIN + url not in sitemap_locs:
            problems.append(f"sitemap-site.xml: falta {SITE_ORIGIN}{url}")
        # Inscrição (#261, corte 2): o arquivo e cada edição têm um formulário, que vai ao Worker com lista=radar, e
        # carregam o Turnstile; as outras páginas do radar, nenhum. Lido pelo parser de HTML no documento ativo (sem
        # comentários, scripts, <template> nem <noscript>): o <form> ativo é o texto exato do gerador, o único elemento
        # cf-turnstile é o dele, e o único script do Turnstile é build_radar.TURNSTILE_SCRIPT (r5 do #264).
        scan = _RadarFormScan(html)
        scan.feed(html)
        scan.close()
        com_form = rel == f"{RADAR_DIR}/index.html" or bool(RADAR_EDICAO_RE.fullmatch(rel))
        if com_form:
            ok_form = (len(scan.forms) == 1 and scan.abertos == 1 and scan.forms[0] == _radar.render_form()
                       and scan.widgets == 1 and scan.form_attr == 0)
            if not ok_form:
                problems.append(f"{rel}: esperava um formulário de inscrição no radar (POST {RADAR_FORM_ACTION}, lista=radar, "
                                f"Turnstile); tem {len(scan.forms)}")
            if scan.scripts != [_radar.TURNSTILE_SCRIPT]:
                problems.append(f"{rel}: o formulário de inscrição precisa do script do Turnstile, uma vez")
        elif scan.abertos or scan.widgets or RADAR_TURNSTILE_JS in html:
            problems.append(f"{rel}: página do radar sem formulário de inscrição não carrega formulário nem Turnstile")
        alt = re.findall(r'<link rel="alternate" type="application/rss\+xml"[^>]*href="([^"]*)"', html)
        if [urljoin(SITE_ORIGIN + url, h) for h in alt] != [rss_href]:
            problems.append(f"{rel}: precisa de um <link rel=alternate> para {rss_href}, tem {alt}")
        links = _CoursesLinks()
        links.feed(html)
        links.close()
        main_hrefs = [h for h, _ in links.found["main"]]
        if m:
            if _meta_contents(html, "dados-publicados-em", attrs=("name",)) != [recente[m.group(1)]]:
                problems.append(f"{rel}: meta dados-publicados-em precisa ser {recente[m.group(1)]}")
            h1 = [unescape(t) for t in re.findall(r"<h1[^>]*>(.*?)</h1>", html, flags=re.S)]
            if h1 != [nomes[m.group(1)]]:
                problems.append(f"{rel}: o título (h1) da edição é o nome dela nos dados, {nomes[m.group(1)]!r}; tem {h1}")
            if main_hrefs.count("/" + RADAR_COMO[: -len("index.html")]) < 1:
                problems.append(f"{rel}: a edição liga a Como funciona (/radar/como-funciona/)")
        elif rel == RADAR_COMO:
            if _meta_contents(html, "dados-publicados-em", attrs=("name",)) != [_radar.COMO_ATUALIZADO]:
                problems.append(f"{rel}: meta dados-publicados-em precisa ser {_radar.COMO_ATUALIZADO}")
        elif rel == f"{RADAR_DIR}/index.html":
            if _meta_contents(html, "dados-publicados-em", attrs=("name",)) != [mais_nova]:
                problems.append(f"{rel}: meta dados-publicados-em precisa ser {mais_nova}")
            for d in datas:
                n = main_hrefs.count(f"{RADAR_URL}{d}/")
                if n != 1:
                    problems.append(f"{rel}: o arquivo do radar liga {RADAR_URL}{d}/ uma vez em <main>, tem {n}")
                    continue
                textos = [unescape(t) for t in re.findall(rf'<a href="{re.escape(RADAR_URL + d)}/">(.*?)</a>', html, flags=re.S)]
                if textos != [nomes[d]]:
                    problems.append(f"{rel}: o link de {RADAR_URL}{d}/ é o nome da edição, {nomes[d]!r}; tem {textos}")
    rss = site / RADAR_RSS
    if not rss.is_file():
        problems.append(f"{RADAR_RSS}: RSS do radar ausente no site montado")
    else:
        try:
            root = ET.fromstring(rss.read_bytes())
        except ET.ParseError as e:
            problems.append(f"{RADAR_RSS}: XML inválido: {e}")
        else:
            items = root.findall("./channel/item")
            got = [(i.findtext("link"), i.findtext("guid")) for i in items]
            no_rss = [d for d in datas if d not in vazias][:60]
            exp = [(f"{SITE_ORIGIN}{RADAR_URL}{d}/",) * 2 for d in no_rss]
            if root.tag != "rss" or got != exp:
                problems.append(f"{RADAR_RSS}: esperava um item por edição com sinal, da mais nova para a mais antiga "
                                f"({len(exp)}), com link e guid na URL da edição; tem {len(got)}")
            else:
                for d, i in zip(no_rss, items):
                    if not (i.findtext("title") or "").startswith(f"{nomes[d]}: {RADAR_NOME}, "):
                        problems.append(f"{RADAR_RSS}: o título do item de {d} começa pelo nome da edição, {nomes[d]!r}")
    return problems


def _is_youtube_url(href: str) -> bool:
    """True quando o href aponta para um domínio do YouTube (com ou sem subdomínio ou ponto final DNS)."""
    try:
        u = urlsplit(href.strip())
        host = (u.hostname or "").lower().rstrip(".")
    except ValueError:
        return False
    return host in YOUTUBE_HOSTS or any(host.endswith("." + h) for h in YOUTUBE_HOSTS)


def check_youtube_footer(rel: str, html: str) -> list[str]:
    """#166: todo link de YouTube visível dentro de <footer> (fora mockups) aponta para YOUTUBE_FOOTER_URL."""
    if rel.startswith(TITLE_EXEMPT_PREFIXES):
        return []
    p = _LegalFooter()
    p.feed(html)
    p.close()
    problems: list[str] = []
    for href, _, _ in p.links:
        if _is_youtube_url(href) and href != YOUTUBE_FOOTER_URL:
            problems.append(
                f"{rel}: link de YouTube no rodapé precisa apontar para {YOUTUBE_FOOTER_URL}, aponta para {href}"
            )
    return problems


def check_youtube(site: Path) -> list[str]:
    """#166: todo link de YouTube dentro de <footer> nas páginas do site montado aponta para YOUTUBE_FOOTER_URL."""
    problems: list[str] = []
    for f in html_files(site):
        rel = f.relative_to(site).as_posix()
        problems += check_youtube_footer(rel, f.read_text(encoding="utf-8"))
    return problems


def check_book(site: Path) -> list[str]:
    """#183: a página do livro traz @graph com WebPage e Book gratuito ligado à Person, workExample PDF e Kindle (ASIN) e sem offers nem FAQPage."""
    rel = BOOK_PAGE
    page = site / rel
    if not page.is_file():
        return [f"{rel}: a página do livro sumiu do site montado (site-manifest.txt)"]
    html = page.read_text(encoding="utf-8")
    problems: list[str] = []
    nodes = _ld_nodes(html)
    if any(n.get("@type") == "FAQPage" for n in nodes):
        problems.append(f"{rel}: FAQPage fora da decisão da #183 (perguntas só em texto visível)")
    books = [(n, gnodes, graph) for gnodes, graph in _ld_blocks(html) for n in gnodes
             if isinstance(n, dict) and n.get("@type") == "Book"]
    if len(books) != 1:
        problems.append(f"{rel}: esperado um nó Book no JSON-LD, achados {len(books)}")
        return problems
    book, gnodes, graph = books[0]

    def ref(v: object) -> object:
        return v.get("@id") if isinstance(v, dict) else None

    book_url = SITE_ORIGIN + BOOK_URL
    book_id = book_url + "#book"
    website_id = SITE_ORIGIN + "/#website"
    if not graph:
        problems.append(f"{rel}: o nó Book precisa estar num @graph com o WebPage")
    if book.get("@id") != book_id:
        problems.append(f"{rel}: Book precisa de @id {book_id!r}, tem {book.get('@id')!r}")
    if book.get("isAccessibleForFree") is not True:
        problems.append(f"{rel}: Book precisa de isAccessibleForFree: true")
    if ref(book.get("author")) != PERSON_ID:
        problems.append(f"{rel}: Book.author precisa apontar para {PERSON_ID}")
    if ref(book.get("publisher")) != PERSON_ID:
        problems.append(f"{rel}: Book.publisher precisa apontar para {PERSON_ID}")
    if "offers" in book or any(isinstance(n, dict) and ("offers" in n or n.get("@type") == "Offer") for n in gnodes):
        problems.append(f"{rel}: Book não pode declarar offers")
    examples = book.get("workExample")
    if not isinstance(examples, list):
        problems.append(f"{rel}: Book precisa de workExample em lista com o PDF e o Kindle")
    else:
        if any(isinstance(ex, dict) and "offers" in ex for ex in examples):
            problems.append(f"{rel}: workExample do Book não pode declarar offers")
        has_pdf = any(
            isinstance(ex, dict)
            and ex.get("@type") == "Book"
            and ex.get("bookFormat") == "https://schema.org/EBook"
            and ex.get("encodingFormat") == "application/pdf"
            and ex.get("isAccessibleForFree") is True
            and ex.get("url") == book_url + "#baixar"
            for ex in examples
        )
        has_kindle = any(
            isinstance(ex, dict)
            and ex.get("@type") == "Book"
            and ex.get("bookFormat") == "https://schema.org/EBook"
            and ex.get("url") == BOOK_AMAZON_URL
            and isinstance(ex.get("identifier"), dict)
            and ex["identifier"].get("@type") == "PropertyValue"
            and ex["identifier"].get("propertyID") == "ASIN"
            and ex["identifier"].get("value") == BOOK_ASIN
            for ex in examples
        )
        if not has_pdf:
            problems.append(f"{rel}: workExample sem a edição PDF gratuita ({book_url}#baixar)")
        if not has_kindle:
            problems.append(f"{rel}: workExample sem a edição Kindle ({BOOK_AMAZON_URL}, ASIN {BOOK_ASIN})")
    if not any(
        isinstance(n, dict)
        and n.get("@type") == "WebPage"
        and n.get("url") == book_url
        and ref(n.get("isPartOf")) == website_id
        and ref(n.get("about")) == book_id
        and ref(n.get("mainEntity")) == book_id
        for n in gnodes
    ):
        problems.append(f"{rel}: @graph sem WebPage com url {book_url}, isPartOf {website_id}, about e mainEntity {book_id}")
    return problems


def check_page_old_youtube_handle(rel: str, html: str) -> list[str]:
    """#105: o handle antigo do YouTube não pode aparecer em nenhum HTML do site montado (atributo, texto ou script)."""
    needle = OLD_YOUTUBE_HANDLE.lower()
    decoded = unescape(html)
    if (needle in html.lower() or needle in decoded.lower()
            or needle in unquote(html).lower() or needle in unquote(decoded).lower()):
        return [f"{rel}: contém o handle antigo do YouTube ({OLD_YOUTUBE_HANDLE})"]
    return []


def check_old_youtube_handle(site: Path) -> list[str]:
    """#105: nenhuma página HTML do site montado traz o handle antigo do YouTube."""
    problems: list[str] = []
    for f in html_files(site):
        rel = f.relative_to(site).as_posix()
        problems += check_page_old_youtube_handle(rel, f.read_text(encoding="utf-8"))
    return problems


class _Hrefs(HTMLParser):
    """Coleta o valor de todo atributo href (qualquer tag, fora de comentários), com entidades já decodificadas."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.hrefs: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        for k, v in attrs:
            if k == "href" and v and v.strip():
                self.hrefs.append(v.strip())


def _is_removed_priority(url: str, base: str) -> bool:
    """True quando a URL, resolvida a partir de base, aponta para /prioridade (com ou sem barra) em guifav.dev."""
    try:
        u = urlsplit(urljoin(base, url))
    except ValueError:
        return False
    if u.scheme not in ("http", "https") or (u.hostname or "").lower().rstrip(".") != SITE_HOST:
        return False
    path = unquote(u.path or "/").lower()
    return path == REMOVED_PRIORITY_PATH or path.startswith(REMOVED_PRIORITY_PATH + "/")


def check_priority_removed(site: Path) -> list[str]:
    """#197: a página /prioridade/ saiu (decisão de 2026-11-28); não pode estar no site montado, nos sitemaps nem em links."""
    problems: list[str] = []
    # Qualquer arquivo que o Pages serviria em /prioridade (prioridade.html, .htm, .xhtml ou qualquer coisa dentro de
    # prioridade/), sem distinção de maiúsculas (revisão do Kimi na rodada 2 do #212).
    if site.is_dir():
        for entry in sorted(site.iterdir()):
            name = entry.name.lower()
            if entry.is_file() and name in ("prioridade", "prioridade.html", "prioridade.htm", "prioridade.xhtml"):
                problems.append(f"{entry.name}: a página de oposição foi removida e não pode estar no site montado")
            elif entry.is_dir() and name == "prioridade" and any(x.is_file() for x in entry.rglob("*")):
                problems.append(f"{entry.name}/: a página de oposição foi removida e não pode estar no site montado")
    for sm in ("sitemap-site.xml", "blog/sitemap.xml"):
        if not (site / sm).is_file():
            continue
        # Sitemap ausente ou inválido já é apontado por check_root_sitemaps e pelas regras do blog.
        for loc, _ in _sitemap(site, sm, "urlset", "url", []) or []:
            if _is_removed_priority(loc, SITE_ORIGIN + "/"):
                problems.append(f"{sm}: lista a página removida {loc}")
    for f in html_files(site):
        rel = f.relative_to(site).as_posix()
        parser = _Hrefs()
        parser.feed(f.read_text(encoding="utf-8"))
        parser.close()
        base = SITE_ORIGIN + _page_url(site, f)
        for href in parser.hrefs:
            if _is_removed_priority(href, base):
                problems.append(f"{rel}: link para a página removida {REMOVED_PRIORITY_PATH}/ ({href})")
    return problems


def check_page_date_placeholder(rel: str, html: str) -> list[str]:
    """#197: o marcador '[DATA]' não pode aparecer em nenhuma página HTML publicada (texto, atributo, entidade ou script)."""
    decoded = unescape(html)
    if DATE_PLACEHOLDER in html or DATE_PLACEHOLDER in decoded:
        return [f"{rel}: contém o marcador de data não substituído ({DATE_PLACEHOLDER})"]
    return []


def check_date_placeholder(site: Path) -> list[str]:
    """#197: nenhuma página HTML do site montado pode sair com '[DATA]' literal."""
    problems: list[str] = []
    for f in html_files(site):
        rel = f.relative_to(site).as_posix()
        problems += check_page_date_placeholder(rel, f.read_text(encoding="utf-8"))
    return problems


GA_UID_BLOCK = (
    "if(window.guifavConsent==='granted'){gtag('consent','update',{ad_storage:'granted',ad_user_data:'granted',ad_personalization:'granted',analytics_storage:'granted'});"
    "(function(){varp=function(x){try{returnJSON.parse(localStorage.getItem(x)||'null')}catch(e){returnnull}},k=p('heating-link-v1'),g=p('heating-login-v1'),n=Date.now(),l=!!(k&&k.v==='granted'&&typeofk.uid==='string'&&/^[0-9A-Za-z]{1,128}$/.test(k.uid)&&typeofk.t==='number'&&n-k.t>=0&&n-k.t<31536e6);"
    "if(l||(g&&typeofg.t==='number'&&n-g.t>=0&&n-g.t<31536e6)){gtag('consent','update',{ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'});"
    "gtag('set','allow_google_signals',false);"
    "gtag('set','allow_ad_personalization_signals',false);"
    "}if(l){varu=p('heating-uid-v1'),c=null;try{c=sessionStorage.getItem('guifav_identidade_sent_v2:'+(u&&u.uid))}catch(e){}"
    "if(u&&u.uid===k.uid&&c==='1'&&typeofu.t==='number'&&n-u.t>=0&&n-u.t<18e5)gtag('set',{user_id:u.uid});"
    "}})();"
    "}"
)
AUTH_AD_CONSENT_DENIED = "sendGtag('consent','update',{ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'})"
AUTH_AD_CONSENT_GRANTED = "sendGtag('consent','update',{ad_storage:'granted',ad_user_data:'granted',ad_personalization:'granted'})"


def _has_js_code(js: str, compact_needle: str) -> bool:
    """compact_needle (sem espaços) aparece em código JS real (fora de comentário e não dentro de string)."""
    mask = _js_mask(js)
    code = _js_mask(js, keep_strings=True)
    chars: list[str] = []
    idx_map: list[int] = []
    for pos, ch in enumerate(code):
        if not ch.isspace():
            chars.append(ch)
            idx_map.append(pos)
    compact = "".join(chars)
    start = 0
    while True:
        hit = compact.find(compact_needle, start)
        if hit < 0:
            return False
        if mask[idx_map[hit]] == compact_needle[0]:
            return True
        start = hit + len(compact_needle)


def check_ga_uid_snippet(rel: str, html: str) -> list[str]:
    """#197 corte 2: em página com GA4, o snippet inline lê consent-v1 e heating-link-v1 (vínculo ligado nega anúncios e desliga os sinais) e só define user_id com o heating-uid-v1 do mesmo uid, tudo antes do config."""
    if GA4_TAG not in html:
        return []
    blocks: list[tuple[int, int]] = []
    first_config: tuple[int, int] | None = None
    for i, body in enumerate(_exec_scripts(html)):
        mask = _js_mask(body)
        code = _js_mask(body, keep_strings=True)
        for call in re.finditer(r"\bgtag\s*\(", mask):
            if first_config is None and re.match(r"""gtag\s*\(\s*(['"])config\1\s*,""", code[call.start():]):
                first_config = (i, call.start())
        chars: list[str] = []
        idx_map: list[int] = []
        for pos, ch in enumerate(code):
            if not ch.isspace():
                chars.append(ch)
                idx_map.append(pos)
        compact = "".join(chars)
        start = 0
        while True:
            hit = compact.find(GA_UID_BLOCK, start)
            if hit < 0:
                break
            orig_pos = idx_map[hit]
            if mask[orig_pos] == "i":
                blocks.append((i, orig_pos))
            start = hit + len(GA_UID_BLOCK)
    if len(blocks) != 1:
        return [f"{rel}: página com GA4 precisa do bloco de heating-uid-v1 (consentimento e sinais de anúncio desligados e user_id antes do config) uma vez, achados {len(blocks)}"]
    if first_config is None or blocks[0] > first_config:
        return [f"{rel}: o bloco de heating-uid-v1 precisa vir antes do primeiro gtag('config', ...)"]
    return []


def check_auth(site: Path) -> list[str]:
    """#197 corte 2 e #284: track.js carrega auth.js com versão (?v= de 12 dígitos), snippet GA4 lê heating-uid-v1 antes do config, auth.js alterna consentimento de anúncios na sessão identificada, e 404, /privacidade/, /termos/ e /conta/ ficam sem One Tap."""
    problems: list[str] = []
    track_file = site / "assets/track.js"
    auth_file = site / "assets/auth.js"
    if not auth_file.is_file():
        problems.append("assets/auth.js: arquivo ausente no site montado")
    else:
        auth_src = auth_file.read_text(encoding="utf-8")
        for pref in NO_ONE_TAP_AUTH_PREFIXES:
            if f"'{pref}'" not in auth_src and f'"{pref}"' not in auth_src:
                problems.append(f"assets/auth.js: falta exclusão de One Tap para {pref}")
        if not _has_js_code(auth_src, AUTH_AD_CONSENT_DENIED):
            problems.append("assets/auth.js: falta negar ad_storage, ad_user_data e ad_personalization ao identificar")
        if not _has_js_code(auth_src, AUTH_AD_CONSENT_GRANTED):
            problems.append("assets/auth.js: falta devolver ad_storage, ad_user_data e ad_personalization para granted ao sair da identificação")
    if not track_file.is_file():
        problems.append("assets/track.js: arquivo ausente no site montado")
    else:
        track_src = track_file.read_text(encoding="utf-8")
        if not re.search(r"""['"]/assets/auth\.js\?v=\d{12}['"]""", track_src):
            problems.append("assets/track.js: precisa carregar /assets/auth.js com versão ?v= de 12 dígitos")
    for rel in NO_ONE_TAP_PAGES:
        f = site / rel
        if not f.is_file():
            continue
        html = f.read_text(encoding="utf-8")
        if GIS_CLIENT_URL in html:
            problems.append(f"{rel}: não pode carregar o Google Identity Services (One Tap)")
        if _track_loads(html, AUTH_PATH):
            problems.append(f"{rel}: não pode carregar {AUTH_PATH} diretamente")
        if rel == "404.html" and _track_loads(html, TRACK_PATH):
            problems.append(f"{rel}: página 404 não pode carregar {TRACK_PATH}")
    for f in html_files(site):
        rel = f.relative_to(site).as_posix()
        problems += check_ga_uid_snippet(rel, f.read_text(encoding="utf-8"))
    return problems


# Séries de artigos com links cruzados obrigatórios no corpo do post (#106), na ordem de leitura.
SERIES: tuple[tuple[str, ...], ...] = (
    (
        "rag-llm-ai-o-que-e",
        "o-que-e-rag-llms-ia",
        "guia-praticos-implementacao-rag-llms-ai",
        "rag-knowledge-bases-corporativas-implementacao-pratica",
    ),
    (
        "modernizacao-de-sistemas-legados",
        "arquitetura-consolidacao-dados-ia-sem-reescrever-sistemas-legados",
        "como-integrar-ia-nos-seus-sistemas-legados",
    ),
    (
        "memoria-agentes-solucao-definitiva",
        "a-memoria-dos-meus-agentes-na-pratica",
    ),
)


def _series_targets(slug: str, hrefs: list[str]) -> set[str]:
    """Caminhos internos (sem query/fragmento) dos links de /blog/<slug>/."""
    base = f"{SITE_ORIGIN}{BLOG_PREFIX}{slug}/"
    targets: set[str] = set()
    for href in hrefs:
        try:
            u = urlsplit(urljoin(base, href))
        except ValueError:
            continue
        if u.scheme in ("http", "https") and (u.hostname or "").lower().rstrip(".") == SITE_HOST:
            targets.add(unquote(u.path) or "/")
    return targets


def check_series(site: Path, series: tuple[tuple[str, ...], ...] = SERIES) -> list[str]:
    """#106: todo par consecutivo (A, B) de cada série precisa de links mútuos dentro de div.post-body."""
    problems: list[str] = []
    targets_by_slug: dict[str, set[str] | None] = {}
    for slugs in series:
        for slug in slugs:
            if slug in targets_by_slug:
                continue
            rel = f"blog/{slug}/index.html"
            f = site / rel
            if not f.is_file():
                problems.append(f"{rel}: página de post da série ausente no site montado")
                targets_by_slug[slug] = None
                continue
            p = _Page()
            p.feed(f.read_text(encoding="utf-8"))
            p.close()
            targets_by_slug[slug] = _series_targets(slug, p.post_body_links)
        for prev_slug, next_slug in zip(slugs, slugs[1:]):
            prev_targets = targets_by_slug[prev_slug]
            next_targets = targets_by_slug[next_slug]
            want_next = f"{BLOG_PREFIX}{next_slug}/"
            want_prev = f"{BLOG_PREFIX}{prev_slug}/"
            if prev_targets is not None and want_next not in prev_targets:
                problems.append(
                    f"blog/{prev_slug}/index.html: sem link em div.post-body para a próxima parte da série ({want_next})"
                )
            if next_targets is not None and want_prev not in next_targets:
                problems.append(
                    f"blog/{next_slug}/index.html: sem link em div.post-body para a parte anterior da série ({want_prev})"
                )
    return problems


class _AccountDom(HTMLParser):
    """Confere mascaramento do Clarity no container da conta e nos formulários, e links para conta.css / conta.js."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.main_masks: list[str] = []
        self.form_masks: list[str] = []
        self.dialog_masks: list[str] = []
        self.toast_masks: list[str] = []
        self.css_hrefs: list[str] = []
        self.js_srcs: list[str] = []
        self._inert = 0

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)

    def handle_starttag(self, tag, attrs):
        if tag in ("template", "noscript", "script", "style"):
            if tag == "script":
                a = {k: v or "" for k, v in attrs}
                if a.get("src"):
                    self.js_srcs.append(a["src"])
            self._inert += 1
            return
        if self._inert:
            return
        a = {k: v or "" for k, v in attrs}
        if tag == "main":
            self.main_masks.append(a.get("data-clarity-mask", ""))
        elif tag == "form":
            self.form_masks.append(a.get("data-clarity-mask", ""))
        elif a.get("role") == "dialog":
            self.dialog_masks.append(a.get("data-clarity-mask", ""))
        elif a.get("id") == "conta-toast":
            self.toast_masks.append(a.get("data-clarity-mask", ""))
        elif tag == "link" and "stylesheet" in a.get("rel", "").lower().split() and a.get("href"):
            self.css_hrefs.append(a["href"])

    def handle_endtag(self, tag):
        if tag in ("template", "noscript", "script", "style") and self._inert:
            self._inert -= 1


def _robots_noindex_nofollow(robots: list[str]) -> bool:
    directives: set[str] = set()
    for content in robots:
        directives.update(d.strip().lower() for d in content.split(",") if d.strip())
    return "none" in directives or ({"noindex", "nofollow"} <= directives)


def check_account(site: Path) -> list[str]:
    """#284: /conta/ existe, tem noindex+nofollow, fica fora dos sitemaps e do llms.txt, usa content_group 'conta' e mascara container/formulários no Clarity."""
    problems: list[str] = []
    page = site / ACCOUNT_PAGE
    if not page.is_file():
        return [f"{ACCOUNT_PAGE}: página da área logada ausente no site montado (site-manifest.txt)"]

    html = page.read_text(encoding="utf-8")
    p = _Page()
    p.feed(html)
    p.close()
    if not _robots_noindex_nofollow(p.robots):
        problems.append(f"{ACCOUNT_PAGE}: precisa de meta robots com noindex, nofollow (achado: {p.robots!r})")

    visible = _visible_html(html)
    m = re.search(r"<title[^>]*>(.*?)</title\s*>", visible, flags=re.S | re.I)
    title = unescape(m.group(1)).strip() if m else None
    if title != ACCOUNT_TITLE:
        problems.append(f"{ACCOUNT_PAGE}: o título precisa ser {ACCOUNT_TITLE!r}: {title!r}")

    groups = _content_groups(html)
    if groups != ["conta"]:
        problems.append(f"{ACCOUNT_PAGE}: esperado content_group ['conta'], achado {groups}")

    dom = _AccountDom()
    dom.feed(re.sub(r"<!--.*?-->", "", html, flags=re.S))
    dom.close()
    if not dom.main_masks or any(v != "true" for v in dom.main_masks):
        problems.append(f"{ACCOUNT_PAGE}: container <main> da conta precisa de data-clarity-mask=\"true\"")
    if not dom.form_masks or any(v != "true" for v in dom.form_masks):
        problems.append(f"{ACCOUNT_PAGE}: todo <form> em /conta/ precisa de data-clarity-mask=\"true\"")
    if not dom.dialog_masks or any(v != "true" for v in dom.dialog_masks):
        problems.append(f"{ACCOUNT_PAGE}: todo diálogo (role=\"dialog\") em /conta/ precisa de data-clarity-mask=\"true\"")
    if dom.toast_masks != ["true"]:
        problems.append(f"{ACCOUNT_PAGE}: o aviso #conta-toast pode citar email e precisa de data-clarity-mask=\"true\"")

    if not (site / ACCOUNT_CSS.lstrip("/")).is_file():
        problems.append(f"{ACCOUNT_CSS.lstrip('/')}: arquivo ausente no site montado")
    if not any(re.fullmatch(re.escape(ACCOUNT_CSS) + r"\?v=\d{12}", h) for h in dom.css_hrefs):
        problems.append(f"{ACCOUNT_PAGE}: precisa carregar {ACCOUNT_CSS} com versão ?v= de 12 dígitos")
    if not (site / ACCOUNT_JS.lstrip("/")).is_file():
        problems.append(f"{ACCOUNT_JS.lstrip('/')}: arquivo ausente no site montado")
    if not any(re.fullmatch(re.escape(ACCOUNT_JS) + r"\?v=\d{12}", s) for s in dom.js_srcs):
        problems.append(f"{ACCOUNT_PAGE}: precisa carregar {ACCOUNT_JS} com versão ?v= de 12 dígitos")

    for sm_rel in ("sitemap-site.xml", "blog/sitemap.xml"):
        sm_path = site / sm_rel
        if not sm_path.is_file():
            continue
        sm_probs: list[str] = []
        entries = _sitemap(site, sm_rel, "urlset", "url", sm_probs)
        if entries is not None:
            for loc, _ in entries:
                if loc.rstrip("/") == f"{SITE_ORIGIN}{ACCOUNT_URL}".rstrip("/") or loc.startswith(f"{SITE_ORIGIN}{ACCOUNT_URL}"):
                    problems.append(f"{sm_rel}: página privada /conta/ não pode entrar no sitemap ({loc})")

    llms_path = site / LLMS_TXT_NAME
    if llms_path.is_file():
        llms_text = llms_path.read_text(encoding="utf-8")
        if f"{SITE_ORIGIN}{ACCOUNT_URL}" in llms_text or f"{SITE_ORIGIN}/conta)" in llms_text:
            problems.append(f"{LLMS_TXT_NAME}: página privada /conta/ não pode aparecer no llms.txt")

    return problems


def check_linkedin_callback(site: Path) -> list[str]:
    """#304 e #305: /conta/linkedin/ existe, tem noindex+nofollow, referrer no-referrer, e não carrega GA4, Clarity, track.js, consent.js, auth.js nem GIS."""
    problems: list[str] = []
    page = site / LINKEDIN_CALLBACK_PAGE
    if not page.is_file():
        return [f"{LINKEDIN_CALLBACK_PAGE}: página de retorno do LinkedIn ausente no site montado (site-manifest.txt)"]

    html = page.read_text(encoding="utf-8")
    p = _Page()
    p.feed(html)
    p.close()
    if not _robots_noindex_nofollow(p.robots):
        problems.append(f"{LINKEDIN_CALLBACK_PAGE}: precisa de meta robots com noindex, nofollow (achado: {p.robots!r})")

    referrers = [v.lower() for v in _meta_contents(html, "referrer", attrs=("name",))]
    if "no-referrer" not in referrers:
        problems.append(f"{LINKEDIN_CALLBACK_PAGE}: precisa de meta referrer com no-referrer")

    if _has_live_gtag(html) or GA4_TAG in html:
        problems.append(f"{LINKEDIN_CALLBACK_PAGE}: não pode carregar o GA4")
    if any(m in html for m in CLARITY_MARKERS):
        problems.append(f"{LINKEDIN_CALLBACK_PAGE}: não pode carregar o Microsoft Clarity")
    if _track_loads(html, TRACK_PATH):
        problems.append(f"{LINKEDIN_CALLBACK_PAGE}: não pode carregar {TRACK_PATH}")
    if _track_loads(html, CONSENT_PATH):
        problems.append(f"{LINKEDIN_CALLBACK_PAGE}: não pode carregar {CONSENT_PATH}")
    if _track_loads(html, AUTH_PATH):
        problems.append(f"{LINKEDIN_CALLBACK_PAGE}: não pode carregar {AUTH_PATH}")
    if GIS_CLIENT_URL in html:
        problems.append(f"{LINKEDIN_CALLBACK_PAGE}: não pode carregar o Google Identity Services (One Tap)")
    return problems


def check_account_unir(site: Path) -> list[str]:
    """#304 (PR 2B): /conta/unir/ existe, tem noindex+nofollow, referrer no-referrer, título exato, sem GA4/Clarity/track.js/consent.js/GIS, carrega conta.css e conta-unir.js (?v=12d) antes de auth.js (com mesmo ?v= do track.js)."""
    problems: list[str] = []
    page = site / ACCOUNT_UNIR_PAGE
    if not page.is_file():
        return [f"{ACCOUNT_UNIR_PAGE}: página de confirmação da união ausente no site montado (site-manifest.txt)"]

    html = page.read_text(encoding="utf-8")
    p = _Page()
    p.feed(html)
    p.close()
    if not _robots_noindex_nofollow(p.robots):
        problems.append(f"{ACCOUNT_UNIR_PAGE}: precisa de meta robots com noindex, nofollow (achado: {p.robots!r})")

    referrers = [v.lower() for v in _meta_contents(html, "referrer", attrs=("name",))]
    if "no-referrer" not in referrers:
        problems.append(f"{ACCOUNT_UNIR_PAGE}: precisa de meta referrer com no-referrer")

    visible = _visible_html(html)
    m = re.search(r"<title[^>]*>(.*?)</title\s*>", visible, flags=re.S | re.I)
    title = unescape(m.group(1)).strip() if m else None
    if title != ACCOUNT_UNIR_TITLE:
        problems.append(f"{ACCOUNT_UNIR_PAGE}: o título precisa ser {ACCOUNT_UNIR_TITLE!r}: {title!r}")

    if _has_live_gtag(html) or GA4_TAG in html:
        problems.append(f"{ACCOUNT_UNIR_PAGE}: não pode carregar o GA4")
    if any(marker in html for marker in CLARITY_MARKERS):
        problems.append(f"{ACCOUNT_UNIR_PAGE}: não pode carregar o Microsoft Clarity")
    if _track_loads(html, TRACK_PATH):
        problems.append(f"{ACCOUNT_UNIR_PAGE}: não pode carregar {TRACK_PATH}")
    if _track_loads(html, CONSENT_PATH):
        problems.append(f"{ACCOUNT_UNIR_PAGE}: não pode carregar {CONSENT_PATH}")
    if GIS_CLIENT_URL in html:
        problems.append(f"{ACCOUNT_UNIR_PAGE}: não pode carregar o Google Identity Services (One Tap)")

    dom = _AccountDom()
    dom.feed(re.sub(r"<!--.*?-->", "", html, flags=re.S))
    dom.close()
    if not (site / ACCOUNT_CSS.lstrip("/")).is_file():
        problems.append(f"{ACCOUNT_CSS.lstrip('/')}: arquivo ausente no site montado")
    if not any(re.fullmatch(re.escape(ACCOUNT_CSS) + r"\?v=\d{12}", h) for h in dom.css_hrefs):
        problems.append(f"{ACCOUNT_UNIR_PAGE}: precisa carregar {ACCOUNT_CSS} com versão ?v= de 12 dígitos")
    if not (site / ACCOUNT_UNIR_JS.lstrip("/")).is_file():
        problems.append(f"{ACCOUNT_UNIR_JS.lstrip('/')}: arquivo ausente no site montado")

    live_scripts = _live_scripts(html)
    unir_positions: list[int] = []
    auth_positions: list[int] = []
    auth_vers: list[str] = []
    unir_pat = re.compile(re.escape(ACCOUNT_UNIR_JS) + r"\?v=\d{12}")
    auth_pat = re.compile(re.escape(AUTH_PATH) + r"\?v=(\d{12})")

    def _is_classic_sync(attrs: dict[str, str]) -> bool:
        t = (attrs.get("type") or "").strip(_ASCII_WS).lower()
        return "async" not in attrs and "defer" not in attrs and t != "module"

    for idx, (attrs, _) in enumerate(live_scripts):
        src = (attrs.get("src") or "").strip()
        if not src:
            continue
        if unir_pat.fullmatch(src):
            unir_positions.append(idx)
            if not _is_classic_sync(attrs):
                problems.append(
                    f'{ACCOUNT_UNIR_PAGE}: {ACCOUNT_UNIR_JS} precisa executar de forma síncrona (sem async, defer ou type="module")'
                )
        am = auth_pat.fullmatch(src)
        if am:
            auth_positions.append(idx)
            auth_vers.append(am.group(1))
            if not _is_classic_sync(attrs):
                problems.append(
                    f'{ACCOUNT_UNIR_PAGE}: {AUTH_PATH} precisa executar como script clássico síncrono (sem async, defer ou type="module")'
                )

    if len(unir_positions) != 1 or _track_loads(html, ACCOUNT_UNIR_JS) != 1:
        problems.append(f"{ACCOUNT_UNIR_PAGE}: precisa carregar {ACCOUNT_UNIR_JS} uma vez com versão ?v= de 12 dígitos")

    track_file = site / "assets/track.js"
    expected_auth_ver = None
    if not track_file.is_file():
        problems.append("assets/track.js: arquivo ausente no site montado")
    else:
        tm = re.search(r"""['"]/assets/auth\.js\?v=(\d{12})['"]""", track_file.read_text(encoding="utf-8"))
        if tm:
            expected_auth_ver = tm.group(1)
        else:
            problems.append("assets/track.js: versão ?v= de /assets/auth.js não encontrada")

    if len(auth_positions) != 1 or _track_loads(html, AUTH_PATH) != 1:
        problems.append(f"{ACCOUNT_UNIR_PAGE}: precisa carregar {AUTH_PATH} uma vez com versão ?v= de 12 dígitos")
    elif expected_auth_ver is not None and auth_vers[0] != expected_auth_ver:
        problems.append(
            f"{ACCOUNT_UNIR_PAGE}: versão de {AUTH_PATH} ({auth_vers[0]}) diferente da de assets/track.js ({expected_auth_ver})"
        )
    if unir_positions and auth_positions and unir_positions[0] > auth_positions[0]:
        problems.append(f"{ACCOUNT_UNIR_PAGE}: {ACCOUNT_UNIR_JS} precisa ser carregado antes de {AUTH_PATH}")

    return problems


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Verifica o site montado em _site/ antes do deploy.")
    ap.add_argument("--site", default="_site")
    ap.add_argument("--posts", default="blog-src/src/content/posts")
    ap.add_argument("--consts", default="blog-src/src/consts.ts")
    args = ap.parse_args(argv)
    pre = read_pre_cutover(Path(args.consts))
    try:
        problems = check(Path(args.site), Path(args.posts), pre_cutover=pre)
        problems += check_related(Path(args.site), Path(args.posts))
        problems += check_summary(Path(args.site), Path(args.posts))
        problems += check_contrast(Path(args.site))
        problems += check_consulting(Path(args.site))
        problems += check_book(Path(args.site))
        problems += check_paid_consulting(Path(args.site))
        problems += check_home(Path(args.site))
        problems += check_post_ld(Path(args.site), Path(args.posts))
        problems += check_topic_ld(Path(args.site))
        problems += check_framework_ld(Path(args.site))
        problems += check_og_site_name(Path(args.site))
        problems += check_post_residues(Path(args.posts))
        problems += check_llm_ranking(Path(args.site))
        problems += check_legal(Path(args.site))
        problems += check_account(Path(args.site))
        problems += check_linkedin_callback(Path(args.site))
        problems += check_account_unir(Path(args.site))
        problems += check_priority_removed(Path(args.site))
        problems += check_auth(Path(args.site))
        problems += check_date_placeholder(Path(args.site))
        problems += check_llms_txt(Path(args.site), Path(args.posts))
        problems += check_courses(Path(args.site))
        problems += check_materials_index(Path(args.site))
        problems += check_footer(Path(args.site))
        problems += check_course_sutskever(Path(args.site))
        problems += check_course_msai(Path(args.site))
        problems += check_radar(Path(args.site))
        problems += check_youtube(Path(args.site))
        problems += check_old_youtube_handle(Path(args.site))
        problems += check_series(Path(args.site))
    except ResolverError as e:
        print(f"ERRO: resolvedor de URL indisponível, verificação não feita: {e}", file=sys.stderr)
        return 1
    seo_problems, warn_new, warn_old = check_seo(Path(args.site), Path(args.posts))
    problems += seo_problems
    gh = os.environ.get("GITHUB_ACTIONS") == "true"
    for w in warn_new:
        print(f"::warning title=check_site (#103)::{_gh_escape(w)}" if gh else f"AVISO: {w}")
    if warn_old:
        if gh:
            print(f"::group::Avisos dos posts importados ({len(warn_old)})")
        for w in warn_old:
            print(f"AVISO (importado): {w}")
        if gh:
            print("::endgroup::")
    for p in problems:
        print(f"ERRO: {p}", file=sys.stderr)
    if problems:
        return 1
    n = len(html_files(Path(args.site)))
    print(f"check_site: {n} páginas HTML conferidas, sem problemas (antes do cutover: {pre})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
