#!/usr/bin/env python3
"""Testes do email do AI Intelligence Radar (scripts/radar_email.py, issue #261, corte 3b). Sem rede: Resend, D1 e a
página do site são falsos."""
from __future__ import annotations

import contextlib
import copy
import io
import json
import re
import shutil
import sys
import tempfile
import unittest
import urllib.error
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

AQUI = Path(__file__).resolve().parent
sys.path.insert(0, str(AQUI))
import radar_email as R  # noqa: E402

BS, B, ND = R.BS, R.B, R.ND
D = "2026-12-06"
AGORA = datetime(2026, 12, 6, 8, 0, tzinfo=R.FUSO)
SEG = "34c37605-670a-4c09-9dff-5e5a05c9e0fa"
TOPIC = "d52baf21-dc0f-4535-855b-a5a88b8d5b3e"
OUTRO_TOPIC = "77f2a0b8-16aa-4ac6-9840-c352559edb51"
CHAVE = "k" * 40
GUI = "gui@exemplo.com"
FROM = "Guilherme Favaron | AI Intelligence Radar <radar@expert.guifav.dev>"
ENVV = {"RESEND_API_KEY": "re_teste", "NEWSLETTER_SEGMENT_ID": SEG, "RADAR_TOPIC_ID": TOPIC, "RADAR_FROM": FROM,
        "RADAR_COPIA": GUI, "CLOUDFLARE_API_TOKEN": "cf", "CLOUDFLARE_ACCOUNT_ID": "acc", "D1_DATABASE_ID": "db",
        "FORGET_HMAC_KEY": CHAVE}
PAGINA = (AQUI.parent / "radar" / D / "index.html").read_text(encoding="utf-8")
BID = "11111111-2222-3333-4444-555555555555"
SO_ANA = [{"id": "c2", "email": "ana@exemplo.com", "unsubscribed": False}]  # a cópia não é contato do segmento


def cfg(**kw):
    env = dict(ENVV, **kw)
    return R.Config.from_env(env)


def ed06():
    return copy.deepcopy(R.edicao(D, B.DADOS))


class Fake:
    """Resend e D1 falsos. Guarda as chamadas (método, caminho, corpo, cabeçalhos)."""

    def __init__(self, broadcasts=None, contatos=None, bloqueados=(), topicos=None, d1=None, falha=None, detalhe=None,
                 paginas=None):
        self.paginas = paginas  # {after: corpo} da listagem de contatos do segmento
        self.bs = broadcasts if broadcasts is not None else []
        self.contatos = contatos if contatos is not None else [{"id": "c1", "email": GUI, "unsubscribed": False},
                                                              {"id": "c2", "email": "ana@exemplo.com", "unsubscribed": False}]
        self.bloq = [BS.bloqueado_hmac(e, CHAVE) for e in bloqueados]
        self.topicos = topicos if topicos is not None else {GUI: (200, {"object": "list", "has_more": False, "data": [
            {"id": TOPIC, "subscription": "opt_in"}, {"id": OUTRO_TOPIC, "subscription": "opt_in"}]})}
        self.d1 = d1
        self.falha = falha or {}
        self.detalhe = detalhe
        self.calls = []

    def __call__(self, method, url, headers, body):
        corpo = json.loads(body) if body else None
        path = url.replace(R.RESEND, "") if url.startswith(R.RESEND) else url
        self.calls.append((method, path, corpo, headers))
        for (m, prefixo), resp in self.falha.items():
            if m == method and path.startswith(prefixo):
                if isinstance(resp, Exception):
                    raise resp
                return resp
        if "api.cloudflare.com" in url:
            if self.d1 is not None:
                return self.d1
            return 200, {"success": True, "result": [{"success": True, "results": [{"email_hmac": h} for h in self.bloq]}]}
        if method == "GET" and path.startswith("/broadcasts?"):
            return 200, {"object": "list", "has_more": False, "data": self.bs}
        if method == "GET" and path.startswith("/broadcasts/"):
            bid = path.split("/")[2]
            if self.detalhe is not None:
                return 200, dict({"id": bid}, **self.detalhe)
            b = next((x for x in self.bs if x["id"] == bid), None)
            return 200, dict(b or {}, segment_id=SEG, topic_id=TOPIC)
        if method == "POST" and path == "/broadcasts":
            b = {"id": BID, "name": corpo["name"], "status": "draft"}
            self.bs.append(b)
            return 201, {"id": BID}
        if method == "PATCH" and path.startswith("/broadcasts/"):
            return 200, {"id": path.split("/")[2]}
        if method == "POST" and path.endswith("/send"):
            return 200, {"id": path.split("/")[2]}
        if method == "GET" and path.startswith("/contacts?") and self.paginas is not None:
            return 200, self.paginas[path.partition("&after=")[2]]
        if method == "GET" and path.startswith("/contacts?"):
            return 200, {"object": "list", "has_more": False, "data": self.contatos}
        if method == "GET" and path.startswith("/contacts/"):
            email = R.urllib.parse.unquote(path.split("/")[2])
            return self.topicos.get(email, (404, {"name": "not_found"}))
        if method == "POST" and path == "/emails":
            return 200, {"id": "email-1"}
        raise AssertionError(f"chamada inesperada {method} {path}")

    def escritas(self):
        return [(m, p) for m, p, _c, _h in self.calls if m in ("POST", "PATCH") and "cloudflare" not in p]


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp)
        trava = mock.patch.object(R, "DEFAULT_LOCK_DIR", str(Path(self.tmp) / "locks"))
        trava.start()
        self.addCleanup(trava.stop)

    def enviar(self, fake, ed=None, enviar=True, c=None, relogio=lambda: AGORA):
        c = c or cfg()
        return R.enviar(ed or ed06(), c, R.Api(c, fake), enviar_de_fato=enviar, relogio=relogio, lock_dir=self.tmp)


ACAO_0 = "Treinar o mesmo LoRA sobre o GGUF e sobre os pesos em BF16 e comparar numa tarefa real."
ACAO_1 = "Ler as mudanças incompatíveis antes de subir para a 2.61."


def ed06_acao():
    """A edição de 06/12 com a ação curta em cada sinal (campo `acao`, obrigatório a partir de B.ACAO_DESDE)."""
    ed = ed06()
    ed["sinais"][0]["acao"] = ACAO_0
    ed["sinais"][1]["acao"] = ACAO_1
    return ed


