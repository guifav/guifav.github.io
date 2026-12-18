"""Testes de geração das páginas de texto, #306."""
import copy
import json
import unittest
from unittest.mock import patch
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
        cls.days = [d for week in cls.program["weeks"] for d in week["days"]]

    def article(self, n):
        page = self.pages[f'dia/{self.days[n]["id"]}/index.html']
        return page.split('<article class="dia">')[1].split('</article>')[0]

    def test_dias_e_textos(self):
        landing = self.pages["index.html"]
        self.assertEqual(len(self.days), 31)
        self.assertEqual(re.findall(r'data-aula="(\d+)"', landing), [str(n) for n in range(1, 32)])
        ids = " ".join(day["id"] for day in self.days)
        self.assertIn(f'data-dias="{ids}"', landing)
        for n, day in enumerate(self.days, 1):
            self.assertEqual(day["aula"], n)
            self.assertIn('href="' + curso.path(day) + '"', landing)
            page = self.pages["dia/" + day["id"] + "/index.html"]
            self.assertIn(f'data-dias="{ids}"', page)
            self.assertIn('data-curso-texto', page)
            self.assertIn('data-marcar="' + str(n) + '"', page)
            self.assertNotIn('/assets/curso.js', page)
            self.assertIn('rel="canonical" href="' + curso.SITE + curso.path(day) + '"', page)
            self.assertEqual(page.count("<details>"), len(day.get("explainers", [])))
            article = self.article(n - 1)
            text = unescape(re.sub(r"<[^>]*>", "", re.sub(
                r'<input data-slot="(\w+)"[^>]*>', lambda m: "{{" + m[1] + "}}", article)))
            self.verify_text(day, text, article)
            # Verifica a ordem e o texto inclusive de prompts, avisos e abas.
            rendered = article.split("</header>\n")[1].split('\n<section class="resumo">')[0]
            if rendered.startswith('<aside class="dica warning" aria-label="Aviso da semana">'):
                rendered = rendered.split("</aside>\n", 1)[1]
            self.assertEqual(rendered, "\n".join(curso.block(b) for b in day["blocks"]), day["id"])

    def test_promessa_nos_cards_e_na_traducao(self):
        home = (curso.ROOT / "index.html").read_text()
        catalog = (curso.ROOT / "cursos/index.html").read_text()
        en = json.loads(re.search(r'<script[^>]+id="i18n-en">(.*?)</script>', home, re.S)[1])
        for name, html in (("home", home), ("catálogo", catalog)):
            with self.subTest(name=name):
                card, = [a for a in re.findall(r"<article\b.*?</article>", html, re.S)
                         if f'href="{curso.BASE}"' in a]
                if name == "home":
                    self.assertIn('<p data-i18n="course_chatgpt_d">', card)
                self.assertEqual(re.search(r"<p\b[^>]*>(.*?)</p>", card, re.S)[1],
                                 "Aprenda a usar o ChatGPT para preparar reuniões, escrever emails e analisar documentos. "
                                 "São 31 aulas gratuitas em texto, com exercícios e arquivos de exemplo. "
                                 "Você pode ler tudo sem cadastro.")
        self.assertEqual(en["course_chatgpt_d"],
                         "Learn to use ChatGPT to prepare for meetings, write emails and analyze documents. "
                         "All 31 text lessons are free, with exercises and sample files. "
                         "You can read them in Portuguese without signing up.")

    def test_abertura_e_requisitos_antes_das_aulas(self):
        landing = self.pages["index.html"]
        opening = ("São 31 aulas gratuitas em texto. Você pode começar sem cadastro e entrar depois "
                   "para salvar seu progresso em outros aparelhos.")
        self.assertEqual(self.program["tagline"], opening)
        self.assertIn(f'<h1>{curso.NAME}</h1><p>{opening}</p>', landing)
        self.assertNotRegex(landing, r'Claude|Gemini|Copilot|qualquer ferramenta|ChatGPT gratuito|US\$|R\$')
        sections = re.findall(r'<section class="semana">(.*?)</section>', landing, re.S)
        self.assertEqual(len(sections), 4)
        for section, week, expected in zip(sections, self.program["weeks"], [
            "Comece no navegador. Para os exercícios dos Dias 6 e 7, use um computador com o aplicativo do ChatGPT.",
            "Use uma conta do ChatGPT para praticar com projetos e memória. As opções disponíveis dependem "
            "do seu plano e das permissões da sua organização.",
            "Estou atualizando os exercícios sobre GPTs personalizados. A OpenAI desativou esse recurso "
            "na maioria das contas em dezembro de 2026.",
            "Use um computador com o Codex e reserve uma pasta só para as atividades do curso.",
        ]):
            before = section.split("<ol>")[0]
            self.assertIn(week["weekLabel"], before)
            self.assertIn(week["theme"], before)
            self.assertEqual(week["requirements"], expected)
            self.assertIn(expected, before)

    def test_requisitos_vem_do_json_e_rejeitam_marcacao(self):
        modified = copy.deepcopy(self.program)
        for week in modified["weeks"]:
            self.assertIn("requirements", week.keys())
            week["requirements"] = "Teste & " + week["id"]
        pages = curso.build(modified)
        for week in modified["weeks"]:
            self.assertEqual(pages["index.html"].count("Teste &amp; " + week["id"]), 1)
        modified["weeks"][0]["requirements"] = "<b>teste</b>"
        with self.assertRaisesRegex(ValueError, "Marcação desconhecida"):
            curso.build(modified)

    def test_aviso_unico_antes_dos_exercicios_apenas_nos_dias_15_a_21(self):
        days = {f'dia/{d["id"]}/index.html': d for d in self.program["weeks"][2]["days"]}
        self.assertEqual(set(days), {f"dia/week-3-day-{n}/index.html" for n in range(15, 22)})
        notice = f'<aside class="dica warning" aria-label="Aviso da semana"><p>{AVISO}</p></aside>'
        for path, page in self.pages.items():
            if not path.startswith("dia/"):
                continue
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

    def test_privacidade_antes_da_atividade(self):
        for days, title, detail, activity in [
            ([6], "Antes de compartilhar uma tela", "senhas e códigos de acesso", "Tire um screenshot"),
            ([7, 22], "Antes de abrir uma pasta no Codex", "enviar à OpenAI trechos", "<ol>"),
            ([9, 15, 18, 19, 20, 21], "Antes de usar exemplos da sua equipe", "Mesmo com um apelido", "<ol>"),
            ([10], "Antes de usar exemplos da sua equipe", "Mesmo com um apelido", curso.BASE + "sandbox/"),
            ([14], "Antes de usar exemplos da sua equipe", "Mesmo com um apelido", 'class="prompt"'),
            ([12], "Antes de usar a memória", "outras conversas", "<ol>"),
            ([13], "Antes de conectar uma conta", "não limita as permissões da conexão", "<ol>"),
            ([11, 16, 17, 28, 30], "Antes de analisar arquivos", "exemplo do curso", "<ol>"),
            ([22], "Antes de analisar arquivos", "exemplo do curso", "sobre-mim.md"),
            (range(23, 27), "Antes de analisar arquivos", "exemplo do curso", curso.BASE + "sandbox/"),
            ([21], "Antes de apresentar o resultado", "nomes dos arquivos", "Separe o pedido"),
            ([27], "Antes de apresentar o resultado", "nomes dos arquivos", "<ol>"),
            ([29], "Antes de apresentar o resultado", "nomes dos arquivos", "demonstração do Dia 27"),
            ([30], "Antes de apresentar o resultado", "nomes dos arquivos", "uma-pagina-publica.md"),
        ]:
            for n in days:
                with self.subTest(day=n, title=title):
                    article = self.article(n)
                    notice = f'<aside class="dica warning"><h3>{title}</h3>'
                    self.assertEqual(article.count(notice), 1)
                    body = article.split(notice)[1].split("</aside>")[0]
                    self.assertIn(detail, body)
                    self.assertIn(activity, article)
                    self.assertLess(article.index("</aside>", article.index(notice)), article.index(activity))

    def test_prompt_de_compartilhamento_do_dia_30(self):
        prompts = re.findall(
            r'<h3>Cole no Codex se for compartilhar</h3><div class="prompt-body">(.*?)</div>',
            self.article(30), re.S,
        )
        self.assertEqual(prompts, [
            "Leia só uma-pagina.md. Escreva uma-pagina-publica.md com o objetivo, o pedido e o resultado "
            "de um exercício fictício do curso. Omita os nomes dos personagens fictícios, como Lia ou Pedro, "
            "e continue o exercício. Se encontrar dados internos, informações que identifiquem uma pessoa real "
            "ou tiver dúvida sobre a origem de um exemplo, pare e indique qual parte preciso rever sem reproduzir os dados."
        ])

    def test_aviso_fixo_no_resultado_do_dia_0_sem_respostas(self):
        notice = ("Confira as regras da sua organização antes de usar IA. Se tiver dúvida ou se o uso for proibido, "
                  "leia as aulas sem enviar nada. Para praticar, use só exemplos fictícios e uma ferramenta autorizada.")
        article = self.article(0)
        result = article.split('<div id="resultado" tabindex="-1" hidden>')[1].split('</div>')[0]
        self.assertEqual(article.count(notice), 1)
        self.assertIn(f'<p>{notice}</p><p data-hint=', result)

        # Na recarga não há respostas. O aviso deve sobreviver mesmo sem as dicas e as trilhas.
        fixed = re.sub(r'<section data-result="[^"]+" hidden>.*?</section>|<p data-hint="[^"]+" hidden>.*?</p>',
                       "", result, flags=re.S)
        self.assertEqual(fixed.split("<button", 1)[0], f"<p>{notice}</p>")

    def test_aviso_fixo_vem_do_json_e_escapa_html(self):
        with patch.dict(curso.DIAG, safetyNotice="Teste <IA> & regras"):
            self.assertIn("<p>Teste &lt;IA&gt; &amp; regras</p>", curso.diagnostic())

    def test_dicas_de_privacidade_no_resultado_do_dia_0(self):
        article = self.article(0)
        tools = article.split('<select name="tools" required>')[1].split('</select>')[0]
        result = article.split('<div id="resultado" tabindex="-1" hidden>')[1].split('</div>')[0]
        for key, guidance in {
            "forbidden": "Só use IA se sua organização autorizar",
            "unknown": "Confira com sua organização se você pode usar IA",
            "corp-only": "Se sua organização permitir os exercícios com IA, use apenas o plano corporativo autorizado",
        }.items():
            with self.subTest(answer=key):
                self.assertIn(f'<option value="{key}">', tools)
                self.assertEqual(article.count(f'data-hint="{key}"'), 1)
                hint, = re.findall(rf'<p data-hint="{key}" hidden>(.*?)</p>', result)
                self.assertIn(guidance, hint)
                self.assertIn("exemplos fictícios do curso", hint)
                self.assertIn("sem enviar nada", hint)
                self.assertNotRegex(hint, r"(?i)conta pessoal|dados? de trabalho|Dia 12")

    def test_exercicios_usam_os_arquivos_ficticios(self):
        for n, names in {
            10: ["notas-1on1-ficticias.md"], 11: ["comunicacoes-exemplo.md"], 13: ["comunicacoes-exemplo.md"],
            23: ["okrs-q3-time-ficticio.csv"], 24: ["notas-1on1-ficticias.md"],
            25: ["notas-1on1-ficticias.md", "jd-ficticia-head-growth.md"],
            26: ["status-semanal-ficticio-trimestre.md", "eventos-trimestre.md"],
        }.items():
            for name in names:
                with self.subTest(day=n, file=name):
                    article = self.article(n)
                    self.assertIn(f'href="{curso.BASE}sandbox/{name}" download', article.split('class="prompt"')[0])
                    if n >= 23:
                        prompt = article.split('class="prompt-body">', 1)[1].split('</div>')[0]
                        self.assertIn(name, prompt)

    def test_downloads_orientam_uso_exclusivo_de_dados_ficticios(self):
        notice = "**Use apenas os dados fictícios deste exercício. Deixe os documentos de trabalho de fora.**"
        downloads = {path: text for path, text in self.pages.items()
                     if path.startswith("sandbox/") and path.endswith((".md", ".csv"))}
        examples = {path for path in downloads if path.endswith(".md") and path != "sandbox/README.md"}
        self.assertEqual(len(downloads), 7)
        self.assertEqual(len(examples), 5)
        for path, text in downloads.items():
            with self.subTest(file=path):
                self.assertNotRegex(" ".join(text.split()), r"(?i)use isto se|se não puder trazer|seus próprios exemplos|"
                                    r"eventos reais da empresa|a JD real da pessoa do seu time|material da empresa")
                if path in examples:
                    self.assertEqual(text.splitlines()[2], notice)

    def test_readme_confere_com_os_downloads_e_as_pastas_das_aulas(self):
        readme = self.pages["sandbox/README.md"]
        rows = re.findall(r"^\| Dia (\d+) \| \[`([^`]+)`\]\(([^)]+)\) \| ([^|]+) \|", readme, re.M)
        downloads = [(n, name) for n in range(len(self.days))
                     for name in re.findall(rf'href="{curso.BASE}sandbox/([^"]+)" download', self.article(n))]
        self.assertCountEqual([(int(day), link) for day, _, link, _ in rows], downloads)
        for day, label, name, folder in rows:
            n = int(day)
            with self.subTest(day=n, file=name):
                self.assertEqual(label, name)
                if n >= 23:
                    prompt = self.article(n).split('class="prompt-body">', 1)[1].split('</div>')[0]
                    self.assertIn(" " + folder.strip("`") + name, prompt)
        self.assertIn("pasta vazia no Dia 22", readme)
        self.assertIn("sem enviar nada", readme)
        self.assertIn("se sua organização permitir", readme)
        self.assertIn("apenas os exemplos fictícios do curso", readme)
        self.assertNotRegex(readme, r"(?i)gabinete-ia/sandbox/|como se fosse material seu|material real")

    def test_sem_promessas_ou_instrucoes_contraditorias(self):
        for n in range(31):
            with self.subTest(day=n):
                text = unescape(re.sub("<[^>]+>", " ", self.article(n)))
                unsafe = (r"US\$|R\$\s*\d|ChatGPT gratuito|conta grátis|plano pago|assinar Plus|chatgpt.com/pricing|"
                          r"screenshot da semana|sua Desktop|minha Desktop|pra Desktop|continue Permitindo|"
                          r"apelido se|use apelidos|use Project pra contexto sensível|pseudonimização barata|"
                          r"limite o escopo|use a conta que você usa pro trabalho|nome de uma pessoa do seu time|"
                          r"semana real|email recente seu|situação real recente|dilema real|privacidade preserva|"
                          r"planilha real|reúna suas notas|escolha UMA pessoa do seu time|leia tudo (na|em) |"
                          r"arquivos não saem|anonimize|substitua nomes de pessoa por função")
                self.assertIsNone(re.search(unsafe, text, re.I), n)

    def test_roteiro_c_completo(self):
        article = self.article(27)
        self.assertNotIn("Script C", article)
        self.assertIn("<h3>Roteiro C. Como explicar o uso do Codex à equipe</h3>"
                      "<p>Vou mostrar como uso o Codex para encontrar compromissos que assumi nas reuniões. "
                      "Preparei notas fictícias para a demonstração. Os arquivos ficam no meu computador e o Codex "
                      "pode enviar trechos do conteúdo à OpenAI para fazer a análise. "
                      "Quais compromissos vocês gostariam que eu acompanhasse melhor?</p>", article)

    def verify_text(self, value, text, article):
        if isinstance(value, dict):
            for slot in value.get("slots", []):
                self.assertIn(f'data-slot="{slot["key"]}" aria-label="{curso.plain(slot["label"])}" '
                              f'autocomplete="off" placeholder="{curso.plain(slot["default"])}"', article)
            for k, v in value.items():
                if k not in {"id", "type", "os", "variant", "tracks", "slots"}:
                    self.verify_text(v, text, article)
        elif isinstance(value, list):
            for v in value:
                self.verify_text(v, text, article)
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
