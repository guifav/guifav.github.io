#!/usr/bin/env python3
"""Testes do scripts/build_radar.py (issue #261): seção /radar/ do AI Intelligence Radar."""
import contextlib
import copy
import hashlib
import html
import inspect
import io
import json
import unicodedata
from urllib.parse import urlsplit
import os
import re
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_radar as B  # noqa: E402
import rodape as R  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
REAL = json.loads((B.DADOS / "2026-12-05.json").read_text(encoding="utf-8"))
RESUMO_HOSTIL = 'Resumo com </script><script>alert(2)</script> & "aspas" dentro, longo o bastante para valer.'
E_RESUMO = html.escape(RESUMO_HOSTIL, quote=True)
# Impressão dos textos da Como funciona com a data em que entraram no ar (B.COMO_ATUALIZADO): ver o teste da página.
COMO_HASH = "b6dcb29bc8f8641e"
# Impressão do molde do arquivo /radar/ (a página renderizada com as edições fixas ARQUIVO_FIXAS e as partes do site
# trocadas por marcadores, sem a meta do lastmod) e o instante em B.ARQUIVO_ATUALIZADO.
ARQUIVO_HASH = "970d43c81e179d02"
# Edições congeladas para a impressão do molde: só os campos que o arquivo lê, com texto que nunca muda (as edições
# reais mudam o lastmod por conta própria).
ARQUIVO_FIXAS = [
    {"data": "2026-01-02", "nome": "Edição fixa mais nova", "resumo": "Resumo fixo da edição mais nova, com `código`.",
     "correcoes": [], "sinais": [{"titulo": "Sinal fixo A com `código`", "ancora": "sinal-fixo-a"},
                                 {"titulo": "Sinal fixo B", "ancora": "sinal-fixo-b"}]},
    {"data": "2026-01-01", "nome": "Edição fixa mais antiga", "resumo": "Resumo fixo da edição mais antiga.",
     "correcoes": [], "sinais": [{"titulo": "Sinal fixo C", "ancora": "sinal-fixo-c"}]},
]
SERIE = {"@type": "CreativeWorkSeries", "@id": "https://guifav.dev/radar/#radar", "name": "AI Intelligence Radar",
         "url": "https://guifav.dev/radar/", "inLanguage": "pt-BR", "author": {"@id": "https://guifav.dev/#person"},
         "publisher": {"@id": "https://guifav.dev/#person"}, "publishingPrinciples": "https://guifav.dev/radar/como-funciona/",
         "isPartOf": {"@id": "https://guifav.dev/#website"}}


def ed(**kw) -> dict:
    """Edição válida mínima (cópia profunda da real, com trocas)."""
    e = copy.deepcopy(REAL)
    if "data" in kw and kw["data"] != REAL["data"] and "nome" not in kw:
        kw["nome"] = f"Edição de teste do dia {kw['data']}"  # nomes iguais entre edições são erro
    e.update(kw)
    return e