class RenderTest(Base):
    URL = "https://guifav.dev/radar/2026-12-06/"

    def test_formato_aprovado_no_texto(self):
        ed = ed06_acao()
        html, texto = R.render(ed)
        url = self.URL
        esperado = ["AI Intelligence Radar, 6 de dezembro de 2026", ed["nome"], "", ed["abertura"], "", "Top sinais",
                    "1. " + ed["sinais"][0]["titulo"], "   O que fazer. " + ACAO_0, f"   {url}#unsloth-lora-gguf",
                    "2. " + ed["sinais"][1]["titulo"], "   O que fazer. " + ACAO_1, f"   {url}#ray-2-61-0-token", "",
                    f"Ler a edição completa: {url}",
                    "Nesta edição: 376 itens brutos, 10 candidatos avaliados, 2 publicados.", "",
                    "Você recebe este email porque assinou o AI Intelligence Radar. Quer comentar? É só responder.",
                    "Sair da lista: {{{RESEND_UNSUBSCRIBE_URL}}}", "Privacidade: https://guifav.dev/privacidade/#radar"]
        self.assertEqual(texto, "\n".join(esperado) + "\n")
        self.assertEqual(R.assunto(ed), "AI Intelligence Radar, 6 de dezembro de 2026")
        self.assertNotIn("cada título acima", texto)

    def test_formato_aprovado_no_html(self):
        ed = ed06_acao()
        html, _ = R.render(ed)
        u = self.URL
        partes = [f"<title>AI Intelligence Radar, 6 de dezembro de 2026</title>",
                  f'background:{R.DESTAQUE};">&nbsp;</td>',  # faixa do topo
                  ">AI Intelligence Radar</td>", ">6 de dezembro de 2026</td>",
                  "<h1 ", f">{R.H.escape(ed['nome'])}</h1>", R.H.escape(ed["abertura"]), ">Top sinais</p>",
                  ">1</td>", f'<a href="{u}#unsloth-lora-gguf"', f">{R.H.escape(ed['sinais'][0]['titulo'])}</a>",
                  ">O que fazer.</strong> " + ACAO_0 + "</p>",
                  ">2</td>", f'<a href="{u}#ray-2-61-0-token"', ">O que fazer.</strong> " + ACAO_1 + "</p>",
                  f'<a href="{u}" style=', ">Ler a edição completa</a>",
                  ">Nesta edição: 376 itens brutos, 10 candidatos avaliados, 2 publicados.</p>",
                  "Você recebe este email porque assinou o AI Intelligence Radar. Quer comentar? É só responder.",
                  '<a href="{{{RESEND_UNSUBSCRIBE_URL}}}" style="color:#737373;text-decoration:underline;">Sair da lista</a>'
                  " &middot; ",
                  '<a href="https://guifav.dev/privacidade/#radar" style="color:#737373;text-decoration:underline;">'
                  "Privacidade</a>"]
        pos = [html.index(p) for p in partes]
        self.assertEqual(pos, sorted(pos))
        self.assertIn(R.H.escape(ed["resumo"]), html)  # pré-cabeçalho
        self.assertEqual(html.count("O que fazer."), 2)
        # amarelo também no atributo bgcolor, que o Outlook respeita: faixa do topo, número de cada sinal e botão
        self.assertEqual(html.count('bgcolor="#FFBE00"'), 2 + len(ed["sinais"]))
        self.assertIn('<td height="4" bgcolor="#FFBE00" style=', html)
        self.assertIn('<td width="26" height="26" align="center" valign="middle" bgcolor="#FFBE00" style=', html)
        self.assertEqual(html.count('<td bgcolor="#FFBE00" style="border-radius:8px;'), 1)
        self.assertEqual(html.count(f'href="{u}"'), 1)
        self.assertNotIn("cada título acima", html)
        self.assertNotIn(f">{u}</a>", html)  # a URL crua saiu, o botão ficou
        self.assertNotIn("Georgia", html)
        self.assertIn('<meta name="color-scheme" content="light only">', html)

    def test_identidade_do_site(self):
        """Cores e fonte do guifav.dev (:root do site): texto #171717, secundário #525252, borda #e5e5e5, fundo #fafafa,
        destaque #FFBE00 e Inter com a pilha do sistema."""
        self.assertEqual((R.COR_TEXTO, R.COR_SEC, R.COR_BORDA, R.COR_FUNDO, R.DESTAQUE),
                         ("#171717", "#525252", "#e5e5e5", "#fafafa", "#FFBE00"))
        self.assertTrue(R.FONTE.startswith("Inter,"))
        html, _ = R.render(ed06_acao())
        self.assertNotIn("#0b57d0", html)  # o azul de link do email antigo

    def test_divisoria_so_entre_sinais(self):
        """A linha cinza separa um sinal do anterior: nenhuma acima do primeiro, uma acima de cada um dos outros."""
        ed = ed06_acao()
        ed["sinais"].append(dict(ed["sinais"][1], titulo="Terceiro sinal", ancora="terceiro"))
        ed["metodo"]["contagem"]["publicados"] = 3
        html, _ = R.render(ed)
        celulas = re.findall(r'<tr><td style="padding:16px 0;([^"]*)">', html)
        self.assertEqual(celulas, ["", f"border-top:1px solid {R.COR_BORDA};", f"border-top:1px solid {R.COR_BORDA};"])

    def test_sem_acao_o_sinal_fica_sem_a_linha(self):
        """Edição de antes de B.ACAO_DESDE (sem `acao`): o sinal sai sem a linha "O que fazer.", no HTML e no texto."""
        ed = ed06_acao()
        del ed["sinais"][1]["acao"]
        html, texto = R.render(ed)
        self.assertEqual(html.count("O que fazer."), 1)
        self.assertEqual(texto.count("O que fazer."), 1)
        self.assertIn("2. " + ed["sinais"][1]["titulo"] + f"\n   {self.URL}#ray-2-61-0-token\n", texto)
        html, texto = R.render(ed06())
        self.assertNotIn("O que fazer.", html + texto)

    def test_contagem_no_singular(self):
        ed = ed06_acao()
        ed["sinais"] = ed["sinais"][:1]
        ed["metodo"]["contagem"] = {"brutos": 1, "novos": 1, "candidatos": 1, "publicados": 1}
        html, texto = R.render(ed)
        frase = "Nesta edição: 1 item bruto, 1 candidato avaliado, 1 publicado."
        self.assertIn(frase, texto)
        self.assertIn(f">{frase}</p>", html)
        self.assertNotIn(">2</td>", html)

    def test_escape_e_codigo(self):
        ed = ed06_acao()
        ed["sinais"][0]["titulo"] = "A & B <x> com `cli --flag`"
        ed["sinais"][0]["acao"] = "Rodar `pip install -U x` & conferir <y>."
        ed["abertura"] = "Usa `pip install x` e \"aspas\" & <tag>."
        ed["resumo"] = 'Resumo <b>com</b> & "aspas"'
        ed["nome"] = "Nome <i>com</i> & `código`"
        html, texto = R.render(ed)
        self.assertIn("opacity:0;\">Resumo &lt;b&gt;com&lt;/b&gt; &amp; &quot;aspas&quot;</div>", html)
        self.assertNotIn("<b>", html)
        self.assertIn("A &amp; B &lt;x&gt; com <code style=", html)
        self.assertIn(">cli --flag</code>", html)
        self.assertIn("</strong> Rodar <code style=", html)
        self.assertIn(">pip install -U x</code> &amp; conferir &lt;y&gt;.</p>", html)
        self.assertIn(">Nome &lt;i&gt;com&lt;/i&gt; &amp; `código`</h1>", html)
        for tag in ("<x>", "<y>", "<tag>", "<i>"):
            self.assertNotIn(tag, html)
        self.assertIn("1. A & B <x> com cli --flag\n", texto)
        self.assertIn("   O que fazer. Rodar pip install -U x & conferir <y>.\n", texto)
        self.assertIn("Usa pip install x e \"aspas\" & <tag>.", texto)
        self.assertNotIn("`", texto.replace("`código`", ""))

    def test_codigo_curto_nao_quebra_e_longo_quebra(self):
        """Código curto (até R.CODE_CURTO_MAX caracteres) fica numa linha só; o longo pode quebrar em qualquer ponto,
        para não estourar a largura do email no celular (CLAUDE_CODE_RUNNER_FORWARDER_ORIGIN, edição de 08/12)."""
        self.assertEqual(R.CODE_CURTO_MAX, 24)
        self.assertNotIn("white-space", R.S_CODE)
        curto, limite, longo = "--root-path", "x" * 24, "CLAUDE_CODE_RUNNER_FORWARDER_ORIGIN"
        ed = ed06_acao()
        ed["sinais"][0]["acao"] = f"Usar `{curto}`, `{limite}` e `{longo}` & `a<b`."
        html, _ = R.render(ed)
        nao_quebra, quebra = R.S_CODE + "white-space:nowrap;", R.S_CODE + "word-break:break-all;"
        self.assertIn(f'<code style="{nao_quebra}">{curto}</code>', html)
        self.assertIn(f'<code style="{nao_quebra}">{limite}</code>', html)
        self.assertIn(f'<code style="{quebra}">{longo}</code>', html)
        self.assertIn(f'<code style="{nao_quebra}">a&lt;b</code>', html)
        self.assertIn("</code> &amp; <code", html)
        self.assertEqual(R._inline_email("`" + "y" * 25 + "`"), f'<code style="{quebra}">{"y" * 25}</code>')
        self.assertEqual(R._inline_email('sem "código" <i>'), "sem &quot;código&quot; &lt;i&gt;")

    def test_copia_sem_descadastro(self):
        html, texto = R.render(ed06_acao(), copia=True)
        for t in (html, texto):
            self.assertNotIn("RESEND_UNSUBSCRIBE_URL", t)
            self.assertNotIn("Você recebe este email", t)
            self.assertIn("Cópia da edição para o autor. Os inscritos recebem o broadcast radar/2026-12-06.", t)
            self.assertIn("O que fazer. ", t.replace("</strong>", ""))

    def test_limite_do_gmail(self):
        limite = ND.GMAIL_CLIP_BYTES - ND.SIZE_MARGIN
        ed = ed06_acao()
        ed["abertura"] = ""
        base = len(R.render(ed)[0].encode("utf-8"))
        ed["abertura"] = "x" * (limite - base)  # exatamente no limite: barra
        with self.assertRaises(R.EmailError) as cm:
            R.render(ed)
        self.assertIn("Gmail", str(cm.exception))
        ed["abertura"] = "x" * (limite - base - 1)  # um byte abaixo: passa
        self.assertEqual(len(R.render(ed)[0].encode("utf-8")), limite - 1)

    def test_nome_escapado(self):
        with mock.patch.object(R.B, "NOME", "Radar <b>&"):
            html, texto = R.render(ed06_acao())
        self.assertIn(">Radar &lt;b&gt;&amp;</td>", html)
        self.assertIn("<title>Radar &lt;b&gt;&amp;, 6", html)
        self.assertTrue(texto.startswith("Radar <b>&, 6 de dezembro de 2026\n"))

    def test_email_real_da_edicao_com_acao_cabe_e_fecha_as_tags(self):
        from html.parser import HTMLParser
        vazios = {"meta", "br"}

        class P(HTMLParser):
            def __init__(self):
                super().__init__()
                self.pilha, self.erros = [], []

            def handle_starttag(self, t, a):
                if t not in vazios:
                    self.pilha.append(t)

            def handle_endtag(self, t):
                if self.pilha and self.pilha[-1] == t:
                    self.pilha.pop()
                else:
                    self.erros.append(t)

        for copia in (False, True):
            p = P()
            p.feed(R.render(ed06_acao(), copia=copia)[0])
            self.assertEqual((p.pilha, p.erros), ([], []))


