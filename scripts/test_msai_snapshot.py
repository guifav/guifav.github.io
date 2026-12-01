#!/usr/bin/env python3
"""Testes do scripts/msai_snapshot.py (issue #246): snapshot do curso a partir do repositório num commit."""
import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import msai_snapshot as S  # noqa: E402

SHA = "a" * 40
ARQ1 = "notebooks/00-matematica/0_1_pre_calculo_parte1.ipynb"
ARQ2 = "notebooks/00-matematica/0_2_vetores.ipynb"
ARQ3 = "notebooks/01-estatistica/1_1_descritiva.ipynb"


def md(text, tags=None):
    c = {"cell_type": "markdown", "metadata": {}, "source": text.splitlines(keepends=True)}
    if tags:
        c["metadata"]["tags"] = tags
    return c


def code(text, tags=None):
    c = {"cell_type": "code", "metadata": {}, "source": [text], "outputs": [], "execution_count": None}
    if tags:
        c["metadata"]["tags"] = tags
    return c


def head(arquivo, titulo="Título da Aula", desc="Assunto da aula."):
    return md(f"<!-- notebook-header -->\n# {titulo}\n\n**Módulo:** 00 - Matemática  \n"
              f"**Tipo:** Aula  \n**Descrição:** {desc}\n\n"
              f"[![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)]({S.COLAB}{arquivo})")


def notebook(arquivo, body=None, **kw):
    cells = [head(arquivo, **kw)] + (body if body is not None else [md("## 1. Primeiro tópico\n\ntexto"), md("## 2. Segundo\n")])
    return {"cells": cells, "metadata": {}, "nbformat": 4, "nbformat_minor": 5}


def catalog(entries=None, modulos=None):
    return {
        "versao": 1,
        "modulos": modulos if modulos is not None else [
            {"id": "00", "titulo": "Matemática", "pasta": "notebooks/00-matematica"},
            {"id": "01", "titulo": "Estatística", "pasta": "notebooks/01-estatistica"},
        ],
        "notebooks": entries if entries is not None else [
            {"arquivo": ARQ1, "modulo": "00", "tempo_estimado_horas": [4, 6], "tempo_origem": "notebook",
             "pre_requisitos": [], "pre_requisitos_origem": "notebook"},
            {"arquivo": ARQ2, "modulo": "00", "tempo_estimado_horas": [6, 6], "tempo_origem": "estimativa",
             "pre_requisitos": ["0_1_pre_calculo_parte1"], "pre_requisitos_origem": "sequencia"},
            {"arquivo": ARQ3, "modulo": "01", "tempo_estimado_horas": [8, 10], "tempo_origem": "notebook",
             "pre_requisitos": ["00", "0_2_vetores"], "pre_requisitos_origem": "notebook"},
        ],
    }


class Repo:
    def __init__(self):
        self.files: dict = {S.CATALOGO: catalog(), ARQ1: notebook(ARQ1), ARQ2: notebook(ARQ2), ARQ3: notebook(ARQ3)}

    def read(self, path):
        v = self.files[path]
        return v if isinstance(v, bytes) else json.dumps(v).encode()

    def snap(self):
        return S.build_snapshot(self.read, SHA)


class SlugTest(unittest.TestCase):
    def test_slug_drops_code_and_hyphenates(self):
        self.assertEqual(S.slug_of("0_4_calculo_derivadas"), "calculo-derivadas")
        self.assertEqual(S.slug_of("5B_6_rag_aplicacoes_llm_parte1"), "rag-aplicacoes-llm-parte-1")
        self.assertEqual(S.slug_of("5C_1_gans"), "gans")
        self.assertEqual(S.code_of("5D_3_ml_series_temporais_parte2"), "5D_3")

    def test_slug_rejects_names_out_of_pattern(self):
        for stem in ("calculo", "0_4", "0_4_Calculo", "7_1_x", "0_4_calculo-derivadas", "0_4_"):
            with self.subTest(stem=stem):
                with self.assertRaisesRegex(S.SnapshotError, "fora do padrão"):
                    S.slug_of(stem)
                with self.assertRaisesRegex(S.SnapshotError, "fora do padrão"):
                    S.code_of(stem)


