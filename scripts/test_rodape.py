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
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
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


if __name__ == "__main__":
    unittest.main(verbosity=2)