class EdicaoJanelaTest(Base):
    def test_edicao(self):
        self.assertEqual(R.edicao(D, B.DADOS)["data"], D)
        for d in ("2026-12-6", "x", "2026-13-01x"):
            with self.assertRaises(R.EmailError):
                R.edicao(d, B.DADOS)
        with self.assertRaises(R.EmailError) as cm:
            R.edicao("2030-01-01", B.DADOS)
        self.assertIn("não existe", str(cm.exception))
        pasta = Path(self.tmp) / "dados"
        pasta.mkdir()
        (pasta / f"{D}.json").write_text("{", encoding="utf-8")
        with self.assertRaises(R.EmailError) as cm:
            R.edicao(D, pasta)
        self.assertIn("travas do gerador", str(cm.exception))
        (pasta / f"{D}.json").write_text("[" * 200_000 + "]" * 200_000, encoding="utf-8")
        with self.assertRaises(R.EmailError) as cm:
            R.edicao(D, pasta)
        self.assertIn("travas do gerador", str(cm.exception))

    def test_edicao_erro_de_leitura(self):
        for exc in (OSError("disco"), UnicodeDecodeError("utf-8", b"\xff", 0, 1, "x"), RecursionError()):
            with mock.patch.object(R.B, "carregar", side_effect=exc):
                with self.assertRaises(R.EmailError, msg=type(exc).__name__) as cm:
                    R.edicao(D, B.DADOS)
                self.assertIn("travas do gerador", str(cm.exception))

    def test_janela(self):
        R.janela(D, datetime(2026, 12, 6, 7, 0, tzinfo=R.FUSO))
        R.janela(D, datetime(2026, 12, 7, 2, 59, tzinfo=timezone.utc))  # 23:59 de 06/12 em Brasília
        R.janela(D, datetime(2026, 12, 6, 10, 0, tzinfo=timezone.utc))  # 07:00 em Brasília
        casos = [(datetime(2026, 12, 6, 6, 59, 59, tzinfo=R.FUSO), "antes das 07:00"),
                 (datetime(2026, 12, 6, 9, 59, tzinfo=timezone.utc), "antes das 07:00"),
                 (datetime(2026, 12, 7, 3, 0, tzinfo=timezone.utc), "não é de hoje"),
                 (datetime(2026, 12, 5, 23, 0, tzinfo=R.FUSO), "não é de hoje")]
        for agora, msg in casos:
            with self.assertRaises(R.EmailError) as cm:
                R.janela(D, agora)
            self.assertIn(msg, str(cm.exception), agora)


class PaginaTest(Base):
    def test_pagina_publicada_confere(self):
        R.conferir_pagina(ed06(), PAGINA)

    def test_pagina_errada_barra(self):
        ed = ed06()
        casos = {
            "canonical": PAGINA.replace('href="https://guifav.dev/radar/2026-12-06/"', 'href="https://guifav.dev/radar/"', 1),
            "ancora": PAGINA.replace('id="ray-2-61-0-token"', 'id="ray-outro"'),
            "titulo": PAGINA.replace("<h3>2. Ray 2.61.0", "<h3>2. Ray 2.60.0"),
            "ordem": PAGINA.replace("<h3>1. Unsloth", "<h3>2. Unsloth"),
        }
        for nome, pag in casos.items():
            self.assertNotEqual(pag, PAGINA, nome)
            with self.assertRaises(R.EmailError, msg=nome):
                R.conferir_pagina(ed, pag)
        ab = ed["abertura"]
        extra = '<div class="sinal" id="extra"><h3>3. Outro</h3></div>'
        casos2 = {"abertura": (PAGINA.replace(ab[:40], "Outra abertura " + ab[:25], 1), "abertura no ar"),
                  "sem_lead": (PAGINA.replace('<p class="lead">', '<p class="x">', 1), "abertura no ar"),
                  "dois_leads": (PAGINA.replace('</body>', '<p class="lead">outra</p></body>', 1), "abertura no ar"),
                  "sinal_a_mais": (PAGINA.replace('<div class="sinal" id="unsloth', extra + '<div class="sinal" id="unsloth', 1),
                                   "3 sinais no ar, 2 no JSON")}
        for nome, (pag, msg) in casos2.items():
            self.assertNotEqual(pag, PAGINA, nome)
            with self.assertRaises(R.EmailError, msg=nome) as cm:
                R.conferir_pagina(ed, pag)
            self.assertIn(msg, str(cm.exception), nome)
        fora = PAGINA.replace('<div class="sinal" id="unsloth-lora-gguf">', '<div class="sinal" id="unsloth-errado">', 1)
        fora = fora.replace("</body>", '<section id="unsloth-lora-gguf"><h3>1. ' + ed["sinais"][0]["titulo"] + "</h3></section></body>", 1)
        self.assertNotEqual(fora, PAGINA)
        with self.assertRaises(R.EmailError) as cm:
            R.conferir_pagina(ed, fora)
        self.assertIn("o sinal 1 (unsloth-lora-gguf) no ar não é o do JSON", str(cm.exception))
        trocados = PAGINA.replace('id="unsloth-lora-gguf"', 'id="TMP"').replace('id="ray-2-61-0-token"', 'id="unsloth-lora-gguf"')
        with self.assertRaises(R.EmailError):
            R.conferir_pagina(ed, trocados.replace('id="TMP"', 'id="ray-2-61-0-token"'))
        for nome, pag in (("resumo", PAGINA.replace('content="Unsloth treina', 'content="Antigo: Unsloth treina', 1)),
                          ("sem_descricao", PAGINA.replace('<meta name="description"', '<meta name="x"', 1)),
                          ("duas", PAGINA.replace('</head>', '<meta name="description" content="outra"></head>', 1))):
            self.assertNotEqual(pag, PAGINA, nome)
            with self.assertRaises(R.EmailError, msg=nome) as cm:
                R.conferir_pagina(ed, pag)
            self.assertIn("o resumo no ar não é o do JSON", str(cm.exception))
        ed_menos = ed06()
        ed_menos["sinais"] = ed_menos["sinais"][:1]
        with self.assertRaises(R.EmailError) as cm:
            R.conferir_pagina(ed_menos, PAGINA)
        self.assertIn("2 sinais no ar, 1 no JSON", str(cm.exception))
        R.conferir_pagina(ed, PAGINA.replace(ab[:30], ab[:30].replace(" ", "\n  ", 2), 1))  # espaço não conta
        sem_canon = PAGINA.replace('<link rel="canonical"', '<link rel="x"', 1)
        with self.assertRaises(R.EmailError) as cm:
            R.conferir_pagina(ed, sem_canon)
        self.assertIn("canonical None", str(cm.exception))
        outra = '<link rel="canonical" href="https://guifav.dev/radar/2026-12-05/">'
        for pag in (PAGINA.replace("</head>", outra + "</head>", 1),
                    PAGINA.replace("</head>", '<link rel="canonical" href="https://guifav.dev/radar/2026-12-06/"></head>', 1)):
            self.assertNotEqual(pag, PAGINA)
            with self.assertRaises(R.EmailError) as cm:
                R.conferir_pagina(ed, pag)
            self.assertIn("a página no ar não é a edição", str(cm.exception))

    def test_html_aninhado_demais(self):
        with self.assertRaises(R.EmailError) as cm:
            R.conferir_pagina(ed06(), "<div>" * 5000 + "</div>" * 5000)
        self.assertIn("aninhado demais", str(cm.exception))

    def test_codigo_no_titulo_confere_pelo_texto(self):
        ed = ed06()
        ed["sinais"][0]["titulo"] = "Usa `cli` agora"
        ed["abertura"] = "Abre com `x` aqui."
        pag = PAGINA.replace(ed06()["abertura"], "Abre com <code>x</code> aqui.").replace("<h3>1. Unsloth treina LoRA direto sobre GGUF: o arquivo que serve o modelo vira base de treino</h3>",
                             "<h3>1. Usa <code>cli</code> agora</h3>")
        R.conferir_pagina(ed, pag)

    def test_baixar_pagina(self):
        url = "https://guifav.dev/radar/2026-12-06/"

        class Resp:
            def __init__(self, status=200, final=url):
                self.status, self.final = status, final

            def geturl(self):
                return self.final

            def read(self, n):
                lidos.append(n)
                return self.corpo[:n]

            corpo = "página".encode("utf-8")

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        visto, lidos = {}, []

        def abrir(req):
            visto.update(ua=req.get_header("User-agent"), cache=req.get_header("Cache-control"))
            return Resp()

        with mock.patch.object(R, "_abrir", abrir):
            self.assertEqual(R.baixar_pagina(url), "página")
        self.assertEqual(visto, {"ua": R.AGENTE, "cache": "no-cache"})
        self.assertEqual(lidos, [R.PAGINA_MAX + 1])
        grande = Resp()
        with mock.patch.object(R, "PAGINA_MAX", 5), mock.patch.object(R, "_abrir", lambda req: grande):
            with self.assertRaises(R.EmailError) as cm:
                R.baixar_pagina(url)
            self.assertIn("passa de 5 bytes", str(cm.exception))
            grande.corpo = b"abcde"
            self.assertEqual(R.baixar_pagina(url), "abcde")
        erro = urllib.error.HTTPError(url, 500, "x", {}, io.BytesIO(b""))
        fechou, fechar = [], erro.close
        erro.close = lambda: (fechou.append(1), fechar())
        with mock.patch.object(R, "_abrir", side_effect=erro):
            with self.assertRaises(R.EmailError):
                R.baixar_pagina(url)
        self.assertEqual(fechou, [1])
        for resp, msg in ((Resp(final=url + "x"), "respondeu 200 em"), (Resp(status=203), "respondeu 203")):
            with mock.patch.object(R, "_abrir", lambda req, r=resp: r):
                with self.assertRaises(R.EmailError) as cm:
                    R.baixar_pagina(url)
                self.assertIn(msg, str(cm.exception))
        invalido = Resp()
        invalido.corpo = b"\xff\xfe"
        with mock.patch.object(R, "_abrir", lambda req: invalido):
            with self.assertRaises(R.EmailError) as cm:
                R.baixar_pagina(url)
            self.assertIn("sem resposta (UnicodeDecodeError)", str(cm.exception))
        for exc, msg in ((urllib.error.HTTPError(url, 404, "nf", {}, io.BytesIO(b"")), "respondeu 404"),
                         (urllib.error.URLError("x"), "sem resposta"), (OSError("x"), "sem resposta"),
                         (R.http.client.IncompleteRead(b"x"), "sem resposta (IncompleteRead)")):
            with mock.patch.object(R, "_abrir", side_effect=exc):
                with self.assertRaises(R.EmailError) as cm:
                    R.baixar_pagina(url)
                self.assertIn(msg, str(cm.exception))