class _Doc(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tags, self.ld, self._ld, self.text, self._skip = [], [], False, [], 0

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


def doc(html: str) -> _Doc:
    d = _Doc()
    d.feed(html)
    d.close()
    return d


def arquivo_impressao() -> str:
    parts = {k: f"<!-- parte {k} -->" for k in B.shared_parts(B.COURSES_INDEX.read_text(encoding="utf-8"))}
    h = B.render_indice(parts, copy.deepcopy(ARQUIVO_FIXAS))
    h, n = re.subn(r'\n  <meta name="dados-publicados-em" content="[^"]*">', "", h)
    assert n == 1, n
    return hashlib.sha256(h.encode()).hexdigest()[:16]


def como_impressao(h: str) -> str:
    """Impressão do que o leitor vê na Como funciona: a description e o texto visível do <main> (títulos, listas,
    botão), sem as tags. Cabeçalho, menu e rodapé ficam fora: são do site, não da página."""
    main = re.search(r"<main[^>]*>(.*?)</main>", h, flags=re.S).group(1)
    texto = " ".join(" ".join(doc(main).text).split())
    desc = [m["content"] for m in doc(h).find("meta", name="description")]
    return hashlib.sha256(json.dumps([desc, texto], ensure_ascii=False).encode()).hexdigest()[:16]


def node(d: _Doc, tipo: str) -> dict:
    """O nó de um tipo no único JSON-LD da página (um @graph): exatamente um."""
    assert len(d.ld) == 1, len(d.ld)
    achados = [n for n in json.loads(d.ld[0])["@graph"] if n.get("@type") == tipo]
    assert len(achados) == 1, (tipo, len(achados))
    return achados[0]


class ValidateTest(unittest.TestCase):
    def bad(self, e, msg, nome="2026-12-05.json"):
        with self.assertRaises(B.BuildError) as cm:
            B.validate(e, nome)
        self.assertIn(msg, str(cm.exception))

    def test_real_edition_is_valid(self):
        self.assertEqual(B.validate(ed(), "2026-12-05.json")["data"], "2026-12-05")

    def ed_acao(self, **kw):
        """Edição de B.ACAO_DESDE em diante: cada sinal traz a ação curta do email (`acao`)."""
        e = ed(data=B.ACAO_DESDE, **kw)
        for i, s in enumerate(e["sinais"], 1):
            s["acao"] = f"Rodar o teste {i} numa tarefa real antes de adotar a versão."
        return e

    def test_acao_obrigatoria_a_partir_de_acao_desde(self):
        self.assertEqual(B.ACAO_DESDE, "2026-12-11")
        n = f"{B.ACAO_DESDE}.json"
        self.assertEqual(B.validate(self.ed_acao(), n)["sinais"][0]["acao"],
                         "Rodar o teste 1 numa tarefa real antes de adotar a versão.")
        sem = self.ed_acao()
        del sem["sinais"][1]["acao"]
        self.bad(sem, "sinal 2: campos", nome=n)
        # antes da data o campo não existe: as edições publicadas ficam como estão
        antes = ed()
        antes["sinais"][0]["acao"] = "Uma ação qualquer."
        self.bad(antes, "sinal 1: campos")
        dia_antes = ed(data="2026-12-10")
        B.validate(dia_antes, "2026-12-10.json")
        dia_antes["sinais"][0]["acao"] = "Uma ação qualquer."
        self.bad(dia_antes, "sinal 1: campos", nome="2026-12-10.json")

    def test_acao_fica_fora_da_pagina_e_do_rss(self):
        """`acao` é só do email: nenhum arquivo que o gerador escreve (edição, arquivo, RSS) leva a frase."""
        acao = "Frase única de ação que só o email mostra hoje."
        e = self.ed_acao()
        for s in e["sinais"]:
            s["acao"] = acao
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / f"{B.ACAO_DESDE}.json").write_text(json.dumps(e, ensure_ascii=False), encoding="utf-8")
            pages = B.build(dados=Path(d))
        self.assertIn(f"{B.ACAO_DESDE}/index.html", pages)
        self.assertIn("rss.xml", pages)
        for rel, conteudo in pages.items():
            with self.subTest(rel=rel):
                self.assertNotIn(acao, conteudo)
                self.assertNotIn(html.escape(acao), conteudo)

    def test_acao_uma_frase_curta(self):
        n = f"{B.ACAO_DESDE}.json"
        self.assertEqual(B.ACAO_MAX, 160)
        self.assertEqual(B.ACAO_MIN, 20)
        ok = ("A" * 19 + ".", "Atualizar para a 0.35.0 depois de um teste em homologação.", "Revisar o `managed-settings.json` antes.",
              "Conferir se `a. B` aparece no código.", "A" * 159 + ".", "Usar `x` e `y`, nesta ordem, na versão 2.1.340.",
              "Copiar o `../settings.json` do host antes de subir.", "Ler a seção (notas da versão) antes de subir.",
              "Migrar para `ASP.NET` 10 antes de subir.", "Usar o `settings.json` do host.", "Conferir `a.Bc` no código.",
              "Conferir `Fim! Outra? Frase.` no log.", "Subir a v2.1.340 com o `Node.js` 24.", "Compilar o `llama.cpp` na versão 1.2 antes.",
              "Atualizar para o Python 3.14 antes de subir.", "Testar a 0.35.0 e a 2.61 em homologação.")
        for v in ok:
            with self.subTest(v=v):
                e = self.ed_acao()
                e["sinais"][0]["acao"] = v
                B.validate(e, n)
        ruins = (("A" * 160 + ".", "161 caracteres, esperado de 20 a 160"), ("Sem ponto final", "uma frase só"),
                 ("Primeira frase. Segunda frase.", "uma frase só"), ("Pergunta? Resposta.", "uma frase só"),
                 ("Uau! Mais uma.", "uma frase só"), ("Fim com reticências...", "uma frase só"),
                 ("Fim com reticências\u2026", "uma frase só"), ("Duas\u2026 frases.", "uma frase só"), ("Reticências antes do ponto\u2026.", "uma frase só"),
                 ("Fim..", "uma frase só"), ("Revisar a versão...depois de homologar.", "uma frase só"),
                 ("Revisar as opções (versão 1, 2, etc...).", "uma frase só"),
                 ('A nota diz "atualize." Depois teste.', "uma frase só"), ("Ler (antes de tudo.) Depois subir.", "uma frase só"),
                 ("Isto acaba?\u201d Outra frase.", "uma frase só"), ("Fim!) Outra frase.", "uma frase só"),
                 ("Atualize.Depois teste.", "uma frase só"), ("Atualize!Depois teste.", "uma frase só"),
                 ("Atualize?Depois teste.", "uma frase só"), ('Diz "atualize."Depois teste.', "uma frase só"),
                 ("Atualize.Ótimo teste.", "uma frase só"),
                 ("Atualize.O servidor precisa reiniciar.", "uma frase só"), ("Atualize.A versão nova.", "uma frase só"),
                 ("Atualize.É importante testar.", "uma frase só"), ("Atualize.ótimo teste.", "uma frase só"),
                 ("Atualize.depois teste.", "uma frase só"), ("Primeira frase.segunda frase.", "uma frase só"),
                 ("Atualize.o servidor agora.", "uma frase só"), ("Usar o settings.json do host.", "vão entre crases"),
                 ("Compilar o llama.cpp antes de subir.", "vão entre crases"), ("A" * 18 + ".", "19 caracteres, esperado de 20 a 160"),
                 ("Atualize.2 servidores precisam reiniciar.", "uma frase só"),
                 ("Atualize.2027 será o ano da migração.", "uma frase só"), ("Instalar a versão 2.`npm ci` roda depois.", "uma frase só"), ("Testar a versão 2. Depois subir.", "uma frase só"),
                 ("Atualize\uff01Depois confira o resultado.", "uma frase só"),
                 ("Atualize\u3002Depois confira o resultado.", "uma frase só"),
                 ("Atualize\uff0eDepois confira o resultado.", "uma frase só"), ("Atualize\u061f Depois confira tudo.", "uma frase só"),
                 ("Atualizar os servidores ainda hoje!", "uma frase só"), ("Atualizar os servidores ainda hoje?", "uma frase só"),
                 ("Atualizar os servidores ainda hoje", "uma frase só"), ("Atualizar os servidores ainda hoje\u2026", "uma frase só"),
                 ("Atualize\u203d Depois confira tudo.", "uma frase só"), ("Atualize a 2\uff013 agora mesmo.", "uma frase só"),
                 ("Atualize a \u0663.\u0664 agora mesmo.", "uma frase só"),
                 ("Atualize\u2047 Depois confira tudo.", "uma frase só"), ("Atualize\u2048 Depois confira tudo.", "uma frase só"),
                 ("Atualize\u203c Depois confira tudo.", "emoji"),
                 ("Atualize\u00bfdepois confira tudo.", "uma frase só"), ("Atualize\u0589 Depois confira tudo.", "uma frase só"),
                 ("Primeira frase.`Segunda frase`.", "uma frase só"), ("Atualize.`O servidor` reinicia.", "uma frase só"),
                 ("Fim.`x` de novo.", "uma frase só"), (".", "1 caracteres, esperado de 20 a 160"), ("Atualizar o host.", "17 caracteres, esperado de 20 a 160"), ("Atualize!O servidor cai.", "uma frase só"),
                 ("Atualize!depois teste.", "uma frase só"), ("Atualize?depois teste.", "uma frase só"),
                 ("Atualize!.", "uma frase só"), ("Atualize?.", "uma frase só"), ("Por quê? Porque sim.", "uma frase só"),
                 ("Migrar para ASP.NET 10 antes.", "vão entre crases"),
                 ("Termina em código `x.`", "uma frase só"), ("", "texto vazio"), (7, "texto vazio"),
                 ("Com travessão \u2014 no meio.", "travessão"), ("O Roger mandou.", "nome interno"),
                 ("Nao tem acento.", "sem acento"), ("Até 3 de dezembro.", "sem o ano"))
        for v, msg in ruins:
            with self.subTest(v=v):
                e = self.ed_acao()
                e["sinais"][1]["acao"] = v
                self.bad(e, msg, nome=n)
                self.bad(e, "sinal 2: acao", nome=n)

    def test_file_name_and_date(self):
        self.bad(ed(), "se chama AAAA-MM-DD.json", nome="2026-12-05.md")
        self.bad(ed(), "diferente do nome do arquivo", nome="2026-12-06.json")
        self.bad(ed(data="2026-02-30"), "data inválida", nome="2026-02-30.json")
        self.bad(ed(schema=1), "schema 1, esperado 2")
        self.bad(ed(schema=3), "schema 3")
        self.bad(ed(schema=True), "schema True")

    def test_edition_name(self):
        for n in ("Cinco palavras bem contadas aqui", "Seis palavras no nome da edição", "Sete palavras: o máximo do nome aceito",
                  "Qwen4 aberto, SGLang 1.0 e Claude corporativo", "Agentes em produção: o que mudou hoje"):
            with self.subTest(n=n):
                B.validate(ed(nome=n), "2026-12-05.json")
        for n, msg in (("Quatro palavras só aqui", "nome: 4 palavras"), ("Oito palavras é uma além do limite aqui", "nome: 8 palavras"),
                       ("Um nome com ponto no fim.", "sem pontuação no fim"), ("Um nome que termina em dois pontos:", "sem pontuação no fim"),
                       ("Nome com `código` dentro e mais", "sem código"), ("", "nome: texto vazio"), (5, "nome: texto vazio"),
                       ("Nome com dois  espaços no meio", "espaço sobrando"), ("Nome com travessão \u2014 no meio", "travessão"),
                       ("O Roger escreveu este nome hoje", "nome interno"), ("Nome nao acentuado aqui de novo", "sem acento"),
                       ("Nome\tcom tabulação no meio ok", "caractere de controle"),
                       ("Um nome que termina com reticências\u2026", "sem pontuação no fim"),
                       ("Um nome que termina com exclamação\uff01", "sem pontuação no fim"),
                       ("Um nome que termina com pergunta\uff1f", "sem pontuação no fim"),
                       ('Um nome que termina com "aspas"', "sem pontuação no fim"),
                       ("Um nome que termina com \u201caspas\u201d", "sem pontuação no fim"),
                       ("Um nome que termina com (parêntese)", "sem pontuação no fim"),
                       ("Um nome que termina com \u00abaspas\u00bb", "sem pontuação no fim"),
                       ("Um nome que termina com exclamação!", "sem pontuação no fim"),
                       ("Um nome que termina com pergunta?", "sem pontuação no fim"),
                       ("Um nome que termina com vírgula,", "sem pontuação no fim"),
                       ("Um nome que termina em ponto-e-vírgula;", "sem pontuação no fim"),
                       ("Um nome que termina com hífen-", "sem pontuação no fim"),
                       ("a \xa0 \xa0 \xa0 b", "só o espaço comum"),
                       ("Um dois três quatro cinco seis sete\xa0oito", "só o espaço comum"),
                       ("Um\xa0dois três quatro cinco", "só o espaço comum"),
                       ("Um dois\u202ftrês quatro cinco seis", "só o espaço comum"),
                       ("Um dois\u2009três quatro cinco seis", "só o espaço comum"),
                       ("Um dois\u3000três quatro cinco seis", "só o espaço comum"),
                       ("Um dois três quatro cinco.\u200b", "caractere de controle"),
                       ("a \u200b \u200b \u200b b", "caractere de controle"),
                       ("Um dois três quatro\ufeff cinco", "caractere de controle"),
                       ("Um dois três quatro\u2060cinco seis", "caractere de controle"),
                       ("Um dois três quatro cin\u00adco", "caractere de controle"),
                       (unicodedata.normalize("NFD", "O que já mudou esta semana"), "forma Unicode NFC")):
            with self.subTest(n=n):
                self.bad(ed(nome=n), msg)
        e = ed()
        del e["nome"]
        self.bad(e, "campos")
        # o nome é o título da página ("<nome> | Guilherme Favaron"): até 55 caracteres
        B.validate(ed(nome="Palavrasbemcompridas " * 2 + "a b c"), "2026-12-05.json")  # 47
        self.bad(ed(nome="Umapalavramuitocomprida outrapalavracomprida maisuma e outra"), "60 caracteres, o máximo é 55")
        B.validate(ed(nome="a" * 47 + " b c d e"), "2026-12-05.json")  # 55, no limite
        self.bad(ed(nome="a" * 48 + " b c d e"), "56 caracteres, o máximo é 55")

    def test_resumo(self):
        """Auditoria de 05/12: resumo próprio de 70 a 160 caracteres, frase com ponto final, sem reticências nem código."""
        for r in ("a" * 69 + ".", "x " * 79 + "y."):  # 70 e 160 caracteres
            with self.subTest(n=len(r)):
                B.validate(ed(resumo=r), "2026-12-05.json")
        for r, msg in (("a" * 68 + ".", "resumo: 69 caracteres, esperado de 70 a 160"),
                       ("x " * 80 + ".", "resumo: 161 caracteres"),
                       ("a" * 80, "termina em ponto final"), ("a" * 80 + "...", "sem reticências"),
                       ("a" * 80 + "..", "sem reticências"), ("a" * 80 + "\u2026", "termina em ponto final"),
                       ("Qwen4 aberto com 1M de contexto... e SGLang v1.0.0 com contrato duro de compatibilidade.", "sem reticências"),
                       ("Qwen4 aberto com 1M de contexto\u2026 e SGLang v1.0.0 com contrato duro de compatibilidade.", "sem reticências"),
                       ("Qwen4 aberto com 1M de contexto e SGLang v1.0.0 com contrato duro de compatibilidade\u2026.", "sem reticências"),
                       ("Um resumo com `código` dentro e mais texto para passar do mínimo de setenta caracteres.",
                        "sem código"),
                       ("Um resumo sem acento nao passa, mesmo com o tamanho certo para o mínimo de setenta.", "sem acento"),
                       ("", "resumo: texto vazio"), (None, "resumo: texto vazio")):
            with self.subTest(r=r):
                self.bad(ed(resumo=r), msg)
        e = ed()
        del e["resumo"]
        self.bad(e, "campos")

    def test_reserved_ids_cover_the_pages_and_the_scripts(self):
        """Todo id que as páginas geradas emitem (fora as âncoras dos sinais) e todo getElementById dos scripts do site
        está em IDS_RESERVADOS: um id novo no menu, na caixa ou num script obriga a reservar."""
        # a edição real e uma montagem com duas edições, uma corrigida (blocos que só aparecem assim: edicoes, correcoes)
        nova = ed(correcoes=[{"quando": "2026-12-05T10:00:00-03:00", "texto": "Corrigido um número."}])
        with tempfile.TemporaryDirectory() as t:
            for e in (nova, ed(data="2026-12-04")):
                (Path(t) / f"{e['data']}.json").write_text(json.dumps(e, ensure_ascii=False), encoding="utf-8")
            montagens = [B.build(), B.build(dados=Path(t))]
            eds = B.carregar() + B.carregar(Path(t))
        ancoras = {s["ancora"] for e in eds for s in e["sinais"]}
        emitidos = {x for pages in montagens for k, v in pages.items() if k.endswith(".html") for x in B.ids(v)} - ancoras
        self.assertTrue({"theme-toggle", "radar-email", "assinar", "edicoes", "correcoes"} <= emitidos)
        self.assertEqual(emitidos - B.IDS_RESERVADOS, set())
        # fragmentos de @id do JSON-LD que apontam para a própria página (url#x): um sinal com âncora x seria o mesmo nó
        def ids_ld(o):
            if isinstance(o, dict):
                if isinstance(o.get("@id"), str):
                    yield o["@id"]
                for v in o.values():
                    yield from ids_ld(v)
            elif isinstance(o, list):
                for v in o:
                    yield from ids_ld(v)
        frag = set()
        for pages in montagens:
            for k, v in pages.items():
                if not k.endswith(".html"):
                    continue
                url = B.SITE + B.BASE + k.rsplit("index.html", 1)[0]  # as chaves são relativas a /radar/
                for bloco in re.findall(r'<script type="application/ld\+json">(.*?)</script>', v, re.S):
                    frag |= {i.split("#", 1)[1] for i in ids_ld(json.loads(bloco)) if i.startswith(url + "#")}
        self.assertTrue({"edicao", "trilha", "radar"} <= frag, frag)
        self.assertEqual(frag - B.IDS_RESERVADOS, set())
        # ids procurados (getElementById) e ids criados pelos scripts com valor fixo (id: '...' ou setAttribute('id', '...');
        # um prefixo concatenado, como 'aula-' + n, fica fora)
        padroes = (
            r"getElementById\(['\"]([^'\"]+)['\"]\)",
            r"\bid:\s*['\"]([^'\"]+)['\"](?!\s*\+)",
            r"setAttribute\(['\"]id['\"],\s*['\"]([^'\"]+)['\"]\)",
        )
        js = {m for f in sorted((ROOT / "assets").glob("*.js")) for pat in padroes
              for m in re.findall(pat, f.read_text(encoding="utf-8"))}
        self.assertTrue({"i18n-en", "lang-toggle", "theme-toggle", "guifav-auth-menu", "guifav-save-article",
                         "inicio-radar-sw-label", "inicio-radar-sw-retry", "sw-radar-inicio",
                         "materiais-intro", "materiais-perfil-erro", "materiais-perfil-recarregar",
                         "emails-intro", "emails-perfil-erro", "emails-perfil-recarregar", "emails-foot"} <= js)
        self.assertEqual(js - B.IDS_RESERVADOS, set())
        # ids reais de conta/index.html (inclui painéis consultados dinamicamente por assets/conta.js, como 'p-' + tab)
        conta_ids = set(B.ids((ROOT / "conta" / "index.html").read_text(encoding="utf-8")))
        self.assertTrue({"p-inicio", "p-salvos", "p-cursos", "p-materiais", "p-emails", "p-perfil",
                         "salvos-lista", "conta-toast-undo", "f-site-hint", "lgpd-modal-titulo",
                         "inicio-radar-email", "inicio-radar-sw-label", "inicio-radar-sw-retry", "sw-radar-inicio",
                         "curso-sutskever-carregando", "curso-sutskever-erro", "curso-sutskever-recarregar",
                         "curso-sutskever-cta", "materiais-intro", "materiais-email", "materiais-perfil-erro",
                         "materiais-perfil-recarregar", "materiais-erro-load", "materiais-recarregar",
                         "emails-intro", "emails-email", "emails-perfil-erro", "emails-perfil-recarregar",
                         "emails-erro-load", "emails-erro-msg", "emails-recarregar", "emails-bloqueado",
                         "emails-carregando", "emails-lista", "emails-foot", "sw-radar", "sw-ei"} <= conta_ids, conta_ids)
        self.assertEqual(conta_ids - B.IDS_RESERVADOS, set())
        linkedin_ids = set(B.ids((ROOT / "conta" / "linkedin" / "index.html").read_text(encoding="utf-8")))
        self.assertIn("linkedin-status", linkedin_ids)
        self.assertEqual(linkedin_ids - B.IDS_RESERVADOS, set())
        unir_ids = set(B.ids((ROOT / "conta" / "unir" / "index.html").read_text(encoding="utf-8")))
        self.assertTrue({"unir-main", "unir-revisar", "unir-btn-confirmar", "unir-erro"} <= unir_ids)
        self.assertEqual(unir_ids - B.IDS_RESERVADOS, set())

    def test_build_refuses_a_repeated_id(self):
        with tempfile.TemporaryDirectory() as t:
            e = ed()
            e["sinais"][0]["ancora"] = "radar-email"
            (Path(t) / "2026-12-05.json").write_text(json.dumps(e, ensure_ascii=False), encoding="utf-8")
            with mock.patch.object(B, "IDS_RESERVADOS", frozenset()):
                with self.assertRaises(B.BuildError) as cm:
                    B.build(dados=Path(t))
        self.assertEqual(str(cm.exception), "radar/2026-12-05/index.html: id repetido na página: radar-email (âncora de "
                                            "sinal igual a um id do site?)")
        self.assertEqual(B.ids('<a id="x"><b id="y"/><script>var s = \'<i id="z">\';</script>'), ["x", "y"])

    def test_daily_opening_and_dates_with_year(self):
        """A edição é diária: a abertura não começa pela semana; toda data por extenso leva o ano."""
        for a in ("A semana marcou tudo.", "Nesta semana, nada.", "esta semana foi forte.", "Na semana passada, x.",
                  "NESTA SEMANA, nada.", "Nessa semana, três sinais.", "Essa semana trouxe novidades.",
                  "Na última semana, modelos abertos avançaram.", "Semana passada, nada mudou.", "Semana de lançamentos.",
                  "Uma semana forte para modelos abertos.", "A\xa0semana começou bem.", "Foi uma boa semana, enfim.",
                  "\u201cSemana decisiva\u201d para agentes.", "(Semana decisiva) para agentes.", "A \u201csemana\u201d foi decisiva.",
                  '"Semana forte" para modelos.', "Na `semana` passada, x.",
                  "Nas últimas quatro semanas, modelos abertos avançaram.", "Semanas de lançamentos trouxeram modelos."):
            with self.subTest(a=a):
                self.bad(ed(abertura=a), "abertura começa pela semana")
        for a in ("O dia teve três sinais, e a semana segue.", "Três sinais hoje, nenhum da semana passada.",
                  "Hoje o destaque é a semanal do vLLM.", "A semanal do vLLM saiu hoje.",
                  "O dia teve três sinais que levaram semanas."):
            with self.subTest(a=a):
                B.validate(ed(abertura=a), "2026-12-05.json")
        for t, d in (("Saiu em 3 de dezembro.", "3 de dezembro"), ("Saiu em 1º de março, cedo.", "1º de março"),
                     ("Em 31 de janeiro de manhã.", "31 de janeiro"), ("De 3 a 5 de dezembro.", "5 de dezembro"),
                     ("Saiu em 12 de outubro, com 2026 depois.", "12 de outubro"), ("Saiu em 03 de dezembro.", "03 de dezembro"),
                     ("Saiu em 3 de Dezembro.", "3 de Dezembro"), ("Saiu em 1° de dezembro.", "1° de dezembro"),
                     ("Saiu em 3 de dezembro de 20260.", "3 de dezembro"), ("Saiu em 3\xa0de dezembro.", "3\xa0de dezembro"),
                     ("Saiu em 3 de dezembro de 26.", "3 de dezembro"), ("Saiu em 1.º de dezembro.", "1.º de dezembro"),
                     ("Saiu em 3 de dezembro de 2026a.", "3 de dezembro"),
                     ("Saiu em 3 de dezembro de \u0662\u0660\u0662\u0666.", "3 de dezembro"),
                     ("Saiu em 3 de dezembro de \uff12\uff10\uff12\uff16.", "3 de dezembro"),
                     ("Saiu em 3 de dezembro de 2026\u0661.", "3 de dezembro"),
                     ("Saiu em 3 de dezembro de 2026.5.", "3 de dezembro"), ("Saiu em 3 de dezembro de 2026,5.", "3 de dezembro"),
                     ("Saiu em 3 de dezembro de 2026\u0301.", "3 de dezembro"), ("Saiu em 3 de dezembro de 2026-27.", "3 de dezembro"),
                     ("Saiu em 3 de dezembro de 2026/27.", "3 de dezembro"), ("Saiu em 3 de dezembro de 2026_x.", "3 de dezembro"),
                     ("Saiu em 3 de dezembro de 2026.\u0665.", "3 de dezembro"), ("Saiu em 3 de dezembro de 2026,\uff15.", "3 de dezembro"),
                     ("Saiu em 3 de dezembro de 2026\u20265.", "3 de dezembro"), ("Saiu em 3 de dezembro de 2026\u2026\u0665.", "3 de dezembro"),
                     ("Saiu em (3 de dezembro de 2026)5.", "3 de dezembro"), ("Saiu em 3 de dezembro de 2026:5.", "3 de dezembro"),
                     ("Saiu em 3 de dezembro de 2026..5.", "3 de dezembro"), ("Saiu em 3 de dezembro de 2026.)\u0665.", "3 de dezembro"),
                     ("Saiu em 3 de dezembro de 2026.).a", "3 de dezembro"), ("Saiu em 3 de dezembro de 2026\u2026\u2026x", "3 de dezembro")):
            with self.subTest(t=t):
                self.bad(ed(abertura=t), f"data {d!r} sem o ano")
                e = ed()
                e["sinais"][1]["o_que_aconteceu"] = t
                self.bad(e, f"sinal 2: o_que_aconteceu: data {d!r} sem o ano")
        for t in ("Saiu em 3 de dezembro de 2026.", "De 3 a 5 de dezembro de 2026.", "Em dezembro de 2026, nada.",
                  "Saiu em 1º de março de 2027.", "A versão `3 de dezembro` é um nome.", "Os 13 de dezembro de 2026.",
                  "Venceu por 3 de maioria simples.",  # "de maio" dentro de outra palavra não é data
                  "Queda de 1,5 de maio a julho de 2026.", "Da versão 2.5 de abril até a 3.0 de dezembro de 2026.",
                  "Saiu em 3 de dezembro de\xa02026.", "Saiu em 03 de Dezembro de 2026.", "Saiu em 1° de março de 2027.",
                  "Saiu em 1.º de dezembro de 2026.", "O dia teve três sinais, e a (semana) segue.",
                  "Os 3 `releases` de maio trouxeram ganhos.", "Saiu em 3 de dezembro de 2026, às 9h.",
                  "Saiu em 3 de dezembro de 2026; depois, nada.", "Saiu (em 3 de dezembro de 2026) cedo.",
                  "Saiu em \u201c3 de dezembro de 2026\u201d.", "Saiu em 3 de dezembro de 2026: cedo.", "Saiu em 3 de dezembro de 2026",
                  "Saiu em 3 de dezembro de 2026! Enfim.", "Saiu em 3 de dezembro de 2026, e 4 de dezembro de 2026.",
                  "Saiu em 3 de dezembro de 2026\xa0cedo.", "Saiu em [3 de dezembro de 2026].",
                  "O lançamento saiu em 3 de dezembro de 2026\u2026", "Saiu em 3 de dezembro de 2026\u2026 e depois mais nada.",
                  "Saiu (em 3 de dezembro de 2026).", "Saiu em \u201c3 de dezembro de 2026\u201d), enfim.",
                  "Saiu em 3 de dezembro de 2026?! Sim."):
            with self.subTest(t=t):
                B.validate(ed(abertura=t), "2026-12-05.json")

    def test_edition_name_is_escaped(self):
        """O nome em todo lugar onde aparece: h1, lista, <title>, og e twitter, JSON-LD e RSS. Nada vira tag, e cada
        formato devolve o nome original quando lido de volta."""
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            n = 'Nome <b>tag</b> & "aspas" </script> fim'
            (d / "2026-12-05.json").write_text(json.dumps(ed(nome=n), ensure_ascii=False), encoding="utf-8")
            pages = B.build(dados=d)
            esc = "Nome &lt;b&gt;tag&lt;/b&gt; &amp; &quot;aspas&quot; &lt;/script&gt; fim"
            self.assertIn(f'<a href="/radar/2026-12-05/">{esc}</a>', pages["index.html"])
            h = pages["2026-12-05/index.html"]
            self.assertIn(f"<h1>{esc}</h1>", h)
            dd = doc(h)
            titulo = f"{n} | Guilherme Favaron"
            self.assertIn(f"<title>{esc} | Guilherme Favaron</title>", h)
            for k, attr in (("og:title", "property"), ("twitter:title", "name")):
                with self.subTest(k=k):
                    self.assertEqual([m["content"] for m in dd.find("meta", **{attr: k})], [titulo])
            self.assertEqual(node(dd, "NewsArticle")["headline"], f"{n}: AI Intelligence Radar, 5 de dezembro de 2026")
            self.assertEqual(node(dd, "BreadcrumbList")["itemListElement"][2]["name"], n)
            self.assertEqual(node(doc(pages["index.html"]), "CollectionPage")["hasPart"][0]["headline"],
                             f"{n}: AI Intelligence Radar, 5 de dezembro de 2026")
            self.assertIn(f'<div class="crumbs"><a href="/radar/">AI Intelligence Radar</a> / {esc}</div>', h)
            rss = ET.fromstring(pages["rss.xml"])
            self.assertEqual(rss.find("./channel/item/title").text, f"{n}: AI Intelligence Radar, 5 de dezembro de 2026")
            for p in pages.values():
                self.assertNotIn("<b>tag", p)
            self.assertEqual(h.count("</script>"), h.count("<script"))

    def test_edition_names_are_unique(self):
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            pares = [("Um nome qualquer para a edição", o) for o in ("UM NOME QUALQUER PARA A EDIÇÃO",)]
            # casefold desfaz a composição de ΐ: sem o NFC depois dele, as duas caixas dariam chaves diferentes
            pares.append(("Edição sobre o grego \u0390 e mais", "EDIÇÃO SOBRE O GREGO \u03aa\u0301 E MAIS"))
            self.assertEqual(B.chave_nome(pares[1][0]), B.chave_nome(unicodedata.normalize("NFC", pares[1][1])))
            for primeiro, outro in pares:
                with self.subTest(outro=ascii(outro)):
                    for x, n in (("2026-12-05", primeiro), ("2026-12-06", unicodedata.normalize("NFC", outro))):
                        (d / f"{x}.json").write_text(json.dumps(ed(data=x, nome=n), ensure_ascii=False), encoding="utf-8")
                    with self.assertRaises(B.BuildError) as cm:
                        B.carregar(d)
                    self.assertIn("igual ao da edição de", str(cm.exception))
            (d / "2026-12-06.json").write_text(json.dumps(ed(data="2026-12-06", nome="Outro nome para a outra edição"),
                                                          ensure_ascii=False), encoding="utf-8")
            self.assertEqual(len(B.carregar(d)), 2)

    def test_exact_keys(self):
        e = ed()
        e["extra"] = 1
        self.bad(e, "campos")
        e = ed()
        del e["ruido"]
        self.bad(e, "campos")
        e = ed()
        e["sinais"][0]["nota"] = 4.4
        self.bad(e, "sinal 1: campos")

    def test_texts_are_nfc(self):
        self.bad(ed(abertura=unicodedata.normalize("NFD", "Texto já acentuado em NFD.")), "forma Unicode NFC")
        e = ed()
        e["sinais"][0]["titulo"] = unicodedata.normalize("NFD", e["sinais"][0]["titulo"])
        if e["sinais"][0]["titulo"] != REAL["sinais"][0]["titulo"]:
            self.bad(e, "forma Unicode NFC")

    def test_texts_are_single_line_without_padding(self):
        self.bad(ed(abertura=""), "abertura: texto vazio")
        self.bad(ed(abertura=" a"), "espaço sobrando")
        self.bad(ed(abertura="a\nb"), "quebra de linha")
        for c in ("\r", "\t", "\x00", "\x01", "\x0b", "\x0c", "\x1b", "\x1f", "\x7f", "\x85", "\x9f", "\u2028",
                  "\u2029", "\ud800", "\udfff", "\ufffe", "\uffff", "\u200b", "\ufeff", "\u2060", "\u00ad", "\u200e",
                  "\u202e"):
            with self.subTest(c=repr(c)):
                self.bad(ed(abertura=f"Linha 1{c}linha 2."), "caractere de controle")
        B.validate(ed(abertura="Texto com espaço\xa0duro, \u00e9 e \U0001d400 matemática."), "2026-12-05.json")
        self.bad(ed(abertura="a  b"), "espaço sobrando")
        self.bad(ed(abertura=3), "texto vazio ou ausente")

    def test_no_dash_no_emoji(self):
        for ch in ("\u2014", "\u2013", "\u2015", "\u2012"):
            self.bad(ed(abertura=f"Um texto {ch} com travessão."), "travessão")
        for em in ("\U0001F680", "\u2705", "\u2b50", "a\ufe0f", "\u23f0", "\u23f3", "\u231b", "\u231a", "\u23e9",
                   "\u23f8", "\u25fd", "1\u20e3", "a\u200db", "\u23cf", "\u25b6", "\u25c0", "\u25fb", "\u25fc", "\u2194",
                   "\u2199", "\u21a9", "\u21aa", "\u00a9", "\u00ae", "\u2122", "\u2139", "\u203c", "\u2049", "\u2328",
                   "\u24c2", "\u25aa", "\u25ab", "\u2934", "\u2935", "\u3030", "\u303d", "\u3297", "\u3299",
                   "\U000e0067", "\U0001FAF8"):
            with self.subTest(em=repr(em)):
                self.bad(ed(abertura=f"Texto {em} com emoji."), "emoji")
        # fora do conjunto: ASCII (dígitos, # e *), setas e símbolos tipográficos comuns que não são emoji
        B.validate(ed(abertura="Texto com #1, 2 * 3, \u2192, \u00b0, \u00a7 e \u2026 sem emoji."), "2026-12-05.json")

    def test_internal_names(self):
        for nome in ("GRI", "Roger", "Daisy", "Vardo", "Nina", "Gui", "E4", "KVM", "gui-brain", "Paperclip",
                     "TalkWithData", "Tinna"):
            with self.subTest(nome=nome):
                self.bad(ed(abertura=f"Texto com {nome} dentro."), f"nome interno {nome!r}")
        e = ed()
        e["sinais"][1]["fontes"][0]["nome"] = "Nota do Roger"
        self.bad(e, "sinal 2: fonte 1: nome: nome interno")
        for nome in ("paperclip", "PAPERCLIP", "talkwithdata", "Talkwithdata", "GUI-BRAIN", "ROGER", "roger", "tinna",
                     "vardo", "daisy", "nina", "gri", "kvm", "e4", "gui", "gUi", "guI", "gUI", "GuI", "GUi"):
            with self.subTest(nome=nome):
                self.bad(ed(abertura=f"Texto com {nome} dentro."), "nome interno")
        for ok in ("Uma GUI nova.", "Agrimensura.", "E42 e KVMs.", "Guia prático.", "O chip XE4 saiu.", "A GUI do app.", "Guia e GUIs."):
            with self.subTest(ok=ok):
                B.validate(ed(abertura=ok), "2026-12-05.json")

    def test_unaccented_portuguese(self):
        for w in ("nao", "Voce", "tambem", "SAO", "codigo", "versao", "ja"):
            with self.subTest(w=w):
                self.bad(ed(abertura=f"Texto {w} sem acento."), "sem acento")
        # Verbos sem acento e código entre crases passam.
        B.validate(ed(abertura="O fabricante publica e analise a `nao` do código; isso evidencia algo."),
                   "2026-12-05.json")

    def test_blank_code(self):
        for t in ("Veja ` ` aqui.", "Veja `\xa0` aqui.", "` `"):
            with self.subTest(t=t):
                self.bad(ed(abertura=t), "trecho de código vazio")
        B.validate(ed(abertura="Use `a` e `b` juntos."), "2026-12-05.json")

    def test_backticks_paired(self):
        self.bad(ed(abertura="Uma `crase solta."), "crase sem par")
        self.bad(ed(abertura="Use ``--flag`` e ``nao``."), "crases duplas")
        self.bad(ed(abertura="Texto com `` vazio."), "crases duplas")
        self.bad(ed(abertura="Texto ``nao e tambem versao`` fim."), "crases duplas")
        # o código sai com espaço: a palavra colada a ele continua checada
        self.bad(ed(abertura="Texto o`x`nao fim."), "'nao' sem acento")

    def test_signals(self):
        e = ed()
        e["sinais"][1]["titulo"] = e["sinais"][0]["titulo"]
        self.bad(e, "sinal 2: título repetido")
        e = ed()
        e["sinais"][0]["por_que_importa"] = []
        self.bad(e, "por_que_importa: esperava uma lista com ao menos 1")
        e = ed()
        e["sinais"][0]["por_que_importa"][0] = {"perfil": "X"}
        self.bad(e, "por_que_importa 1: campos")
        e = ed()
        e["sinais"][0]["fontes"] = []
        self.bad(e, "sinal 1: fontes: esperava uma lista com ao menos 1")
        e = ed()
        e["sinais"][0]["fontes"].append(dict(e["sinais"][0]["fontes"][0]))
        self.bad(e, "fonte 5 repetida")
        # a mesma fonte escrita de outro jeito também é repetida; a URL publicada continua a original
        u = e["sinais"][0]["fontes"][0]["url"]
        h = urlsplit(u)
        for v in (u.replace(h.netloc, h.netloc.upper()), u.replace(h.netloc, h.netloc + ":443"), u + "#", u + "?",
                  u.replace(h.netloc, h.netloc.upper() + ":443") + "?#"):
            with self.subTest(v=v):
                e = ed()
                e["sinais"][0]["fontes"].append({"nome": "Outra", "url": v})
                self.bad(e, "fonte 5 repetida")
        self.assertEqual(B._chave_url("https://x.com"), B._chave_url("https://X.com:443/"))
        for a, b in (("https://x.com/a", "https://x.com/A"), ("https://x.com/a", "https://x.com:8443/a"),
                     ("https://x.com/a?q=1", "https://x.com/a?q=2"), ("https://x.com/a#f", "https://x.com/a")):
            self.assertNotEqual(B._chave_url(a), B._chave_url(b))
        e = ed()
        e["sinais"][0]["segmento"] = " "
        self.bad(e, "segmento: texto vazio")

    def test_signal_title_anchor_and_entities(self):
        """Auditoria de 05/12: título do sinal até 100 caracteres; âncora estável e única; de 1 a 8 entidades."""
        def com(k, v, i=0):
            e = ed()
            e["sinais"][i][k] = v
            return e
        B.validate(com("titulo", "t" * 100), "2026-12-05.json")
        self.bad(com("titulo", "t" * 101), "sinal 1: título com 101 caracteres, o máximo é 100")
        for a in ("abc", "qwen4-35b-a3b", "a" * 60, "x1-2-3"):
            with self.subTest(a=a):
                B.validate(com("ancora", a), "2026-12-05.json")
        for a in ("ab", "a" * 61, "Qwen4", "qwen4_35b", "-qwen", "qwen-", "qwen--4", "qwen 4", "qwén", "", None, 3,
                  "qwen4\n", "ｑwen4"):
            with self.subTest(a=a):
                self.bad(com("ancora", a), "sinal 1: ancora: âncora")
        for a in ("top-sinais", "assinar", "correcoes", "edicoes", "sinal-1", "sinal-12", "erro-verificacao",
                  "fontes-e-metodo", "para-entender", "ruido-do-dia", "edicao-mais-recente", "radar-email", "theme-toggle",
                  "i18n-en", "lang-toggle", "coverflow"):
            with self.subTest(a=a):
                self.bad(com("ancora", a), "já é um id da página")
        for a, nome in (("gui-brain", "gui-brain"), ("roger-release", "roger"), ("paperclip-v1", "paperclip"),
                        ("talkwithdata", "talkwithdata"), ("gri-model", "gri"), ("kvm-host", "kvm"), ("daisy-v1", "daisy"),
                        ("vardo-v1", "vardo"), ("nina-v1", "nina"), ("tinna-v1", "tinna"), ("e4-run", "e4"),
                        ("roger-guifav", "roger-guifav"), ("gri-group-x", "gri-group"), ("gui-app", "gui")):
            with self.subTest(a=a):
                self.bad(com("ancora", a), f"sinal 1: ancora: nome interno {nome!r} na âncora")
        for a in ("edicao", "trilha", "radar"):  # fragmentos do JSON-LD das páginas do Radar
            with self.subTest(a=a):
                self.bad(com("ancora", a), "já é um id da página")
        for a in ("guidance-v2", "grid-search", "kvmx", "nineteen"):  # o nome dentro de outra palavra passa
            with self.subTest(a=a):
                B.validate(com("ancora", a), "2026-12-05.json")
        e = ed()
        e["sinais"][2]["ancora"] = e["sinais"][0]["ancora"]
        self.bad(e, "sinal 3: âncora repetida na edição")
        B.validate(com("entidades", ["x"] * 1), "2026-12-05.json")
        B.validate(com("entidades", [f"Ent{c}" for c in "abcdefgh"]), "2026-12-05.json")
        B.validate(com("entidades", ["e" * 60]), "2026-12-05.json")
        for v, msg in (([], "entidade: esperava uma lista de 1 a 8"), ([f"Ent{c}" for c in "abcdefghi"], "de 1 a 8"),
                       ("Qwen", "esperava uma lista"), (None, "esperava uma lista"),
                       (["Qwen", "qwen"], "entidade 2: entidade repetida"), (["SGLANG", "SGLang"], "repetida"),
                       (["e" * 61], "mais de 60 caracteres"), (["`x`"], "com código"), ([""], "entidade 1: texto vazio"),
                       ([3], "entidade 1: texto vazio"), (["O Roger"], "nome interno"), (["Travessão \u2014 x"], "travessão")):
            with self.subTest(v=v):
                self.bad(com("entidades", v), msg)
        for k in ("ancora", "entidades"):
            e = ed()
            del e["sinais"][0][k]
            self.bad(e, "sinal 1: campos")

    def test_source_urls(self):
        for u in ("http://github.com/x", "javascript:alert(1)", "https://", "https://localhost/x", "https://a b.com/",
                  " https://github.com/x", "https://user:pw@github.com/x", "//github.com/x", "ftp://github.com/x", 3,
                  "https://[bad/x", "https://@github.com/x", "https://:@github.com/x", "https://127.0.0.1/x",
                  "https://10.0.0.1/x", "https://192.168.1.1/x", "https://169.254.169.254/latest/meta-data/",
                  "https://0.0.0.0/x", "https://[::ffff:127.0.0.1]/x", "https://[2001:db8::1]/x", "https://1.1.1.1/x",
                  "https://localhost./x", "https://foo.local/x", "https://foo.internal/x", "https://../x", "https://./x",
                  "https://example..com/x", "https://github.com:99999/x", "https://github.com:bad/x", "https://-a.com/x",
                  "https://a-.com/x", "https://github.c/x", "https://github.123/x", "https://a_b.com/x",
                  "https://github.com/x\x00", 'https://github.com/x"y', "https://github.com/<x>", "https://github.com\\x",
                  "https://github.com/guifav/gui-brain", "https://github.com/griinstitute/x", "https://GitHub.com/Roger-Guifav/x",
                  "https://gitlab.com/gri-group/x", "https://paperclip.guifav.dev/x", "", "https://foo.test/x",
                  "https://foo.example/x", "https://foo.onion/x", "https://github/x", "https://ai/x",
                  "https://[v1.github.com]/x", "https://github.com:0/x", "https://github.com:/x", "https://my.home.arpa/x",
                  "https://github.com:080/x", "https://github.com/guifav/%67ui-brain", "https://github.com/guifav/kvm",
                  "https://github.com/x/Roger", "https://github.com/%52oger/x", "https://github.com/a/nina-ai",
                  "https://huggingface.co/TalkWithData/x", "https://example.com/E4/", "https://github.com/x/TalkWithDataApp",
                  "https://GITHUB.com/GRIINSTITUTE/x"):
            with self.subTest(u=u):
                e = ed()
                e["sinais"][0]["fontes"][0]["url"] = u
                self.bad(e, "sinal 1: fonte 1")

    def test_source_url_messages(self):
        for u, msg in (("https://user:pw@github.com/x", "sem usuário"), ("https://@github.com/x", "sem usuário"),
                       ("https://github.com:0/x", "host ou porta"), ("https://[v1.github.com]/x", "host ou porta"),
                       ("https://my.home.arpa/x", "domínio público"), ("https://github.com/%67ui-brain", "'gui-brain'"),
                       ("https://github.com/guifav/kvm", "'kvm'")):
            with self.subTest(u=u):
                e = ed()
                e["sinais"][0]["fontes"][0]["url"] = u
                self.bad(e, msg)

    def test_public_source_urls_pass(self):
        for u in ("https://huggingface.co/Qwen/Qwen4-35B-A3B", "https://github.com:443/x", "https://xn--bcher-kva.de/x",
                  "https://GitHub.com/x", "https://github.com:65535/x", "https://grid.ai/x", "https://x.com/e42",
                  "https://github.com/GUI-tools/x", "https://example.com/a%20b",
                  "https://a.b.c.example.com/x?q=1#f", "https://arxiv.org/abs/2612.04985v2", "https://x.co.uk",
                  "https://sub.xn--p1ai/x"):
            with self.subTest(u=u):
                e = ed()
                e["sinais"][0]["fontes"][0]["url"] = u
                B.validate(e, "2026-12-05.json")

    def test_corrections(self):
        # a primeira no mesmo dia da edição: o instante muda o lastmod mesmo sem mudar a data
        ok = ed(correcoes=[{"quando": "2026-12-05T07:01:00-03:00", "texto": "Corrigido o número de parâmetros."},
                           {"quando": "2026-12-07T09:15:00-03:00", "texto": "Corrigida a data do lançamento."}])
        self.assertEqual(B.atualizado(B.validate(ok, "2026-12-05.json")), "2026-12-07T09:15:00-03:00")
        # sem correção, o instante é o da publicação (07:00 BRT), não a meia-noite UTC da data
        self.assertEqual(B.atualizado(ed()), "2026-12-05T07:00:00-03:00")
        self.assertEqual(B.quando_extenso("2026-12-01T09:05:00-03:00"), "1º de dezembro de 2026, 09h05")
        self.assertEqual(B.quando_extenso("2026-12-01T23:59:00-03:00"), "1º de dezembro de 2026, 23h59")
        self.bad(ed(correcoes={}), "correcoes: esperava uma lista")
        for q in ("2026-12-05T07:00:00-03:00", "2026-12-05T06:59:00-03:00", "2026-12-04T23:00:00-03:00"):
            with self.subTest(q=q):
                self.bad(ed(correcoes=[{"quando": q, "texto": "Antes da edição."}]), "correção 1 precisa ser depois")
        for a, b in (("2026-12-07T09:15:00-03:00", "2026-12-06T10:00:00-03:00"),
                     ("2026-12-07T09:15:00-03:00", "2026-12-07T09:15:00-03:00")):
            with self.subTest(a=a, b=b):
                self.bad(ed(correcoes=[{"quando": a, "texto": "Uma."}, {"quando": b, "texto": "Duas."}]),
                         "correção 2 precisa ser depois")
        for q in ("2026-12-07", "7/12/2026 10:00", "2026-12-07T10:00:00Z", "2026-12-07T10:00:00+00:00",
                  "2026-12-07T10:00:30-03:00", "2026-12-07T10:00-03:00", 3, "2026-12-07T24:00:00-03:00",
                  "2026-12-07T25:00:00-03:00", "2026-12-07T10:60:00-03:00", "2026-12-07T1\u0661:00:00-03:00"):
            with self.subTest(q=q):
                self.bad(ed(correcoes=[{"quando": q, "texto": "Formato."}]), "correção 1: data e hora fora do formato")
        self.bad(ed(correcoes=[{"quando": "2026-12-32T10:00:00-03:00", "texto": "Inválida."}]),
                 "correção 1: data e hora inválidas")
        self.bad(ed(correcoes=[{"quando": "2026-12-06T10:00:00-03:00"}]), "correção 1: campos")
        self.bad(ed(correcoes=[{"data": "2026-12-06", "texto": "Campo antigo."}]), "correção 1: campos")
        self.bad(ed(correcoes=[{"quando": "2026-12-06T10:00:00-03:00", "texto": "Texto nao acentuado."}]),
                 "correção 1: texto")
        del ok["correcoes"]
        self.bad(ok, "campos")

    def test_para_entender_ruido_metodo(self):
        B.validate(ed(para_entender=None, ruido=[]), "2026-12-05.json")
        self.bad(ed(para_entender={"titulo": "x"}), "para_entender: campos")
        e = ed()
        e["para_entender"]["paragrafos"] = []
        self.bad(e, "paragrafos: esperava uma lista com ao menos 1")
        self.bad(ed(ruido="x"), "ruido: esperava uma lista")
        self.bad(ed(ruido=["Texto nao acentuado."]), "ruído 1")
        e = ed()
        e["metodo"]["limitacoes"] = ["Texto com Roger."]
        self.bad(e, "limitação 1")

    def test_counts(self):
        def c(**kw):
            e = ed()
            e["metodo"]["contagem"].update(kw)
            return e
        self.bad(c(publicados=2), "contagem diz 2 publicados, a edição tem 3 sinais")
        self.bad(c(novos=400), "contagem fora de ordem")
        self.bad(c(candidatos=2), "contagem fora de ordem")
        self.bad(c(brutos=-1), "inteiro >= 0")
        self.bad(c(brutos=1.5), "inteiro >= 0")
        self.bad(c(brutos=True), "inteiro >= 0")
        e = c()
        del e["metodo"]["contagem"]["brutos"]
        self.bad(e, "contagem: campos")
        vazio = ed(sinais=[])
        vazio["metodo"]["contagem"]["publicados"] = 0
        B.validate(vazio, "2026-12-05.json")


class LoadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.d = Path(self.tmp.name)

    def put(self, name, e):
        (self.d / name).write_text(json.dumps(e, ensure_ascii=False) if not isinstance(e, str) else e, encoding="utf-8")

    def test_order_newest_first(self):
        self.put("2026-12-05.json", ed())
        self.put("2026-12-10.json", ed(data="2026-12-10"))
        self.put("2026-11-30.json", ed(data="2026-11-30"))
        self.assertEqual([e["data"] for e in B.carregar(self.d)], ["2026-12-10", "2026-12-05", "2026-11-30"])

    def test_errors(self):
        with self.assertRaisesRegex(B.BuildError, "nenhuma edição"):
            B.carregar(self.d)
        with self.assertRaisesRegex(B.BuildError, "pasta das edições ausente"):
            B.carregar(self.d / "x")
        self.put("2026-12-05.json", "{")
        with self.assertRaisesRegex(B.BuildError, "JSON ilegível"):
            B.carregar(self.d)
        self.put("2026-12-05.json", ed())
        self.put("leia-me.txt", "x")
        with self.assertRaisesRegex(B.BuildError, "se chama AAAA-MM-DD.json|JSON ilegível"):
            B.carregar(self.d)
        (self.d / "leia-me.txt").unlink()
        self.put(".rascunho.json", ed())
        with self.assertRaisesRegex(B.BuildError, "arquivo oculto"):
            B.carregar(self.d)
        (self.d / ".rascunho.json").unlink()
        (self.d / "sub").mkdir()
        with self.assertRaisesRegex(B.BuildError, "só arquivos"):
            B.carregar(self.d)
        (self.d / "sub").rmdir()
        (self.d / "2026-12-05.json").write_bytes(b"\xff\xfe")
        with self.assertRaisesRegex(B.BuildError, "JSON ilegível"):
            B.carregar(self.d)