class SnapshotTest(unittest.TestCase):
    def setUp(self):
        self.r = Repo()

    def test_shape(self):
        s = self.r.snap()
        self.assertEqual(s["fonte"], {"repositorio": "guifav/math-statistics-for-ai", "commit": SHA})
        self.assertEqual(s["modulos"], [{"id": "00", "titulo": "Matemática"}, {"id": "01", "titulo": "Estatística"}])
        self.assertEqual([a["n"] for a in s["aulas"]], [1, 2, 3])
        a = s["aulas"][2]
        self.assertEqual(a["slug"], "descritiva")
        self.assertEqual(a["codigo"], "1_1")
        self.assertEqual(a["titulo"], "Título da Aula")
        self.assertEqual(a["descricao"], "Assunto da aula.")
        self.assertEqual(a["tempo_h"], [8, 10])
        self.assertEqual(a["pre"], [{"modulo": "00"}, {"aula": "vetores"}])
        self.assertEqual(a["celulas"], 3)
        self.assertEqual(a["topicos"], ["Primeiro tópico", "Segundo"])

    def test_submodule_keeps_parent(self):
        self.r.files[S.CATALOGO]["modulos"].append({"id": "05", "titulo": "Domínios", "pasta": "notebooks/05"})
        self.r.files[S.CATALOGO]["modulos"].append({"id": "05A", "titulo": "Visão", "pasta": "notebooks/05/05A", "modulo_pai": "05"})
        self.assertEqual(self.r.snap()["modulos"][-1], {"id": "05A", "titulo": "Visão", "pai": "05"})

    def test_commit_must_be_full_sha(self):
        for bad in ("abc123", "A" * 40, "a" * 39, ""):
            with self.subTest(sha=bad):
                with self.assertRaisesRegex(S.SnapshotError, "40 hex"):
                    S.build_snapshot(self.r.read, bad)

    def test_exercises_count_solution_cells_only(self):
        body = [md("## 1. Tópico"), md("### Exercício 1", ["exercise"]), code("# esboço", ["exercise"]),
                code("# solução 1", ["solution"]), md("### Exercício 2", ["exercise"]), code("# solução 2", ["solution"])]
        self.r.files[ARQ1] = notebook(ARQ1, body)
        self.assertEqual(self.r.snap()["aulas"][0]["exercicios"], 2)

    def test_duplicate_slug(self):
        cat = self.r.files[S.CATALOGO]
        dup = "notebooks/01-estatistica/1_2_vetores.ipynb"
        cat["notebooks"][2]["arquivo"] = dup
        self.r.files[dup] = notebook(dup)
        with self.assertRaisesRegex(S.SnapshotError, "endereço 'vetores' repetido"):
            self.r.snap()

    def test_prerequisite_must_be_earlier_lesson_or_module(self):
        cat = self.r.files[S.CATALOGO]
        for bad in (["1_1_descritiva"], ["99"], ["0_2_vetores_x"]):
            with self.subTest(pre=bad):
                cat["notebooks"][1]["pre_requisitos"] = bad
                with self.assertRaisesRegex(S.SnapshotError, "não é aula anterior nem módulo"):
                    self.r.snap()

    def test_module_prerequisite_must_be_entirely_before(self):
        cat = self.r.files[S.CATALOGO]
        cat["notebooks"][1]["pre_requisitos"] = ["00"]  # a aula 2 é do próprio módulo 00, ainda não concluído
        with self.assertRaisesRegex(S.SnapshotError, "pré-requisito de módulo '00' precisa estar inteiro antes"):
            self.r.snap()
        cat["notebooks"][1]["pre_requisitos"] = ["01"]  # módulo futuro
        with self.assertRaisesRegex(S.SnapshotError, "pré-requisito de módulo '01' precisa estar inteiro antes"):
            self.r.snap()
        cat["modulos"].append({"id": "02", "titulo": "Vazio", "pasta": "notebooks/02"})
        cat["notebooks"][1]["pre_requisitos"] = ["02"]  # módulo sem aula
        with self.assertRaisesRegex(S.SnapshotError, "pré-requisito de módulo '02' precisa estar inteiro antes"):
            self.r.snap()

    def test_submodule_counts_for_parent(self):
        cat = self.r.files[S.CATALOGO]
        cat["modulos"].insert(1, {"id": "00A", "titulo": "Sub", "pasta": "notebooks/00/00A", "modulo_pai": "00"})
        cat["notebooks"][1]["modulo"] = "00A"
        self.assertEqual(self.r.snap()["aulas"][2]["pre"], [{"modulo": "00"}, {"aula": "vetores"}])
        cat["notebooks"][2]["modulo"] = "00A"  # agora a aula 3 está dentro do 00 que ela pede
        with self.assertRaisesRegex(S.SnapshotError, "pré-requisito de módulo '00' precisa estar inteiro antes"):
            self.r.snap()

    def test_tempo_rules(self):
        cat = self.r.files[S.CATALOGO]
        for bad in ([4], [4, 6, 8], [6, 4], [0, 2], [4.0, 6], ["4", 6], [True, 2], None):
            with self.subTest(tempo=bad):
                cat["notebooks"][0]["tempo_estimado_horas"] = bad
                with self.assertRaisesRegex(S.SnapshotError, "tempo_estimado_horas inválido"):
                    self.r.snap()

    def test_module_rules(self):
        cases = [
            ([{"id": "00", "titulo": "A"}, {"id": "00", "titulo": "B"}], "id de módulo inválido ou repetido"),
            ([{"id": "7", "titulo": "A"}], "id de módulo inválido ou repetido"),
            ([{"id": "00", "titulo": " "}], "módulo 00 sem título"),
            ([{"id": "05A", "titulo": "A", "modulo_pai": "05"}], "modulo_pai '05' que não vem antes"),
        ]
        for modulos, msg in cases:
            with self.subTest(msg=msg):
                self.r.files[S.CATALOGO] = catalog(modulos=modulos)
                with self.assertRaisesRegex(S.SnapshotError, msg):
                    self.r.snap()

    def test_entry_module_must_exist(self):
        self.r.files[S.CATALOGO]["notebooks"][0]["modulo"] = "02"
        with self.assertRaisesRegex(S.SnapshotError, "módulo '02' fora de 'modulos'"):
            self.r.snap()

    def test_arquivo_rules(self):
        for bad in ("outros/0_1_x.ipynb", "notebooks/0_1_x.py", None):
            with self.subTest(arquivo=bad):
                self.r.files[S.CATALOGO]["notebooks"][0]["arquivo"] = bad
                with self.assertRaisesRegex(S.SnapshotError, "arquivo inválido"):
                    self.r.snap()

    def test_catalog_errors(self):
        del self.r.files[S.CATALOGO]
        with self.assertRaisesRegex(S.SnapshotError, "catalogo.json ausente"):
            self.r.snap()
        self.r.files[S.CATALOGO] = b"{ nao"
        with self.assertRaisesRegex(S.SnapshotError, "JSON inválido"):
            self.r.snap()
        for bad in ([], {"modulos": {}, "notebooks": []}, {"modulos": [], "notebooks": None}):
            self.r.files[S.CATALOGO] = bad
            with self.assertRaisesRegex(S.SnapshotError, "precisa de 'modulos' e 'notebooks' em lista"):
                self.r.snap()
        self.r.files[S.CATALOGO] = catalog(entries=[])
        with self.assertRaisesRegex(S.SnapshotError, "nenhuma aula"):
            self.r.snap()

    def test_notebook_missing_or_invalid(self):
        del self.r.files[ARQ2]
        with self.assertRaisesRegex(S.SnapshotError, "0_2_vetores.ipynb ausente no commit"):
            self.r.snap()
        self.r.files[ARQ2] = b"nao e json"
        with self.assertRaisesRegex(S.SnapshotError, "0_2_vetores.ipynb: JSON inválido"):
            self.r.snap()


