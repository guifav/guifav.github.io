"""Testes do gerador do /ferramentas/llm-ranking/ (scripts/build_llm_ranking.py, issue #113).

Rodar: python3 scripts/test_build_llm_ranking.py
"""
import contextlib
import copy
import io
import json
import re
import sys
import tempfile
import unittest
from datetime import date
from html.parser import HTMLParser
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_llm_ranking as B  # noqa: E402
import check_site as C  # noqa: E402

REPO = Path(__file__).resolve().parent.parent
HOJE = date(2026, 12, 8)


def modelo(i: int, nota: float, margem: float = 5.0, nome: str | None = None, org: str = "anthropic",
           lic: str = "Proprietary", amostra: int = 3000) -> dict:
    return {"posicao": i, "modelo": nome or f"Modelo {i} (Max)", "organizacao": org, "licenca": lic, "nota": nota,
            "inferior": nota - margem, "superior": nota + margem, "amostra": amostra}


def ranking(pub: str = "2026-12-04", total: int = 50, notas=(1500.0, 1450.0, 1400.0), margem: float = 5.0) -> dict:
    """Um ranking com os TOP modelos. Notas a menos que TOP são completadas descendo 10% por posição (longe do 1º)."""
    notas = list(notas)
    while len(notas) < B.TOP:
        notas.append(notas[-1] * 0.9)
    return {"publicacao": pub, "total": total,
            "top": [modelo(i, n, margem, nome=f"M{i} (Max)") for i, n in enumerate(notas, 1)]}


def snap(**over) -> dict:
    rk = {r.slug: ranking() for r in B.RANKINGS}
    rk[B.ALINHAMENTO] = ranking("2026-12-03", 68, (86.5, 78.1, 70.0), 2.0)
    rk["agent-steerability"] = ranking(notas=(1323.0, 1281.0, 1263.0), margem=15.0)
    rk.update(over)
    return {"schema": B.SCHEMA, "verificado_em": "2026-12-08", "rankings": rk}