class RedeLocalTest(Base):
    """Servidor HTTP local (sem internet): redirecionamento e corpo mais curto que o Content-Length."""

    def setUp(self):
        super().setUp()
        import http.server
        import threading
        vistos = self.vistos = []

        class H(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _manda(self, code, corpo=b"", extra=(), tamanho=None):
                self.send_response(code)
                for k, v in extra:
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(corpo) if tamanho is None else tamanho))
                self.end_headers()
                self.wfile.write(corpo)

            def do_GET(self):
                vistos.append(("GET", self.path))
                if self.path == "/ok":
                    self._manda(200, "página".encode("utf-8"))
                elif self.path == "/redir":
                    self._manda(301, extra=[("Location", "/ok")])
                elif self.path == "/curta":
                    self._manda(200, b"<html>metade", tamanho=100)
                    self.close_connection = True
                elif self.path == "/d1-curto":
                    self._manda(200, b'{"success": true, "result": [{"success": true, "results": []}]}', tamanho=200)
                    self.close_connection = True
                else:
                    self._manda(200, b'{"id": "b1"}')

            def do_POST(self):
                vistos.append(("POST", self.path))
                self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if self.path.endswith("/query"):
                    corpo = b'{"success": true, "result": [{"success": true, "results": []}]}'
                    self._manda(200, corpo, tamanho=len(corpo) + 50)
                    self.close_connection = True
                    return
                self._manda(302, b"", extra=[("Location", "/confirmacao")])

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)
        self.base = f"http://127.0.0.1:{self.srv.server_address[1]}"

    def test_pagina(self):
        self.assertEqual(R.baixar_pagina(self.base + "/ok"), "página")
        with self.assertRaises(R.EmailError) as cm:
            R.baixar_pagina(self.base + "/redir")
        self.assertIn("respondeu 301", str(cm.exception))
        with self.assertRaises(R.EmailError) as cm:
            R.baixar_pagina(self.base + "/curta")
        self.assertIn("veio incompleta (88 bytes faltando)", str(cm.exception))
        self.assertEqual(self.vistos, [("GET", "/ok"), ("GET", "/redir"), ("GET", "/curta")])

    def test_post_redirecionado_nao_vira_get(self):
        status, _ = R._transporte("POST", self.base + "/broadcasts/b1/send", {}, "{}")
        self.assertEqual(status, 302)
        self.assertEqual(self.vistos, [("POST", "/broadcasts/b1/send")])
        api = R.Api(cfg(), lambda m, u, h, b: R._transporte(m, self.base + u[len(R.RESEND):], h, b))
        with self.assertRaises(R.EmailError) as cm:
            api.request("POST", "/broadcasts/b1/send", {})
        self.assertIn("respondeu 302", str(cm.exception))
        self.assertNotIn(("GET", "/confirmacao"), self.vistos)

    def test_resposta_curta_falha_fechado(self):
        with self.assertRaises(ValueError) as cm:
            R._transporte("GET", self.base + "/d1-curto", {}, None)
        self.assertIn("mais curta que o Content-Length", str(cm.exception))
        local = lambda m, u, h, b: R._transporte(m, self.base + "/" + u.split("/", 3)[3], h, b)  # noqa: E731
        api = R.Api(cfg(), local)
        with self.assertRaises((R.EmailError, ND.DraftError)) as cm:
            api.bloqueados()
        self.assertIn("não lida", str(cm.exception))
        self.assertTrue(any(p.endswith("/query") for m, p in self.vistos))

    def test_abrir_sem_redirecionar_e_com_timeout(self):
        visto = {}

        class Opener:
            def open(self, req, timeout):
                visto["timeout"] = timeout
                return "resp"

        def build(*handlers):
            visto["handlers"] = handlers
            return Opener()

        with mock.patch.object(R.urllib.request, "build_opener", build):
            self.assertEqual(R._abrir("req"), "resp")
        self.assertEqual(visto, {"handlers": (R._SemRedirecionar,), "timeout": 60})


class ConfigTest(Base):
    def test_ok(self):
        c = cfg(RADAR_COPIA=" Gui@Exemplo.com ")
        self.assertEqual((c.segment_id, c.topic_id, c.sender, c.copia, c.reply_to), (SEG, TOPIC, FROM, GUI, "contact@guifav.dev"))
        self.assertEqual(cfg(RADAR_REPLY_TO="outro@exemplo.com").reply_to, "outro@exemplo.com")
        self.assertEqual(cfg(RADAR_REPLY_TO="\ufeffOutro@Exemplo.com ").reply_to, "outro@exemplo.com")
        self.assertEqual(cfg(FORGET_HMAC_KEY=" " + CHAVE).bloqueio["FORGET_HMAC_KEY"], " " + CHAVE)
        self.assertEqual(cfg(D1_DATABASE_ID=" db ").bloqueio["D1_DATABASE_ID"], "db")

    def test_recusa(self):
        casos = {"RESEND_API_KEY": "", "RADAR_TOPIC_ID": " ", "RADAR_COPIA": "", "D1_DATABASE_ID": "",
                 "FORGET_HMAC_KEY": ""}
        for k, v in casos.items():
            with self.assertRaises(R.EmailError, msg=k) as cm:
                cfg(**{k: v})
            self.assertIn(k, str(cm.exception))
        for kw, msg in (({"RADAR_TOPIC_ID": "abc"}, "UUIDs"), ({"NEWSLETTER_SEGMENT_ID": SEG.upper()}, "UUIDs"),
                        ({"RADAR_FROM": "radar@guifav.dev"}, "remetente"),
                        ({"RADAR_FROM": "radar@expert.guifav.dev, outro@expert.guifav.dev"}, "remetente"),
                        ({"RADAR_FROM": "A <radar@expert.guifav.dev>\nBcc: x@y.com"}, "remetente"),
                        ({"RADAR_COPIA": "nao-e-email"}, "RADAR_COPIA"), ({"RADAR_REPLY_TO": "x"}, "RADAR_REPLY_TO"),
                        ({"FORGET_HMAC_KEY": "curta"}, "curta demais")):
            with self.assertRaises(R.EmailError, msg=str(kw)) as cm:
                cfg(**kw)
            self.assertIn(msg, str(cm.exception))


