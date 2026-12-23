"""Testes de geração das páginas de texto, #306."""
import copy
import json
import struct
import unittest
from html import unescape
import re
from unittest.mock import patch

import html5lib

import build_chatgpt_dia_a_dia as curso


class TestCurso(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.program = json.loads(curso.DATA.with_suffix(".json").read_text())
        cls.pages = curso.build(cls.program)
        cls.days = [d for week in cls.program["weeks"] for d in week["days"]]

    def article(self, n):
        page = self.pages[f'dia/{self.days[n]["id"]}/index.html']
        return page.split('<article class="dia">')[1].split('</article>')[0]

    def test_identidade_e_ordem_do_progresso_migrado(self):
        # Os vínculos da #306 usam o dia no histórico e a aula no progresso.
        weeks = (range(8), range(8, 15), range(15, 22), range(22, 31))
        expected = [(f"week-{week}-day-{day}", day + 1)
                    for week, days in enumerate(weeks, 1) for day in days]
        self.assertEqual([(d["id"], d["aula"]) for d in self.days], expected)

    def test_capa_do_curso_em_png(self):
        image = curso.ROOT / "assets/cursos/chatgpt-no-dia-a-dia-capa.png"
        self.assertTrue(image.is_file())
        data = image.read_bytes()
        self.assertEqual(data[:16], b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
        self.assertEqual(struct.unpack(">II", data[16:24]), (1200, 630))
        self.assertTrue(data.endswith(b"IEND\xaeB`\x82"))
        self.assertLess(len(data), 5_000_000)

    def test_compartilhamento_da_abertura_e_das_31_aulas(self):
        site = "https://guifav.dev"
        root = site + "/cursos/chatgpt-no-dia-a-dia/"
        image = site + "/assets/cursos/chatgpt-no-dia-a-dia-capa.png"
        author = "Guilherme Favaron"
        urls = [root + "dia/" + day["id"] + "/" for day in self.days]
        for day, url in zip([None] + self.days, [root] + urls):
            path = url[len(root):] + "index.html"
            head = html5lib.parse(self.pages[path], namespaceHTMLElements=False).find("head")
            self.assertEqual([link.get("href") for link in head.findall("link[@rel='canonical']")], [url])
            title = (day["title"] + " | " if day else "") + curso.NAME + " | " + author
            desc = curso.description(day["subtitle"] if day else self.program["tagline"])
            self.assertEqual(head.findtext("title"), title)
            for key, value in {
                "og:site_name": author, "og:locale": "pt_BR", "og:url": url,
                "og:title": title, "og:description": desc, "og:image": image,
                "og:image:type": "image/png", "og:image:width": "1200", "og:image:height": "630",
                "twitter:card": "summary_large_image", "twitter:title": title,
                "twitter:description": desc, "twitter:image": image,
            }.items():
                attr = "property" if key.startswith("og:") else "name"
                self.assertEqual([m.get("content") for m in head.findall(f"meta[@{attr}='{key}']")],
                                 [value], (path, key))
            alt = head.find("meta[@property='og:image:alt']").get("content")
            self.assertIn(curso.NAME, alt)
            self.assertEqual(head.find("meta[@name='twitter:image:alt']").get("content"), alt)
            script, = head.findall("script[@type='application/ld+json']")
            ld = json.loads(script.text)
            self.assertEqual(ld["@context"], "https://schema.org")
            self.assertEqual(ld["@type"], "LearningResource" if day else "Course")
            self.assertEqual(ld["@id"], url + ("#aula" if day else "#curso"))
            self.assertEqual(ld["url"], url)
            self.assertEqual(ld["name"], day["title"] if day else curso.NAME)
            self.assertEqual(ld["description"], desc)
            self.assertEqual(ld["image"], image)
            self.assertEqual(ld["author"]["@id"], site + "/#person")
            self.assertEqual(ld["inLanguage"], "pt-BR")
            self.assertIs(ld["isAccessibleForFree"], True)
            if day:
                self.assertEqual(ld["position"], day["aula"])
                self.assertEqual(ld["isPartOf"]["@id"], root + "#curso")
            else:
                self.assertEqual(ld["provider"]["name"], author)
                self.assertEqual([(p["@id"], p["name"], p["url"]) for p in ld["hasPart"]],
                                 [(u + "#aula", d["title"], u) for u, d in zip(urls, self.days)])
        for other in ("confirmar", "unsubscribe", "sandbox"):
            self.assertNotRegex(self.pages[other + "/index.html"], r"og:image|twitter:card|application/ld\+json")

    def test_migalhas_e_titulos_das_paginas_publicas(self):
        current = {"index.html": curso.NAME, "sandbox/index.html": "Arquivos para praticar"}
        current.update({f'dia/{d["id"]}/index.html': d["weekdayLabel"] for d in self.days})
        for path, label in current.items():
            with self.subTest(path=path):
                doc = html5lib.parse(self.pages[path], namespaceHTMLElements=False)
                trail = doc.find(".//nav[@class='trilha-topo']")
                self.assertIsNotNone(trail)
                self.assertTrue(trail.get("aria-label"))
                self.assertEqual([a.get("href") for a in trail.iter("a")],
                                 ["/cursos/"] + ([curso.BASE] if path != "index.html" else []))
                self.assertEqual([n.text for n in trail.findall(".//*[@aria-current='page']")], [label])
                self.assertEqual(doc.get("lang"), "pt-BR")
                self.assertLess(self.pages[path].index("/assets/site.js"),
                                self.pages[path].index(curso.asset("curso-texto-tema.js")))

    def test_sem_saltos_nos_titulos(self):
        for path, page in self.pages.items():
            if path.endswith(".html"):
                levels = [int(n) for n in re.findall(r"<h([1-6])\b", page)]
                self.assertEqual(levels[0], 1, path)
                self.assertEqual(levels.count(1), 1, path)
                self.assertTrue(all(b <= a + 1 for a, b in zip(levels, levels[1:])), (path, levels))

    def test_controles_dependem_do_cliente_inclusive_se_ele_nao_chegar(self):
        for path, page in self.pages.items():
            if not path.endswith("index.html") or path.startswith("sandbox/"):
                continue
            for scripting in (True, False):
                with self.subTest(path=path, scripting=scripting):
                    doc = html5lib.parse(page, namespaceHTMLElements=False, scripting=scripting)
                    main = doc.find(".//main")
                    def visible(node):
                        if "hidden" in node.attrib or node.tag in ("template", "noscript"):
                            return
                        yield node
                        for child in node:
                            yield from visible(child)

                    nodes = list(visible(main))
                    self.assertFalse([n.tag for n in nodes if n.tag in ("button", "select", "input", "progress")])
                    self.assertTrue(any(n.tag == "a" and n.get("href") for n in nodes))
                    manual = " ".join(n.text or "" for n in nodes if "data-manual" in n.attrib)
                    if "data-opcao" in main.attrib:
                        self.assertIn("JavaScript", manual)
                        self.assertIn("email", manual)
                        continue
                    self.assertIn("anote", manual)
                    self.assertNotIn("value", main.find(".//progress").attrib)
                    self.assertIn("Carregando", main.find(".//*[@id='contagem']").text)
                    login = main.find(".//*[@id='entrar']").text
                    for provider in ("Google", "LinkedIn"):
                        self.assertIn(provider, login)
                    self.assertIn("hidden", main.find(".//*[@id='convite']").attrib)
                    self.assertIn(main.find(".//a[@href='/privacidade/#cursos']"), nodes)
                    if path == "index.html":
                        self.assertEqual(sum("data-aula" in n.attrib for n in nodes), 31)
                        continue
                    self.assertIn("selecione", manual)
                    self.assertIn("copie", manual)
                    if path == "dia/week-1-day-0/index.html":
                        self.assertIn("trilha", manual)
                    self.assertIn(main.find(".//nav[@class='paginacao']/a"), nodes)
                    for prompt in main.findall(".//div[@class='prompt-body']"):
                        self.assertIn(prompt, nodes)
                    for panel in main.findall(".//*[@role='tabpanel']"):
                        self.assertIn(panel, nodes)

    def test_estado_e_nova_tentativa_ao_lado_do_botao(self):
        for day in self.days:
            doc = html5lib.parse(self.pages[f'dia/{day["id"]}/index.html'], namespaceHTMLElements=False)
            box = doc.find(".//div[@class='concluir']")
            state = box.find("./p[@role='status']")
            self.assertIsNotNone(state)
            self.assertEqual(state.get("aria-atomic"), "true")
            self.assertIsNone(doc.find(".//*[@id='estado']").get("role"))
            self.assertEqual(box.find("./button[@data-marcar]").get("aria-describedby"), state.get("id"))
            self.assertIn("hidden", box.find("./button[@id='tentar-aula']").attrib)

    def test_alvos_foco_e_contraste_no_curso(self):
        css = (curso.ROOT / "assets/curso-texto.css").read_text()
        self.assertRegex(css, r"\[data-curso-texto\].*?:focus-visible\s*\{[^}]*outline: 3px solid")
        self.assertRegex(css, r"\.nav-links a:not\(\.nav-cta\):hover[^{]*\{[^}]*color: var\(--text\)")
        for prop in ("min-width", "min-height"):
            self.assertRegex(css, rf":is\(a,\s*button,\s*input,\s*select,\s*summary\)\s*\{{[^}}]*{prop}: 44px")
        self.assertRegex(css, r"\[data-curso-texto\] body\s*\{[^}]*--border:")
        self.assertRegex(css, r"\[data-curso-texto\] body\[data-theme=.dark.\]\s*\{[^}]*--border:")
        self.assertRegex(css, r"\[data-marcar\].*\[data-concluida\][^{]*\{[^}]*background: var\(--bg-card\)")

    def test_sandbox_preserva_medicao_rodape_e_noindex(self):
        page = self.pages["sandbox/index.html"]
        parts = curso.shared_parts((curso.ROOT / "cursos/index.html").read_text())
        self.assertEqual(page.count(parts["analytics"]), 1)
        self.assertEqual(page.count(parts["footer"]), 1)
        self.assertIn('<meta name="robots" content="noindex">', page)
        self.assertIn(curso.asset("curso-texto.css"), page)
        self.assertIn('class="curso-texto sandbox"', page)
        self.assertNotIn("/assets/curso-texto.js", page)
        self.assertLess(page.index(parts["analytics"]), page.index("</head>"))
        self.assertLess(page.index(parts["footer"]), page.index("/assets/site.js"))

    def test_consentimento_so_nas_paginas_publicas_do_curso(self):
        parts = curso.shared_parts((curso.ROOT / "cursos/index.html").read_text())
        _, track, consent = re.findall(r'<script src="([^"]+)"></script>', parts["scripts"])
        scripts = parts["scripts"].replace(track, curso.asset("track.js")).replace(consent, curso.asset("consent.js"))
        def all_scripts(html):
            return re.findall(r"<script\b.*?</script>", html, re.S)

        for path, page in self.pages.items():
            if not path.endswith(".html"):
                continue
            with self.subTest(path=path):
                if path in ("confirmar/index.html", "unsubscribe/index.html"):
                    self.assertNotRegex(page, r'consent\.js|data-consent-open|data-curso-texto')
                    continue
                self.assertIn(f'data-curso-texto="{curso.SLUG}"', page)
                self.assertEqual(page.count(scripts), 1)
                self.assertEqual(page.count("data-consent-open"), 1)
                expected = all_scripts(parts["analytics"] + scripts)
                expected.append(f'<script src="{curso.asset("curso-texto-tema.js")}"></script>')
                actual = all_scripts(page)
                if path != "sandbox/index.html":
                    ld = re.fullmatch(r'<script type="application/ld\+json">([^<]+)</script>', actual.pop(0))
                    self.assertIsNotNone(ld)
                    self.assertEqual(json.loads(ld.group(1))["@context"], "https://schema.org")
                    expected.append(f'<script src="{curso.asset("curso-texto.js")}"></script>')
                self.assertEqual(actual, expected)

    def test_versao_do_consentimento_exige_um_unico_script_exato(self):
        parts = curso.shared_parts((curso.ROOT / "cursos/index.html").read_text())
        scripts = parts["scripts"]
        consent = scripts.splitlines()[-1]
        for invalid in (scripts.replace("consent.js", "consentXjs"), scripts + consent, scripts.replace(consent, "")):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, r"consent\.js"):
                with patch.object(curso, "shared_parts", return_value={**parts, "scripts": invalid}):
                    curso.build(self.program)

    def test_card_de_cookies_usa_a_posicao_central_do_site(self):
        css = (curso.ROOT / "assets/curso-texto.css").read_text()
        self.assertNotRegex(css, r'consent-bar|\.consent[^{]*\{[^}]*position:')

    def test_catalogo_de_downloads_e_aulas_nos_dois_sentidos(self):
        page = self.pages["sandbox/index.html"]
        self.assertEqual(page.count(" download>"), 7)
        self.assertEqual(set(self.program["files"]), set(curso.SANDBOX))
        items = re.findall(r'<article class="arquivo(?: guia)?">(.*?)</article>', page, re.S)
        self.assertEqual(len(items), 7)
        for name, meta in self.program["files"].items():
            with self.subTest(file=name):
                url = curso.BASE + "sandbox/" + name
                card, = [item for item in items if f'href="{url}"' in item]
                label = re.search(r'<a href="[^"]+" download>([^<]+)</a>', card)[1]
                self.assertIn(meta["label"], label)
                self.assertIn("CSV" if name.endswith(".csv") else "Markdown", label)
                self.assertIn(name, card)
                self.assertNotIn(curso.BASE, label)
                if name == "README.md":
                    self.assertIn(meta["description"], card)
                    continue
                refs = {d["id"]: d for n, d in enumerate(self.days) if f'href="{url}" download' in self.article(n)}
                self.assertTrue(refs)
                self.assertEqual(set(refs), set(meta["uses"]))
                self.assertCountEqual(re.findall(r'<a href="([^"]+)">', card), [curso.path(d) for d in refs.values()])
                for key, day in refs.items():
                    self.assertIn(day["weekdayLabel"], card)
                    self.assertIn(meta["uses"][key], card)
                    self.assertIn(f'<a href="{url}" download>{label}</a>', self.article(day["aula"] - 1))

    def test_rejeita_duracao_invalida_e_campos_desconhecidos(self):
        program = copy.deepcopy(self.program)
        day = program["weeks"][2]["days"][0]
        for value in (0, -1, True, False, None, 1.0, 1.5, "5", [], {}):
            day["durationMinutes"] = value
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "durationMinutes inteiro positivo"):
                curso.build(program)
        day.update(durationMinutes=5, duration=5)
        with self.assertRaisesRegex(ValueError, "Campos inesperados"):
            curso.build(program)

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

    def test_certificado_aparece_na_capa_e_no_catalogo(self):
        capa = html5lib.parse(self.pages["index.html"], namespaceHTMLElements=False).find(".//header[@class='capa']")
        self.assertIn("Certificado ao concluir", [s.text for s in capa.findall("p[@class='ficha']/span")])
        texto, = [p for p in capa.findall("p") if "certificado é gratuito" in "".join(p.itertext())]
        self.assertIn(f"marque as {len(self.days)} aulas", "".join(texto.itertext()))
        self.assertEqual(texto.find("a").get("href"), "/conta/#cursos")
        # Os dois cursos com progresso na conta emitem certificado. Matemática e Estatística ainda não (#305).
        catalog = (curso.ROOT / "cursos/index.html").read_text()
        cards = {re.search(r'href="(/cursos/[^"]+)"', a)[1]: a for a in re.findall(r"<article\b.*?</article>", catalog, re.S)}
        self.assertEqual({k for k, a in cards.items() if '<span class="pill">Certificado</span>' in a},
                         {curso.BASE, "/cursos/sutskever-30/"})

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

    def test_link_chatgpt_exato_e_escapado_so_fora_do_prompt(self):
        url = "https://chatgpt.com/"
        text = f'Abra {url}. Use "A" & B'
        self.assertEqual(curso.inline(text),
                         f'Abra <a href="{url}">{url}</a>. Use &quot;A&quot; &amp; B')
        for other in (url + "?x=1", url + "#a", url + "outra", "https://chatgpt.com.exemplo/",
                      "https://exemplo.invalid/" + url, "http://chatgpt.com/", url + '"onclick="'):
            self.assertNotIn("<a ", curso.inline(other))
        prompt = curso.block({"type":"prompt-fillable","label":"Teste","body":text})
        self.assertNotIn("<a ", prompt)
        self.assertIn(f'{url}. Use &quot;A&quot; &amp; B', prompt)
        with self.assertRaises(ValueError):
            curso.inline(url + ' <a href="/">teste</a>')

    def test_diagnostico_no_catalogo_com_chaves_estritas(self):
        program = copy.deepcopy(self.program)
        block, = [b for b in program["weeks"][0]["days"][0]["practice"] if b["type"] == "diagnostic"]
        self.assertIn("tracks", block)
        track = block["tracks"][0]
        track["task"] = "Teste & prática"
        self.assertIn("Teste &amp; prática", curso.build(program)["dia/week-1-day-0/index.html"])
        for key, value in [("task", "<b>teste</b>"), ("id", None), ("id", "outra"), ("id", block["tracks"][1]["id"]),
                           ("id", 'a" onclick="'), ("extra", "inédito")]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                curso.block({**block, "tracks": [{**track, key:value}, *block["tracks"][1:]]})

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

    def test_toda_aula_tem_regra_exemplo_pratica_e_gabarito_nessa_ordem(self):
        titulos = ["A regra", "Antes e depois", "Faça agora", "Gabarito", "Para guardar", "Dúvidas comuns"]
        for n, day in enumerate(self.days):
            with self.subTest(day=n):
                article = self.article(n)
                self.assertEqual(re.findall(r"<h2>([^<]+)</h2>", article), titulos)
                self.assertIn(f'<section class="regra"><h2>A regra</h2><p>{curso.inline(day["rule"])}</p>', article)
                self.assertGreaterEqual(len(day["why"]), 2)
                self.assertNotEqual(day["compare"]["before"]["body"], day["compare"]["after"]["body"])
                self.assertGreaterEqual(len(day["check"]["right"]), 2)
                # Cada sinal de erro sai com o conserto ao lado.
                self.assertEqual(article.count("<dt>"), len(day["check"]["fix"]))
                self.assertEqual(article.count("<dd>"), len(day["check"]["fix"]))

    def test_texto_do_catalogo_chega_inteiro_a_aula(self):
        def textos(value):
            if isinstance(value, dict):
                for k, v in value.items():
                    if k not in {"id", "type", "tracks", "slots", "aula", "durationMinutes", "key"}:
                        yield from textos(v)
            elif isinstance(value, list):
                for v in value:
                    yield from textos(v)
            elif isinstance(value, str):
                yield value

        for n, day in enumerate(self.days):
            source = re.sub(r'<a href="([^"]+)" download>[^<]+</a>', r"\1", self.article(n))
            source = re.sub(r'<mark>.*?</mark><input data-slot="(\w+)"[^>]*>', lambda m: "{{" + m[1] + "}}", source)
            text = unescape(re.sub(r"<[^>]*>", "", source))
            for value in textos(day):
                with self.subTest(day=n):
                    self.assertIn(value.replace("**", ""), text)

    def test_a_regra_afirma_em_vez_de_se_proteger(self):
        # O aluno precisa sair com uma regra. Pedir que ele invente o critério
        # ou trocar a resposta por ressalva foi o defeito da versão anterior.
        hesita = (r"pode ser que|talvez|em alguns casos|depende de cada|não há garantia|não garante|"
                  r"você decide se|defina seu próprio critério|avalie se faz sentido|quando tiver")
        for n, day in enumerate(self.days):
            with self.subTest(day=n):
                self.assertNotIn("?", day["title"])
                self.assertNotIn("?", day["rule"])
                self.assertLessEqual(len(day["rule"]), 220)
                self.assertLessEqual(len(day["takeaway"]), 160)
                gabarito = " ".join(day["check"]["right"] + [f[k] for f in day["check"]["fix"] for k in ("sign", "do")])
                for text in (day["title"], day["rule"], day["takeaway"], gabarito):
                    self.assertIsNone(re.search(hesita, text, re.I), text)
        for field in ("title", "rule", "takeaway"):
            self.assertEqual(len({d[field] for d in self.days}), 31, field)

    def test_voz_do_curso(self):
        def strings(value):
            if isinstance(value, dict):
                for v in value.values():
                    yield from strings(v)
            elif isinstance(value, list):
                for v in value:
                    yield from strings(v)
            elif isinstance(value, str):
                yield value

        proibido = (r"—|–|\bpra\b|\bpro\b|\binformes?\b|teste em voz alta|voz sintética|"
                    r"Pode marcar a aula|\bfictíci[oa]s?\b.*\bfictíci[oa]s?\b|"
                    r"GPT-\d|Custom GPT|GPTs? personalizad|plano (?:Plus|Pro|Go)\b|US\$|"
                    r"\b(?:a verdade é que|vamos ser claros|em resumo|no fim do dia)\b")
        for value in strings(self.program):
            found = re.search(proibido, value, re.I)
            self.assertIsNone(found, value[:160])
            self.assertNotRegex(value, "[\U0001F300-\U0001FAFF\u2600-\u27BF]")

    def test_pedidos_do_aluno_com_lacunas_e_caso_pronto_preenchido(self):
        for n, day in enumerate(self.days):
            (ready,), own = [[b for b in day["practice"] if (b["type"] == "ready-case") is x] for x in (True, False)]
            own = [(b, False) for b in own if b["type"] == "prompt-fillable"]
            done = [(b, True) for b in ready["blocks"] if b["type"] == "prompt-fillable"]
            doc = html5lib.parseFragment(self.article(n), namespaceHTMLElements=False, scripting=False)
            folded = doc.findall(".//details[@class='pronto']//section[@class='prompt']")
            found = {s.find("h3").text: s for s in doc.findall(".//section[@class='prompt']")}
            self.assertEqual(len(found), len(own) + len(done), n)
            self.assertEqual(len(folded), len(done), n)
            for item, filled in own + done:
                with self.subTest(day=n, pedido=item["label"]):
                    section = found[item["label"]]
                    body = section.find("div[@class='prompt-body']")
                    text = "".join(body.itertext())
                    if not item.get("slots"):
                        self.assertEqual(text, item["body"].replace("**", ""))
                        self.assertFalse(body.findall(".//input"))
                    # O que o aluno troca aparece destacado. O caso pronto já vai preenchido.
                    fields = [s.text for s in body.findall("span[@class='campo']")]
                    self.assertEqual(fields, re.findall(r"\[[^\[\]\n]+\]", text))
                    if filled:
                        self.assertEqual(fields, [])
                    self.assertIsNotNone(section.find(".//*[@role='status'][@aria-atomic='true']"))

    def test_gabarito_de_numeros_aceita_todo_numero_do_caso_pronto(self):
        # Quando o gabarito fecha a lista de números, quem usa os fatos do caso tem de passar.
        fecha = re.compile(r"nenhum outro número|Qualquer outro número|únicos números são|só podem aparecer \d|"
                           r"O que não estiver nessa lista é sobra")
        numero = re.compile(r"\d+(?:,\d+)?")
        conferidas = []
        for day in self.days:
            linhas = [x for x in day["check"]["right"] if fecha.search(x)]
            if not linhas:
                continue
            conferidas.append(day["weekdayLabel"])
            casos = [b["body"] for bloco in day["practice"] if bloco["type"] == "ready-case"
                     for b in bloco["blocks"] if "body" in b]
            # A estrutura do pedido também tem números. Os fatos vêm depois destas marcas.
            fatos = " ".join(re.split(r"O caso:|Os fatos são estes:|Minhas respostas", c)[1] for c in casos
                             if re.search(r"O caso:|Os fatos são estes:|Minhas respostas", c))
            fatos = fatos.replace("1:1", "")
            self.assertTrue(numero.findall(fatos), day["weekdayLabel"])
            self.assertEqual(set(numero.findall(fatos)) - set(numero.findall(" ".join(linhas))), set(),
                             day["weekdayLabel"])
        self.assertEqual(conferidas, ["Dia 1", "Dia 9", "Dia 16", "Dia 19"])

    def test_numeros_do_caso_pronto_respeitam_a_data_do_caso(self):
        # A satisfação era 48 em julho e só chegou a 42 no fim de agosto. A primeira contratação é de 24 de setembro.
        caso = {d["weekdayLabel"]: json.dumps(d, ensure_ascii=False) for d in self.days}
        self.assertIn("está em 48 e a meta é 55", caso["Dia 19"])
        self.assertNotRegex(caso["Dia 19"], r"\b42\b")
        self.assertIn("Vendedores contratados: 0. A meta é 5.", caso["Dia 20"])
        self.assertNotRegex(caso["Dia 20"], r"1 vendedor contratado|contratados: 1\b")

    def test_privacidade_ensinada_uma_vez_e_lembrada_onde_entra_gente(self):
        for n in (0, 10, 12, 13, 22, 25):
            with self.subTest(day=n):
                text = unescape(re.sub("<[^>]+>", " ", self.article(n))).lower()
                self.assertRegex(text, r"apelido|senha|saúde|salário|cpf|conta da empresa|dados? de cliente")

    def test_apenas_campos_declarados_pedem_preenchimento(self):
        prompt = curso.prompt({"type": "prompt-fillable", "label": "Teste",
                               "body": "Sou {{jobTitle}}. [Mantenha a ordem.]",
                               "slots": [{"key": "jobTitle", "label": "Cargo", "default": "[seu cargo]"}]})
        doc = html5lib.parseFragment(prompt, namespaceHTMLElements=False, scripting=False)
        body = doc.find(".//div[@class='prompt-body']")
        self.assertEqual("".join(body.itertext()), "Sou [seu cargo]. [Mantenha a ordem.]")
        self.assertEqual([n.text for n in body.iter("mark")], ["[seu cargo]"])
        self.assertEqual([n.text for n in body.findall("span[@class='campo']")], ["[Mantenha a ordem.]"])
        self.assertFalse([n for n in body.iter("input") if "hidden" not in n.attrib])

    def test_aula_incompleta_nao_gera_pagina(self):
        def sem(campo):
            return lambda day: day.pop(campo)
        mudancas = {campo: sem(campo) for campo in ("rule", "why", "compare", "practice", "check", "takeaway", "needs")}
        mudancas.update({
            "sem explicação": lambda d: d.update(why=[]),
            "sem dúvidas": lambda d: d.update(explainers=[]),
            "sem prática": lambda d: d.update(practice=[{"type": "paragraph", "content": "Leia."}]),
            "sinal sem conserto": lambda d: d["check"]["fix"][0].pop("do"),
            "um critério só": lambda d: d["check"].update(right=["Um"]),
            "sem o antes": lambda d: d["compare"].pop("before"),
            "campo a mais": lambda d: d.update(extra="inédito"),
            "sem caso pronto": lambda d: d.update(practice=[b for b in d["practice"] if b["type"] != "ready-case"]),
        })
        for nome, mudar in mudancas.items():
            program = copy.deepcopy(self.program)
            mudar(program["weeks"][0]["days"][1])
            with self.subTest(mudanca=nome), self.assertRaises(ValueError):
                curso.build(program)

    def test_arquivos_validados_com_as_aulas(self):
        name = "notas-1on1-ficticias.md"
        aula = next(iter(self.program["files"][name]["uses"]))
        outra = next(d["id"] for d in self.days if d["id"] not in self.program["files"][name]["uses"])
        for change in ("ausente", "extra", "sem aula", "aula errada", "título", "uso"):
            program = copy.deepcopy(self.program)
            files = program["files"]
            entry = files[name]
            if change == "ausente":
                del files[name]
            elif change == "extra":
                files["outro.md"] = entry
            elif change == "sem aula":
                entry["uses"].pop(aula)
            elif change == "aula errada":
                entry["uses"][outra] = "Outro uso"
            elif change == "título":
                entry["label"] = "<b>teste</b>"
            else:
                entry["uses"][aula] = ""
            with self.subTest(change=change), self.assertRaises(ValueError):
                curso.build(program)

    def test_abertura_mostra_acao_antes_da_lista_e_uma_linha_por_aula(self):
        page = self.pages["index.html"]
        opening, rest = page.split('<div id="aulas">')
        index, support = rest.split('<aside class="apoio">')
        self.assertIn('id="continuar"', opening)
        self.assertIn(curso.plain(self.program["tagline"]), opening)
        self.assertEqual(support.count("data-ponto="), 31)
        self.assertEqual(index.count("data-aula="), 31)
        self.assertEqual(index.count('<section class="semana">'), 4)
        for section, week in zip(index.split('<section class="semana">')[1:], self.program["weeks"]):
            before, lessons = section.split("<ol>")
            for field in ("weekLabel", "theme", "promise", "requirements"):
                self.assertIn(curso.plain(week[field]), before)
            # Dia, título, minutos e a marca de concluída. O resto fica na aula.
            for day, item in zip(week["days"], re.findall(r"<li>(.*?)</li>", lessons, re.S)):
                self.assertEqual(re.sub(r"<[^>]+>", "|", unescape(item)).strip("|").replace("||", "|").split("|"),
                                 [day["weekdayLabel"], day["title"], f'{day["durationMinutes"]} min', "Concluída"])

    def test_lista_da_aula_abre_so_a_semana_atual(self):
        for day in self.days:
            with self.subTest(day=day["id"]):
                doc = html5lib.parse(self.pages[f'dia/{day["id"]}/index.html'], namespaceHTMLElements=False,
                                     scripting=False)
                main = doc.find(".//main")
                ids = [node.get("id") for node in doc.iter() if "id" in node.attrib]
                self.assertEqual(len(ids), len(set(ids)))
                index = main.find(".//nav[@class='indice']")
                self.assertTrue(index.get("aria-label"))
                weeks = index.findall("details")
                self.assertEqual([("open" in w.attrib) for w in weeks],
                                 [day in w["days"] for w in self.program["weeks"]])
                links = index.findall(".//a")
                self.assertEqual([a.get("href") for a in links], [curso.path(d) for d in self.days])
                self.assertEqual([a.get("data-aula") for a in links], [str(d["aula"]) for d in self.days])
                self.assertEqual([a for a in links if a.get("aria-current")], [links[day["aula"] - 1]])
                self.assertTrue(all("hidden" in a.find("span[@class='feito']").attrib for a in links))
                panel = main.find(".//*[@id='curso-concluido']")
                # Com a conta aberta, o botão leva à aba Cursos. Sem ela, o texto pede o login (#305).
                emitir = panel.find(".//p[@id='certificado-emitir']")
                self.assertIn("hidden", emitir.attrib)
                self.assertEqual(emitir.find("a").get("href"), "/conta/#cursos")
                self.assertNotIn("hidden", panel.find(".//p[@id='certificado-entrar']").attrib)
                self.assertIn("hidden", panel.attrib)
                target = curso.BASE + "#aulas" if day == self.days[-1] else curso.path(self.days[-1])
                self.assertEqual(panel.find(".//a").get("href"), target)

    def test_concluir_e_seguir_ficam_juntos_no_fim_da_aula(self):
        for n, day in enumerate(self.days):
            page = self.pages[f'dia/{day["id"]}/index.html']
            box = page.split('<div class="concluir" hidden>')[1].split("</div>")[0]
            self.assertEqual(page.count("data-marcar="), 1)
            self.assertLess(box.index("data-marcar="), box.index('id="continuar"'))
            self.assertNotIn('class="apoio"', page.split('<article class="dia">')[0])
            nav = html5lib.parse(page, namespaceHTMLElements=False).find(".//nav[@class='paginacao']")
            vizinhos = [(rel, self.days[i]) for rel, i in (("prev", n - 1), ("next", n + 1)) if 0 <= i < 31]
            self.assertEqual([(a.get("rel"), a.get("href")) for a in nav.findall("a[@rel]")],
                             [(rel, curso.path(d)) for rel, d in vizinhos])

    def test_largura_e_ordem_no_css_do_curso(self):
        css = (curso.ROOT / "assets/curso-texto.css").read_text()
        self.assertNotRegex(css, r"(?:^|[;{])\s*order\s*:")
        self.assertRegex(css, r"\[data-curso-texto\] \.container\.wide\s*\{[^}]*max-width:")
        self.assertRegex(css, r"\.curso-texto \.dia\s*\{[^}]*max-width: 46rem")
        self.assertRegex(css, r"@media \(max-width: 900px\)\s*\{\s*\.curso-texto \.leitura\s*\{"
                              r"[^}]*grid-template-columns: minmax\(0,\s*1fr\)")
        # A paleta é a do site. O terracota que separava o curso do resto não volta.
        self.assertNotRegex(css, r"(?i)#92371d|#983100|#fff1e7|#b15f43")

    def test_dia_0_escolhe_a_trilha_sem_ia(self):
        article = self.article(0)
        self.assertEqual(article.count("<select"), 1)
        self.assertIn('<select name="track" required>', article)
        self.assertIn('<p id="resultado" role="status" aria-atomic="true">', article)
        names = {"people-heavy": "Gestão de pessoas", "produto-ops": "Produto e operações", "comercial": "Comercial"}
        self.assertEqual(dict(re.findall(r'<option value="([^"]+)">([^<]+)</option>', article)), names)
        visible = article.split('<form id="diagnostico"')[0]
        for name in names.values():
            self.assertIn(name, visible)

    def test_readme_confere_com_os_downloads(self):
        readme = self.pages["sandbox/README.md"]
        rows = re.findall(r"^\| Dia (\d+) \| \[`([^`]+)`\]\(([^)]+)\) \|", readme, re.M)
        downloads = [(n, name) for n in range(31)
                     for name in re.findall(rf'href="{curso.BASE}sandbox/([^"]+)" download', self.article(n))]
        self.assertCountEqual([(int(day), link) for day, _, link in rows], downloads)
        for _, label, name in rows:
            self.assertEqual(label, name)


if __name__ == "__main__":
    unittest.main()
