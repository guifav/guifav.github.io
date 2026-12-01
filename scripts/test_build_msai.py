#!/usr/bin/env python3
"""Testes do scripts/build_msai.py (issue #246): páginas do curso Matemática e Estatística para IA."""
import contextlib
import copy
import io
import json
import re
import sys
import tempfile
import os
import unittest
from html.parser import HTMLParser
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_msai as B  # noqa: E402
import rodape as R  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
SNAP = json.loads(B.SNAPSHOT.read_text(encoding="utf-8"))
BASE = "/cursos/matematica-e-estatistica-para-ia/"


class _Doc(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tags = []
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

    def flagged(self, tag, attr):
        return [a for t, a in self.tags if t == tag and attr in a]


def parse(html):
    p = _Doc()
    p.feed(html)
    p.close()
    return p


def text(html):
    return " ".join("".join(parse(html).text).split())


def write_snap(tmp, snap):
    p = Path(tmp) / "snap.json"
    p.write_text(json.dumps(snap, ensure_ascii=False), encoding="utf-8")
    return p


class BuildTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pages = B.build()
        cls.by_slug = {a["slug"]: a for a in SNAP["aulas"]}

    def page(self, slug=None):
        return self.pages["index.html" if slug is None else f"{slug}/index.html"]

    def test_one_page_per_lesson_plus_opening(self):
        self.assertEqual(len(self.pages), 59)
        self.assertEqual(set(self.pages), {"index.html"} | {f"{a['slug']}/index.html" for a in SNAP["aulas"]})

    def test_opening_texts(self):
        t = text(self.page())
        for s in (B.SUB, *B.SOBRE, B.COMECAR, "Sobre o curso", "Por onde começar",
                  "Comece pela aula 01: Pré-Cálculo e Funções para Machine Learning (Parte 1)", "Começar pela aula 01 →",
                  "Todas as aulas", "58 aulas · 7 módulos", "Notebooks do repositório aberto guifav/math-statistics-for-ai, licença MIT.",
                  "Intermediário", "Gratuito", "58 aulas em notebooks"):
            self.assertIn(s, t)
        # Lista lateral: título curto ("(parte 1)") e tempo em faixa ou valor único.
        self.assertIn("01Pré-Cálculo e Funções para Machine Learning (parte 1)3 a 4 h", t)
        self.assertIn("20Classificação em Machine Learning12 h", t)
        self.assertIn("05C · Generative AI", t)
        for titulo, objetivo, seq in B.TRILHAS:
            for s in (titulo, objetivo, seq):
                self.assertIn(s, t)

    def test_opening_head_and_capa(self):
        h = self.page()
        d = parse(h)
        self.assertIn("<title>Matemática e Estatística para IA | Guilherme Favaron</title>", h)
        self.assertEqual([a["content"] for a in d.find("meta", name="description")], [B.DESCRICAO_CURSO])
        self.assertEqual([a["content"] for a in d.find("meta", property="og:description")], [B.DESCRICAO_CURSO])
        self.assertEqual([a["href"] for a in d.find("link", rel="canonical")], ["https://guifav.dev" + BASE])
        img = "https://guifav.dev/assets/cursos/matematica-e-estatistica-para-ia-capa.png"
        self.assertEqual([a["content"] for a in d.find("meta", property="og:image")], [img])
        self.assertEqual([a["content"] for a in d.find("meta", name="twitter:image")], [img])
        capa = d.find("div", id="curso-capa")
        self.assertEqual(len(capa), 1)
        self.assertEqual([a["alt"] for a in d.find("img", src=B.CAPA)], [B.CAPA_ALT])
        self.assertEqual(d.flagged("a", "data-aula-colab"), [])
        self.assertTrue((ROOT / B.CAPA.lstrip("/")).is_file())

    def test_course_ld(self):
        ld = json.loads(parse(self.page()).ld[0])
        self.assertEqual(ld["@type"], "Course")
        self.assertEqual(ld["url"], "https://guifav.dev" + BASE)
        self.assertEqual(ld["description"], B.DESCRICAO_CURSO)
        self.assertEqual(ld["educationalLevel"], "Intermediário")
        self.assertTrue(ld["isAccessibleForFree"])
        self.assertEqual(len(ld["hasPart"]), 58)
        self.assertEqual(ld["hasPart"][4]["url"], "https://guifav.dev" + BASE + "calculo-derivadas/")
        self.assertEqual(ld["hasCourseInstance"]["courseWorkload"], f"PT{sum(a['tempo_h'][0] for a in SNAP['aulas'])}H")

    def test_lesson_page(self):
        a = self.by_slug["calculo-derivadas"]
        h = self.page("calculo-derivadas")
        d = parse(h)
        t = text(h)
        self.assertIn(f"<title>{a['titulo']} | Matemática e Estatística para IA | Guilherme Favaron</title>", h)
        self.assertIn("Aula 05 de 58 · Módulo 00 · Matemática", t)
        self.assertIn(a["titulo"], t)
        self.assertIn("10 a 12 h de estudo", t)
        self.assertIn(f"{a['celulas']} células", t)
        self.assertIn(f"{a['exercicios']} exercícios com solução", t)
        self.assertEqual(a["exercicios"], 3)
        self.assertIn("Notebook da aula", t)
        self.assertIn("0_4_calculo_derivadas.ipynb. " + B.NOTEBOOK_NOTA, t)
        self.assertIn("Arquivo original em github.com/guifav/math-statistics-for-ai", t)
        colab = d.flagged("a", "data-aula-colab")
        gh = d.flagged("a", "data-aula-github")
        self.assertEqual([x["href"] for x in colab], [B.COLAB + a["arquivo"]])
        self.assertEqual([x["href"] for x in gh], ["https://github.com/guifav/math-statistics-for-ai/blob/main/" + a["arquivo"]])
        for x in colab + gh:
            self.assertEqual((x["target"], x["rel"]), ("_blank", "noopener"))
        self.assertIn("Abrir no Google Colab ↗", t)
        self.assertIn("Ver no GitHub", t)
        self.assertIn("Antes desta aula", t)
        self.assertIn("Nesta aula", t)
        self.assertIn(f'<a href="{BASE}pre-calculo-funcoes-ml-parte-2/"><span class="c">0_1</span> Pré-Cálculo', h)
        self.assertIn("← Aula anterior", t)
        self.assertIn("Próxima aula →", t)
        self.assertIn(f'<a class="prev" href="{BASE}algebra-linear-matrizes/">', h)
        self.assertIn(f'<a class="next" href="{BASE}calculo-integrais-series/">', h)
        self.assertEqual([x["href"] for x in d.find("link", rel="canonical")], ["https://guifav.dev" + BASE + "calculo-derivadas/"])
        self.assertEqual(len(d.find("a", aria_current="page")), 1)

    def test_lesson_ld(self):
        a = self.by_slug["calculo-derivadas"]
        ld = json.loads(parse(self.page("calculo-derivadas")).ld[0])
        self.assertEqual(ld["@type"], "LearningResource")
        self.assertEqual(ld["url"], "https://guifav.dev" + BASE + "calculo-derivadas/")
        self.assertEqual(ld["isPartOf"], {"@id": "https://guifav.dev" + BASE + "#curso"})
        self.assertEqual(ld["position"], 5)
        self.assertEqual(ld["timeRequired"], "PT10H")
        self.assertEqual(ld["associatedMedia"]["contentUrl"], "https://raw.githubusercontent.com/guifav/math-statistics-for-ai/main/" + a["arquivo"])
        self.assertEqual(ld["associatedMedia"]["encodingFormat"], "application/x-ipynb+json")
        self.assertNotIn("`", json.dumps(ld["teaches"]))

    def test_first_and_last_lesson_pager_and_prereqs(self):
        first = self.page(SNAP["aulas"][0]["slug"])
        self.assertNotIn("Aula anterior", first)
        self.assertNotIn("Antes desta aula", first)
        self.assertIn("Próxima aula", first)
        last = self.page(SNAP["aulas"][-1]["slug"])
        self.assertIn("Aula anterior", last)
        self.assertNotIn("Próxima aula", last)

    def test_module_prerequisite_links_first_lesson_of_module(self):
        a = self.by_slug["tutorial-from-scratch"]
        self.assertEqual(a["pre"], [{"modulo": "02"}])
        first_02 = next(x for x in SNAP["aulas"] if x["modulo"] == "02")
        self.assertIn(f'<a href="{BASE}{first_02["slug"]}/"><span class="c">Módulo 02</span> Data Science</a>',
                      self.page("tutorial-from-scratch"))
        self.assertIn("Módulo 02 Data Science", text(self.page("tutorial-from-scratch")))

    def test_submodule_label(self):
        self.assertIn("Aula 44 de 58 · Módulo 05C · Generative AI", text(self.page("gans")))

    def test_inline_code_in_topics(self):
        h = self.page("vaes")
        self.assertIn("<code>load_digits</code>", h)
        self.assertNotIn("`", text(h))

    def test_exercise_count_variants(self):
        snap = copy.deepcopy(SNAP)
        snap["aulas"][4]["exercicios"] = 1
        snap["aulas"][5]["exercicios"] = 0
        with tempfile.TemporaryDirectory() as tmp:
            pages = B.build(write_snap(tmp, snap))
        self.assertIn("<span>1 exercício com solução</span>", pages["calculo-derivadas/index.html"])
        self.assertNotIn("exercício", text(pages["calculo-integrais-series/index.html"]).split("Notebook da aula")[0])
        self.assertNotIn("0 exercícios", pages["calculo-integrais-series/index.html"])

    def test_no_course_js_no_iframe_no_youtube(self):
        for k, h in self.pages.items():
            self.assertNotIn("/assets/curso.js", h, k)
            self.assertNotIn("<iframe", h, k)
            self.assertNotIn("i.ytimg.com", h, k)

    def test_shared_parts_and_footer(self):
        idx = (ROOT / "cursos" / "index.html").read_text(encoding="utf-8")
        parts = B.shared_parts(idx)
        for k, h in self.pages.items():
            self.assertEqual(R.FOOTER_RE.findall(h), [R.rodape()], k)
            self.assertIn(parts["nav"], h)
            self.assertIn(parts["scripts"], h)
            self.assertIn(parts["analytics"], h)
        self.assertIn('<li><a href="/cursos/matematica-e-estatistica-para-ia/" hreflang="pt-BR">Matemática e Estatística para IA</a></li>', R.rodape())

    def test_ld_escapes_lt(self):
        snap = copy.deepcopy(SNAP)
        snap["aulas"][0]["titulo"] = "A </script><b>x"
        with tempfile.TemporaryDirectory() as tmp:
            h = B.build(write_snap(tmp, snap))[f"{snap['aulas'][0]['slug']}/index.html"]
        ld = parse(h).ld[0]
        self.assertNotIn("<", ld)
        self.assertEqual(json.loads(ld)["name"], "A </script><b>x")
        self.assertIn("A &lt;/script&gt;&lt;b&gt;x", h)

    def test_description_limit(self):
        self.assertEqual(B.description("Curta."), "Curta.")
        long = "Primeira frase curta. " + "palavra " * 40
        self.assertEqual(B.description(long), "Primeira frase curta.")
        self.assertTrue(B.description("x" * 50 + " " + "y" * 200).endswith("..."))
        self.assertLessEqual(len(B.description("palavra " * 60)), 160)


class ValidateTest(unittest.TestCase):
    def bad(self, mutate, msg):
        snap = copy.deepcopy(SNAP)
        mutate(snap)
        with self.assertRaisesRegex(B.BuildError, msg):
            B.validate(snap)

    def test_valid(self):
        B.validate(copy.deepcopy(SNAP))

    def test_rules(self):
        A = lambda i: (lambda s: s["aulas"][i])  # noqa: E731
        cases = [
            (lambda s: s["aulas"].pop(3), "numeradas de 1 a N"),
            (lambda s: A(1)(s).update(n=9), "numeradas de 1 a N"),
            (lambda s: A(2)(s).update(slug=A(1)(s)["slug"]), "endereço de aula repetido"),
            (lambda s: A(2)(s).update(slug="Calculo"), "endereço inválido na aula 3"),
            (lambda s: A(2)(s).update(slug="a/b"), "endereço inválido na aula 3"),
            (lambda s: A(2)(s).update(arquivo="notebooks/../x.ipynb"), "arquivo inválido na aula 3"),
            (lambda s: A(2)(s).update(arquivo="notebooks/x.ipynb?a=b"), "arquivo inválido na aula 3"),
            (lambda s: A(2)(s).update(arquivo="https://x/notebooks/a.ipynb"), "arquivo inválido na aula 3"),
            (lambda s: A(2)(s).update(modulo="09"), "módulo '09' da aula 3 fora do snapshot"),
            (lambda s: A(2)(s).update(topicos=[]), "aula 3 sem tópicos"),
            (lambda s: A(2)(s).update(pre=[{"aula": A(5)(s)["slug"]}]), "não é uma aula anterior"),
            (lambda s: A(2)(s).update(pre=[{"aula": A(2)(s)["slug"]}]), "não é uma aula anterior"),
            (lambda s: A(2)(s).update(pre=[{"modulo": "09"}]), "pré-requisito de módulo '09' da aula 3 fora do snapshot"),
            (lambda s: A(2)(s).update(pre=[{}]), "pré-requisito da aula 3 precisa ser"),
            (lambda s: A(2)(s).update(pre=[{"aula": A(1)(s)["slug"], "modulo": "00"}]), "pré-requisito da aula 3 precisa ser"),
            (lambda s: A(2)(s).update(pre=[{"outro": "x"}]), "pré-requisito da aula 3 precisa ser"),
            (lambda s: A(2)(s).update(pre=["00"]), "pré-requisito da aula 3 precisa ser"),
            (lambda s: A(2)(s).update(pre=[["aula"]]), "pré-requisito da aula 3 precisa ser"),
            (lambda s: A(57)(s).update(modulo="09"), "módulo '09' da aula 58 fora do snapshot"),
            (lambda s: next(m for m in s["modulos"] if m["id"] == "05A").update(pai="07"),
             "módulo 05A com modulo_pai '07' fora do snapshot"),
            # 05A -> 05B -> 07: 05A vem antes de 05B na lista; o pai inexistente aparece no segundo salto
            (lambda s: [m.update(pai={"05A": "05B", "05B": "07"}[m["id"]]) for m in s["modulos"] if m["id"] in ("05A", "05B")],
             "módulo 05B com modulo_pai '07' fora do snapshot"),
            # ciclo entre módulos sem aula: nenhuma outra regra passa por eles
            (lambda s: s["modulos"].extend([{"id": "05X", "titulo": "X", "pai": "05Y"}, {"id": "05Y", "titulo": "Y", "pai": "05X"}]),
             "ciclo de modulo_pai"),
            (lambda s: A(2)(s).update(pre=[{"modulo": "00"}]), "pré-requisito de módulo '00' da aula 3 precisa estar inteiro antes"),
            (lambda s: A(2)(s).update(pre=[{"modulo": "02"}]), "pré-requisito de módulo '02' da aula 3 precisa estar inteiro antes"),
            (lambda s: A(30)(s).update(pre=[{"modulo": "05"}]), "pré-requisito de módulo '05' da aula 31 precisa estar inteiro antes"),
            (lambda s: s["modulos"].append({"id": "05E", "titulo": "Vazio", "pai": "05"}) or A(57)(s).update(pre=[{"modulo": "05E"}]),
             "pré-requisito de módulo '05E' da aula 58 precisa estar inteiro antes"),
            (lambda s: A(2)(s).update(modulo="01"), "diferente da capa"),
            (lambda s: s["aulas"].append(dict(A(57)(s), n=59, slug="extra")), "diferente da capa"),
        ]
        for mutate, msg in cases:
            with self.subTest(msg=msg):
                self.bad(mutate, msg)

    def test_parent_cycle(self):
        mods = {"05A": {"id": "05A", "pai": "05B"}, "05B": {"id": "05B", "pai": "05A"}}
        with self.assertRaisesRegex(B.BuildError, "ciclo de modulo_pai"):
            B.topo(mods, "05A")
        self.assertEqual(B.cadeia({"05": {"id": "05"}, "05A": {"id": "05A", "pai": "05"}}, "05A"), ["05A", "05"])

    def test_submodule_prerequisite_counts_for_parent(self):
        snap = copy.deepcopy(SNAP)
        last = snap["aulas"][-1]
        last["pre"] = [{"modulo": "05"}, {"modulo": "05C"}]
        B.validate(snap)


class SharedPartsTest(unittest.TestCase):
    def test_missing_part(self):
        idx = (ROOT / "cursos" / "index.html").read_text(encoding="utf-8")
        for needle, what in (('<nav aria-label="Principal">', "menu principal"), ("/assets/site.css?v=", "CSS do site")):
            with self.subTest(what=what):
                with self.assertRaisesRegex(B.BuildError, f"esperado 1 {what}, achei 0"):
                    B.shared_parts(idx.replace(needle, "<x>"))


class MainTest(unittest.TestCase):
    def run_main(self, out, *args, **kw):
        err, so = io.StringIO(), io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(so):
            rc = B.main(list(args), out=out, **kw)
        return rc, so.getvalue(), err.getvalue()

    def test_write_then_check_then_drift(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "curso"
            (out / "velha").mkdir(parents=True)
            (out / "velha" / "index.html").write_text("x")
            rc, so, _ = self.run_main(out)
            self.assertEqual(rc, 0)
            self.assertFalse((out / "velha").exists())
            self.assertEqual([p.name for p in Path(tmp).iterdir()], ["curso"], "sem árvore temporária nem velha sobrando")
            rc, so, _ = self.run_main(out, "--check")
            self.assertEqual((rc, "59 páginas iguais" in so), (0, True))
            (out / "gans" / "index.html").write_text("mexido")
            rc, _, err = self.run_main(out, "--check")
            self.assertEqual(rc, 1)
            self.assertIn("gans/index.html", err)
            (out / "gans" / "index.html").unlink()
            (out / "extra.html").write_text("x")
            rc, _, err = self.run_main(out, "--check")
            self.assertEqual(rc, 1)
            self.assertIn("extra.html", err)

    def test_failed_write_keeps_the_old_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "curso"
            self.assertEqual(self.run_main(out)[0], 0)
            before = {p.relative_to(out).as_posix(): p.read_bytes() for p in out.rglob("*") if p.is_file()}
            real = Path.write_text
            calls = {"n": 0}

            def flaky(path, *a, **k):
                calls["n"] += 1
                if calls["n"] == 6:
                    raise OSError("disco cheio (simulado)")
                return real(path, *a, **k)

            snap = copy.deepcopy(SNAP)
            snap["aulas"][0]["descricao"] = "Outra descrição."
            with mock.patch.object(Path, "write_text", flaky):
                rc, _, err = self.run_main(out, snapshot=write_snap(tmp, snap))
            self.assertEqual(rc, 1)
            self.assertIn("disco cheio (simulado); a árvore anterior ficou como estava", err)
            after = {p.relative_to(out).as_posix(): p.read_bytes() for p in out.rglob("*") if p.is_file()}
            self.assertEqual(after, before)
            self.assertEqual([p.name for p in Path(tmp).iterdir() if p.name.startswith(".curso")], [])

    def test_tree_follows_umask_and_clears_stale_backup(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "curso"
            stale = Path(tmp) / f".curso.velho-{os.getpid()}"
            prev = os.umask(0o022)
            try:
                self.assertEqual(self.run_main(out)[0], 0)
                # Sobra de execução interrompida no caminho do backup, com a árvore já existente: sem a limpeza,
                # o rename da árvore atual para cima de uma pasta não vazia falha.
                stale.mkdir()
                (stale / "x").write_text("x")
                self.assertEqual(self.run_main(out)[0], 0)
            finally:
                os.umask(prev)
            self.assertEqual(out.stat().st_mode & 0o777, 0o755)
            self.assertEqual([p.name for p in Path(tmp).iterdir()], ["curso"])

    def test_failed_write_with_only_the_backup_restores_it(self):
        # Execução anterior interrompida entre os dois renames: a árvore não existe e o backup é a única cópia.
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "curso"
            self.assertEqual(self.run_main(out)[0], 0)
            before = {p.relative_to(out).as_posix(): p.read_bytes() for p in out.rglob("*") if p.is_file()}
            backup = Path(tmp) / f".curso.velho-{os.getpid()}"
            out.rename(backup)
            real = Path.write_text
            calls = {"n": 0}

            def flaky(path, *a, **k):
                calls["n"] += 1
                if calls["n"] == 6:
                    raise OSError("disco cheio (simulado)")
                return real(path, *a, **k)

            with mock.patch.object(Path, "write_text", flaky):
                rc, _, err = self.run_main(out)
            self.assertEqual(rc, 1)
            self.assertIn("a árvore anterior ficou como estava", err)
            after = {p.relative_to(out).as_posix(): p.read_bytes() for p in out.rglob("*") if p.is_file()}
            self.assertEqual(after, before)
            self.assertEqual([p.name for p in Path(tmp).iterdir()], ["curso"])

            # Falha depois de todas as páginas gravadas, na troca: é aqui que uma limpeza antecipada perderia o backup.
            out.rename(backup)
            real_rename = Path.rename

            def rename_fails_on_swap(path, target):
                if path.name.startswith(".curso.novo-"):
                    raise OSError("troca falhou (simulado)")
                return real_rename(path, target)

            with mock.patch.object(Path, "rename", rename_fails_on_swap):
                rc, _, err = self.run_main(out)
            self.assertEqual(rc, 1)
            self.assertIn("troca falhou (simulado)", err)
            after = {p.relative_to(out).as_posix(): p.read_bytes() for p in out.rglob("*") if p.is_file()}
            self.assertEqual(after, before)
            self.assertEqual([p.name for p in Path(tmp).iterdir()], ["curso"])

    def test_check_with_non_utf8_extra_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "curso"
            self.assertEqual(self.run_main(out)[0], 0)
            (out / "lixo.bin").write_bytes(b"\xff\xfe\x00\x01")
            rc, _, err = self.run_main(out, "--check")
            self.assertEqual(rc, 1)
            self.assertIn("lixo.bin", err)

    def test_build_error_returns_1(self):
        snap = copy.deepcopy(SNAP)
        snap["aulas"][0]["topicos"] = []
        with tempfile.TemporaryDirectory() as tmp:
            rc, _, err = self.run_main(Path(tmp) / "o", snapshot=write_snap(tmp, snap))
        self.assertEqual(rc, 1)
        self.assertIn("aula 1 sem tópicos", err)

    def test_committed_pages_match(self):
        rc, so, err = self.run_main(B.OUT, "--check")
        self.assertEqual(rc, 0, err)


if __name__ == "__main__":
    unittest.main()