class HeaderTest(unittest.TestCase):
    def test_valid(self):
        self.assertEqual(S.header(notebook(ARQ1, titulo="Cálculo  I", desc="Limites  e derivadas."), ARQ1),
                         ("Cálculo I", "Limites e derivadas."))

    def test_rules(self):
        good = notebook(ARQ1)["cells"][0]["source"]
        text = "".join(good)
        cases = [
            ([], "primeira célula precisa ser o cabeçalho"),
            ([code(text)], "primeira célula precisa ser o cabeçalho"),
            ([md(text.replace(S.HEADER_MARK, ""))], "cabeçalho sem"),
            ([md(text.replace("# Título da Aula", "Título"))], "um '# título', tem 0"),
            ([md(text + "\n# Outro título")], "um '# título', tem 2"),
            ([md(text.replace("**Descrição:**", "**Resumo:**"))], r"\*\*Descrição:\*\*, tem 0"),
            ([md(text + "\n**Descrição:** Outra descrição.")], r"\*\*Descrição:\*\*, tem 2"),
            ([md(text.replace(S.COLAB + ARQ1, S.COLAB + ARQ2))], "selo do Colab precisa apontar"),
            ([md(text.replace("blob/main/", "blob/dev/"))], "selo do Colab precisa apontar"),
            ([md(text + f"\n[![Colab](x)]({S.COLAB}{ARQ1})")], "selo do Colab precisa apontar"),
        ]
        for cells, msg in cases:
            with self.subTest(msg=msg):
                with self.assertRaisesRegex(S.SnapshotError, msg):
                    S.header({"cells": cells}, ARQ1)