class TextTest(unittest.TestCase):
    def test_data_extenso(self):
        self.assertEqual(B.data_extenso("2026-12-04"), "4 de dezembro de 2026")
        self.assertEqual(B.data_extenso("2027-03-01"), "1º de março de 2027")
        self.assertEqual(B.data_extenso("2027-01-31"), "31 de janeiro de 2027")

    def test_inline_escapes_and_code(self):
        self.assertEqual(B.inline("a <b> & `<x>` c"), "a &lt;b&gt; &amp; <code>&lt;x&gt;</code> c")

    def test_rss_date(self):
        self.assertEqual(B.rss_date("2026-12-04"), "Fri, 04 Dec 2026 10:00:00 +0000")
        self.assertEqual(B.rss_date("2027-03-01"), "Mon, 01 Mar 2027 10:00:00 +0000")
        # instante BRT em UTC, inclusive na virada do dia
        self.assertEqual(B.rss_instante("2026-12-05T07:00:00-03:00"), "Sat, 05 Dec 2026 10:00:00 +0000")
        self.assertEqual(B.rss_instante("2026-12-31T22:15:00-03:00"), "Fri, 01 Jan 2027 01:15:00 +0000")

    def test_entities_of_the_edition(self):
        e = ed()
        e["sinais"][1]["entidades"] = ["sglang", "Alibaba", "Nova"]
        self.assertEqual(B.entidades(e), ["Qwen4-35B-A3B", "Alibaba", "transformers", "Ollama", "llama.cpp", "sglang",
                                          "Nova", "Claude Code", "Anthropic", "Claude Managed Agents", "Amazon Bedrock"])

    def test_plural(self):
        self.assertEqual(B.plural(1, "item", "itens"), "1 item")
        self.assertEqual(B.plural(0, "item", "itens"), "0 itens")