class ApiTest(Base):
    def test_lista_fechada(self):
        api = R.Api(cfg(), Fake())
        for m, p in (("DELETE", f"/broadcasts/{BID}"), ("POST", f"/broadcasts/{BID}/cancel"), ("GET", "/broadcasts"),
                     ("PATCH", "/contacts/c1"), ("POST", "/contacts"), ("PATCH", f"/contacts/{GUI}/topics"),
                     ("GET", "/broadcasts?limit=10"), ("POST", "/emails/batch"), ("GET", "/contacts?limit=100")):
            with self.assertRaises(R.EmailError, msg=(m, p)) as cm:
                api.request(m, p)
            self.assertIn("chamada recusada", str(cm.exception))
        for p in ("/contacts/../topics", "/contacts/..%2Fbroadcasts@x.com/topics", "/contacts/a%2fb@x.com/topics",
                  "/contacts/semarroba/topics", "/contacts/a@b@c.com/topics", "/contacts/a@semponto/topics"):
            with self.assertRaises(R.EmailError, msg=p) as cm:
                api.request("GET", p)
            self.assertIn("chamada recusada", str(cm.exception))
        for m, p, corpo, msg in (("PATCH", f"/broadcasts/{BID}", {"send": True}, "nasce rascunho"),
                                 ("POST", f"/broadcasts/{BID}/send", {"send": True}, "nasce rascunho"),
                                 ("POST", "/broadcasts", {"name": "x", "send": True}, "nasce rascunho"),
                                 ("POST", "/broadcasts", {"scheduled_at": "in 1 min"}, "chamada recusada: agendamento"),
                                 ("POST", f"/broadcasts/{BID}/send", {"scheduled_at": "2026-12-06T10:00:00Z"},
                                  "chamada recusada: agendamento"),
                                 ("POST", "/emails", {"to": ["x@y.com"], "scheduled_at": "in 1 hour"},
                                  "chamada recusada: agendamento")):
            with self.assertRaises(R.EmailError, msg=(m, p, corpo)) as cm:
                api.request(m, p, corpo)
            self.assertIn(msg, str(cm.exception))
        self.assertEqual(api.transport.calls, [])

    def test_transporte(self):
        class Resp:
            status = 201

            def __init__(self, corpo):
                self.corpo, self.lido = corpo, []

            def read(self, n):
                self.lido.append(n)
                return self.corpo

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        visto = {}
        resp = Resp(b'{"id": "x"}')

        def abrir(req):
            visto.update(m=req.get_method(), url=req.full_url, corpo=req.data, h=req.get_header("Idempotency-key"))
            return resp

        with mock.patch.object(R, "_abrir", abrir):
            self.assertEqual(R._transporte("POST", R.RESEND + "/emails", {"Idempotency-Key": "k"}, '{"a": 1}'),
                             (201, {"id": "x"}))
        self.assertEqual(visto, {"m": "POST", "url": R.RESEND + "/emails", "corpo": b'{"a": 1}', "h": "k"})
        self.assertEqual(resp.lido, [R.RESPOSTA_MAX + 1])
        with mock.patch.object(R, "RESPOSTA_MAX", 4), mock.patch.object(R, "_abrir", lambda req: Resp(b'"abcd"')):
            with self.assertRaises(ValueError) as cm:
                R._transporte("GET", R.RESEND + "/x", {}, None)
            self.assertIn("maior que o limite", str(cm.exception))
        with mock.patch.object(R, "RESPOSTA_MAX", 6), mock.patch.object(R, "_abrir", lambda req: Resp(b'"abcd"')):
            self.assertEqual(R._transporte("GET", R.RESEND + "/x", {}, None), (201, "abcd"))
        with mock.patch.object(R, "_abrir", lambda req: Resp(b"[[]]")), \
                mock.patch.object(R.json, "loads", side_effect=RecursionError):
            with self.assertRaises(ValueError) as cm:
                R._transporte("GET", R.RESEND + "/x", {}, None)
            self.assertIn("aninhado demais", str(cm.exception))
        vazio = Resp(b"")
        with mock.patch.object(R, "_abrir", lambda req: vazio):
            self.assertEqual(R._transporte("GET", R.RESEND + "/x", {}, None), (201, {}))
        for corpo, esperado, profundo in ((b'{"name": "not_found"}', {"name": "not_found"}, False),
                                          (b"<html>404</html>", {}, False), (b"[[]]", {}, True)):
            erro = urllib.error.HTTPError(R.RESEND + "/x", 404, "nf", {}, io.BytesIO(corpo))
            fechou, fechar = [], erro.close
            erro.close = lambda f=fechou, c=fechar: (f.append(1), c())
            # JSON aninhado demais: o RecursionError é simulado, porque o limite real depende do interpretador
            loads = mock.patch.object(R.json, "loads", side_effect=RecursionError) if profundo else contextlib.nullcontext()
            with mock.patch.object(R, "_abrir", side_effect=erro), loads:
                self.assertEqual(R._transporte("GET", R.RESEND + "/x", {}, None), (404, esperado))
            self.assertEqual(fechou, [1])
        lido = []
        erro = urllib.error.HTTPError(R.RESEND + "/x", 500, "x", {}, io.BytesIO(b"{}"))
        erro.read = lambda n: lido.append(n) or b"{}"
        with mock.patch.object(R, "_abrir", side_effect=erro):
            R._transporte("GET", R.RESEND + "/x", {}, None)
        self.assertEqual(lido, [200_000])

    def test_cabecalhos_e_chave(self):
        f = Fake()
        api = R.Api(cfg(), f)
        api.request("POST", "/emails", {"x": 1}, chave="radar-copia-x")
        api.request("GET", "/broadcasts?limit=100")
        h1, h2 = f.calls[0][3], f.calls[1][3]
        self.assertEqual(h1["Idempotency-Key"], "radar-copia-x")
        self.assertNotIn("Idempotency-Key", h2)
        self.assertEqual(h2["Authorization"], "Bearer re_teste")
        self.assertEqual(h2["User-Agent"], R.AGENTE)
        self.assertEqual((h1["Content-Type"], h2["Content-Type"]), ("application/json", "application/json"))

    def test_erros(self):
        for resp, msg in (((500, {"message": "falhou"}), "respondeu 500"), ((200, ["x"]), "fora do formato"),
                          ((404, {}), "respondeu 404"), (urllib.error.URLError("x"), "sem resposta"),
                          (R.http.client.IncompleteRead(b"x"), "sem resposta"), (OSError("x"), "sem resposta"),
                          (RecursionError(), "sem resposta"), (ValueError(), "sem resposta")):
            f = Fake(falha={("POST", "/broadcasts"): resp})
            with self.assertRaises(R.EmailError) as cm:
                R.Api(cfg(), f).request("POST", "/broadcasts", {"name": "x"})
            self.assertIn(msg, str(cm.exception))
            self.assertIn("confira no painel", str(cm.exception))
        f = Fake(falha={("GET", "/broadcasts?"): (500, {"message": "x"})})
        with self.assertRaises(R.EmailError) as cm:
            R.Api(cfg(), f).request("GET", "/broadcasts?limit=100")
        self.assertNotIn("confira no painel", str(cm.exception))
        f = Fake(falha={("PATCH", "/broadcasts/"): (500, {"message": "x"})})
        with self.assertRaises(R.EmailError) as cm:
            R.Api(cfg(), f).request("PATCH", f"/broadcasts/{BID}", {"subject": "x"})
        self.assertIn("confira no painel", str(cm.exception))

    def test_broadcasts_paginados(self):
        paginas = [(200, {"has_more": True, "data": [{"id": "a1", "name": "x"}]}),
                   (200, {"has_more": False, "data": [{"id": "a2", "name": None}]})]
        visto = []

        def t(method, url, headers, body):
            visto.append(url)
            return paginas[len(visto) - 1]

        self.assertEqual([b["id"] for b in R.Api(cfg(), t).broadcasts()], ["a1", "a2"])
        self.assertEqual(visto, [R.RESEND + "/broadcasts?limit=100", R.RESEND + "/broadcasts?limit=100&after=a1"])
        repete = R.Api(cfg(), lambda *a: (200, {"has_more": True, "data": [{"id": "a1", "name": "x"}]}))
        with self.assertRaises(R.EmailError) as cm:
            repete.broadcasts()
        self.assertIn("repetido", str(cm.exception))
        ciclo = iter([(200, {"has_more": True, "data": [{"id": "b1", "name": "x"}]}),
                      (200, {"has_more": True, "data": [{"id": "b2", "name": "x"}]}),
                      (200, {"has_more": False, "data": [{"id": "b1", "name": "radar/2026-12-06"}]})])
        with self.assertRaises(R.EmailError) as cm:
            R.Api(cfg(), lambda *a: next(ciclo)).broadcasts()
        self.assertIn("repetido", str(cm.exception))
        mesma_pagina = (200, {"has_more": False, "data": [{"id": "b1", "name": "x"}, {"id": "b1", "name": "y"}]})
        with self.assertRaises(R.EmailError) as cm:
            R.Api(cfg(), lambda *a: mesma_pagina).broadcasts()
        self.assertIn("repetido", str(cm.exception))
        for resp, msg in (((200, {"has_more": True, "data": []}), "sem progresso"),
                          ((200, {"has_more": "no", "data": []}), "formato inválido"),
                          ((200, {"has_more": False, "data": [{"id": "a/b", "name": "x"}]}), "formato inválido"),
                          ((200, {"has_more": False, "data": ["x"]}), "formato inválido"),
                          ((200, {"has_more": False, "data": [{"id": "a1"}]}), "formato inválido"),
                          ((200, {"has_more": False, "data": [{"id": "a1", "title": "radar/2026-12-06"}]}), "formato inválido"),
                          ((200, {"has_more": False, "data": [{"id": "a1", "name": 5}]}), "formato inválido")):
            with self.assertRaises(R.EmailError) as cm:
                R.Api(cfg(), lambda *a, r=resp: r).broadcasts()
            self.assertIn(msg, str(cm.exception))
        with mock.patch.object(R, "BROADCASTS_MAX_PAGES", 2):
            n = iter(range(10))
            with self.assertRaises(R.EmailError) as cm:
                R.Api(cfg(), lambda *a: (200, {"has_more": True, "data": [{"id": f"p{next(n)}", "name": "x"}]})).broadcasts()
            self.assertIn("sem fim", str(cm.exception))

    def test_inscrito(self):
        api = R.Api(cfg(), Fake())
        self.assertTrue(api.inscrito(GUI, TOPIC))
        self.assertFalse(api.inscrito(GUI, "00000000-0000-0000-0000-000000000000"))
        f = Fake(topicos={GUI: (200, {"has_more": False, "data": [{"id": TOPIC, "subscription": "opt_out"}]})})
        self.assertFalse(R.Api(cfg(), f).inscrito(GUI, TOPIC))
        self.assertEqual(f.calls[0][1], "/contacts/gui@exemplo.com/topics")
        f = Fake(topicos={"a+b@exemplo.com": (200, {"has_more": False, "data": []})})
        self.assertFalse(R.Api(cfg(), f).inscrito("a+b@exemplo.com", TOPIC))
        self.assertEqual(f.calls[0][1], "/contacts/a%2Bb@exemplo.com/topics")
        f = Fake(topicos={"a~b@exemplo.com": (200, {"has_more": False, "data": []})})
        self.assertFalse(R.Api(cfg(), f).inscrito("a~b@exemplo.com", TOPIC))
        self.assertEqual(f.calls[0][1], "/contacts/a~b@exemplo.com/topics")
        ok = {"id": TOPIC, "subscription": "opt_in"}
        for resp in ((500, {}), (500, {"has_more": False, "data": [ok]}), (200, []),
                     (200, {"data": "x"}), (200, {"data": ["x"]}), (200, {"has_more": False, "data": ["x"]}), (200, {"data": [], "has_more": None}),
                     (200, {"has_more": True, "data": []}), (200, {"data": [ok]}), (200, {"has_more": 0, "data": [ok]}),
                     (404, {}), (404, ["x"]), (404, {"name": "invalid_route"}), (404, {"name": "not_found"}),
                     (200, {"has_more": False, "data": [ok, ok]}),
                     (200, {"has_more": False, "data": [ok, {"id": TOPIC, "subscription": "opt_out"}]}),
                     (200, {"has_more": False, "data": [{"id": TOPIC, "subscription": "opt_out"}, ok]}),
                     (200, {"has_more": False, "data": [{"id": TOPIC, "subscription": "subscribed"}]}),
                     (200, {"has_more": False, "data": [{"id": TOPIC}]}),
                     (200, {"has_more": False, "data": [{"subscription": "opt_in"}]}),
                     (200, {"has_more": False, "data": [ok, {"id": OUTRO_TOPIC, "subscription": None}]})):
            if resp[0] != 200 or not isinstance(resp[1], dict):
                msg = f"Resend respondeu {resp[0]} em GET /contacts/"
            elif len(resp[1].get("data") or []) == 2 and all(isinstance(t, dict) and t.get("subscription") in R.INSCRICAO
                                                             and t.get("id") == TOPIC for t in resp[1]["data"]):
                msg = "tópico repetido na resposta do contato da cópia"
            else:
                msg = "tópicos do contato da cópia em formato inválido"
            with self.assertRaises(R.EmailError, msg=str(resp)) as cm:
                R.Api(cfg(), Fake(topicos={GUI: resp})).inscrito(GUI, TOPIC)
            self.assertIn(msg, str(cm.exception), resp)