class TopicsTest(unittest.TestCase):
    def t(self, body):
        return S.topics(notebook(ARQ1, body), ARQ1)

    def test_index_list_wins(self):
        body = [md("# Aula\n\n## Índice\n\n1. Introdução e Motivação\n2. Limites\n3. Exercícios Práticos\n4. Resumo e Conexões\n\n## Próxima seção\n5. fora"),
                md("## 1. Introdução\n"), md("## 2. Outra coisa")]
        self.assertEqual(self.t(body), ["Introdução e Motivação", "Limites"])

    def test_index_part_header(self):
        body = [md("## Índice (Parte 2)\n\n7. Funções Logarítmicas\n8. Sigmoid")]
        self.assertEqual(self.t(body), ["Funções Logarítmicas", "Sigmoid"])

    def test_index_beyond_sixth_cell_is_not_used(self):
        body = [md("x")] * 6 + [md("## Índice\n\n1. Do índice"), md("## 1. Do título")]
        self.assertEqual(self.t(body), ["Do título"])

    def test_numbered_headings_without_index(self):
        body = [md("## Pré-requisitos e Fio Narrativo"), md("## Intuição: por que vetores?"), md('## <a id="s1"></a>1. Vetores em ML\n'),
                md("## 2. Produto [Interno](#x)"), md("## 9. Exercícios Práticos"), md("## 10. Erros Comuns e Armadilhas"),
                md("## 11. Resumo e Conexões"), md("## 12. Soluções (Self-contained)"), md("## 13. Melhores Práticas e Resumo"),
                md("## Próximos Passos"), md("### 3. Subtítulo não conta")]
        self.assertEqual(self.t(body), ["Vetores em ML", "Produto Interno"])

    def test_unnumbered_when_numbered_all_filtered(self):
        body = [md("## 11. Resumo e Próximos Passos"), md("## Prática 1 - Lag Features"), md("## Hierarquia de Métodos"),
                md("## Próximos Passos"), md("## Visão Geral"), md("## Objetivo"), md("## Conteúdo"), md("## Mapa de Aprendizado"),
                md("## Continuação do Conteúdo")]
        self.assertEqual(self.t(body), ["Prática 1 - Lag Features", "Hierarquia de Métodos"])

    def test_header_cell_headings_are_ignored(self):
        nb = notebook(ARQ1, [md("## 1. Real")])
        nb["cells"][0]["source"].append("\n## 9. Do cabeçalho")
        self.assertEqual(S.topics(nb, ARQ1), ["Real"])

    def test_no_topic_is_an_error(self):
        for body in ([], [md("## Resumo")], [md("texto sem título")], [md("## Índice\n\n1. Exercícios\n2. Resumo")]):
            with self.subTest(body=body):
                with self.assertRaisesRegex(S.SnapshotError, "aula sem tópico"):
                    self.t(body)

    def test_inline_cleanup(self):
        self.assertEqual(S.clean_inline("$\\beta$-VAE e **ELBO** `nn.Module`", "x"), "β-VAE e ELBO `nn.Module`")
        self.assertEqual(S.clean_inline("Imagem $\\leftrightarrow$ Texto", "x"), "Imagem ↔ Texto")
        self.assertEqual(S.clean_inline('<a id="s2"></a>Produto [interno](#p) e <A NAME="x"> </a>norma', "x"), "Produto interno e norma")
        self.assertEqual(S.clean_inline("$\\lambda$ e $\\alpha$ e $\\sigma$", "x"), "λ e α e σ")
        for bad in ("$\\frac{a}{b}$", "$x^2$", "$x_i$", "$\\betax$", "custa $5"):
            with self.subTest(bad=bad):
                with self.assertRaisesRegex(S.SnapshotError, "LaTeX sem tradução|'\\$' sem par"):
                    S.clean_inline(bad, "x")


class MainTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.repo = Path(self.tmp.name) / "repo"
        self.repo.mkdir()
        r = Repo()
        for path in (S.CATALOGO, ARQ1, ARQ2, ARQ3):
            p = self.repo / path
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(r.read(path))
        g = ["git", "-C", str(self.repo), "-c", "user.name=t", "-c", "user.email=t@t"]
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True)
        subprocess.run(g + ["add", "."], check=True)
        subprocess.run(g + ["commit", "-q", "-m", "x"], check=True)
        self.sha = subprocess.run(g + ["rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()
        self.out = Path(self.tmp.name) / "out.json"

    def run_main(self, *args):
        err, out = io.StringIO(), io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(out):
            rc = S.main(["--repo", str(self.repo), "--out", str(self.out), *args])
        return rc, out.getvalue(), err.getvalue()

    def test_writes_reads_from_commit_and_is_idempotent(self):
        (self.repo / ARQ1).write_text("lixo não commitado")  # lê do commit, não da árvore
        rc, out, _ = self.run_main("--commit", self.sha)
        self.assertEqual(rc, 0)
        self.assertIn("gravado", out)
        snap = json.loads(self.out.read_text(encoding="utf-8"))
        self.assertEqual(snap["fonte"]["commit"], self.sha)
        self.assertEqual(len(snap["aulas"]), 3)
        rc, out, _ = self.run_main("--commit", self.sha)
        self.assertEqual(rc, 0)
        self.assertIn("já está igual", out)

    def test_failed_write_keeps_old_file(self):
        self.out.write_text("antigo", encoding="utf-8")
        real = __import__("os").fdopen

        class Broken:
            def __init__(self, f):
                self.f = f

            def __enter__(self):
                return self

            def __exit__(self, *a):
                self.f.close()

            def write(self, text):
                self.f.write(text[:10])
                raise OSError("disco cheio (simulado)")

        with unittest.mock.patch.object(S.os, "fdopen", lambda *a, **k: Broken(real(*a, **k))):
            with self.assertRaisesRegex(OSError, "disco cheio"):
                self.run_main("--commit", self.sha)
        self.assertEqual(self.out.read_text(encoding="utf-8"), "antigo")
        self.assertEqual([p.name for p in self.out.parent.iterdir() if p.name.startswith(".out.json")], [])

    def test_error_keeps_old_file(self):
        self.out.write_text("antigo", encoding="utf-8")
        rc, _, err = self.run_main("--commit", "b" * 40)
        self.assertEqual(rc, 1)
        self.assertIn(f"notebooks/catalogo.json ausente no commit {'b' * 40}; nada foi gravado", err)
        self.assertEqual(self.out.read_text(encoding="utf-8"), "antigo")


class RealSnapshotTest(unittest.TestCase):
    """O snapshot commitado tem o formato que o gerador espera (58 aulas, commit pinado)."""

    def test_committed(self):
        snap = json.loads(S.SNAPSHOT.read_text(encoding="utf-8"))
        self.assertRegex(snap["fonte"]["commit"], r"^[0-9a-f]{40}$")
        self.assertEqual(snap["fonte"]["repositorio"], S.REPO)
        self.assertEqual(len(snap["aulas"]), 58)
        self.assertEqual(S.render(snap), S.SNAPSHOT.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
