#!/usr/bin/env python3
"""Testes do scripts/build_sutskever30.py (issue #221): páginas do curso a partir do snapshot."""
import copy
import hashlib
import json
import re
import sys
import tempfile
import unittest
from html.parser import HTMLParser
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_sutskever30 as B  # noqa: E402
import rodape as R  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SNAP = json.loads((ROOT / "dados" / "sutskever-30.json").read_text(encoding="utf-8"))


class _Doc(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tags = []  # (tag, attrs)
        self.ld = []
        self._ld = False
        self.text = []
        self._skip = 0

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        self.tags.append((tag, a))
        if tag == "script" and a.get("type") == "application/ld+json":
            self._ld = True
            self.ld.append("")
        if tag in ("script", "style"):
            self._skip += 1

    def handle_endtag(self, tag):
        if tag == "script":
            self._ld = False
        if tag in ("script", "style"):
            self._skip -= 1

    def handle_data(self, data):
        if self._ld:
            self.ld[-1] += data
        elif not self._skip:
            self.text.append(data)

    def find(self, tag, **attrs):
        return [a for t, a in self.tags if t == tag and all(a.get(k.replace("_", "-")) == v for k, v in attrs.items())]


def parse(html):
    p = _Doc()
    p.feed(html)
    p.close()
    return p


def tiny_snapshot():
    """Três aulas do snapshot real, renumeradas, com texto hostil para testar o escape."""
    snap = copy.deepcopy(SNAP)
    aulas = [snap["aulas"][0], snap["aulas"][13], snap["aulas"][17]]
    for i, a in enumerate(aulas, 1):
        a["n"] = i
        a["slug"] = f"{i:02d}-{a['slug'][3:]}"
    aulas[1]["titulo"] = 'A&B <i>"x"</i>'
    aulas[1]["abertura"] = ['Abre <script>alert(1)</script> & fecha.']
    aulas[1]["nome_curto"] = "T<b>"
    snap["aulas"] = aulas
    snap["atos"] = [{"nome": "I. Um", "aulas": [1, 2]}, {"nome": "Final. Dois", "aulas": [3]}]
    return snap


class Helpers(unittest.TestCase):
    def test_description(self):
        self.assertEqual(B.description("Curta."), "Curta.")
        long = "Primeira frase com algum conteúdo. " * 3 + "Fim."
        d = B.description(long, 80)
        self.assertLessEqual(len(d), 80)
        self.assertTrue(d.endswith("conteúdo."))
        one = "palavra " * 40
        d2 = B.description(one, 60)
        self.assertLessEqual(len(d2), 60)
        self.assertTrue(d2.endswith("palavra..."))
        self.assertEqual(B.description("  a \n b  "), "a b")

    def test_durations(self):
        self.assertEqual(B.total_label(58205), "16 h 10 min")
        self.assertEqual(B.total_label(7200), "2 h")
        self.assertEqual(B.total_label(3599 + 3600), "2 h", "59,98 min arredonda para a hora seguinte")
        self.assertEqual(B.iso_duration(2588), "PT43M8S")
        self.assertEqual(B.iso_duration(3600), "PT1H")
        self.assertEqual(B.iso_duration(58205), "PT16H10M5S")
        self.assertEqual(B.iso_duration(0), "PT0S")
        self.assertEqual(B.minutes(2588), "43 min")

    def test_material_label(self):
        by = {a["n"]: a for a in SNAP["aulas"]}
        self.assertEqual(B.material_label(by[14]), "Baixar o artigo (PDF)")
        self.assertEqual(B.material_label(by[2]), "Baixar o artigo (PDF)")
        self.assertEqual(B.material_label(by[20]), "Baixar o artigo (PDF)")
        self.assertEqual(B.material_label(by[18]), "Baixar o livro (PDF)")
        self.assertEqual(B.material_label(by[30]), "Baixar a tese (PDF)")
        self.assertEqual(B.material_label(by[1]), "Abrir as notas do curso")
        for n in (6, 7, 22):
            self.assertEqual(B.material_label(by[n]), "Ler o post original", n)

    def test_shared_parts_require_exactly_one_of_each(self):
        index = (ROOT / "cursos" / "index.html").read_text(encoding="utf-8")
        parts = B.shared_parts(index)
        self.assertIn("content_group:'cursos'", parts["analytics"])
        self.assertIn("guifavClarity", parts["analytics"])
        # O rodapé é o do site inteiro (#240), com o GA4: link Cookies com data-consent-open.
        self.assertEqual(parts["footer"], "    " + R.rodape(True))
        self.assertIn('<a href="/privacidade/#cookies" data-consent-open>Cookies</a>', parts["footer"])
        self.assertEqual(parts["footer"].count('href="/cursos/"'), 1)
        self.assertEqual(parts["footer"].count('href="/materiais/"'), 1)
        for broken in (index.replace('<nav aria-label="Principal">', "<nav>"),
                       index.replace("/assets/consent.js?v=", "/assets/consent.js?x="), index + index):
            with self.assertRaises(B.BuildError):
                B.shared_parts(broken)

    def test_curso_js_version(self):
        self.assertEqual(B.curso_js_version(b"abc"), hashlib.sha256(b"abc").hexdigest()[:12])


class Render(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pages = B.build()
        cls.docs = {k: parse(v) for k, v in cls.pages.items()}

    def test_page_set(self):
        self.assertEqual(len(self.pages), 31)
        self.assertIn("index.html", self.pages)
        self.assertEqual(sorted(k for k in self.pages if k != "index.html"),
                         sorted(f"{a['slug']}/index.html" for a in SNAP["aulas"]))

    def test_every_page_is_indexable_with_self_canonical_and_shared_tracking(self):
        for k, html in self.pages.items():
            with self.subTest(k):
                d = self.docs[k]
                url = B.SITE + B.BASE + ("" if k == "index.html" else k[: -len("index.html")])
                self.assertEqual([a["href"] for a in d.find("link", rel="canonical")], [url])
                self.assertEqual([a["content"] for a in d.find("meta", property="og:url")], [url])
                self.assertEqual(d.find("meta", name="robots"), [], "indexável (decisão 3A)")
                self.assertIn("content_group:'cursos'", html)
                self.assertEqual(len(re.findall(r'<script src="/assets/curso\.js\?v=[0-9a-f]{12}"></script>', html)), 1)
                self.assertEqual(html.count("/assets/track.js?v="), 1)
                self.assertEqual(html.count("/assets/consent.js?v="), 1)
                m = re.search(r"<title>(.*?)</title>", html)
                assert m is not None
                title = m.group(1)
                self.assertTrue(title.endswith(" | Guilherme Favaron"))
                desc = d.find("meta", name="description")[0]["content"]
                self.assertTrue(40 <= len(desc) <= B.DESCRIPTION_MAX, (len(desc), desc))
                self.assertNotIn("youtube.com/embed", html, "sempre youtube-nocookie.com, nunca youtube.com")
                self.assertNotIn("Assistir no YouTube", html, "sem atalho externo para o YouTube na página")
                self.assertNotIn("\u2014", html)
                self.assertNotIn("\u2013", html)

    def test_lesson_page(self):
        a = next(x for x in SNAP["aulas"] if x["n"] == 14)
        k = f"{a['slug']}/index.html"
        d, html = self.docs[k], self.pages[k]
        player = d.find("div", id="aula-player")
        self.assertEqual(len(player), 1)
        self.assertEqual(player[0]["data-video"], a["video_id"])
        iframes = d.find("iframe")
        self.assertEqual(len(iframes), 1)
        self.assertEqual(
            iframes[0]["src"],
            f"https://www.youtube-nocookie.com/embed/{a['video_id']}?rel=0&enablejsapi=1&origin=https%3A%2F%2Fguifav.dev",
        )
        self.assertEqual(iframes[0]["title"], f"Aula 14: {a['nome_curto']}")
        self.assertEqual(iframes[0]["referrerpolicy"], "strict-origin-when-cross-origin")
        self.assertIn("allowfullscreen", iframes[0])
        self.assertEqual(len(d.find("h1")), 1)
        self.assertEqual(d.find("h1", **{"class": "lesson-title"}), [{"class": "lesson-title"}])
        mats = [x for t, x in d.tags if t == "a" and "data-aula-material" in x]
        self.assertEqual(len(mats), 1)
        self.assertEqual(mats[0]["href"], "https://arxiv.org/pdf/1706.03762")
        self.assertEqual((mats[0]["target"], mats[0]["rel"]), ("_blank", "noopener"))
        caps = [x for t, x in d.tags if t == "button" and "data-aula-capitulo" in x]
        self.assertEqual([int(c["data-t"]) for c in caps], [c["t"] for c in a["capitulos"]])
        text = " ".join(d.text)
        for t in a["topicos"]:
            self.assertIn(t, text)
        self.assertIn(a["abertura"][0], text)
        self.assertIn("Arquivo original em arxiv.org", text)
        self.assertIn("Entre com sua conta Google para salvar seu progresso e baixar o material da aula.", text)
        cur = [x for t, x in d.tags if t == "a" and x.get("aria-current") == "page"]
        self.assertEqual([c["href"] for c in cur], [f"{B.BASE}{a['slug']}/"])
        self.assertIn(f'href="{B.BASE}13-neural-turing-machines/"><small>&#8592; Aula anterior</small>', html)
        self.assertIn(f'href="{B.BASE}15-raciocinio-relacional/"><small>Próxima aula &#8594;</small>', html)
        self.assertEqual(len(d.find("a", **{"class": "ep"})), 30)

    def test_first_and_last_lessons_have_one_pager_link(self):
        first, last = SNAP["aulas"][0], SNAP["aulas"][-1]
        self.assertNotIn("Aula anterior", self.pages[f"{first['slug']}/index.html"])
        self.assertIn("Próxima aula", self.pages[f"{first['slug']}/index.html"])
        self.assertNotIn("Próxima aula", self.pages[f"{last['slug']}/index.html"])
        self.assertIn("Aula anterior", self.pages[f"{last['slug']}/index.html"])

    def test_web_material(self):
        a = next(x for x in SNAP["aulas"] if x["n"] == 22)
        html = self.pages[f"{a['slug']}/index.html"]
        self.assertIn('href="https://scottaaronson.blog/?p=762" target="_blank" rel="noopener" data-aula-material>Ler o post original &#8599;</a>', html)
        self.assertIn("Página original em scottaaronson.blog", html)
        self.assertIn('<div class="doc" aria-hidden="true">WEB</div>', html)

    def test_lesson_json_ld(self):
        a = next(x for x in SNAP["aulas"] if x["n"] == 14)
        ld = [json.loads(x) for x in self.docs[f"{a['slug']}/index.html"].ld]
        self.assertEqual(len(ld), 1)
        v = ld[0]
        self.assertEqual(v["@type"], "VideoObject")
        self.assertEqual(v["embedUrl"], f"https://www.youtube-nocookie.com/embed/{a['video_id']}")
        self.assertEqual(v["uploadDate"], a["publicado_em"])
        self.assertEqual(v["duration"], B.iso_duration(a["duracao_s"]))
        self.assertEqual(v["isPartOf"], {"@id": B.COURSE_ID})
        self.assertEqual(v["author"], B.PERSON)
        self.assertEqual(v["url"], B.SITE + B.BASE + a["slug"] + "/")

    def test_landing(self):
        d, html = self.docs["index.html"], self.pages["index.html"]
        self.assertEqual([x for t, x in d.tags if t == "h1"], [{"class": "course-name"}])
        # Decisão do Gui de 30/11: capa do curso estática no lugar do player da aula 01, e ela no compartilhamento.
        self.assertEqual(d.find("div", id="aula-player"), [])
        self.assertEqual(d.find("iframe"), [])
        self.assertNotIn("i.ytimg.com", html)
        self.assertNotIn("<button", html.split('id="curso-capa"', 1)[1].split("</div>", 1)[0])
        capa = d.find("div", id="curso-capa")
        self.assertEqual(capa, [{"class": "player capa", "id": "curso-capa", "data-curso": "sutskever-30"}])
        self.assertIn('<img src="/assets/cursos/sutskever-30-capa.png" alt="Sutskever 30, leituras de IA: a lista de Ilya, '
                      'explicada em português" width="1280" height="720">', html)
        self.assertTrue((ROOT / "assets" / "cursos" / "sutskever-30-capa.png").is_file())
        self.assertEqual(d.find("meta", property="og:image")[0]["content"], "https://guifav.dev/assets/cursos/sutskever-30-capa.png")
        self.assertEqual(d.find("meta", name="twitter:image")[0]["content"], "https://guifav.dev/assets/cursos/sutskever-30-capa.png")
        self.assertIn(f'<h2 class="lesson-title convite"><a href="{B.BASE}01-cs231n/">Comece pela aula 01: CS231n, como uma '
                      'rede neural aprende a ver</a></h2>', html)
        for gone in ("Aula 01 de 30", "lesson-eyebrow", "lesson-meta", "Os 30 artigos"):
            self.assertNotIn(gone, html.split("<style>")[0] + html.split("</style>", 1)[1], gone)
        self.assertIn("<p class=\"sub\">Os artigos da lista de leitura atribuída a Ilya Sutskever, explicados em português, "
                      "na ordem dos pré-requisitos.</p>", html)
        self.assertEqual([x for t, x in d.tags if t == "a" and "data-aula-material" in x], [], "abertura sem material")
        text = " ".join(d.text)
        for p in SNAP["sobre"]:
            self.assertIn(p, text)
        self.assertIn(f'href="{B.BASE}01-cs231n/">Começar pela aula 01 &#8594;</a>', html)
        self.assertEqual([x for t, x in d.tags if t == "a" and x.get("aria-current")], [])
        ld = [json.loads(x) for x in d.ld]
        self.assertEqual(len(ld), 1)
        c = ld[0]
        self.assertEqual((c["@type"], c["@id"], c["educationalLevel"], c["isAccessibleForFree"]), ("Course", B.COURSE_ID, "Avançado", True))
        self.assertEqual(c["provider"], B.PERSON)
        self.assertEqual(c["author"], B.PERSON)
        self.assertEqual(c["image"], "https://guifav.dev/assets/cursos/sutskever-30-capa.png")
        self.assertEqual(c["hasCourseInstance"]["courseWorkload"], "PT16H10M5S")
        self.assertEqual([p["url"] for p in c["hasPart"]], [B.SITE + B.BASE + a["slug"] + "/" for a in SNAP["aulas"]])
        self.assertEqual({p["@type"] for p in c["hasPart"]}, {"LearningResource"})
        self.assertEqual([p["position"] for p in c["hasPart"]], [a["n"] for a in SNAP["aulas"]])
        chips = re.findall(r'<span class="pill">([^<]+)</span>', html)
        self.assertEqual(chips, ["Avançado", "Gratuito", "30 aulas", "16 h 10 min"])

    def test_escaping(self):
        with tempfile.TemporaryDirectory() as tmp:
            sp = Path(tmp) / "s.json"
            sp.write_text(json.dumps(tiny_snapshot(), ensure_ascii=False), encoding="utf-8")
            pages = B.build(snapshot=sp)
        html = pages["02-transformer/index.html"]
        for raw in ("<i>", "<script>alert", "T<b>"):
            self.assertFalse(raw in html, raw)
        self.assertTrue("A&amp;B &lt;i&gt;&quot;x&quot;&lt;/i&gt;" in html)
        ld = parse(html).ld
        self.assertEqual(len(ld), 1, "o JSON-LD não fecha a tag <script> antes da hora")
        self.assertEqual(json.loads(ld[0])["name"], 'A&B <i>"x"</i>')
        self.assertEqual(json.loads(ld[0])["description"], "Abre <script>alert(1)</script> & fecha.")
        self.assertFalse("<" in ld[0], "nenhum < cru dentro do JSON-LD")

    def test_bad_slug_is_refused(self):
        snap = tiny_snapshot()
        snap["aulas"][0]["slug"] = "../fora"
        with tempfile.TemporaryDirectory() as tmp:
            sp = Path(tmp) / "s.json"
            sp.write_text(json.dumps(snap), encoding="utf-8")
            with self.assertRaises(B.BuildError):
                B.build(snapshot=sp)

    def test_invitation_needs_the_title_format(self):
        self.assertEqual(B.convite({"n": 1, "titulo": "CS231n: como uma rede neural aprende a ver"}),
                         "Comece pela aula 01: CS231n, como uma rede neural aprende a ver")
        for bad in ("CS231n como uma rede", "CS231n: ", ": x", "CS231n:como"):
            with self.subTest(bad):
                with self.assertRaisesRegex(B.BuildError, "sem o formato 'Nome: assunto'"):
                    B.convite({"n": 1, "titulo": bad})

    def test_bad_video_id_is_refused(self):
        for bad in ('x"><script>', "curto", "", "abcdefghij/k"):
            snap = tiny_snapshot()
            snap["aulas"][-1]["video_id"] = bad
            with self.subTest(bad), tempfile.TemporaryDirectory() as tmp:
                sp = Path(tmp) / "s.json"
                sp.write_text(json.dumps(snap), encoding="utf-8")
                with self.assertRaisesRegex(B.BuildError, "video_id inválido na aula"):
                    B.build(snapshot=sp)
        with self.assertRaisesRegex(B.BuildError, "video_id"):
            B.thumb('x"><script>')

    def test_progress_hooks(self):
        # #221 parte 2: o curso.js lê o curso e a aula no player, marca a lista por data-aula-num e preenche o selo e o contador.
        # A abertura (30/11) leva só data-curso na capa: lê o progresso, sem aula aberta nem selo.
        for path, html in self.pages.items():
            landing = path == "index.html"
            if landing:
                self.assertEqual(html.count(f'id="curso-capa" data-curso="{B.CURSO_SLUG}">'), 1)
                self.assertNotIn("data-aula=", html)
            else:
                self.assertEqual(html.count(f'data-curso="{B.CURSO_SLUG}" data-aula="{int(path[:2])}"'), 1, path)
            self.assertEqual(sorted(int(x) for x in re.findall(r'data-aula-num="(\d+)"', html)), list(range(1, 31)), path)
            self.assertEqual(html.count(f'<span class="aula-assistida" id="aula-assistida" hidden>{B.BADGE_ASSISTIDA}</span>'),
                             0 if landing else 1, path)
            self.assertEqual(html.count('<p class="curso-progresso" id="curso-progresso" role="status" hidden></p>'), 1, path)
        self.assertEqual(B.CURSO_SLUG, "sutskever-30")

    def test_player_fits_the_narrow_container(self):
        # O .container tem 24 px de respiro até 700 px e 16 px abaixo disso: o player sangra exatamente esse respiro.
        self.assertIn(".player{border-radius:0;margin:0 -24px}", B.CSS)
        self.assertIn("@media (max-width:700px){.player{margin:0 -16px}}", B.CSS)


class Main(unittest.TestCase):
    def test_committed_pages_match_the_generator(self):
        with mock.patch("sys.stdout"):
            self.assertEqual(B.main(["--check"]), 0)

    def test_check_flags_drift_missing_and_extra_files_and_write_fixes_them(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "c"
            with mock.patch("sys.stdout"), mock.patch("sys.stderr"):
                self.assertEqual(B.main([], out=out), 0)
                self.assertEqual(B.main(["--check"], out=out), 0)
                page = out / "14-transformer" / "index.html"
                page.write_text(page.read_text(encoding="utf-8") + " ", encoding="utf-8")
                self.assertEqual(B.main(["--check"], out=out), 1)
                self.assertEqual(B.main([], out=out), 0)
                self.assertEqual(B.main(["--check"], out=out), 0)
                (out / "99-velha").mkdir()
                (out / "99-velha" / "index.html").write_text("x", encoding="utf-8")
                self.assertEqual(B.main(["--check"], out=out), 1)
                self.assertEqual(B.main([], out=out), 0)
                self.assertFalse((out / "99-velha").exists(), "aula que saiu do snapshot sai do site")
                (out / "01-cs231n" / "index.html").unlink()
                self.assertEqual(B.main(["--check"], out=out), 1)

    def test_curso_js_change_changes_pages(self):
        with tempfile.TemporaryDirectory() as tmp:
            js = Path(tmp) / "curso.js"
            js.write_bytes((ROOT / "assets" / "curso.js").read_bytes() + b"\n")
            pages = B.build(curso_js=js)
        self.assertNotEqual(pages["index.html"], B.build()["index.html"])

    def test_broken_snapshot_fails_without_writing(self):
        with tempfile.TemporaryDirectory() as tmp:
            sp = Path(tmp) / "s.json"
            sp.write_text("{", encoding="utf-8")
            out = Path(tmp) / "c"
            with mock.patch("sys.stderr"):
                self.assertEqual(B.main([], out=out, snapshot=sp), 1)
            self.assertFalse(out.exists())


if __name__ == "__main__":
    unittest.main()