class BloqueadosTest(Base):
    def test_trava(self):
        self.assertEqual(R.trava_bloqueados(R.Api(cfg(), Fake()), cfg()), {GUI, "ana@exemplo.com"})
        casos = [(Fake(bloqueados=["ana@exemplo.com"]), "bloqueados"),
                 (Fake(bloqueados=[GUI]), "bloqueados"),
                 (Fake(bloqueados=[GUI], contatos=[{"id": "c2", "email": "ana@exemplo.com", "unsubscribed": False}]),
                  "bloqueados"),
                 (Fake(bloqueados=["ANA@exemplo.com"]), "bloqueados"),
                 (Fake(d1=(500, {})), "não lida"),
                 (Fake(falha={("POST", "https://api.cloudflare.com"): OSError("x")}), "não lida"),
                 (Fake(falha={("GET", "/contacts?"): (500, {"message": "x"})}), "respondeu 500"),
                 (Fake(contatos=[{"id": "c1", "email": "x", "unsubscribed": False}]), "fora do formato")]
        for f, msg in casos:
            with self.assertRaises((R.EmailError, ND.DraftError)) as cm:
                self.enviar(f)
            self.assertIn(msg, str(cm.exception))
            self.assertEqual(f.escritas(), [], msg)
            self.assertFalse([c for c in f.calls if c[1].startswith("/broadcasts")], msg)

    def test_paginacao_dos_contatos(self):
        def c(i, email, unsub=False):
            return {"id": i, "email": email, "unsubscribed": unsub}

        def pag(itens, mais):
            return {"object": "list", "has_more": mais, "data": itens}

        ana, bloq = c("c2", "ana@exemplo.com"), c("c3", "bloqueado@exemplo.com")
        ok = {"": pag([c("c1", GUI)], True), "c1": pag([ana], True), "c2": pag([bloq], False)}
        self.assertEqual(R.Api(cfg(), Fake(paginas=ok)).segment_active(), [GUI, "ana@exemplo.com", "bloqueado@exemplo.com"])
        casos = [
            ({"": pag([c("c1", GUI)], True), "c1": pag([ana], True), "c2": pag([c("c1", GUI)], False)}, "contato repetido"),
            ({"": pag([c("c1", GUI), ana], True), "c2": pag([ana], False)}, "contato repetido"),
            ({"": pag([c("c1", GUI), c("c1", "outro@exemplo.com", True)], False)}, "contato repetido"),
            ({"": pag([c("c1", GUI), c("c9", GUI.upper(), True)], False)}, "contato repetido"),
            ({"": pag([c("c1", GUI.upper()), c("c9", GUI, True)], False)}, "contato repetido"),
            ({"": pag([], True)}, "sem progresso"),
            ({"": pag([c("c/1", GUI)], False)}, "contato do segmento em formato inválido"),
            ({"": pag([c("", GUI)], False)}, "contato do segmento em formato inválido"),
            ({"": pag([{"id": "c1", "email": GUI}], False)}, "contato do segmento em formato inválido"),
            ({"": pag([{"id": "c1", "email": 1, "unsubscribed": False}], False)}, "contato do segmento em formato inválido"),
            ({"": pag(["x"], False)}, "contato do segmento em formato inválido"),
            ({"": {"data": [], "has_more": None}}, "contatos do segmento em formato inválido"),
            ({"": {"has_more": False, "data": "x"}}, "contatos do segmento em formato inválido"),
        ]
        for paginas, msg in casos:
            f = Fake(paginas=paginas, bloqueados=["bloqueado@exemplo.com"])
            with self.assertRaises(R.EmailError, msg=msg) as cm:
                self.enviar(f)
            self.assertIn(msg, str(cm.exception))
            self.assertIn("nada foi enviado", str(cm.exception))
            self.assertEqual(f.escritas(), [], msg)
        f = Fake(paginas={"": pag([c("c1", GUI)], True), "c1": pag([ana], True), "c2": pag([bloq], False)},
                 bloqueados=["bloqueado@exemplo.com"])
        with self.assertRaises(R.EmailError) as cm:
            self.enviar(f)
        self.assertIn("lista de emails bloqueados", str(cm.exception))
        self.assertEqual(f.escritas(), [])
        sem_fim = {"": pag([c("c0", "x0@exemplo.com")], True)}
        sem_fim.update({f"c{i}": pag([c(f"c{i + 1}", f"x{i + 1}@exemplo.com")], True) for i in range(300)})
        with self.assertRaises(R.EmailError) as cm:
            R.Api(cfg(), Fake(paginas=sem_fim)).segment_active()
        self.assertIn("paginação sem fim", str(cm.exception))
        f = Fake(paginas=sem_fim)
        with mock.patch.object(R.ND, "CONTACTS_MAX_PAGES", 3), self.assertRaises(R.EmailError):
            R.Api(cfg(), f).segment_active()
        self.assertEqual(len(f.calls), 3)

    def test_chave_recusada_pelo_hmac(self):
        f = Fake()
        with mock.patch.object(R.BS, "bloqueado_hmac", side_effect=R.BS.SyncError("chave ruim")):
            with self.assertRaises(R.EmailError) as cm:
                self.enviar(f)
        self.assertIn("trava dos emails bloqueados: chave ruim", str(cm.exception))
        self.assertEqual(f.escritas(), [])

    def test_bloqueado_descadastrado_nao_barra(self):
        f = Fake(contatos=[{"id": "c1", "email": GUI, "unsubscribed": False},
                           {"id": "c2", "email": "ana@exemplo.com", "unsubscribed": True}], bloqueados=["ana@exemplo.com"])
        self.assertEqual(self.enviar(f)["status"], "enviado")