class SharedPartsTest(unittest.TestCase):
    def test_parts_come_from_cursos_and_group_is_radar(self):
        idx = B.COURSES_INDEX.read_text(encoding="utf-8")
        p = B.shared_parts(idx)
        self.assertIn("content_group:'radar'", p["analytics"])
        self.assertNotIn("content_group:'cursos'", p["analytics"])
        self.assertIn(p["nav"], idx)
        self.assertEqual(p["footer"], "    " + R.rodape())

    def test_missing_or_double_group_fails(self):
        idx = B.COURSES_INDEX.read_text(encoding="utf-8")
        with self.assertRaisesRegex(B.BuildError, "content_group:'cursos'"):
            B.shared_parts(idx.replace("content_group:'cursos'", "content_group:'x'"))
        with self.assertRaisesRegex(B.BuildError, "menu principal"):
            B.shared_parts(idx.replace('<nav aria-label="Principal">', "<nav>"))


class RenderTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        d = Path(cls.tmp.name)
        e1 = ed()
        e1["sinais"][0]["o_que_aconteceu"] = "Texto com <script>alert(1)</script> & `--flag`."
        e1["abertura"] = "Abertura com </script><script>alert(2)</script> dentro."
        e1["resumo"] = RESUMO_HOSTIL
        e1["sinais"][0]["por_que_importa"][0]["perfil"] = "Quem usa `--flag`"
        e1["correcoes"] = [{"quando": "2026-12-05T14:30:00-03:00", "texto": "Corrigido o número do sinal 2."},
                           {"quando": "2026-12-08T09:15:00-03:00", "texto": "Corrigido o `--flag` do sinal 1."}]
        e2 = ed(data="2026-12-06", sinais=[], para_entender=None, ruido=[])
        e2["metodo"]["contagem"] = {"brutos": 1, "novos": 1, "candidatos": 1, "publicados": 0}
        e0 = ed(data="2026-12-04")
        for e in (e0, e1, e2):
            (d / f"{e['data']}.json").write_text(json.dumps(e, ensure_ascii=False), encoding="utf-8")
        cls.pages = B.build(dados=d)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_page_set(self):
        self.assertEqual(sorted(self.pages), ["2026-12-04/index.html", "2026-12-05/index.html", "2026-12-06/index.html",
                                              "como-funciona/index.html", "index.html", "inscricao-confirmada/index.html",
                                              "inscricao-enviada/index.html", "inscricao-invalida/index.html", "rss.xml"])

    def test_edition_page(self):
        h = self.pages["2026-12-05/index.html"]
        d = doc(h)
        text = " ".join(" ".join(d.text).split())
        # título "<nome> | Guilherme Favaron" (auditoria de 05/12, padrão do site); o nome é o h1 e a ponta da trilha;
        # a data e a curadoria ficam na linha de meta, abaixo do título (a linha de assinatura acima do título saiu)
        self.assertIn("<title>Qwen4 aberto, SGLang 1.0 e Claude corporativo | Guilherme Favaron</title>", h)
        self.assertEqual(re.findall(r"<h1>(.*?)</h1>", h), ["Qwen4 aberto, SGLang 1.0 e Claude corporativo"])
        self.assertIn('<div class="crumbs"><a href="/radar/">AI Intelligence Radar</a> / Qwen4 aberto, SGLang 1.0 e Claude '
                      'corporativo</div>', h)
        self.assertIn('<p class="meta"><time datetime="2026-12-05">5 de dezembro de 2026</time> · Curadoria de '
                      '<a href="/">Guilherme Favaron</a> · <a href="/radar/como-funciona/">Como funciona</a></p>', h)
        self.assertLess(h.index("<h1>"), h.index("Curadoria de"))
        self.assertNotIn("radar-eyebrow", h)
        art = node(d, "NewsArticle")
        self.assertEqual(art["headline"], "Qwen4 aberto, SGLang 1.0 e Claude corporativo: AI Intelligence Radar, 5 de dezembro de 2026")
        self.assertEqual([m["content"] for m in d.find("meta", name="description")], [RESUMO_HOSTIL])
        for k, v in (("article:published_time", "2026-12-05T07:00:00-03:00"),
                     ("article:modified_time", "2026-12-08T09:15:00-03:00"), ("article:section", "AI Intelligence Radar")):
            self.assertEqual([m["content"] for m in d.find("meta", property=k)], [v])
        self.assertEqual(d.find("link", rel="canonical"), [{"rel": "canonical", "href": "https://guifav.dev/radar/2026-12-05/"}])
        self.assertEqual(len(d.find("meta", name="dados-publicados-em", content="2026-12-08T09:15:00-03:00")), 1)
        self.assertEqual(len(d.find("meta", property="og:type", content="article")), 1)
        self.assertEqual([a["id"] for a in d.find("div", **{"class": "sinal"})],
                         ["qwen4-35b-a3b", "sglang-v1-0-0", "claude-code-governanca-bedrock"])
        self.assertEqual(d.find("section"), [])  # o site.css dá padding e borda a todo <section>
        for rotulo in ("O que aconteceu.", "O que isso significa.", "Por que importa para CTOs.",
                       "Segmento mais impactado.", "Evidência ou promessa.", "O que fazer.", "O que monitorar.",
                       "Fontes:", "Para entender: atenção linear híbrida", "Ruído do dia", "Fontes e método"):
            self.assertIn(rotulo, text)
        self.assertEqual(text.count("O que aconteceu."), 3)
        self.assertIn(B.DECLARACAO, text)
        self.assertIn("384 itens brutos, 288 novos depois de remover repetidos, 9 candidatos avaliados, 3 publicados.", text)
        # escape: nada do JSON vira tag
        self.assertNotIn("<script>alert", h)
        self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt; &amp; <code>--flag</code>", h)
        # fontes: aba nova, noopener, URLs do JSON
        fontes = [a for a in d.find("a") if a.get("target") == "_blank" and a["href"] not in R.rodape()]
        self.assertEqual([a["href"] for a in fontes], [f["url"] for s in REAL["sinais"] for f in s["fontes"]])
        self.assertTrue(all(a.get("rel") == "noopener" for a in fontes))
        # pager: anterior = 04, próxima = 06, com o nome da edição vizinha como texto e a data no rótulo
        self.assertEqual([a["href"] for a in d.find("a") if a.get("class") in ("prev", "next")],
                         ["/radar/2026-12-04/", "/radar/2026-12-06/"])
        self.assertIn('<a class="prev" href="/radar/2026-12-04/"><small>&#8592; Edição anterior, 4 de dezembro de 2026</small>'
                      'Edição de teste do dia 2026-12-04</a>', h)
        self.assertIn('<a class="next" href="/radar/2026-12-06/"><small>Próxima edição, 6 de dezembro de 2026 &#8594;</small>'
                      'Edição de teste do dia 2026-12-06</a>', h)
        url = "https://guifav.dev/radar/2026-12-05/"
        self.assertEqual((art["url"], art["@id"], art["datePublished"], art["dateModified"]),
                         (url, url + "#edicao", "2026-12-05T07:00:00-03:00", "2026-12-08T09:15:00-03:00"))
        self.assertEqual(art["mainEntityOfPage"], {"@type": "WebPage", "@id": url, "breadcrumb": {"@id": url + "#trilha"}})
        self.assertEqual(art["image"], {"@type": "ImageObject", "url": "https://guifav.dev/og-image.png", "width": 1200,
                                        "height": 630})
        self.assertEqual((art["author"], art["publisher"], art["isPartOf"]),
                         ({"@id": "https://guifav.dev/#person"}, {"@id": "https://guifav.dev/#person"},
                          {"@id": "https://guifav.dev/radar/#radar"}))
        self.assertEqual(art["description"], RESUMO_HOSTIL)
        self.assertEqual(art["citation"], [f["url"] for s in REAL["sinais"] for f in s["fontes"]])
        ents = [x for s in REAL["sinais"] for x in s["entidades"]]
        self.assertEqual(art["about"], [{"@type": "Thing", "name": x} for x in ents])
        self.assertEqual(art["keywords"], ", ".join(ents))
        self.assertEqual(node(d, "BreadcrumbList"), {"@type": "BreadcrumbList", "@id": url + "#trilha", "itemListElement": [
            {"@type": "ListItem", "position": 1, "name": "Guilherme Favaron", "item": "https://guifav.dev/"},
            {"@type": "ListItem", "position": 2, "name": "AI Intelligence Radar", "item": "https://guifav.dev/radar/"},
            {"@type": "ListItem", "position": 3, "name": "Qwen4 aberto, SGLang 1.0 e Claude corporativo", "item": url}]})
        self.assertEqual(node(d, "Person"), {"@type": "Person", "@id": "https://guifav.dev/#person",
                                             "name": "Guilherme Favaron", "url": "https://guifav.dev/"})
        self.assertEqual(node(d, "CreativeWorkSeries"), SERIE)

    def test_perfil_and_corrections(self):
        h = self.pages["2026-12-05/index.html"]
        self.assertIn("<li><strong>Quem usa <code>--flag</code>:</strong>", h)
        self.assertIn('<h2 id="correcoes">Correções</h2>', h)
        self.assertIn('<ul><li><time datetime="2026-12-05T14:30:00-03:00">5 de dezembro de 2026, 14h30</time>: Corrigido o '
                      'número do sinal 2.</li><li><time datetime="2026-12-08T09:15:00-03:00">8 de dezembro de 2026, '
                      '09h15</time>: Corrigido o <code>--flag</code> do sinal 1.</li></ul>', h)
        d = doc(h)
        Q = "2026-12-08T09:15:00-03:00"
        self.assertEqual(len(d.find("meta", name="dados-publicados-em", content=Q)), 1)
        ld = node(d, "NewsArticle")
        self.assertEqual((ld["datePublished"], ld["dateModified"]), ("2026-12-05T07:00:00-03:00", Q))
        # o arquivo leva o instante mais recente de todos, que aqui é o da correção
        self.assertEqual(len(doc(self.pages["index.html"]).find("meta", name="dados-publicados-em", content=Q)), 1)
        sem = doc(self.pages["2026-12-06/index.html"])
        self.assertEqual(len(sem.find("meta", name="dados-publicados-em", content="2026-12-06T07:00:00-03:00")), 1)
        self.assertEqual(node(sem, "NewsArticle")["dateModified"], "2026-12-06T07:00:00-03:00")
        self.assertNotIn('id="correcoes"', self.pages["2026-12-06/index.html"])

    def test_index_meta_is_the_newest_instant(self):
        """O arquivo leva o instante mais recente: uma correção da edição de 5/12 feita antes das 07:00 de 6/12 fica
        antes da edição de 6/12, que então muda o lastmod do arquivo; uma correção depois das 07:00 fica depois."""
        for q, want in (("2026-12-05T22:00:00-03:00", "2026-12-06T07:00:00-03:00"),
                        ("2026-12-06T06:59:00-03:00", "2026-12-06T07:00:00-03:00"),
                        ("2026-12-06T07:01:00-03:00", "2026-12-06T07:01:00-03:00")):
            with self.subTest(q=q), tempfile.TemporaryDirectory() as t:
                d = Path(t)
                e1 = ed(correcoes=[{"quando": q, "texto": "Corrigido um número."}])
                e2 = ed(data="2026-12-06")
                for e in (e1, e2):
                    (d / f"{e['data']}.json").write_text(json.dumps(e, ensure_ascii=False), encoding="utf-8")
                h = B.build(dados=d)["index.html"]
                self.assertEqual(len(doc(h).find("meta", name="dados-publicados-em", content=want)), 1)

    def test_subscription_box(self):
        """#261, corte 2 (textos aprovados em 05/12): a caixa no arquivo, com o aviso de verificação reprovada, e no fim
        de cada edição, sem o aviso; o Turnstile só nas páginas com a caixa."""
        nota = ("Um email por dia, às 7h, com a edição do dia. Você também passa a receber os Expert Insights, os artigos "
                "de Guilherme Favaron. A inscrição só vale depois que você confirma pelo link enviado ao seu email, e dá "
                "para sair de cada lista quando quiser.")
        turnstile = '<script async defer src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>'
        for rel, com_erro in (("index.html", True), ("2026-12-05/index.html", False), ("2026-12-06/index.html", False)):
            with self.subTest(rel=rel):
                h = self.pages[rel]
                forms = re.findall(r"<form\b.*?</form>", h, flags=re.S)
                self.assertEqual(len(forms), 1)
                f = forms[0]
                self.assertIn('<form class="radar-form" data-site-form data-clarity-mask="true" method="post" '
                              'action="https://insights.guifav.dev/subscribe">', f)
                self.assertEqual(f.count('<input type="hidden" name="lista" value="radar">'), 1)
                self.assertIn('<input id="radar-email" type="email" name="email" required autocomplete="email" maxlength="254"', f)
                self.assertIn('<div class="cf-turnstile" data-sitekey="0x4AAAAAAF8raRhCn4ciudgW" data-language="pt-br"></div>', f)
                self.assertIn(f'<p class="radar-nota">{nota} <a href="/privacidade/#radar">Como seus dados são usados</a>.</p>', f)
                self.assertIn('<div id="assinar" class="radar-assinar">\n          <h2>Receba o Radar por email</h2>', h)
                self.assertIn('<button type="submit">Assinar</button>', f)
                self.assertEqual(h.count(turnstile), 1)
                self.assertEqual(h.count('id="erro-verificacao"'), 1 if com_erro else 0)
        self.assertIn('<p id="erro-verificacao" class="form-error">A verificação antirrobô não passou. Tente de novo.</p>',
                      self.pages["index.html"])
        # no arquivo, a caixa vem antes da lista de edições; na edição, depois do método e antes da paginação
        idx = self.pages["index.html"]
        self.assertLess(idx.index('id="assinar"'), idx.index('id="edicoes"'))
        ed5 = self.pages["2026-12-05/index.html"]
        self.assertLess(ed5.index('id="fontes-e-metodo"'), ed5.index('id="assinar"'))
        self.assertLess(ed5.index('id="assinar"'), ed5.index('class="pager"'))
        for rel in ("como-funciona/index.html", "inscricao-enviada/index.html", "inscricao-confirmada/index.html",
                    "inscricao-invalida/index.html"):
            with self.subTest(rel=rel):
                self.assertNotIn("<form", self.pages[rel])
                self.assertNotIn("challenges.cloudflare.com", self.pages[rel])

    def test_subscription_pages(self):
        """As três páginas da inscrição (textos aprovados em 05/12): noindex, título, texto e o link de cada uma."""
        robots = '<meta name="robots" content="noindex, follow">'
        casos = {
            "inscricao-enviada/index.html": ("Confira seu email", [
                "Se o endereço estiver correto, você vai receber em alguns minutos um email com o link para confirmar a "
                "inscrição no AI Intelligence Radar. O link vale por 48 horas.",
                'Não chegou? Procure por &quot;AI Intelligence Radar&quot; nas pastas de spam e de promoções, ou '
                '<a href="/radar/#assinar">tente de novo</a>.']),
            "inscricao-confirmada/index.html": ("Inscrição confirmada", [
                "Pronto: a partir da próxima edição você recebe o AI Intelligence Radar todo dia às 7h, enviado de "
                "radar@expert.guifav.dev, e também os Expert Insights, um email a cada artigo novo, enviado de "
                "insights@expert.guifav.dev. Cada email traz um link para sair daquela lista, sem afetar a outra.",
                '<a href="/radar/2026-12-06/">Ver a edição de hoje</a>']),
            "inscricao-invalida/index.html": ("Link inválido ou expirado", [
                "O link de confirmação vale por 48 horas e só funciona se for usado exatamente como chegou no email.",
                '<a href="/radar/#assinar">Peça um link novo</a>']),
        }
        for rel, (titulo, pars) in casos.items():
            with self.subTest(rel=rel):
                h = self.pages[rel]
                self.assertEqual(h.count(robots), 1)
                self.assertEqual(re.findall(r"<h1>(.*?)</h1>", h), [titulo])
                self.assertIn(f"<title>{titulo}: AI Intelligence Radar | Guilherme Favaron</title>", h)
                self.assertEqual(re.findall(r'<article class="inscricao">.*?</article>', h, flags=re.S)[0].count("<p>"), 2)
                for p in pars:
                    self.assertIn(f"<p>{p}</p>", h)
                self.assertIn(f'<link rel="canonical" href="https://guifav.dev/radar/{rel[:-len("index.html")]}">', h)
                self.assertEqual(len(doc(h).find("meta", name="dados-publicados-em")), 0)
        for rel in ("index.html", "2026-12-05/index.html", "como-funciona/index.html"):
            self.assertNotIn('name="robots"', self.pages[rel])

    def test_subscription_page_text_is_escaped(self):
        """Título, parágrafo e link das páginas da inscrição saem escapados (texto hostil trocado na constante)."""
        hostil = {"inscricao-enviada": ('T <b>&', 'P <script>x</script> & "q"', ("L <i>", "/radar/?a=1&b=\"2\"", "A <u>", "&"))}
        parts = B.shared_parts(B.COURSES_INDEX.read_text(encoding="utf-8"))
        mais_nova = B.carregar(B.DADOS)[0]
        with mock.patch.dict(B.INSCRICAO, hostil):
            h = B.render_inscricao(parts, "inscricao-enviada", mais_nova)
        self.assertIn("<h1>T &lt;b&gt;&amp;</h1>", h)
        self.assertIn("<p>P &lt;script&gt;x&lt;/script&gt; &amp; &quot;q&quot;</p>", h)
        self.assertIn('<p>A &lt;u&gt;<a href="/radar/?a=1&amp;b=&quot;2&quot;">L &lt;i&gt;</a>&amp;</p>', h)
        self.assertNotIn("<script>x", h)
        self.assertNotIn("<b>&", h)

    def test_jsonld_cannot_close_script(self):
        for rel in ("2026-12-05/index.html", "index.html"):
            with self.subTest(rel=rel):
                h = self.pages[rel]
                ld = re.search(r'<script type="application/ld\+json">(.*?)</script>', h, re.S).group(1)
                self.assertNotIn("<", ld)
                self.assertNotIn("<script>alert(2)", h)
                self.assertEqual(h.count("</script>"), h.count("<script"))
        ld = re.search(r'<script type="application/ld\+json">(.*?)</script>', self.pages["2026-12-05/index.html"], re.S).group(1)
        self.assertIn("\\u003c/script>\\u003cscript>alert(2)", ld)
        # o resumo hostil sai escapado na meta description, no og e no twitter
        h = self.pages["2026-12-05/index.html"]
        esc = E_RESUMO
        for k in ('name="description"', 'property="og:description"', 'name="twitter:description"'):
            self.assertIn(f'<meta {k} content="{esc}"', h)

    def test_empty_edition(self):
        """Edição sem sinal (auditoria de 05/12): noindex (e por isso fora do sitemap) e fora do RSS; o arquivo a lista."""
        h = self.pages["2026-12-06/index.html"]
        self.assertEqual(h.count('<meta name="robots" content="noindex, follow">'), 1)
        self.assertNotIn("https://guifav.dev/radar/2026-12-06/", self.pages["rss.xml"])
        self.assertNotIn("about", node(doc(h), "NewsArticle"))
        for rel in ("2026-12-05/index.html", "2026-12-04/index.html"):
            self.assertNotIn('name="robots"', self.pages[rel])
        text = " ".join(" ".join(doc(h).text).split())
        self.assertIn(B.SEM_SINAIS, text)
        self.assertNotIn("Ruído do dia", text)
        self.assertNotIn("Para entender", text)
        self.assertIn("1 item bruto, 1 novo depois de remover repetidos, 1 candidato avaliado, 0 publicados.", text)
        self.assertEqual([a["href"] for a in doc(h).find("a") if a.get("class") in ("prev", "next")], ["/radar/2026-12-05/"])

    def test_oldest_has_only_next(self):
        d = doc(self.pages["2026-12-04/index.html"])
        self.assertEqual([(a["class"], a["href"]) for a in d.find("a") if a.get("class") in ("prev", "next")],
                         [("next", "/radar/2026-12-05/")])

    def test_index(self):
        h = self.pages["index.html"]
        d = doc(h)
        hrefs = [a["href"] for a in d.find("a")]
        # cada edição ligada uma vez: a mais recente no destaque, as outras na lista das anteriores
        self.assertEqual([x for x in hrefs if re.fullmatch(r"/radar/\d{4}-\d{2}-\d{2}/", x)],
                         ["/radar/2026-12-06/", "/radar/2026-12-05/", "/radar/2026-12-04/"])
        self.assertIn("/radar/como-funciona/", hrefs)
        self.assertIn("/radar/rss.xml", hrefs)
        self.assertIn("<title>AI Intelligence Radar | Guilherme Favaron</title>", h)
        self.assertNotIn("radar-eyebrow", h)
        # destaque da mais recente (aqui a de 6/12, sem sinal: sem lista de sinais), depois a caixa, depois as anteriores,
        # cada uma com a data, o nome (o link) e o resumo
        self.assertIn('<div class="radar-destaque">\n        <h2 id="edicao-mais-recente">Edição mais recente</h2>\n'
                      '        <p class="meta"><time datetime="2026-12-06">6 de dezembro de 2026</time></p>\n'
                      '        <h3><a href="/radar/2026-12-06/">Edição de teste do dia 2026-12-06</a></h3>\n'
                      f'        <p>{html.escape(REAL["resumo"])}</p>\n      </div>', h)
        self.assertLess(h.index('id="edicao-mais-recente"'), h.index('id="assinar"'))
        self.assertLess(h.index('id="assinar"'), h.index('<h2 id="edicoes">Edições anteriores</h2>'))
        self.assertIn('<li><time datetime="2026-12-05">5 de dezembro de 2026</time><a href="/radar/2026-12-05/">'
                      f'Qwen4 aberto, SGLang 1.0 e Claude corporativo</a><p>{E_RESUMO}</p></li>', h)
        self.assertIn('<li><time datetime="2026-12-04">4 de dezembro de 2026</time><a href="/radar/2026-12-04/">'
                      'Edição de teste do dia 2026-12-04</a><p>', h)
        self.assertNotIn('<li><time datetime="2026-12-06">', h)
        self.assertEqual(len(d.find("meta", name="dados-publicados-em", content="2026-12-08T09:15:00-03:00")), 1)
        col = node(d, "CollectionPage")
        self.assertEqual((col["@id"], col["about"], col["isPartOf"], col["breadcrumb"]),
                         ("https://guifav.dev/radar/", {"@id": "https://guifav.dev/radar/#radar"},
                          {"@id": "https://guifav.dev/#website"}, {"@id": "https://guifav.dev/radar/#trilha"}))
        self.assertEqual(col["hasPart"][1], {"@type": "NewsArticle", "@id": "https://guifav.dev/radar/2026-12-05/#edicao",
                                             "headline": "Qwen4 aberto, SGLang 1.0 e Claude corporativo: AI Intelligence "
                                                         "Radar, 5 de dezembro de 2026",
                                             "url": "https://guifav.dev/radar/2026-12-05/",
                                             "datePublished": "2026-12-05T07:00:00-03:00"})
        self.assertEqual([p["url"] for p in col["hasPart"]], ["https://guifav.dev/radar/2026-12-06/",
                                                              "https://guifav.dev/radar/2026-12-05/",
                                                              "https://guifav.dev/radar/2026-12-04/"])
        self.assertEqual([i["name"] for i in node(d, "BreadcrumbList")["itemListElement"]],
                         ["Guilherme Favaron", "AI Intelligence Radar"])
        self.assertEqual(node(d, "CreativeWorkSeries"), SERIE)
        node(d, "Person")

    def test_index_highlight_lists_the_signals(self):
        """Com sinais, o destaque lista cada um, com link para a âncora dele na edição; uma edição só não tem anteriores."""
        with tempfile.TemporaryDirectory() as t:
            e = ed()
            e["sinais"][0]["titulo"] = "Título com `código` & <b>"
            (Path(t) / "2026-12-05.json").write_text(json.dumps(e, ensure_ascii=False), encoding="utf-8")
            h = B.build(dados=Path(t))["index.html"]
        self.assertIn('<ul class="destaque-sinais"><li><a href="/radar/2026-12-05/#qwen4-35b-a3b">Título com <code>código'
                      '</code> &amp; &lt;b&gt;</a></li><li><a href="/radar/2026-12-05/#sglang-v1-0-0">SGLang publica a '
                      'v1.0.0: a linha 1.x começa com contrato duro de compatibilidade</a></li><li><a href="/radar/'
                      '2026-12-05/#claude-code-governanca-bedrock">Anthropic leva o Claude Code para a governança '
                      'corporativa e os Managed Agents ao Bedrock</a></li></ul>', h)
        self.assertNotIn('id="edicoes"', h)
        self.assertNotIn('class="lista"', h)

    def arquivo(self, eds: list[dict]) -> str:
        with tempfile.TemporaryDirectory() as t:
            for e in eds:
                (Path(t) / f"{e['data']}.json").write_text(json.dumps(e, ensure_ascii=False), encoding="utf-8")
            return B.build(dados=Path(t))["index.html"]

    def test_edition_without_signals_has_no_empty_citation(self):
        art = B.edicao_ld(ed(sinais=[]))["@graph"][0]
        self.assertNotIn("citation", art)
        self.assertNotIn("about", art)
        self.assertIn("citation", B.edicao_ld(ed())["@graph"][0])

    def test_archive_template_change_moves_its_lastmod(self):
        """O lastmod do arquivo é o maior entre B.ARQUIVO_ATUALIZADO e as edições. A impressão do molde fica presa ao
        instante: é a página renderizada por inteiro (cabeçalho, CSS, formulário, JSON-LD e textos) com edições
        congeladas e as partes comuns do site (menu, rodapé, CSS e analytics do site) trocadas por marcadores, sem a
        meta do lastmod. Mudou o molde, mude B.ARQUIVO_ATUALIZADO e este teste juntos, senão sitemap e IndexNow não veem
        a mudança (rodadas 3 e 4 do #267)."""
        imp = arquivo_impressao()
        self.assertEqual((imp, B.ARQUIVO_ATUALIZADO), (ARQUIVO_HASH, "2026-12-05T23:00:00-03:00"))
        # edição mais antiga que o molde: vale o molde; edição mais nova: vale a edição
        velha, nova = ed(data="2026-12-04"), ed(data="2026-12-07")
        self.assertEqual((B.publicado(velha), B.publicado(nova)), ("2026-12-04T07:00:00-03:00", "2026-12-07T07:00:00-03:00"))
        for eds, esperado in (([velha], B.ARQUIVO_ATUALIZADO), ([velha, nova], "2026-12-07T07:00:00-03:00")):
            with self.subTest(esperado=esperado):
                self.assertEqual([m["content"] for m in doc(self.arquivo(eds)).find("meta", name="dados-publicados-em")],
                                 [esperado])

    def test_como_funciona_has_the_approved_text(self):
        h = self.pages["como-funciona/index.html"]
        d = doc(h)
        text = " ".join(" ".join(d.text).split())
        for t in (B.COMO_TITULO, B.COMO_ABERTURA, B.COMO_QUEM, *B.COMO_ESCOLHA, *B.COMO_ESCRITA, B.COMO_CORRECOES):
            self.assertIn(t, text)
        # texto aprovado na auditoria de 05/12: as fontes de descoberta (a edição cita YouTube e X no método)
        self.assertIn("Canais oficiais no YouTube e no X servem para descobrir lançamentos; o que entra é sempre o "
                      "artefato primário.", text)
        # a data do texto atual vai na meta (lastmod) e no dateModified; o par (texto, data) está fixado aqui: mudou um
        # texto da página, mude B.COMO_ATUALIZADO e este teste juntos
        par = (como_impressao(h), B.COMO_ATUALIZADO)
        self.assertEqual(par, (COMO_HASH, "2026-12-05T23:00:00-03:00"))
        self.assertEqual([m["content"] for m in d.find("meta", name="dados-publicados-em")], [B.COMO_ATUALIZADO])
        pagina = node(d, "WebPage")
        self.assertEqual((pagina["dateModified"], pagina["about"], pagina["breadcrumb"]),
                         (B.COMO_ATUALIZADO, {"@id": "https://guifav.dev/radar/#radar"},
                          {"@id": "https://guifav.dev/radar/como-funciona/#trilha"}))
        self.assertEqual([i["name"] for i in node(d, "BreadcrumbList")["itemListElement"]],
                         ["Guilherme Favaron", "AI Intelligence Radar", "Como funciona"])
        self.assertEqual(node(d, "CreativeWorkSeries"), SERIE)

    def test_every_page_announces_rss_and_has_group_radar(self):
        for k, h in self.pages.items():
            if k.endswith(".html"):
                with self.subTest(k=k):
                    d = doc(h)
                    self.assertEqual([a["href"] for a in d.find("link", rel="alternate")], ["/radar/rss.xml"])
                    self.assertEqual(h.count("content_group:'radar'"), 1)
                    self.assertEqual(R.FOOTER_RE.findall(h), [R.rodape()])

    def test_rss(self):
        root = ET.fromstring(self.pages["rss.xml"].encode("utf-8"))
        ch = root.find("channel")
        self.assertEqual(ch.findtext("title"), "AI Intelligence Radar")
        # o instante mais recente entre os itens: a correção de 8/12 da edição de 5/12, em UTC
        self.assertEqual(ch.findtext("lastBuildDate"), "Tue, 08 Dec 2026 12:15:00 +0000")
        items = ch.findall("item")
        # a edição de 6/12 não tem sinal e fica fora
        self.assertEqual([i.findtext("link") for i in items], ["https://guifav.dev/radar/2026-12-05/",
                                                              "https://guifav.dev/radar/2026-12-04/"])
        self.assertEqual([i.findtext("guid") for i in items], [i.findtext("link") for i in items])
        self.assertEqual(items[0].findtext("title"), "Qwen4 aberto, SGLang 1.0 e Claude corporativo: AI Intelligence Radar, 5 de dezembro de 2026")
        self.assertEqual(items[0].findtext("description"), RESUMO_HOSTIL)
        self.assertEqual(items[0].findtext("{http://purl.org/dc/elements/1.1/}creator"), "Guilherme Favaron")
        conteudo = items[0].findtext("{http://purl.org/rss/1.0/modules/content/}encoded")
        self.assertTrue(conteudo.startswith("<p>Abertura com &lt;/script&gt;&lt;script&gt;alert(2)&lt;/script&gt; dentro.</p>"))
        self.assertIn('<div class="sinal" id="sglang-v1-0-0">', conteudo)
        self.assertEqual(conteudo.count('<p class="fontes">Fontes: '), 3)
        for f in (f for s in REAL["sinais"] for f in s["fontes"]):
            self.assertIn(f'href="{f["url"]}"', conteudo)

    def test_rss_last_build_without_signals(self):
        """Nenhuma edição com sinal: RSS sem item, e lastBuildDate no instante da edição mais nova."""
        e = ed(data="2026-12-06", sinais=[], para_entender=None, ruido=[])
        e["metodo"]["contagem"]["publicados"] = 0
        root = ET.fromstring(B.render_rss([e]).encode("utf-8"))
        self.assertEqual(root.find("channel").findall("item"), [])
        self.assertEqual(root.findtext("channel/lastBuildDate"), "Sun, 06 Dec 2026 10:00:00 +0000")

    def test_rss_keeps_the_newest(self):
        eds = [ed(data=f"2027-01-{d:02d}") for d in range(1, 32)] + [ed(data=f"2027-02-{d:02d}") for d in range(1, 29)] \
            + [ed(data="2027-03-01"), ed(data="2027-03-02")]
        eds.sort(key=lambda e: e["data"], reverse=True)
        root = ET.fromstring(B.render_rss(eds).encode("utf-8"))
        links = [i.findtext("link") for i in root.find("channel").findall("item")]
        self.assertEqual(len(links), B.RSS_MAX)
        self.assertEqual(links[0], "https://guifav.dev/radar/2027-03-02/")
        self.assertNotIn("https://guifav.dev/radar/2027-01-01/", links)

    def test_build_is_deterministic(self):
        d = Path(self.tmp.name)
        self.assertEqual(B.build(dados=d), self.pages)


class MainTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.out = Path(self.tmp.name) / "radar"
        self.dados = Path(self.tmp.name) / "dados"
        self.dados.mkdir()
        (self.dados / "2026-12-05.json").write_text(json.dumps(ed(), ensure_ascii=False), encoding="utf-8")

    def main(self, *argv):
        err, out = io.StringIO(), io.StringIO()
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(out):
            rc = B.main(list(argv), out=self.out, dados=self.dados)
        return rc, out.getvalue() + err.getvalue()

    def test_single_edition_has_no_empty_pager(self):
        self.assertEqual(self.main()[0], 0)
        h = (self.out / "2026-12-05" / "index.html").read_text(encoding="utf-8")
        self.assertNotIn('class="pager"', h)

    def test_control_char_never_reaches_rss(self):
        (self.dados / "2026-12-05.json").write_text(json.dumps(ed(abertura="Texto com\x0bcontrole."), ensure_ascii=False),
                                                    encoding="utf-8")
        rc, msg = self.main()
        self.assertEqual(rc, 1)
        self.assertIn("caractere de controle", msg)
        self.assertFalse(self.out.exists())
        self.assertEqual(self.main("--check")[0], 1)

    def test_bad_url_is_a_build_error_not_a_crash(self):
        e = ed()
        e["sinais"][0]["fontes"][0]["url"] = "https://[bad/x"
        (self.dados / "2026-12-05.json").write_text(json.dumps(e, ensure_ascii=False), encoding="utf-8")
        rc, msg = self.main()
        self.assertEqual(rc, 1)
        self.assertIn("URL inválida", msg)

    def test_write_then_check(self):
        rc, msg = self.main("--check")
        self.assertEqual(rc, 1)
        self.assertIn("7 arquivo(s) de radar/ diferente(s)", msg)
        self.assertEqual(self.main()[0], 0)
        self.assertEqual(sorted(p.relative_to(self.out).as_posix() for p in self.out.rglob("*") if p.is_file()),
                         ["2026-12-05/index.html", "como-funciona/index.html", "index.html", "inscricao-confirmada/index.html",
                          "inscricao-enviada/index.html", "inscricao-invalida/index.html", "rss.xml"])
        self.assertEqual(self.main("--check"), (0, "build_radar: 7 arquivos iguais ao gerador\n"))
        (self.out / "sobra.html").write_text("x", encoding="utf-8")
        rc, msg = self.main("--check")
        self.assertEqual(rc, 1)
        self.assertIn("sobra.html", msg)
        (self.out / "rss.xml").write_bytes(b"\xff")
        self.assertEqual(self.main("--check")[0], 1)
        self.assertEqual(self.main()[0], 0)  # rewrite removes the stray file
        self.assertFalse((self.out / "sobra.html").exists())

    def test_invalid_edition_keeps_old_tree(self):
        self.assertEqual(self.main()[0], 0)
        before = {p: p.read_bytes() for p in self.out.rglob("*") if p.is_file()}
        (self.dados / "2026-12-06.json").write_text(json.dumps(ed(data="2026-12-06", abertura="Texto nao acentuado."),
                                                               ensure_ascii=False), encoding="utf-8")
        rc, msg = self.main()
        self.assertEqual(rc, 1)
        self.assertIn("2026-12-06.json: abertura: 'nao' sem acento", msg)
        self.assertEqual({p: p.read_bytes() for p in self.out.rglob("*") if p.is_file()}, before)

    def test_failure_mid_write_keeps_old_tree(self):
        self.assertEqual(self.main()[0], 0)
        before = {p: p.read_bytes() for p in self.out.rglob("*") if p.is_file()}
        real = Path.write_text
        calls = {"n": 0}

        def boom(self_, *a, **k):
            calls["n"] += 1
            if calls["n"] == 3:
                raise OSError("disco cheio")
            return real(self_, *a, **k)
        with mock.patch.object(Path, "write_text", boom):
            rc, msg = self.main()
        self.assertEqual(rc, 1)
        self.assertIn("a árvore anterior ficou como estava", msg)
        self.assertEqual({p: p.read_bytes() for p in self.out.rglob("*") if p.is_file()}, before)
        self.assertEqual([p.name for p in self.out.parent.iterdir() if p.name.startswith(".radar.")], [])


