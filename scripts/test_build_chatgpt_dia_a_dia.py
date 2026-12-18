"""Testes de geração das páginas de texto, #306."""
import copy
import json
import unittest
from html import unescape
import re

import build_chatgpt_dia_a_dia as curso


AVISO = ("Em 11 de dezembro de 2026, a OpenAI desativou os GPTs personalizados na maioria das contas. "
         "Estou refazendo as aulas desta semana para ensinar como fazer esses exercícios com os recursos atuais do ChatGPT.")


class TestCurso(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.program = json.loads(curso.DATA.with_suffix(".json").read_text())
        cls.pages = curso.build(cls.program)

    def test_dias_e_textos(self):
        landing = self.pages["index.html"]
        days = [d for week in self.program["weeks"] for d in week["days"]]
        self.assertEqual(len(days), 31)
        for n, day in enumerate(days, 1):
            self.assertEqual(day["aula"], n)
            self.assertIn('href="' + curso.path(day) + '"', landing)
            page = self.pages["dia/" + day["id"] + "/index.html"]
            self.assertIn('data-curso-texto', page)
            self.assertIn('data-marcar="' + str(n) + '"', page)
            self.assertNotIn('/assets/curso.js', page)
            self.assertIn('rel="canonical" href="' + curso.SITE + curso.path(day) + '"', page)
            self.assertEqual(page.count("<details>"), len(day.get("explainers", [])))
            text = unescape(re.sub(r"<[^>]*>", "", re.sub(
                r'<input data-slot="(\w+)"[^>]*>', lambda m: "{{" + m[1] + "}}", page)))
            self.verify_text(day, text)

    def test_aviso_unico_antes_dos_exercicios_apenas_nos_dias_15_a_21(self):
        days = {f'dia/{d["id"]}/index.html': d for d in self.program["weeks"][2]["days"]}
        self.assertEqual(set(days), {f"dia/week-3-day-{n}/index.html" for n in range(15, 22)})
        notice = f'<aside class="dica warning" aria-label="Aviso da semana"><p>{AVISO}</p></aside>'
        for path, page in self.pages.items():
            with self.subTest(path=path):
                self.assertEqual(page.count(AVISO), int(path in days))
                self.assertEqual(page.count('aria-label="Aviso da semana"'), int(path in days))
                if path in days:
                    first = curso.block(days[path]["blocks"][0])
                    self.assertIn(f"</header>\n{notice}\n{first}", page)

    def test_aviso_vem_do_json_da_semana(self):
        modified = copy.deepcopy(self.program)
        self.assertEqual([w["id"] for w in modified["weeks"] if "notice" in w], ["week-3"])
        self.assertEqual(modified["weeks"][2]["notice"], AVISO)
        modified["weeks"][2]["notice"] = "Aulas & exercícios"
        pages = curso.build(modified)
        for path, page in self.pages.items():
            with self.subTest(path=path):
                self.assertEqual(pages[path], page.replace(AVISO, "Aulas &amp; exercícios"))

    def test_rejeita_html_no_aviso(self):
        modified = copy.deepcopy(self.program)
        modified["weeks"][2]["notice"] = "<script>alert(1)</script>"
        with self.assertRaisesRegex(ValueError, "Marcação desconhecida"):
            curso.build(modified)

    def verify_text(self, value, text):
        if isinstance(value, dict):
            for k, v in value.items():
                if k not in {"id", "type", "os", "variant", "tracks", "slots"}:
                    self.verify_text(v, text)
        elif isinstance(value, list):
            for v in value:
                self.verify_text(v, text)
        elif isinstance(value, str):
            self.assertIn(value.replace("**", ""), text)

    def test_rejeita_bloco_campo_e_marcacao_desconhecidos(self):
        for invalid in [{"type":"novo"}, {"type":"paragraph", "content":"**sem fechamento"},
                        {"type":"prompt-fillable", "label":"teste", "body":"{{empresa}}"},
                        {"type":"paragraph", "content":"[link](https://example.org)"},
                        {"type":"paragraph", "content":"<script>"},
                        {"type":"paragraph", "content":"__texto com espaços__"},
                        {"type":"paragraph", "content":"__linha 1\nlinha 2__"},
                        {"type":"paragraph", "content":"_itálico sem suporte_"},
                        {"type":"paragraph", "content":"texto", "extra":"ignorado"}]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                curso.block(invalid)
        modified = copy.deepcopy(self.program)
        modified["weeks"][0]["days"][0]["aula"] = 0
        with self.assertRaises(ValueError):
            curso.build(modified)

    def test_paginas_de_curso_carregam_o_login_atual(self):
        for path, page in self.pages.items():
            if path == "index.html" or path.startswith("dia/"):
                self.assertIn("data-curso-texto", page)
                self.assertIn(curso.asset("track.js"), page)

    def test_paginas_assinadas_sem_rastreadores(self):
        for action in ("confirmar", "unsubscribe"):
            page = self.pages[action + "/index.html"]
            self.assertNotRegex(page.lower(), r"googletagmanager|gtag\(|clarity|track\.js|analytics|auth\.js")
            self.assertIn('name="referrer" content="no-referrer"', page)
            self.assertIn('name="robots" content="noindex, nofollow"', page)
            self.assertEqual(page.count('<script'), 1)

    def test_sandbox_e_indexacao(self):
        self.assertEqual(len(curso.SANDBOX), 7)
        for path, page in self.pages.items():
            if path == "index.html" or path.startswith("dia/"):
                self.assertNotIn('name="robots" content="noindex', page)
            elif path.endswith(".html"):
                self.assertIn('name="robots" content="noindex', page)
        for name, contents in curso.SANDBOX.items():
            self.assertEqual(self.pages["sandbox/" + name], contents)


if __name__ == "__main__":
    unittest.main()