class EnviarTest(Base):
    def test_cria_confere_e_envia_e_copia_no_broadcast(self):
        f = Fake()
        out = self.enviar(f)
        self.assertEqual(out, {"data": D, "broadcast": BID, "status": "enviado", "copia": "no_broadcast"})
        seq = [(m, p) for m, p, _c, _h in f.calls if "cloudflare" not in p]
        self.assertEqual(seq, [("GET", f"/contacts?segment_id={SEG}&limit=100"), ("GET", "/broadcasts?limit=100"),
                               ("GET", f"/contacts/{GUI}/topics"), ("POST", "/broadcasts"), ("GET", f"/broadcasts/{BID}"),
                               ("POST", f"/broadcasts/{BID}/send")])
        criado = f.calls[[c[1] for c in f.calls].index("/broadcasts")][2]
        html, texto = R.render(ed06())
        self.assertEqual(criado, {"segment_id": SEG, "name": f"radar/{D}", "topic_id": TOPIC, "from": FROM,
                                  "reply_to": "contact@guifav.dev", "subject": "AI Intelligence Radar, 6 de dezembro de 2026",
                                  "html": html, "text": texto})
        self.assertEqual(f.calls[-1][2], {})
        self.assertIn("cloudflare", f.calls[0][1])  # a trava lê o D1 antes de tudo

    def test_copia_a_parte_quando_o_gui_nao_recebe(self):
        casos = {"fora_do_topico": Fake(topicos={GUI: (200, {"has_more": False, "data": [{"id": TOPIC, "subscription": "opt_out"}]})}),
                 "nao_e_contato": Fake(contatos=SO_ANA),
                 "descadastrado": Fake(contatos=[{"id": "c1", "email": GUI, "unsubscribed": True}])}
        for nome, f in casos.items():
            out = self.enviar(f)
            self.assertEqual((out["status"], out["copia"], out["copia_id"]), ("enviado", "enviada", "email-1"), nome)
            m, p, corpo, h = f.calls[-1]
            self.assertEqual((m, p, h["Idempotency-Key"]), ("POST", "/emails", f"radar-copia-{D}"), nome)
            c_html, c_texto = R.render(ed06(), copia=True)
            self.assertEqual(corpo, {"from": FROM, "to": [GUI], "reply_to": "contact@guifav.dev",
                                     "subject": "Cópia: AI Intelligence Radar, 6 de dezembro de 2026", "html": c_html,
                                     "text": c_texto, "tags": [{"name": "tipo", "value": "copia_radar"}]}, nome)
            self.assertLess([c[1] for c in f.calls].index(f"/broadcasts/{BID}/send"), len(f.calls) - 1)

    def test_rascunho_existente_e_reescrito_e_enviado(self):
        f = Fake(broadcasts=[{"id": "b1", "name": f"radar/{D}", "status": "draft"}, {"id": "b2", "name": "radar/2026-12-05", "status": "sent"}])
        out = self.enviar(f)
        self.assertEqual((out["status"], out["broadcast"]), ("enviado", "b1"))
        self.assertEqual(f.escritas(), [("PATCH", "/broadcasts/b1"), ("POST", "/broadcasts/b1/send")])
        patch = next(c[2] for c in f.calls if c[0] == "PATCH")
        html, texto = R.render(ed06())
        self.assertEqual(patch, {"topic_id": TOPIC, "from": FROM, "reply_to": "contact@guifav.dev",
                                 "subject": "AI Intelligence Radar, 6 de dezembro de 2026", "html": html, "text": texto})
        for resp in ((200, {}), (200, {"id": "outro"})):
            f = Fake(broadcasts=[{"id": "b1", "name": f"radar/{D}", "status": "draft"}], falha={("PATCH", "/broadcasts/b1"): resp})
            with self.assertRaises(R.EmailError) as cm:
                self.enviar(f)
            self.assertIn("não confirmou a reescrita", str(cm.exception))
            self.assertEqual(f.escritas(), [("PATCH", "/broadcasts/b1")])

    def test_ja_enviado_nao_reenvia(self):
        for st in ("sent", "queued", "scheduled"):
            f = Fake(broadcasts=[{"id": "b1", "name": f"radar/{D}", "status": st}])
            out = self.enviar(f)
            self.assertEqual(out, {"data": D, "broadcast": "b1", "status": "ja_enviado", "broadcast_status": st,
                                   "copia": "no_broadcast"})
            self.assertEqual(f.escritas(), [])
        f = Fake(broadcasts=[{"id": "b1", "name": f"radar/{D}", "status": "sent"}], contatos=SO_ANA)
        out = self.enviar(f)
        self.assertEqual((out["status"], out["copia"]), ("ja_enviado", "enviada"))
        self.assertEqual(f.escritas(), [("POST", "/emails")])

    def test_ja_enviado_confere_o_detalhe(self):
        for st in ("sent", "queued"):
            base = {"name": f"radar/{D}", "status": st, "topic_id": TOPIC, "segment_id": SEG}
            for k, v in (("topic_id", OUTRO_TOPIC), ("topic_id", None), ("segment_id", "outro"), ("name", "radar/x"),
                         ("status", "draft"), ("status", "canceled")):
                f = Fake(broadcasts=[{"id": "b1", "name": f"radar/{D}", "status": st}], detalhe=dict(base, **{k: v}),
                         contatos=SO_ANA)
                with self.assertRaises(R.EmailError, msg=(st, k, v)) as cm:
                    self.enviar(f)
                self.assertIn("nada foi enviado", str(cm.exception))
                self.assertEqual(f.escritas(), [], (st, k, v))
            f = Fake(broadcasts=[{"id": "b1", "name": f"radar/{D}", "status": "queued"}], detalhe=dict(base, status="sent"))
            self.assertEqual(self.enviar(f)["broadcast_status"], "sent")

    def test_leituras_antes_de_qualquer_escrita(self):
        for resp in ((500, {"message": "x"}), (200, {"data": []}), (404, {}), (404, {"name": "not_found"})):
            f = Fake(topicos={GUI: resp})
            with self.assertRaises(R.EmailError):
                self.enviar(f)
            self.assertEqual(f.escritas(), [], resp)
        f = Fake(broadcasts=[{"id": "b1", "name": f"radar/{D}", "status": "draft"}],
                 falha={("GET", "/broadcasts/b1"): (500, {"message": "x"})})
        with self.assertRaises(R.EmailError):
            self.enviar(f)
        self.assertEqual(f.escritas(), [])

    def test_janela_conferida_antes_de_cada_envio(self):
        meia_noite = datetime(2026, 12, 7, 0, 0, 1, tzinfo=R.FUSO)
        for n_ok, escritas in ((0, []), (1, [("POST", "/broadcasts")]),
                               (2, [("POST", "/broadcasts"), ("POST", f"/broadcasts/{BID}/send")])):
            horas = iter([AGORA] * n_ok + [meia_noite] * 5)
            f = Fake(contatos=SO_ANA)
            with self.assertRaises(R.EmailError, msg=n_ok) as cm:
                self.enviar(f, relogio=lambda h=horas: next(h))
            self.assertIn("não é de hoje", str(cm.exception))
            self.assertEqual(f.escritas(), escritas, n_ok)
        cedo = iter([datetime(2026, 12, 6, 6, 59, tzinfo=R.FUSO)])
        f = Fake()
        with self.assertRaises(R.EmailError):
            self.enviar(f, enviar=False, relogio=lambda: next(cedo))
        self.assertEqual(f.calls, [])

    def test_estados_que_barram(self):
        casos = [([{"id": "b1", "name": f"radar/{D}", "status": "canceled"}], "canceled"),
                 ([{"id": "b1", "name": f"radar/{D}", "status": "estranho"}], "estranho"),
                 ([{"id": "b1", "name": f"radar/{D}"}], "None"),
                 ([{"id": "b1", "name": f"radar/{D}", "status": "draft"}, {"id": "b2", "name": f"radar/{D}", "status": "sent"}],
                  "2 broadcasts")]
        for bs, msg in casos:
            f = Fake(broadcasts=bs)
            with self.assertRaises(R.EmailError) as cm:
                self.enviar(f)
            self.assertIn(msg, str(cm.exception))
            self.assertEqual(f.escritas(), [])

    def test_status_da_lista_barra_mesmo_com_detalhe_de_rascunho(self):
        rascunho = {"name": f"radar/{D}", "status": "draft", "topic_id": TOPIC, "segment_id": SEG}
        for st in ("canceled", "estranho", None):
            f = Fake(broadcasts=[{"id": "b1", "name": f"radar/{D}", "status": st}], detalhe=rascunho)
            with self.assertRaises(R.EmailError) as cm:
                self.enviar(f)
            self.assertIn(f"existe com status {st!r}", str(cm.exception))
            self.assertEqual(f.escritas(), [])

    def test_detalhe_fora_do_esperado_nao_envia(self):
        base = {"name": f"radar/{D}", "status": "draft", "topic_id": TOPIC, "segment_id": SEG}
        for k, v in (("topic_id", OUTRO_TOPIC), ("segment_id", "outro"), ("status", "sent"), ("name", "radar/x"),
                     ("topic_id", None)):
            f = Fake(detalhe=dict(base, **{k: v}))
            with self.assertRaises(R.EmailError) as cm:
                self.enviar(f)
            self.assertIn("nada foi enviado", str(cm.exception))
            self.assertNotIn(("POST", f"/broadcasts/{BID}/send"), f.escritas(), k)
            self.assertFalse([c for c in f.calls if c[1] == "/emails"], k)

    def test_leitura_que_nao_e_200(self):
        so_gui = {"object": "list", "has_more": False, "data": [{"id": "c1", "email": GUI, "unsubscribed": False}]}
        enviado = {"object": "list", "has_more": False, "data": [{"id": "b1", "name": f"radar/{D}", "status": "sent"}]}
        detalhe = {"id": "b1", "name": f"radar/{D}", "status": "draft", "topic_id": TOPIC, "segment_id": SEG}
        for status in (201, 202, 204, 206):
            for rota, corpo, bs in (("/contacts?", so_gui, None), ("/broadcasts?", enviado, None),
                                    ("/broadcasts/b1", detalhe, [{"id": "b1", "name": f"radar/{D}", "status": "draft"}])):
                f = Fake(broadcasts=bs, falha={("GET", rota): (status, corpo)})
                with self.assertRaises(R.EmailError, msg=(status, rota)) as cm:
                    self.enviar(f)
                self.assertIn(f"respondeu {status} em GET", str(cm.exception))
                self.assertEqual(f.escritas(), [], (status, rota))
        f = Fake(falha={("GET", "/contacts?"): (200, so_gui)})
        self.assertEqual(self.enviar(f)["status"], "enviado")

    def test_detalhe_de_outro_id(self):
        base = {"name": f"radar/{D}", "status": "draft", "topic_id": TOPIC, "segment_id": SEG}
        for corpo in (dict(base), dict(base, id="outro"), dict(base, id=None)):
            for bs, caminho, escritas in (([{"id": "b1", "name": f"radar/{D}", "status": "draft"}], "/broadcasts/b1", []),
                                          ([], f"/broadcasts/{BID}", [("POST", "/broadcasts")])):
                f = Fake(broadcasts=bs, falha={("GET", caminho): (200, corpo)})
                with self.assertRaises(R.EmailError, msg=(corpo, caminho)) as cm:
                    self.enviar(f)
                self.assertIn("nada foi enviado", str(cm.exception))
                self.assertEqual(f.escritas(), escritas, (corpo, caminho))
        sent = dict(base, status="sent", id="outro")
        f = Fake(broadcasts=[{"id": "b1", "name": f"radar/{D}", "status": "sent"}], falha={("GET", "/broadcasts/b1"): (200, sent)})
        with self.assertRaises(R.EmailError):
            self.enviar(f)

    def test_id_criado_ilegivel(self):
        for resp in ((201, {}), (201, {"id": "a/b"}), (201, {"id": 5})):
            f = Fake(falha={("POST", "/broadcasts"): resp})
            with self.assertRaises(R.EmailError) as cm:
                self.enviar(f)
            self.assertIn("sem id legível", str(cm.exception))

    def test_envio_sem_id_confirmado(self):
        for resp in ((200, {}), (200, {"id": "outro"}), (202, {"id": None})):
            f = Fake(falha={("POST", f"/broadcasts/{BID}/send"): resp}, contatos=SO_ANA)
            with self.assertRaises(R.EmailError) as cm:
                self.enviar(f)
            self.assertIn("sem confirmar o id", str(cm.exception))
            self.assertFalse([c for c in f.calls if c[1] == "/emails"], resp)
        for resp in ((200, {}), (200, {"id": 5}), (200, {"id": "a/b"})):
            f = Fake(falha={("POST", "/emails"): resp}, contatos=SO_ANA)
            with self.assertRaises(R.EmailError) as cm:
                self.enviar(f)
            self.assertIn("cópia sem devolver o id", str(cm.exception))

    def test_status_que_nao_e_texto(self):
        for st in (["draft"], {"s": "sent"}, 1):
            f = Fake(broadcasts=[{"id": "b1", "name": f"radar/{D}", "status": st}])
            with self.assertRaises(R.EmailError, msg=st):
                self.enviar(f)
            self.assertEqual(f.escritas(), [])
            base = {"name": f"radar/{D}", "status": st, "topic_id": TOPIC, "segment_id": SEG}
            f = Fake(broadcasts=[{"id": "b1", "name": f"radar/{D}", "status": "draft"}], detalhe=base)
            with self.assertRaises(R.EmailError, msg=st):
                self.enviar(f)
            self.assertEqual(f.escritas(), [])

    def test_falha_no_send_para_antes_da_copia(self):
        f = Fake(falha={("POST", f"/broadcasts/{BID}/send"): (422, {"message": "x"})}, contatos=SO_ANA)
        with self.assertRaises(R.EmailError) as cm:
            self.enviar(f)
        self.assertIn("confira no painel", str(cm.exception))
        self.assertFalse([c for c in f.calls if c[1] == "/emails"])

    def test_conferir_so_le(self):
        for bs, faria in (([], "criar o broadcast e enviar"),
                          ([{"id": "b1", "name": f"radar/{D}", "status": "draft"}], "reescrever o rascunho e enviar")):
            f = Fake(broadcasts=bs)
            out = self.enviar(f, enviar=False)
            self.assertEqual((out["status"], out["faria"], out["copia"]), ("conferido", faria, "no_broadcast"))
            self.assertEqual(f.escritas(), [])
        f = Fake(contatos=SO_ANA)
        self.assertEqual(self.enviar(f, enviar=False)["copia"], "sairia_a_parte")
        self.assertEqual(f.escritas(), [])
        f = Fake(broadcasts=[{"id": "b1", "name": f"radar/{D}", "status": "sent"}], contatos=SO_ANA)
        out = self.enviar(f, enviar=False)
        self.assertEqual((out["status"], out["copia"]), ("ja_enviado", "sairia_a_parte"))
        self.assertEqual(f.escritas(), [])

    def test_trava_por_edicao(self):
        f = Fake()
        entrou = []
        real = R.trava_edicao

        @contextlib.contextmanager
        def espia(lock_dir, d):
            with real(lock_dir, d):
                entrou.append((lock_dir, d))
                self.assertEqual(f.calls, [])
                yield
            entrou.append("saiu")

        with mock.patch.object(R, "trava_edicao", espia):
            self.enviar(f)
        self.assertEqual(entrou, [(self.tmp, D), "saiu"])
        self.assertTrue((Path(self.tmp) / f"{D}.lock").exists())

    def test_trava_exclusiva(self):
        arq = Path(self.tmp) / f"{D}.lock"
        with R.trava_edicao(self.tmp, D):
            with open(arq) as outro:
                with self.assertRaises(BlockingIOError):
                    R.fcntl.flock(outro, R.fcntl.LOCK_SH | R.fcntl.LOCK_NB)
        with open(arq) as outro:
            R.fcntl.flock(outro, R.fcntl.LOCK_EX | R.fcntl.LOCK_NB)
            R.fcntl.flock(outro, R.fcntl.LOCK_UN)


