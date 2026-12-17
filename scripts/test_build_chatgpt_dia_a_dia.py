"""Testes de geração das páginas de texto, #306."""
import copy
import json
import unittest
from html import unescape
import re

import build_chatgpt_dia_a_dia as curso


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