class RepoTest(unittest.TestCase):
    def test_committed_tree_equals_generator(self):
        want = B.build()
        have = {p.relative_to(B.OUT).as_posix(): p.read_text(encoding="utf-8") for p in B.OUT.rglob("*") if p.is_file()}
        self.assertEqual(have, want)

    def test_manifest_and_workflow(self):
        manifest = (ROOT / "site-manifest.txt").read_text(encoding="utf-8").splitlines()
        self.assertIn("radar/", manifest)
        wf = (ROOT / ".github" / "workflows" / "pages.yml").read_text(encoding="utf-8")
        self.assertIn("python3 scripts/test_build_radar.py\n", wf)
        self.assertIn("python3 scripts/build_radar.py --check\n", wf)

    def test_footer_links_the_radar_once(self):
        r = R.rodape()
        self.assertEqual(r.count('href="/radar/"'), 1)
        # na coluna de ferramentas (Gui, 05/12), na sublista abaixo de "Todas as ferramentas"
        ferramentas = r.split('data-i18n="rodape_cursos_materiais"')[0]
        sub = re.findall(r'<ul class="ft-sub">(.*?)</ul>', ferramentas, flags=re.S)
        self.assertEqual(len(sub), 1)
        self.assertIn('<li><a href="/radar/" hreflang="pt-BR">AI Intelligence Radar</a></li>', sub[0])


if __name__ == "__main__":
    unittest.main(verbosity=2)