class MainTest(Base):
    def rodar(self, argv, **kw):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            rc = R.main(argv, **kw)
        return rc, out.getvalue(), err.getvalue()

    def pasta(self, ed):
        p = Path(self.tmp) / "dados"
        shutil.copytree(B.DADOS, p)
        (p / f"{ed['data']}.json").write_text(json.dumps(ed, ensure_ascii=False), encoding="utf-8")
        return p

    def proibido(self, *a, **k):
        raise AssertionError("não devia chegar aqui")

    def test_envio_completo(self):
        f = Fake()
        rc, out, err = self.rodar([D, "--enviar"], agora=AGORA, env=ENVV, pagina=lambda u: PAGINA,
                                  api_factory=lambda c: R.Api(c, f))
        self.assertEqual((rc, err), (0, ""))
        self.assertEqual(json.loads(out), {"data": D, "broadcast": BID, "status": "enviado", "copia": "no_broadcast"})

    def test_sem_enviar_so_confere(self):
        f = Fake()
        rc, out, _ = self.rodar([D], agora=AGORA, env=ENVV, pagina=lambda u: PAGINA, api_factory=lambda c: R.Api(c, f))
        self.assertEqual((rc, json.loads(out)["status"]), (0, "conferido"))
        self.assertEqual(f.escritas(), [])

    def test_dia_fraco_sem_rede(self):
        ed = ed06()
        ed["sinais"] = []
        ed["metodo"]["contagem"]["publicados"] = 0
        dados = self.pasta(ed)
        rc, out, _ = self.rodar([D, "--enviar"], dados=dados, agora=datetime(2026, 12, 9, tzinfo=R.FUSO), env={},
                                pagina=self.proibido, api_factory=self.proibido)
        self.assertEqual((rc, json.loads(out)), (0, {"data": D, "status": "dia_fraco"}))
        rc, _, err = self.rodar([D, "--previa", str(Path(self.tmp) / "p")], dados=dados)
        self.assertEqual(rc, 1)
        self.assertIn("dia fraco", err)

    def test_ordem_das_travas(self):
        pegou = []

        def pagina(u):
            pegou.append(u)
            return PAGINA

        rc, _, err = self.rodar([D, "--enviar"], agora=datetime(2026, 12, 6, 6, 0, tzinfo=R.FUSO), env=ENVV,
                                pagina=self.proibido, api_factory=self.proibido)
        self.assertEqual(rc, 1)
        self.assertIn("antes das 07:00", err)
        rc, _, err = self.rodar([D, "--enviar"], agora=AGORA, env=ENVV, pagina=lambda u: PAGINA.replace("canonical", "x"),
                                api_factory=self.proibido)
        self.assertEqual(rc, 1)
        self.assertIn("não é a edição", err)
        rc, _, err = self.rodar([D, "--enviar"], agora=AGORA, env=dict(ENVV, RESEND_API_KEY=""), pagina=pagina,
                                api_factory=self.proibido)
        self.assertEqual(rc, 1)
        self.assertIn("RESEND_API_KEY", err)
        self.assertEqual(pegou, ["https://guifav.dev/radar/2026-12-06/"])
        ed = ed06()
        ed["abertura"] = "x" * ND.GMAIL_CLIP_BYTES
        rc, _, err = self.rodar([D, "--enviar"], dados=self.pasta(ed), agora=AGORA, env=ENVV, pagina=self.proibido,
                                api_factory=self.proibido)
        self.assertEqual(rc, 1)
        self.assertIn("Gmail", err)

    def test_erro_do_resend_e_da_trava(self):
        for f, msg in ((Fake(falha={("POST", "/broadcasts"): (500, {"message": "falhou"})}), "respondeu 500"),
                       (Fake(d1=(200, {"success": False})), "não lida")):
            rc, out, err = self.rodar([D, "--enviar"], agora=AGORA, env=ENVV, pagina=lambda u: PAGINA,
                                      api_factory=lambda c, f=f: R.Api(c, f))
            self.assertEqual((rc, out), (1, ""))
            self.assertIn(msg, err)
            self.assertTrue(err.startswith("radar_email: "))

    def test_previa(self):
        destino = Path(self.tmp) / "previa"
        rc, out, _ = self.rodar([D, "--previa", str(destino)], env={}, pagina=self.proibido, api_factory=self.proibido)
        self.assertEqual(rc, 0)
        html, texto = R.render(ed06())
        self.assertEqual((destino / "email.html").read_text(encoding="utf-8"), html)
        self.assertEqual((destino / "email.txt").read_text(encoding="utf-8"), texto)

    def test_relogio_real(self):
        class Relogio(datetime):
            @classmethod
            def now(cls, tz=None):
                return datetime(2026, 12, 8, 9, 0, tzinfo=tz)

        with mock.patch.object(R, "datetime", Relogio):
            rc, _, err = self.rodar([D, "--enviar"], env=ENVV, pagina=self.proibido, api_factory=self.proibido)
        self.assertEqual(rc, 1)
        self.assertIn("(2026-12-08 em Brasília)", err)

    def test_previa_vazia_nao_vira_conferencia(self):
        for vazio in ("", "  "):
            rc, _, err = self.rodar([D, "--previa", vazio], env=ENVV, agora=AGORA, pagina=self.proibido,
                                    api_factory=self.proibido)
            self.assertEqual(rc, 1)
            self.assertIn("--previa precisa de um diretório", err)

    def test_nao_toca_o_cache_real(self):
        self.assertTrue(R.DEFAULT_LOCK_DIR.startswith(self.tmp))
        f = Fake()
        self.rodar([D], agora=AGORA, env=ENVV, pagina=lambda u: PAGINA, api_factory=lambda c: R.Api(c, f))
        self.assertTrue((Path(R.DEFAULT_LOCK_DIR) / f"{D}.lock").exists())

    def test_modos_exclusivos_e_data(self):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                R.main([D, "--enviar", "--previa", self.tmp])
        rc, _, err = self.rodar(["06/12/2026"])
        self.assertEqual(rc, 1)
        self.assertIn("data inválida", err)


if __name__ == "__main__":
    unittest.main()
