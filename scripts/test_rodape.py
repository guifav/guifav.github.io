"""Testes do rodapé único do site (scripts/rodape.py, issue #240).

Rodar: python3 scripts/test_rodape.py
"""
import contextlib
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from html.parser import HTMLParser
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check_site as C  # noqa: E402
import rodape as R  # noqa: E402

GA4 = '<script async src="https://www.googletagmanager.com/gtag/js?id=G-K7Y87QNCX8"></script>'
PARTIAL = '<footer class="ft"><a href="/x/">X</a> &middot; <a href="/privacidade/#cookies" data-consent-open>Cookies</a></footer>\n'


def page(head: str = GA4, footer: str = "<footer><p>velho</p></footer>") -> str:
    return f"<html><head>{head}</head><body><main>m</main>\n    {footer}\n</body></html>"


class Fixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.partial = self.root / "rodape.html"
        self.partial.write_text(PARTIAL, encoding="utf-8")
        self.manifest = self.root / "site-manifest.txt"
        self.manifest.write_text("# comentário\nindex.html\n404.html\nCNAME\nportfolio/\n", encoding="utf-8")
        self.write("index.html", page())
        self.write("404.html", page(head=""))
        self.write("CNAME", "guifav.dev\n")
        self.write("portfolio/index.html", page())
        self.write("portfolio/mockups/crm.html", "<html>sem rodapé</html>")
        self.write("portfolio/img/a.webp", "x")

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, rel: str, text: str) -> None:
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")

    def read(self, rel: str) -> str:
        return (self.root / rel).read_text(encoding="utf-8")

    def run_main(self, *args: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = R.main(list(args), root=self.root, manifest=self.manifest, partial=self.partial)
        return code, out.getvalue(), err.getvalue()


class RodapeTest(Fixture):
    def test_with_ga4_is_the_source_without_the_final_newline(self):
        self.assertEqual(R.rodape(True, self.partial), PARTIAL.rstrip("\n"))

    def test_without_ga4_only_the_consent_attribute_goes(self):
        self.assertEqual(R.rodape(False, self.partial), PARTIAL.rstrip("\n").replace(" data-consent-open", ""))

    def test_source_must_be_one_footer_with_the_consent_link(self):
        for bad in ("<div>x</div>", PARTIAL.replace(" data-consent-open", "") + PARTIAL, PARTIAL.replace(" data-consent-open", ""),
                    PARTIAL.replace("<footer", "<p>a</p><footer")):
            with self.subTest(bad=bad[:30]):
                self.partial.write_text(bad, encoding="utf-8")
                with self.assertRaises(R.RodapeError):
                    R.rodape(True, self.partial)


class ApplyTest(Fixture):
    def test_replaces_the_footer_and_keeps_the_rest(self):
        got = R.apply(page(), "index.html", self.partial)
        self.assertEqual(got, page(footer=PARTIAL.rstrip("\n")))

    def test_page_without_ga4_gets_the_link_without_data_consent_open(self):
        got = R.apply(page(head=""), "404.html", self.partial)
        self.assertIn('<a href="/privacidade/#cookies">Cookies</a></footer>', got)
        self.assertNotIn("data-consent-open", got)

    def test_footer_with_attributes_or_uppercase_is_replaced(self):
        for footer in ('<footer class="border-t">\n  <p>doc</p>\n</footer>', "<FOOTER><p>x</p></FOOTER>"):
            with self.subTest(footer=footer):
                self.assertEqual(R.apply(page(footer=footer), "x.html", self.partial),
                                 page(footer=PARTIAL.rstrip("\n")))

    def test_page_needs_exactly_one_footer(self):
        for html in (page(footer=""), page(footer="<footer>a</footer><footer>b</footer>")):
            with self.subTest(html=html[-60:]):
                with self.assertRaisesRegex(R.RodapeError, "esperado 1 <footer>"):
                    R.apply(html, "x.html", self.partial)


class PagesTest(Fixture):
    def test_html_of_the_manifest_without_the_portfolio_mockups(self):
        self.assertEqual(R.pages(self.root, self.manifest), ["index.html", "404.html", "portfolio/index.html"])

    def test_real_manifest_lists_the_hand_written_pages(self):
        rels = R.pages()
        for rel in ("index.html", "404.html", "portfolio/index.html", "cursos/index.html", "materiais/index.html",
                    "ferramentas/seo-geo-aeo-framework/framework-seo-aeo.html", "cursos/sutskever-30/index.html"):
            self.assertIn(rel, rels)
        self.assertFalse([r for r in rels if r.startswith("portfolio/mockups/")])


class MainTest(Fixture):
    def test_check_fails_while_a_page_differs_and_writing_fixes_it(self):
        code, _, err = self.run_main("--check")
        self.assertEqual(code, 1)
        self.assertIn("3 página(s) com o rodapé diferente da fonte", err)
        self.assertEqual(self.read("index.html"), page())  # --check não escreve
        code, out, _ = self.run_main()
        self.assertEqual((code, out.strip()), (0, "rodape: 3 páginas conferidas, 3 reescrita(s)"))
        self.assertEqual(self.read("index.html"), page(footer=PARTIAL.rstrip("\n")))
        self.assertEqual(self.read("portfolio/mockups/crm.html"), "<html>sem rodapé</html>")
        code, out, _ = self.run_main("--check")
        self.assertEqual((code, out.strip()), (0, "rodape: 3 páginas iguais à fonte"))

    def test_page_without_footer_fails_and_writes_nothing(self):
        self.write("portfolio/index.html", "<html>sem rodapé</html>")
        code, _, err = self.run_main()
        self.assertEqual(code, 1)
        self.assertIn("portfolio/index.html: esperado 1 <footer>, achei 0", err)
        # Tudo é calculado antes de escrever: as páginas que vêm antes da com erro não mudam.
        self.assertEqual(self.read("index.html"), page())
        self.assertEqual(self.read("404.html"), page(head=""))


class RealSourceTest(unittest.TestCase):
    """A fonte real tem a decisão 10 do Gui na #240: quatro colunas com título e os links legais numa linha à parte."""

    def test_four_titled_columns_and_a_separate_legal_line(self):
        src = R.rodape()
        self.assertEqual(re.findall(r'<h2 class="ft-h"[^>]*>([^<]*)</h2>', src),
                         ["Ferramentas e guias", "Cursos e materiais", "Consultoria e artigos", "Redes"])
        legal = re.findall(r'<p class="ft-legal">(.*?)</p>', src, re.S)
        self.assertEqual(len(legal), 1)
        self.assertEqual(re.findall(r'href="([^"]*)"', legal[0]), ["/privacidade/", "/termos/", "/privacidade/#cookies"])
        self.assertEqual(re.findall(r'href="(https://www\.youtube\.com/[^"]*)"', src), ["https://www.youtube.com/@ia-para-leigos"])
        # Sem <nav>: o track.js marca como \"menu\" o clique em Contato dentro de um <nav>.
        self.assertNotIn("<nav", src)

    def test_every_translated_text_has_its_english(self):
        src = R.rodape()
        keys = re.findall(r'data-i18n="([^"]*)"', src)
        self.assertEqual(len(keys), len(set(keys)))
        self.assertEqual(len(keys), len(re.findall(r'data-i18n="[^"]*" data-i18n-en="[^"]+"', src)))

    def test_repo_pages_match_the_source(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            self.assertEqual(R.main(["--check"]), 0, out.getvalue())


SITE_JS_HARNESS = r"""
const fs = require('fs'), vm = require('vm');
const [path, dictJson] = process.argv.slice(1);
function el(attrs, html) {
  return { attrs: Object.assign({}, attrs), innerHTML: html, textContent: '', listeners: {}, style: {},
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    hasAttribute(k) { return k in this.attrs; },
    addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); },
    closest() { return null; },
    click() { (this.listeners.click || []).forEach((f) => f({})); } };
}
const theme = el({}, ''), lang = el({}, 'EN');
const els = [el({ 'data-i18n': 'own' }, 'Próprio'),
  el({ 'data-i18n': 'rodape_x', 'data-i18n-en': 'Footer EN' }, 'Rodapé PT'),
  el({ 'data-i18n': 'shared', 'data-i18n-en': 'Footer loses' }, 'Comum'),
  el({ 'data-i18n': 'sem' }, 'Sem tradução')];
const byId = { 'theme-toggle': theme, 'lang-toggle': lang };
if (dictJson !== 'null') { byId['i18n-en'] = el({}, ''); byId['i18n-en'].textContent = dictJson; }
const all = (sel) => sel === '[data-i18n]' ? els
  : sel === '[data-i18n][data-i18n-en]' ? els.filter((e) => e.hasAttribute('data-i18n') && e.hasAttribute('data-i18n-en'))
  : [];
const document = { body: el({}, ''), documentElement: { lang: 'pt-BR' }, getElementById: (id) => byId[id] || null,
  querySelectorAll: all, addEventListener() {}, createElement: () => el({}, '') };
const store = {};
const localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } };
const ctx = { document, localStorage, window: { matchMedia: () => ({ matches: false }), addEventListener() {}, location: {} } };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path, 'utf8'), ctx);
const snap = () => els.map((e) => e.innerHTML);
const out = { pt: snap() };
lang.click(); out.en = snap(); out.lang = document.documentElement.lang;
lang.click(); out.back = snap();
console.log(JSON.stringify(out));
"""


class SiteJsI18nTest(unittest.TestCase):
    """#240: o assets/site.js usa a tradução que o rodapé traz em data-i18n-en; a do JSON da página vale mais."""

    def run_site_js(self, page_dict):
        node = shutil.which("node")
        if not node:
            self.skipTest("node ausente")
        js = R.ROOT / "assets" / "site.js"
        r = subprocess.run([node, "-e", SITE_JS_HARNESS, str(js), json.dumps(page_dict)],
                           capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)

    def test_footer_translation_comes_from_the_element_and_the_page_wins(self):
        got = self.run_site_js({"own": "Own EN", "shared": "Page wins"})
        self.assertEqual(got["pt"], ["Próprio", "Rodapé PT", "Comum", "Sem tradução"])
        self.assertEqual(got["en"], ["Own EN", "Footer EN", "Page wins", "Sem tradução"])
        self.assertEqual(got["lang"], "en")
        self.assertEqual(got["back"], got["pt"])

    def test_page_without_its_own_dictionary_still_translates_the_footer(self):
        got = self.run_site_js(None)
        self.assertEqual(got["en"], ["Próprio", "Footer EN", "Footer loses", "Sem tradução"])


# Seletores que estilizam cada elemento do rodapé no assets/site.css (e na cópia do framework de SEO), do mais
# específico ao mais fraco; vale o primeiro que a folha tiver.
FOOTER_RULES = {"h2": (".ft .ft-h", ".ft-h"), "ul": (".ft ul",), "li": (".ft li",), "a": (".ft a",), "p": (".ft-legal",)}
SIDES = ("top", "right", "bottom", "left")


def longhands(prop: str) -> set[str]:
    """Propriedades longas que uma declaração define (o bastante para comparar regras do rodapé)."""
    if prop in ("margin", "padding"):
        return {f"{prop}-{s}" for s in SIDES}
    if prop == "font":
        return {"font-size", "font-weight", "line-height", "font-family", "font-style"}
    if prop == "list-style":
        return {"list-style-type", "list-style-position", "list-style-image"}
    m = re.fullmatch(r"border(?:-(top|right|bottom|left))?(?:-(width|style|color))?", prop)
    if m:
        return {f"border-{s}-{a}" for s in ([m.group(1)] if m.group(1) else SIDES)
                for a in ([m.group(2)] if m.group(2) else ("width", "style", "color"))}
    return {prop}


def _declared(decls) -> set[str]:
    return set().union(*(longhands(d[0]) for d in decls)) if decls else set()


class _Ancestors(HTMLParser):
    """Tag, classes e id de cada ancestral do <footer class="ft">."""

    VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}

    def __init__(self):
        super().__init__()
        self.stack, self.found = [], None

    def handle_starttag(self, tag, attrs):
        if self.found is not None or tag in self.VOID:
            return
        a = dict(attrs)
        if tag == "footer" and "ft" in (a.get("class") or "").split():
            self.found = list(self.stack)
            return
        self.stack.append((tag, set((a.get("class") or "").split()), a.get("id")))

    def handle_endtag(self, tag):
        if self.found is not None:
            return
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                del self.stack[i:]
                return


def _compound_matches(compound: str, anc) -> bool:
    tag, classes, eid = anc
    m = re.match(r"[a-z][\w-]*|\*", compound)
    if m and m.group(0) not in ("*", tag):
        return False
    if any(c not in classes for c in re.findall(r"\.([\w-]+)", compound)):
        return False
    return all(i == eid for i in re.findall(r"#([\w-]+)", compound))


def footer_overrides(html: str, site_rules: dict[str, tuple[str, set[str]]]) -> list[str]:
    """Regras do <style> da página que vencem a regra do rodapé (mesma propriedade, especificidade igual ou maior e
    carregadas depois do site.css) num elemento do rodapé, por um ancestral que o rodapé tem nesta página."""
    p = _Ancestors()
    p.feed(html)
    if p.found is None:
        return []
    out = []
    for css in re.findall(r"<style\b[^>]*>(.*?)</style>", html, re.S | re.I):
        for sels, decls, _ in C._css_rules(css):
            props = _declared(decls)
            for s in sels:
                parts = [x for x in re.split(r"[ >+~]", s) if x]
                m = re.fullmatch(r"(h2|ul|li|a|p)(:[\w-]+)*", parts[-1])
                if not m or len(parts) < 2 or ".ft" in s:
                    continue
                if not all(any(_compound_matches(c, a) for a in p.found) for c in parts[:-1]):
                    continue
                rule, rule_props = site_rules[m.group(1)]
                shared = props & rule_props
                if shared and C._specificity(s) >= C._specificity(rule):
                    out.append(f"{s} ({', '.join(sorted(shared))}) vence {rule}")
    return out


def site_footer_rules(css: str) -> dict[str, tuple[str, set[str]]]:
    """Elemento do rodapé -> (seletor que o estiliza, propriedades que ele define)."""
    found: dict[str, set[str]] = {}
    for sels, decls, _ in C._css_rules(css):
        for sel in sels:
            found.setdefault(sel, set()).update(_declared(decls))
    return {tag: next((x, found[x]) for x in cands if x in found)
            for tag, cands in FOOTER_RULES.items() if any(x in found for x in cands)}


class FooterCascadeTest(unittest.TestCase):
    """#240 (r1 do #243): o <style> de uma página não pode vencer o estilo do rodapé. Em /consultoria/ e no livro, o
    rodapé fica dentro de .consult e .book-page, e .consult h2 (0,1,1) vencia .ft-h (0,1,0): os títulos das colunas
    saíam com 24px."""

    SITE = ".ft .ft-h{font-size:12px;margin:0 0 10px}.ft ul{list-style:none}.ft li{font-size:13px}.ft a{color:#666}" \
           ".ft-legal{font-size:13px}"

    def page(self, style: str, wrap: str = "consult") -> str:
        return (f"<html><head><style>{style}</style></head><body><div class=\"container {wrap}\"><main><h2>t</h2></main>"
                f"<footer class=\"ft\"><div class=\"ft-cols\"><div><h2 class=\"ft-h\">X</h2><ul><li><a href=\"/\">a</a>"
                f"</li></ul></div></div><p class=\"ft-legal\">l</p></footer></div></body></html>")

    def test_page_rule_on_a_footer_ancestor_that_wins_is_reported(self):
        weak = site_footer_rules(self.SITE.replace(".ft .ft-h", ".ft-h"))
        self.assertEqual(weak["h2"][0], ".ft-h")
        cases = {
            ".consult h2{font-size:24px;margin-bottom:12px}": [".consult h2 (font-size, margin-bottom) vence .ft-h"],
            "div.consult h2{font-size:24px}": ["div.consult h2 (font-size) vence .ft-h"],
            "@media(max-width:700px){.consult a{color:red}}": [".consult a (color) vence .ft a"],
            ".consult p{font:14px/1.4 serif}": [".consult p (font-size) vence .ft-legal"],
            ".consult .x li, .consult li{font-size:15px}": [".consult li (font-size) vence .ft li"],
            "body .consult ul{list-style:disc}": ["body .consult ul (list-style-image, list-style-position, list-style-type) vence .ft ul"],
        }
        for style, want in cases.items():
            with self.subTest(style):
                self.assertEqual(footer_overrides(self.page(style), weak), want)

    def test_rule_that_loses_or_misses_the_footer_is_not_reported(self):
        weak = site_footer_rules(self.SITE.replace(".ft .ft-h", ".ft-h"))
        for style in (".consult h2{color:red}",            # propriedade que o rodapé não define
                      ".hero h2{font-size:24px}",          # ancestral que o rodapé não tem
                      "h2{font-size:24px}",                # (0,0,1) perde
                      ".consult main h2{font-size:24px}",  # main não é ancestral do rodapé
                      ".consult .ft h2{font-size:9px}"):   # regra do próprio rodapé, de propósito
            with self.subTest(style):
                self.assertEqual(footer_overrides(self.page(style), weak), [])
        # Com .ft .ft-h (0,2,0), a regra da página (0,1,1) perde.
        strong = site_footer_rules(self.SITE)
        self.assertEqual(strong["h2"][0], ".ft .ft-h")
        self.assertEqual(footer_overrides(self.page(".consult h2{font-size:24px;margin-bottom:12px}"), strong), [])
        self.assertEqual(footer_overrides("<html><body><h2>sem rodapé</h2></body></html>", weak), [])

    def test_no_repo_page_overrides_the_footer(self):
        site = site_footer_rules((R.ROOT / "assets" / "site.css").read_text(encoding="utf-8"))
        self.assertEqual({t: r[0] for t, r in site.items()}, {t: c[0] for t, c in FOOTER_RULES.items()})
        skip = ("blog-src/", "_site/", "workers/", "portfolio/mockups/", "node_modules/")
        seen, bad = 0, []
        for f in sorted(R.ROOT.rglob("*.html")):
            rel = f.relative_to(R.ROOT).as_posix()
            if rel.startswith(skip) or "/node_modules/" in rel:
                continue
            html = f.read_text(encoding="utf-8")
            if 'class="ft"' not in html:
                continue
            seen += 1
            # O framework de SEO não carrega o site.css: as regras do rodapé vêm da cópia no <style> dele.
            own = site_footer_rules("\n".join(re.findall(r"<style\b[^>]*>(.*?)</style>", html, re.S | re.I)))
            rules = own if C.SITE_CSS not in html else site
            if C.SITE_CSS not in html:
                self.assertEqual({t: r[0] for t, r in own.items()}, {t: c[0] for t, c in FOOTER_RULES.items()}, rel)
            bad += [f"{rel}: {x}" for x in footer_overrides(html, rules)]
        self.assertGreaterEqual(seen, 48)  # 17 páginas escritas à mão e as 31 do Sutskever 30
        self.assertEqual(bad, [])
        # Com o seletor antigo (.ft-h), as duas páginas do achado voltam a vencer o título do rodapé.
        css = (R.ROOT / "assets" / "site.css").read_text(encoding="utf-8")
        weak = site_footer_rules(css.replace(".ft .ft-h{", ".ft-h{"))
        for rel, sel in (("consultoria/index.html", ".consult h2"),
                         ("materiais/livro-desbloqueando-a-inteligencia-artificial/index.html", ".book-page h2")):
            with self.subTest(rel):
                got = footer_overrides((R.ROOT / rel).read_text(encoding="utf-8"), weak)
                self.assertTrue(got and all(x.startswith(sel + " (") and x.endswith("vence .ft-h") for x in got), got)


if __name__ == "__main__":
    unittest.main(verbosity=2)