class _Texto(HTMLParser):
    """Texto visível (fora de <script> e <style>) e os ids da página."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.partes, self.ids, self._fora = [], [], 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self._fora += 1
        a = dict(attrs)
        if a.get("id"):
            self.ids.append(a["id"])

    def handle_endtag(self, tag):
        if tag in ("script", "style"):
            self._fora -= 1

    def handle_data(self, data):
        if not self._fora:
            self.partes.append(data)

    def texto(self) -> str:
        return " ".join("".join(self.partes).split())


def texto(html: str) -> _Texto:
    p = _Texto()
    p.feed(html)
    return p


class RankingsTest(unittest.TestCase):
    def test_twenty_rankings_in_five_groups(self):
        self.assertEqual(len(B.RANKINGS), 20)
        self.assertEqual(len(B.POR_SLUG), 20)
        grupos = [g for g, _, _ in B.GRUPOS]
        self.assertEqual(grupos, ["agentes", "codigo", "chat", "imagem", "video"])
        self.assertEqual([sum(1 for r in B.RANKINGS if r.grupo == g) for g in grupos], [8, 2, 4, 3, 3])
        # Ordem dos cards = ordem dos grupos (a página e o ItemList seguem RANKINGS).
        self.assertEqual([r.grupo for r in B.RANKINGS], sorted((r.grupo for r in B.RANKINGS), key=grupos.index))

    def test_only_alignment_comes_from_the_page(self):
        self.assertEqual([r.slug for r in B.RANKINGS if r.config is None], [B.ALINHAMENTO])
        pares = [(r.config, r.categoria) for r in B.RANKINGS if r.config]
        self.assertEqual(len(pares), len(set(pares)))

    def test_scales_and_arena_urls(self):
        # Revisão do Gui de 09/12/2026: todos os cards em pontos; só o Alignment Index tem a escala de 0 a 100.
        self.assertEqual({r.escala for r in B.RANKINGS}, {"pontos", "indice"})
        self.assertEqual({r.slug for r in B.RANKINGS if r.escala == "indice"}, {B.ALINHAMENTO})
        self.assertEqual({r.slug: r.ancora for r in B.RANKINGS if r.ancora},
                         {"agent-steerability": "Gemini 3.7 Flash (High)"})
        self.assertEqual(B.POR_SLUG["code-webdev"].url, "https://arena.ai/leaderboard/code/webdev")
        for r in B.RANKINGS:
            self.assertRegex(r.slug, r"^[a-z0-9-]+$")
            self.assertTrue(r.pergunta.endswith("?"), r.slug)
            self.assertIn(r.amostra, ("votos", "sessões"))
            # A frase do card explica a pergunta: frase inteira, sem número, sem travessão.
            self.assertTrue(r.explica.endswith(".") and r.explica[0].isupper(), r.slug)
            self.assertNotRegex(r.explica, r"[0-9—–]", r.slug)
        # r1 do #280 (agy P2): "false attribution" da Arena é distorcer o que o usuário pediu, forneceu ou disse.
        self.assertIn("distorções do que o usuário pediu, forneceu ou disse", B.POR_SLUG[B.ALINHAMENTO].explica)
        self.assertNotIn("créditos", B.POR_SLUG[B.ALINHAMENTO].explica)


class ValidarTest(unittest.TestCase):
    def falha(self, s, trecho: str):
        with self.assertRaises(B.RankingError) as cm:
            B.validar(s, HOJE)
        self.assertIn(trecho, str(cm.exception))

    def test_good(self):
        self.assertIs(type(B.validar(snap(), HOJE)), dict)

    def test_envelope(self):
        s = snap()
        s["extra"] = 1
        self.falha(s, "snapshot com campos")
        self.falha([], "snapshot com campos")
        s = snap()
        s["schema"] = 1
        self.falha(s, f"schema 1, esperado {B.SCHEMA}")
        s = snap()
        s["schema"] = True
        self.falha(s, "schema True")

    def test_check_date(self):
        s = snap()
        s["verificado_em"] = "2026-12-10"
        self.falha(s, "verificado_em 2026-12-10 no futuro")
        s["verificado_em"] = "2026-12-09"
        B.validar(s, HOJE)  # um dia de folga (fuso)
        s["verificado_em"] = "08/12/2026"
        self.falha(s, "verificado_em: data fora do formato")

    def test_rankings_set(self):
        s = snap()
        del s["rankings"]["chat-text"]
        self.falha(s, "faltam ['chat-text']")
        s = snap()
        s["rankings"]["novo"] = ranking()
        self.falha(s, "sobram ['novo']")
        s = snap()
        s["rankings"] = []
        self.falha(s, "rankings: faltam")

    def test_ranking_fields(self):
        s = snap()
        s["rankings"]["agent"]["x"] = 1
        self.falha(s, "rankings.agent: esperado")
        for total in (B.TOP - 1, "50", None, True):
            s = snap()
            s["rankings"]["agent"]["total"] = total
            with self.subTest(total=total):
                self.falha(s, "rankings.agent.total inválido")

    def test_publication_date(self):
        s = snap()
        s["rankings"]["agent"]["publicacao"] = "2026-12-10"
        self.falha(s, "mais de 1 dia depois da conferência")
        s["rankings"]["agent"]["publicacao"] = "2026-12-09"
        B.validar(s, HOJE)
        s["rankings"]["agent"]["publicacao"] = "2026-02-30"
        self.falha(s, "data inválida")

    def test_top(self):
        casos = {
            "esperava 5 modelos": lambda t: t.pop(),
            "fora da ordem": lambda t: t[1].update(posicao=3),
            "modelo sem nome": lambda t: t[0].update(modelo=" "),
            "modelo repetido": lambda t: t[1].update(modelo=t[0]["modelo"]),
            "organização ou licença inválida": lambda t: t[0].update(licenca=None),
            "não numérico": lambda t: t[0].update(nota=float("nan")),
            "nota fora do intervalo": lambda t: t[0].update(inferior=t[0]["nota"] + 1),
            "maior que a da posição anterior": lambda t: t[2].update(nota=1460.0, inferior=1455.0, superior=1465.0),
            "amostra inválida": lambda t: t[0].update(amostra=3000.0),
            "campos": lambda t: t[0].pop("amostra"),
        }
        for trecho, mexe in casos.items():
            s = snap()
            mexe(s["rankings"]["chat-text"]["top"])
            with self.subTest(trecho=trecho):
                self.falha(s, trecho)
        for ruim in (-1, True):
            s = snap()
            s["rankings"]["chat-text"]["top"][0]["amostra"] = ruim
            with self.subTest(amostra=ruim):
                self.falha(s, "amostra inválida")


class EmpateTest(unittest.TestCase):
    def test_tie_detection(self):
        self.assertEqual(B.empatados(ranking(notas=(1500, 1450, 1400))["top"]), [])
        t = ranking(notas=(1500, 1495, 1400))["top"]
        self.assertEqual([m["posicao"] for m in B.empatados(t)], [1, 2])
        t = ranking(notas=(1500, 1495, 1491))["top"]
        self.assertEqual([m["posicao"] for m in B.empatados(t)], [1, 2, 3])
        t = ranking(notas=(1500, 1490, 1489))["top"]  # intervalos só encostam: fechado, conta como empate
        self.assertEqual([m["posicao"] for m in B.empatados(t)], [1, 2])

    def test_third_tied_with_leader_counts_even_if_second_is_not(self):
        t = ranking(notas=(1500, 1480, 1479))["top"]
        t[2]["superior"] = 1499
        self.assertEqual([m["posicao"] for m in B.empatados(t)], [1, 3])


class RespostaTest(unittest.TestCase):
    def resp(self, slug, r) -> str:
        return B.resposta(B.POR_SLUG[slug], r).puro()

    def test_clear_leader(self):
        r = ranking(notas=(1483.17, 1381.1, 1317.4))
        r["top"][0]["amostra"] = 3054
        self.assertEqual(self.resp("agent-code", r),
                         "No Coding Index (Arena, dados de 04/12/2026), M1 (Max), da Anthropic, lidera sem empate com "
                         "1.483 pontos (intervalo de 95%: 1.478 a 1.488; 3.054 sessões), 102 à frente do 2º, entre 50 "
                         "modelos.")

    def test_two_tied_and_the_old_name(self):
        r = ranking("2026-11-22", 427, (1527, 1520, 1400), margem=6)
        r["top"][0]["organizacao"] = "google"
        s = self.resp("chat-text", r)
        self.assertTrue(s.startswith("No Text Arena (antiga LMArena, dados de 22/11/2026), há empate técnico entre os "
                                     "2 primeiros: M1 (Max), do Google, com 1.527 pontos (intervalo de 95%: 1.521 a "
                                     "1.533; 3.000 votos); e M2 (Max), da Anthropic, com 1.520 pontos"), s)
        self.assertTrue(s.endswith("a ordem entre eles não é conclusiva (entre 427 modelos)."), s)

    def test_three_tied(self):
        s = self.resp("chat-vision", ranking(notas=(1300, 1296, 1292)))
        self.assertIn("há empate técnico entre os 3 primeiros: M1 (Max)", s)
        self.assertIn("; e M3 (Max), da Anthropic, com 1.292 pontos", s)

    def test_tie_of_first_and_third_names_the_positions(self):
        # r1 do #273 (Kimi P1): só o 3º cruza o 1º; a frase não pode dizer "os 2 primeiros".
        r = ranking(notas=(1500, 1480, 1479))
        r["top"][2]["superior"] = 1499
        s = self.resp("chat-text", r)
        self.assertIn("há empate técnico entre o 1º e o 3º: M1 (Max)", s)
        self.assertIn("; e M3 (Max), da Anthropic, com 1.479 pontos", s)
        self.assertNotIn("M2", s)
        self.assertNotIn("primeiros", s)

    def test_index_scale_has_one_decimal(self):
        s = self.resp(B.ALINHAMENTO, ranking("2026-12-03", 68, (86.51, 78.1, 70.04), 2.0))
        self.assertIn("lidera sem empate com 86,5 pontos, numa escala de 0 a 100 (intervalo de 95%: 84,5 a 88,5; "
                      "3.000 sessões), 8,4 à frente do 2º, entre 68 modelos.", s)

    def test_tie_with_the_fifth(self):
        # Top 5: empate de quem não é vizinho do 1º nomeia as posições; três ou mais, sem "e ... e".
        r = ranking(notas=(1500.0, 1480.0, 1478.0, 1477.0, 1496.0 - 1.0))
        for m in r["top"][1:4]:
            m["inferior"], m["superior"] = m["nota"] - 1, m["nota"] + 1
        r["top"][4].update(nota=1476.0, inferior=1470.0, superior=1499.0)
        s = self.resp("chat-text", r)
        self.assertIn("há empate técnico entre o 1º e o 5º: M1 (Max)", s)
        self.assertNotIn("M2", s)
        r = ranking(notas=(1500.0, 1498.0, 1497.0, 1300.0, 1200.0))
        r["top"][2]["organizacao"] = "google"
        s = self.resp("chat-text", r)
        self.assertIn("entre os 3 primeiros: M1 (Max), da Anthropic, com 1.500 pontos", s)
        self.assertIn("; e M3 (Max), do Google, com 1.497 pontos", s)

    def test_missing_or_unknown_organization(self):
        r = ranking()
        r["top"][0]["organizacao"] = ""
        # r1 do #273 (agy P3): sem organização, sem vírgula entre sujeito e verbo.
        self.assertIn("2026), M1 (Max) lidera sem empate com", self.resp("agent", r))
        r["top"][0]["organizacao"] = "Nova Lab"
        self.assertIn("M1 (Max), da Nova Lab, lidera", self.resp("agent", r))

    def test_html_bolds_and_escapes(self):
        r = ranking()
        r["top"][0]["modelo"] = "<b>x</b> & y"
        h = B.resposta(B.POR_SLUG["agent"], r).html()
        self.assertIn("<strong>&lt;b&gt;x&lt;/b&gt; &amp; y</strong>", h)
        h = B.resposta(B.POR_SLUG["chat-text"], ranking(notas=(1500, 1499, 1400))).html()
        self.assertIn("há <strong>empate técnico</strong> entre", h)


class FormatoTest(unittest.TestCase):
    def test_effort_tags(self):
        self.assertEqual(B.nome_e_esforco("Claude Fable 5.2 (Max)"), ("Claude Fable 5.2", "Max"))
        self.assertEqual(B.nome_e_esforco("Gemini 4 Neon (xHigh)"), ("Gemini 4 Neon", "xHigh"))
        for nome in ("Dreamina Seedance 2.5 (720p)", "DeepSeek-V4-Pro (High, 20260813)", "Wan 3.0"):
            self.assertEqual(B.nome_e_esforco(nome), (nome, ""))

    def test_numbers(self):
        self.assertEqual((B._n(1817.5), B._n(1817.49), B._n(9146)), ("1.818", "1.817", "9.146"))
        self.assertEqual((B._d1(86.51), B._d1(86.45), B._d1(70.0)), ("86,5", "86,5", "70,0"))

    def test_org_names(self):
        self.assertEqual(B.de_org({"organizacao": "openai"}), ", da OpenAI")
        self.assertEqual(B.de_org({"organizacao": "alibaba"}), ", do Alibaba")
        self.assertEqual(B.de_org({"organizacao": " "}), "")
        self.assertEqual(B.de_org({"organizacao": "kling"}), ", da Kling")  # r1 do #273 (agy P3)
        self.assertEqual(B.de_org({"organizacao": "microsoft-ai"}), ", da Microsoft AI")  # r1 do #280 (agy P3)

    def test_open_license_is_case_insensitive(self):
        for lic, aberta in (("Proprietary", False), ("proprietary", False), (" OTHER ", False), ("", False),
                            ("MIT", True), ("mit", True), ("minimax-h3-community-license-agreement", True)):
            self.assertEqual(B.aberto({"licenca": lic}), aberta, lic)

    def test_unknown_license_fails_closed(self):
        # r2 do #273 (Kimi P1): licença fora da lista não vira "aberta" na FAQ; falha para alguém classificar.
        s = snap()
        s["rankings"]["chat-text"]["top"][1]["licenca"] = "ClosedAI Restricted"
        with self.assertRaises(B.RankingError) as cm:
            B.validar(s, date(2026, 12, 8))
        self.assertIn("licença desconhecida 'ClosedAI Restricted'", str(cm.exception))
        self.assertFalse(B.aberto({"licenca": "ClosedAI Restricted"}))

    def test_index_scale_must_stay_within_0_and_100(self):
        # r2 do #273 (Kimi P2): o Alignment Index fora de 0..100 é dado ruim, não frase publicada.
        for campo, valor in (("superior", 100.5), ("inferior", -0.1)):
            s = snap()
            s["rankings"][B.ALINHAMENTO]["top"][0][campo] = valor
            with self.subTest(campo=campo):
                with self.assertRaises(B.RankingError) as cm:
                    B.validar(s, date(2026, 12, 8))
                self.assertIn("fora de 0 a 100", str(cm.exception))
        s = snap()
        s["rankings"]["agent"]["top"][0]["superior"] = 1600  # a escala de pontos não tem teto
        B.validar(s, date(2026, 12, 8))


class PaginaTest(unittest.TestCase):
    """O template de verdade do repositório, gerado com um snapshot de teste."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.site = Path(self.tmp.name) / "_site"
        (self.site / "ferramentas/llm-ranking").mkdir(parents=True)
        (self.site / B.PAGE).write_text((REPO / B.PAGE).read_text(encoding="utf-8"), encoding="utf-8")
        self.snap_path = Path(self.tmp.name) / "s.json"

    def tearDown(self):
        self.tmp.cleanup()

    def build(self, s=None) -> str:
        (self.site / B.PAGE).write_text((REPO / B.PAGE).read_text(encoding="utf-8"), encoding="utf-8")
        self.snap_path.write_text(json.dumps(s or snap()), encoding="utf-8")
        B.build(self.snap_path, self.site, HOJE)
        return (self.site / B.PAGE).read_text(encoding="utf-8")

    def jsonld(self, html: str) -> list[dict]:
        raw = re.findall(r'<script type="application/ld\+json">(.*?)</script>', html, re.S)
        self.assertEqual(len(raw), 1)
        return json.loads(raw[0])["@graph"]

    def test_page_passes_the_site_check(self):
        self.build()
        self.assertEqual(C.check_llm_ranking(self.site), [])

    def test_cards_ids_and_order(self):
        p = texto(self.build())
        cards = [i for i in p.ids if i in B.POR_SLUG]
        self.assertEqual(cards, [r.slug for r in B.RANKINGS])
        for g, _, _ in B.GRUPOS:
            self.assertIn(g, p.ids)
        for ancora in ("tabela-resumo", "metodologia", "faq"):
            self.assertIn(ancora, p.ids)

    def test_dates_meta_and_jsonld(self):
        s = snap()
        s["rankings"]["video-video-edit"]["publicacao"] = "2026-12-06"
        html = self.build(s)
        self.assertEqual(html.count('<meta name="dados-publicados-em" content="2026-12-06">'), 1)
        self.assertEqual(html.count(f'<meta name="dados-versao" content="{B.versao(s)}">'), 1)
        g = self.jsonld(html)
        page = next(n for n in g if n["@type"] == "CollectionPage")
        self.assertEqual(page["dateModified"], "2026-12-06")
        ds = page["isBasedOn"][0]
        self.assertEqual(ds["@type"], "Dataset")
        self.assertGreaterEqual(len(ds["description"]), 50)
        self.assertIn("LMArena", ds["creator"]["alternateName"])
        self.assertIn("última publicação da fonte: <time datetime=\"2026-12-06\">06/12/2026</time> · conferido em "
                      "<time datetime=\"2026-12-08\">08/12/2026</time>", html)

    def test_jsonld_mirrors_the_visible_text(self):
        html = self.build()
        visivel = texto(html).texto()
        g = self.jsonld(html)
        itens = next(n for n in g if n["@type"] == "ItemList")["itemListElement"]
        self.assertEqual([i["url"] for i in itens], [f"{B.URL}#{r.slug}" for r in B.RANKINGS])
        for i in itens:
            self.assertIn(i["description"], visivel)
        faq = next(n for n in g if n["@type"] == "FAQPage")["mainEntity"]
        self.assertGreaterEqual(len(faq), 8)
        for q in faq:
            self.assertIn(q["name"], visivel)
            self.assertIn(q["acceptedAnswer"]["text"], visivel)

    def test_jsonld_escapes_lt(self):
        s = snap()
        s["rankings"]["agent"]["top"][0]["modelo"] = "</script><b>"
        html = self.build(s)
        self.assertNotIn("</script><b>", html.split("<body>")[0])
        self.assertIn("\\u003c/script>\\u003cb>", html)

    def test_stale_source_warning(self):
        s = snap()
        s["rankings"]["video-video-edit"]["publicacao"] = "2026-11-17"  # 21 dias: ainda não avisa
        s["rankings"]["chat-search"]["publicacao"] = "2026-11-16"  # 22 dias
        html = self.build(s)
        self.assertEqual(html.count('class="lc-parado"'), 1)
        self.assertIn("Sem nova publicação da Arena desde 16/11/2026 (22 dias).", html)

    def test_alignment_and_steering_cards(self):
        # Revisão do Gui de 09/12/2026: todos os cards com a coluna "Pontos (IC 95%)", sem link para a Arena; o
        # Alignment diz no card que vai de 0 a 100; o Steering tem pontos (convertidos no snapshot).
        html = self.build()
        al = html[html.index('id="agent-alignment"'):]
        al = al[:al.index("</article>")]
        self.assertIn('<span class="lc-selo">Preliminar</span>', al)
        self.assertIn("Pontos (IC 95%)", al)
        self.assertIn("Aqui os pontos vão de 0 a 100", al)
        self.assertIn('href="https://arena.ai/blog/ai-alignment-index"', al)
        self.assertNotIn("Índice (IC 95%)", html)
        self.assertEqual(html.count("lc-selo"), 2)  # a regra CSS e o card
        st = html[html.index('id="agent-steerability"'):]
        st = st[:st.index("</article>")]
        self.assertIn('<td class="lc-pts">1.323 <span class="lc-ic">1.308 a 1.338</span></td>', st)
        self.assertEqual(html.count("Pontos (IC 95%)"), 21)  # 20 cards e a tabela dos líderes
        self.assertNotIn("completo na Arena", html)
        self.assertNotIn('class="lc-link"', html)
        self.assertNotIn('class="lc-resp"', html)

    def test_card_explains_the_question_and_lists_the_top_5(self):
        html = self.build()
        for r in B.RANKINGS:
            c = html[html.index(f'id="{r.slug}"'):]
            c = c[:c.index("</article>")]
            with self.subTest(slug=r.slug):
                self.assertIn(f'<p class="lc-explica">{r.explica}</p>', c)
                self.assertEqual(c.count('<td class="lc-pos">'), 5)
                self.assertEqual(c.count('<td class="lc-pts">'), 5)
                self.assertIn(f'<td class="lc-pos">5º', c)
        # O ItemList do JSON-LD descreve cada ranking com a mesma frase do card.
        ld = json.loads(re.search(r'<script type="application/ld\+json">(.*?)</script>', html).group(1))
        itens = next(n for n in ld["@graph"] if n["@type"] == "ItemList")["itemListElement"]
        self.assertEqual([i["description"] for i in itens], [r.explica for r in B.RANKINGS])

    def test_filter_and_legend(self):
        html = self.build()
        f = html[html.index('<div class="lc-filtro"'):]
        f = f[:f.index("</div>")]
        self.assertEqual(re.findall(r'data-filtro="([a-z]+)"', f), ["todos", *[g for g, _, _ in B.GRUPOS]])
        self.assertEqual(f.count('aria-pressed="true"'), 1)
        self.assertIn('data-filtro="todos" aria-pressed="true"', f)
        self.assertNotIn("#tabela-resumo", f)
        self.assertNotIn("lc-indice", html)
        for termo in ("<dt>Pontos</dt>", "<dt>IC 95%</dt>", "<dt>Empate</dt>", "<dt>Sessões e votos</dt>"):
            self.assertIn(termo, html)
        # r1 do #280 (agy P2): âncoras dos cards e dos grupos descontam a barra presa no topo.
        self.assertRegex(html, r"\.lc\{[^}]*scroll-margin-top:76px")
        self.assertIn(".lc-grupo{scroll-margin-top:24px}", html)
        # r1 do #280 (agy P3): hash malformado não quebra o filtro; Voltar para um card escondido rola até ele.
        self.assertIn("try{return decodeURIComponent(h)}catch(e){return h}", html)
        self.assertIn("mostra(id(location.hash.slice(1)),true)", html)
        # A barra fica presa só na área dos cards: o filtro e os 5 grupos ficam dentro de #rankings, a tabela fora.
        w = html[html.index('<div class="lc-rankings" id="rankings">'):html.index('id="tabela-resumo"')]
        self.assertIn('class="lc-filtro"', w)
        self.assertEqual(w.count('<section class="lc-grupo"'), 5)
        # Sem JavaScript, nenhum grupo nasce escondido.
        self.assertNotIn("hidden", html[html.index('<section class="lc-grupo"'):html.index('id="tabela-resumo"')])

    def test_tie_marks(self):
        s = snap()
        s["rankings"]["code-webdev"] = ranking(notas=(1818, 1817.9, 1700))
        html = self.build(s)
        c = html[html.index('id="code-webdev"'):]
        c = c[:c.index("</article>")]
        self.assertEqual(c.count('<span class="lc-emp">empate</span>'), 2)
        self.assertIn('<span class="rs-emp">empate técnico com M2 (Max)</span>', html)
        self.assertIn("Em 1 dos 20 rankings o 1º está em empate técnico", html)

    def test_effort_tag_and_escape_in_cards(self):
        s = snap()
        s["rankings"]["agent"]["top"][0]["modelo"] = "A&B <x> (xHigh)"
        html = self.build(s)
        self.assertIn('A&amp;B &lt;x&gt; <span class="lc-esf">xHigh</span>', html)

    def test_summary_lines(self):
        s = snap()
        html = self.build(s)
        self.assertIn('<li><a href="#codigo">Código</a>: M1 em 1º nos 2.</li>', html)
        s["rankings"]["chat-search"]["top"][0]["modelo"] = "Outro (Max)"
        s["rankings"]["chat-vision"]["top"][0]["modelo"] = "Mais um"
        s["rankings"]["chat-document"]["top"][0]["modelo"] = "Quarto"
        s["rankings"]["chat-text"] = ranking(notas=(1500, 1499, 1400))
        html = self.build(s)
        self.assertIn('<li><a href="#chat">Chat</a>: M1 em conversa do dia a dia; Outro em busca na internet; Mais um '
                      'em entender imagens; Quarto em analisar documentos; 1 de 4 com empate técnico.</li>', html)
        s["rankings"]["chat-search"]["top"][0]["modelo"] = "M1 (High)"
        html = self.build(s)
        self.assertIn("Chat</a>: M1 em 1º em 2 de 4 (os outros: Mais um, Quarto); 1 de 4 com empate técnico.", html)
        # r2 do #273 (agy P3): um só outro líder, no singular.
        s["rankings"]["chat-vision"]["top"][0]["modelo"] = "M1"
        html = self.build(s)
        self.assertIn("Chat</a>: M1 em 1º em 3 de 4 (o outro: Quarto); 1 de 4 com empate técnico.", html)

    def test_effort_labels_text(self):
        # ok texto do Gui (r4 do #273, agy P3): os cards de Imagem mostram Medium; o método e a FAQ citam o nível.
        html = self.build()
        self.assertIn("O que significam Max, xHigh, High e Medium nos nomes dos modelos?", html)
        self.assertIn("as etiquetas como Max, xHigh, High e Medium dizem", html)
        self.assertNotIn("Max, xHigh e High", html)

    def test_open_weights_faq(self):
        html = self.build()
        self.assertIn("todos os modelos entre os 5 primeiros têm licença proprietária ou não informada", html)
        self.assertIn("Há modelos de pesos abertos entre os 5 primeiros?", html)
        s = snap()
        s["rankings"]["video-image-to-video"]["top"][2]["licenca"] = "MiniMax-H3-Community-License-Agreement"
        html = self.build(s)
        self.assertIn("Só um. Nos 20 rankings, o único modelo entre os 5 primeiros com licença aberta informada pela "
                      "fonte é M3 (Max) (MiniMax-H3-Community-License-Agreement), 3º em transformar imagem em vídeo.",
                      html)
        # r2 do #280 (agy P3): o mesmo modelo em dois rankings conta uma vez ("Só um", posições juntas).
        s["rankings"]["video-video-edit"]["top"][4]["licenca"] = "MiniMax-H3-Community-License-Agreement"
        s["rankings"]["video-video-edit"]["top"][4]["modelo"] = "M3 (Max)"
        s["rankings"]["video-video-edit"]["top"][2]["modelo"] = "Outro"
        html = self.build(s)
        self.assertIn("Só um. Nos 20 rankings, o único modelo entre os 5 primeiros com licença aberta informada pela "
                      "fonte é M3 (Max) (MiniMax-H3-Community-License-Agreement), 3º em transformar imagem em vídeo e "
                      "5º em editar vídeo.", html)
        s["rankings"]["chat-text"]["top"][4]["licenca"] = "MIT"
        html = self.build(s)
        self.assertIn("Poucos. Nos 20 rankings, os modelos entre os 5 primeiros com licença aberta informada pela fonte "
                      "são: M5 (Max) (MIT), 5º em conversa do dia a dia; M3 (Max) "
                      "(MiniMax-H3-Community-License-Agreement), 3º em transformar imagem em vídeo e 5º em editar "
                      "vídeo.", html)

    def test_price_faq_links_the_spreadsheet(self):
        html = self.build()
        self.assertIn('use a <a href="/ferramentas/planilha-custos-ia/">planilha de custos de IA em produção</a> do '
                      "site.", html)

    def test_attribution_and_head(self):
        html = self.build()
        self.assertIn('rel="license"', html)
        self.assertIn(B.DATASET_URL, html)
        self.assertEqual(html.count("<title>Ranking de LLMs e IA: Arena (LMArena) | Guilherme Favaron</title>"), 1)
        self.assertEqual(html.count("<h1>"), 1)
        h1 = re.search(r"<h1>(.*?)</h1>", html)
        self.assertIsNotNone(h1)
        self.assertIn("LMArena", h1.group(1) if h1 else "")
        self.assertNotIn("ordenar.js", html)
        self.assertEqual(html.count('<nav aria-label="Principal">'), 1)
        self.assertNotIn("—", html)


class RenderTest(unittest.TestCase):
    def test_markers(self):
        base = "".join(f"<!--LLM:{k}-->" for k in B.blocos(snap()))
        self.assertNotIn("<!--LLM:", B.render(base, snap()))
        with self.assertRaises(B.RankingError) as cm:
            B.render(base.replace("<!--LLM:faq-->", ""), snap())
        self.assertIn("['faq']", str(cm.exception))
        with self.assertRaises(B.RankingError):
            B.render(base + "<!--LLM:faq-->", snap())
        with self.assertRaises(B.RankingError) as cm:
            B.render(base + "<!--LLM:tabela-antiga-->", snap())
        self.assertIn("desconhecidos: ['tabela-antiga']", str(cm.exception))

    def test_template_has_each_marker_once(self):
        t = (REPO / B.PAGE).read_text(encoding="utf-8")
        self.assertEqual(sorted(B.MARKER.findall(t)), sorted(B.blocos(snap())))

    def test_version_is_the_sha256_of_the_canonical_form(self):
        import hashlib
        s = snap()
        self.assertEqual(B.versao(s), hashlib.sha256(B.serializar(s).encode()).hexdigest())
        s2 = copy.deepcopy(s)
        s2["verificado_em"] = "2026-12-09"
        self.assertNotEqual(B.versao(s), B.versao(s2))


class BuildTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def main(self, *argv):
        err, out = io.StringIO(), io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(out):
            code = B.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def test_errors(self):
        code, _, err = self.main("--snapshot", str(self.dir / "nao.json"), "--site", str(self.dir))
        self.assertEqual(code, 1)
        self.assertIn("snapshot não encontrado", err)
        (self.dir / "ruim.json").write_text("{", encoding="utf-8")
        code, _, err = self.main("--snapshot", str(self.dir / "ruim.json"), "--site", str(self.dir))
        self.assertIn("não é JSON válido", err)
        (self.dir / "ok.json").write_text(json.dumps(snap()), encoding="utf-8")
        code, _, err = self.main("--snapshot", str(self.dir / "ok.json"), "--site", str(self.dir))
        self.assertIn("rode o assemble_site.py antes", err)

    def test_ok(self):
        (self.dir / B.PAGE).parent.mkdir(parents=True)
        (self.dir / B.PAGE).write_text((REPO / B.PAGE).read_text(encoding="utf-8"), encoding="utf-8")
        (self.dir / "ok.json").write_text(json.dumps(snap()), encoding="utf-8")
        code, out, _ = self.main("--snapshot", str(self.dir / "ok.json"), "--site", str(self.dir))
        self.assertEqual((code, out), (0, "build_llm_ranking: 20 rankings, publicação mais recente de 2026-12-04\n"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
