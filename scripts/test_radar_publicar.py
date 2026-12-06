#!/usr/bin/env python3
"""Testes do scripts/radar_publicar.py (issue #261, corte 3a): conferência e PR de uma edição do Radar."""
import contextlib
import copy
import io
import json
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_radar as B  # noqa: E402
import radar_publicar as P  # noqa: E402

D = "2026-12-07"
AGORA = datetime(2026, 12, 7, 8, 0, tzinfo=timezone.utc)  # 05:00 BRT do dia da edição
LIMITE = datetime(2026, 12, 7, 10, 0, tzinfo=timezone.utc)  # 07:00 BRT
SHA = "a" * 40
REL1 = "https://github.com/exemplo-org/motor/releases/tag/v2.0.0"
REL1_API = "https://api.github.com/repos/exemplo-org/motor/releases/tags/v2.0.0"
HF1 = "https://huggingface.co/exemplo-org/Modelo-7B"
HF1_API = "https://huggingface.co/api/models/exemplo-org/Modelo-7B"
DOC = "https://docs.exemplo.com/guia/novidade"


def z(q: datetime) -> str:
    return q.strftime("%Y-%m-%dT%H:%M:%SZ")


def edicao(**kw) -> dict:
    e = json.loads((B.DADOS / "2026-12-06.json").read_text(encoding="utf-8"))
    e["data"] = D
    e["nome"] = "Edição de teste do publicador diário"
    e["sinais"][0]["fontes"] = [{"nome": "Motor v2.0.0", "url": REL1}]
    e["sinais"][1]["fontes"] = [{"nome": "Modelo 7B", "url": HF1}, {"nome": "Guia", "url": DOC}]
    e.update(kw)
    return e


class Rede:
    def __init__(self, respostas=None):
        self.r = {REL1: (200, "", b""), HF1: (200, "", b""), DOC: (200, "", b""),
                  REL1_API: (200, "", json.dumps({"draft": False, "published_at": z(LIMITE - timedelta(hours=30))}).encode()),
                  HF1_API: (200, "", json.dumps({"createdAt": "2026-12-05T12:00:00.000Z"}).encode())}
        self.r.update(respostas or {})
        self.chamadas = []

    def get(self, url, api=False):
        self.chamadas.append((url, api))
        if url not in self.r:
            raise AssertionError(f"URL inesperada {url}")
        v = self.r[url]
        if isinstance(v, Exception):
            raise v
        return v


def cp(rc=0, out="", err=""):
    return subprocess.CompletedProcess([], rc, out, err)


class Run:
    def __init__(self, **kw):
        self.status = kw.get("status", f"?? dados/radar/{D}.json\n")
        self.na_main = kw.get("na_main", False)
        self.head = kw.get("head", SHA)
        self.remoto = kw.get("remoto", "")
        self.build_rc = kw.get("build_rc", 0)
        self.check_rc = kw.get("check_rc", 0)
        self.pr_sha = kw.get("pr_sha", SHA)
        self.pr_rc = kw.get("pr_rc", 0)
        self.token_rc = kw.get("token_rc", 0)
        self.cmds = []
        self.entradas = []

    def __call__(self, args, entrada=None):
        self.cmds.append(list(args))
        self.entradas.append(entrada)
        if args[0] == "gh" and args[1:3] == ["auth", "token"]:
            return cp(self.token_rc, "tok-gh\n" if self.token_rc == 0 else "")
        if args[0] == "gh":
            return cp(self.pr_rc, json.dumps({"number": 300, "html_url": "https://github.com/x/pull/300",
                                              "head": {"sha": self.pr_sha}}), "erro do gh" if self.pr_rc else "")
        if args[0] == sys.executable:
            return cp(self.check_rc if "--check" in args else self.build_rc, "", "falhou")
        g = args[3:]
        if g[0] == "cat-file":
            return cp(0 if self.na_main else 1)
        if g[:2] == ["rev-parse", "HEAD"]:
            return cp(0, self.head + "\n")
        if g[:2] == ["rev-parse", "origin/main"]:
            return cp(0, SHA + "\n")
        if g[0] == "status":
            return cp(0, self.status)
        if g[0] == "ls-remote":
            return cp(0, self.remoto)
        return cp(0)

    def git(self, sub):
        return [c for c in self.cmds if c[0] == "git" and c[3] == sub]


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.dados = self.root / "dados" / "radar"
        self.dados.mkdir(parents=True)
        for n in ("2026-12-05", "2026-12-06"):
            (self.dados / f"{n}.json").write_bytes((B.DADOS / f"{n}.json").read_bytes())
        self.escrever(edicao())

    def tearDown(self):
        self.tmp.cleanup()

    def escrever(self, e):
        (self.dados / f"{e['data']}.json").write_text(json.dumps(e, ensure_ascii=False), encoding="utf-8")

    def conferir(self, rede=None, run=None, d=D, agora=AGORA):
        return P.conferir(d, self.root, rede or Rede(), run or Run(), agora)

    def erro(self, msg, **kw):
        with self.assertRaises(P.PublicarError) as cm:
            self.conferir(**kw)
        self.assertIn(msg, str(cm.exception))
        return cm.exception


class ConferirTest(Base):
    def test_edicao_boa_passa_e_guarda_as_datas(self):
        ed = self.conferir()
        self.assertEqual(ed["data"], D)
        self.assertEqual(ed["_datas"], {REL1: LIMITE - timedelta(hours=30),
                                        HF1: datetime(2026, 12, 5, 12, 0, tzinfo=timezone.utc)})

    def test_data_fora_do_formato_ou_invalida(self):
        self.erro("fora do formato", d="2026-12-7")
        self.erro("data inválida", d="2026-02-30", agora=datetime(2026, 2, 28, 12, tzinfo=timezone.utc))

    def test_data_so_ontem_hoje_ou_amanha_em_brasilia(self):
        self.erro("não é de ontem, hoje ou amanhã", agora=AGORA + timedelta(days=2))
        self.erro("não é de ontem, hoje ou amanhã", agora=AGORA - timedelta(days=2))
        # 02:00Z do dia 9 ainda é dia 8 em Brasília (ontem da edição vale); 03:00Z já é dia 9.
        self.conferir(agora=datetime(2026, 12, 9, 2, 0, tzinfo=timezone.utc))
        self.erro("não é de ontem", agora=datetime(2026, 12, 9, 3, 0, tzinfo=timezone.utc))
        self.conferir(agora=datetime(2026, 12, 6, 3, 0, tzinfo=timezone.utc))
        self.erro("não é de ontem", agora=datetime(2026, 12, 6, 2, 59, tzinfo=timezone.utc))

    def test_edicao_ja_no_origin_main(self):
        self.erro("já está no origin/main", run=Run(na_main=True))

    def test_head_diferente_do_origin_main(self):
        self.erro("não é o origin/main", run=Run(head="b" * 40))

    def test_worktree_so_com_a_edicao_e_paginas(self):
        self.conferir(run=Run(status=f"?? dados/radar/{D}.json\n M radar/index.html\n?? radar/{D}/index.html\n"))
        self.conferir(run=Run(status=f"A  dados/radar/{D}.json\n"))
        self.erro("mudança fora da edição", run=Run(status=f"?? dados/radar/{D}.json\n M scripts/build_radar.py\n"))
        self.erro("mudança fora da edição", run=Run(status=f"?? dados/radar/{D}.json\n M dados/radar/2026-12-06.json\n"))
        self.erro("não está no worktree como arquivo novo", run=Run(status=""))
        self.erro("mudança fora da edição", run=Run(status=f" D dados/radar/{D}.json\n"))

    def test_travas_do_gerador(self):
        e = edicao()
        e["abertura"] = "Abertura com travessão \u2014 no meio."
        self.escrever(e)
        self.erro("travas do gerador")

    def test_nome_igual_a_edicao_anterior(self):
        self.escrever(edicao(nome="LoRA sobre GGUF e Ray com token"))
        self.erro("travas do gerador")

    def test_fonte_ja_publicada_em_edicao_anterior(self):
        for url in ("https://github.com/ray-project/ray/releases/tag/ray-2.61.0",
                    "https://GITHUB.com:443/ray-project/ray/releases/tag/ray-2.61.0"):
            e = edicao()
            e["sinais"][0]["fontes"] = [{"nome": "Ray", "url": url}]
            self.escrever(e)
            r = Rede()
            self.erro("já saiu na edição de 2026-12-06", rede=r)
            self.assertEqual(r.chamadas, [], "a deduplicação vem antes de qualquer acesso à rede")

    def test_cada_fonte_e_acessada(self):
        r = Rede()
        self.conferir(rede=r)
        self.assertEqual([u for u, api in r.chamadas if not api], [REL1, HF1, DOC])
        self.assertEqual([u for u, api in r.chamadas if api], [REL1_API, HF1_API])

    def test_fonte_fora_do_ar(self):
        for st in (404, 403, 500):
            self.erro(f"HTTP {st}", rede=Rede({DOC: (st, "", b"")}))

    def test_fonte_sem_resposta(self):
        self.erro("sem resposta", rede=Rede({DOC: P.PublicarError(f"{DOC}: sem resposta (URLError)")}))


class RedirecionamentoTest(unittest.TestCase):
    def conf(self, mapa, url=DOC):
        P.conferir_url(Rede(mapa), url)

    def erro(self, msg, mapa, url=DOC):
        with self.assertRaises(P.PublicarError) as cm:
            self.conf(mapa, url)
        self.assertIn(msg, str(cm.exception))

    def test_mesmo_host_relativo_e_absoluto(self):
        self.conf({DOC: (301, "/guia/novidade/", b""), "https://docs.exemplo.com/guia/novidade/": (200, "", b"")})
        self.conf({DOC: (308, "https://DOCS.exemplo.com/g", b""), "https://DOCS.exemplo.com/g": (200, "", b"")})
        for st in (302, 303, 307):
            self.conf({DOC: (st, "x", b""), "https://docs.exemplo.com/guia/x": (200, "", b"")})

    def test_outro_host_ou_http(self):
        self.erro("fora do host", {DOC: (302, "https://outro.exemplo.com/a", b"")})
        self.erro("fora do host", {DOC: (302, "http://docs.exemplo.com/a", b"")})
        self.erro("fora do host", {DOC: (302, "https://docs.exemplo.com:8443/a", b"")})

    def test_sem_destino(self):
        self.erro("sem destino", {DOC: (301, "", b"")})

    def test_limite_de_redirecionamentos(self):
        m = {DOC: (301, "/r1", b"")}
        for i in range(1, 5):
            m[f"https://docs.exemplo.com/r{i}"] = (301, f"/r{i + 1}", b"")
        m["https://docs.exemplo.com/r5"] = (200, "", b"")
        self.conf(m)  # 5 redirecionamentos
        m["https://docs.exemplo.com/r5"] = (301, "/r6", b"")
        m["https://docs.exemplo.com/r6"] = (200, "", b"")
        self.erro("mais de 5 redirecionamentos", m)

    def test_304_ou_204_nao_sao_200(self):
        self.erro("HTTP 204", {DOC: (204, "", b"")})
        self.erro("HTTP 304", {DOC: (304, "", b"")})


class DataDaFonteTest(Base):
    def api(self, url, corpo, st=200):
        return Rede({url: (st, "", json.dumps(corpo).encode() if not isinstance(corpo, bytes) else corpo)})

    def test_release_depois_ou_no_instante_da_edicao(self):
        for q in (LIMITE, LIMITE + timedelta(minutes=1)):
            self.erro("depois das 07:00 de 2026-12-07",
                      rede=self.api(REL1_API, {"draft": False, "published_at": z(q)}))
        self.conferir(rede=self.api(REL1_API, {"draft": False, "published_at": z(LIMITE - timedelta(seconds=1))}))

    def test_release_com_fracao_de_segundo(self):
        self.conferir(rede=self.api(REL1_API, {"draft": False, "published_at": "2026-12-06T09:00:00.5Z"}))

    def test_release_rascunho_ou_sem_draft(self):
        self.erro("rascunho", rede=self.api(REL1_API, {"draft": True, "published_at": "2026-12-06T09:00:00Z"}))
        self.erro("rascunho", rede=self.api(REL1_API, {"published_at": "2026-12-06T09:00:00Z"}))

    def test_api_fora_ou_ilegivel(self):
        self.erro("HTTP 404", rede=self.api(REL1_API, {}, 404))
        self.erro("ilegível", rede=self.api(REL1_API, b"<html>"))
        self.erro("resposta inesperada", rede=self.api(REL1_API, [1]))

    def test_data_fora_do_formato(self):
        for v in (None, "", "2026-12-06", "2026-12-06T09:00:00+00:00", "2026-12-06 09:00:00Z", 1765011600):
            self.erro("fora do formato ISO", rede=self.api(REL1_API, {"draft": False, "published_at": v}))

    def test_modelo_do_hugging_face(self):
        self.erro("depois das 07:00", rede=self.api(HF1_API, {"createdAt": "2026-12-07T10:00:00.000Z"}))
        self.erro("fora do formato ISO", rede=self.api(HF1_API, {"id": "x"}))

    def test_tag_com_caracteres_especiais_vai_codificada(self):
        url = "https://github.com/exemplo-org/motor/releases/tag/ray%2Fv1%201"
        r = Rede({"https://api.github.com/repos/exemplo-org/motor/releases/tags/ray%2Fv1%201":
                  (200, "", json.dumps({"draft": False, "published_at": "2026-12-06T09:00:00Z"}).encode())})
        self.assertEqual(P.data_da_fonte(r, url), datetime(2026, 12, 6, 9, tzinfo=timezone.utc))

    def test_fontes_sem_data_verificavel(self):
        for url in ("https://github.com/exemplo-org/motor", "https://github.com/exemplo-org/motor/releases",
                    "https://github.com/exemplo-org/motor/blob/main/README.md",
                    "https://huggingface.co/datasets/exemplo-org/base", "https://huggingface.co/spaces/a/b",
                    "https://huggingface.co/blog/novidade", "https://huggingface.co/exemplo-org",
                    "https://huggingface.co/a/b/tree/main", "https://arxiv.org/abs/2612.00514", DOC):
            r = Rede()
            self.assertIsNone(P.data_da_fonte(r, url), url)
            self.assertEqual(r.chamadas, [], url)

    def test_tag_com_barra_literal(self):
        r = Rede({"https://api.github.com/repos/exemplo-org/motor/releases/tags/ray%2Fv1":
                  (200, "", json.dumps({"draft": False, "published_at": "2026-12-06T09:00:00Z"}).encode())})
        self.assertIsNotNone(P.data_da_fonte(r, "https://github.com/exemplo-org/motor/releases/tag/ray/v1/"))

    def test_release_com_barra_final(self):
        r = self.api(REL1_API, {"draft": False, "published_at": "2026-12-06T09:00:00Z"})
        self.assertIsNotNone(P.data_da_fonte(r, REL1 + "/"))


class JanelaTest(Base):
    def test_fonte_datada_mais_nova_com_mais_de_7_dias(self):
        velha = z(LIMITE - timedelta(days=7, seconds=1))
        self.erro("sinal 1: a fonte datada mais nova tem mais de 7 dias",
                  rede=Rede({REL1_API: (200, "", json.dumps({"draft": False, "published_at": velha}).encode())}))

    def test_exatamente_7_dias_passa(self):
        self.conferir(rede=Rede({REL1_API: (200, "", json.dumps({"draft": False,
                                                                 "published_at": z(LIMITE - timedelta(days=7))}).encode())}))

    def test_fonte_velha_de_contexto_ao_lado_de_uma_nova(self):
        self.erro("sinal 2", rede=Rede({HF1_API: (200, "", b'{"createdAt": "2026-09-06T11:12:19.000Z"}')}))
        e = edicao()
        e["sinais"][1]["fontes"].append({"nome": "Motor", "url": REL1.replace("v2.0.0", "v2.0.1")})
        self.escrever(e)
        api2 = REL1_API.replace("v2.0.0", "v2.0.1")
        self.conferir(rede=Rede({HF1_API: (200, "", b'{"createdAt": "2026-09-06T11:12:19.000Z"}'),
                                 REL1.replace("v2.0.0", "v2.0.1"): (200, "", b""),
                                 api2: (200, "", b'{"draft": false, "published_at": "2026-12-06T01:00:00Z"}')}))

    def test_sinal_so_com_fontes_sem_data_passa(self):
        e = edicao()
        e["sinais"][0]["fontes"] = [{"nome": "Guia", "url": DOC + "/2"}]
        self.escrever(e)
        self.conferir(rede=Rede({DOC + "/2": (200, "", b"")}))


class PublicarTest(Base):
    def publicar(self, run=None):
        run = run or Run()
        ed = self.conferir(run=run)
        return P.publicar(ed, self.root, run, "tok"), run

    def test_ordem_dos_passos_e_saida(self):
        saida, run = self.publicar()
        self.assertEqual(saida, {"pr": 300, "url": "https://github.com/x/pull/300", "sha": SHA})
        seq = [c[1] if c[0] == sys.executable else (c[3] if c[0] == "git" else c[1]) for c in run.cmds]
        i = seq.index(str(self.root / "scripts" / "build_radar.py"))
        self.assertEqual(seq[i:], [str(self.root / "scripts" / "build_radar.py")] * 2
                         + ["ls-remote", "checkout", "add", "-c", "rev-parse", "push", "api"])
        self.assertEqual(run.cmds[i + 1][-1], "--check")
        self.assertEqual(run.git("checkout")[0][-1], f"radar/{D}")
        self.assertEqual(run.git("add")[0][4:], [f"dados/radar/{D}.json", "radar"])
        commit = run.git("-c")[0]
        self.assertIn("user.name=roger-guifav", commit)
        self.assertIn("user.email=roger-guifav@proton.me", commit)
        self.assertEqual(run.git("push")[0][4:], ["-q", "-u", "origin", f"radar/{D}"])

    def test_pedido_do_pr(self):
        _s, run = self.publicar()
        i = next(k for k, c in enumerate(run.cmds) if c[:2] == ["gh", "api"])
        self.assertEqual(run.cmds[i], ["gh", "api", "repos/guifav/guifav.github.io/pulls", "--input", "-"])
        pedido = json.loads(run.entradas[i])
        self.assertEqual(pedido["title"], "Radar: edição de 07/12/2026")
        self.assertEqual((pedido["head"], pedido["base"]), (f"radar/{D}", "main"))
        self.assertIn("| " + edicao()["sinais"][0]["titulo"] + f" | {REL1} | 2026-12-06T04:00:00Z (06/12, 01h00 BRT) |",
                      pedido["body"])
        self.assertIn(f"| {DOC} | sem data verificável |", pedido["body"])
        self.assertIn("**Nome:** Edição de teste do publicador diário", pedido["body"])

    def test_build_ou_check_falhando_nao_cria_ramo(self):
        for kw in ({"build_rc": 1}, {"check_rc": 1}):
            run = Run(**kw)
            ed = self.conferir(run=run)
            with self.assertRaises(P.PublicarError):
                P.publicar(ed, self.root, run, "tok")
            self.assertEqual(run.git("checkout"), [])
            self.assertFalse(any(c[0] == "gh" and c[1] == "api" for c in run.cmds))

    def test_ramo_ja_existe_no_origin(self):
        run = Run(remoto=f"{SHA}\trefs/heads/radar/{D}\n")
        ed = self.conferir(run=run)
        with self.assertRaises(P.PublicarError) as cm:
            P.publicar(ed, self.root, run, "tok")
        self.assertIn("já existe no origin", str(cm.exception))
        self.assertEqual(run.git("checkout"), [])

    def test_pr_falha_ou_aponta_outro_head(self):
        for kw, msg in (({"pr_rc": 1}, "abrir o PR"), ({"pr_sha": "c" * 40}, "aponta para outro head")):
            run = Run(**kw)
            ed = self.conferir(run=run)
            with self.assertRaises(P.PublicarError) as cm:
                P.publicar(ed, self.root, run, "tok")
            self.assertIn(msg, str(cm.exception))

    def test_titulo_com_barra_vertical_na_tabela(self):
        e = edicao()
        e["sinais"][0]["titulo"] = "Motor v2.0.0 com A | B no título"
        self.assertIn("| Motor v2.0.0 com A / B no título |", P.corpo_pr({**e, "_datas": {}}))


class MainTest(Base):
    def main(self, argv, run=None, rede=None):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), mock.patch.dict("os.environ", {}, clear=True):
            rc = P.main(argv, root=self.root, rede=rede or Rede(), run=run or Run(), agora=AGORA)
        return rc, out.getvalue(), err.getvalue()

    def test_sem_publicar_nao_escreve_nada(self):
        run = Run()
        rc, out, _ = self.main([D], run)
        self.assertEqual(rc, 0)
        self.assertIn("conferida (2 sinais); nada publicado", out)
        escrita = {"checkout", "add", "-c", "push"}
        self.assertFalse([c for c in run.cmds if c[0] == "git" and c[3] in escrita])
        self.assertFalse([c for c in run.cmds if c[0] == sys.executable])
        self.assertFalse([c for c in run.cmds if c[:2] == ["gh", "api"]])

    def test_publicar_imprime_json(self):
        rc, out, _ = self.main([D, "--publicar"])
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out), {"pr": 300, "url": "https://github.com/x/pull/300", "sha": SHA})

    def test_erro_vira_rc_1_sem_traceback(self):
        rc, out, err = self.main([D, "--publicar"], Run(na_main=True))
        self.assertEqual((rc, out), (1, ""))
        self.assertIn("radar_publicar: a edição de 2026-12-07 já está no origin/main", err)

    def test_token_do_gh_quando_nao_ha_variavel(self):
        run = Run()
        self.main([D], run)
        self.assertIn(["gh", "auth", "token"], run.cmds)
        self.assertEqual(P._token(Run(token_rc=1)), "")
        with mock.patch.dict("os.environ", {"GH_TOKEN": "env"}, clear=True):
            r = Run()
            self.assertEqual(P._token(r), "env")
            self.assertEqual(r.cmds, [])


class RedeRealTest(unittest.TestCase):
    """A classe Rede com o urllib trocado: token só para a API do GitHub, e nenhum redirecionamento seguido."""

    def pegar(self, url, api, token="tok"):
        visto = {}

        class Resp:
            status = 200
            headers = {"Location": ""}

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self, n):
                return b"{}"

        class Op:
            def open(self, req, timeout):
                visto["req"] = req
                return Resp()

        def build(*handlers):
            visto["handlers"] = handlers
            return Op()

        with mock.patch.object(P.urllib.request, "build_opener", build):
            P.Rede(token).get(url, api=api)
        return visto

    def test_token_so_na_api_do_github(self):
        self.assertEqual(self.pegar(REL1_API, True)["req"].get_header("Authorization"), "Bearer tok")
        self.assertIsNone(self.pegar(REL1, False)["req"].get_header("Authorization"))
        self.assertIsNone(self.pegar(HF1_API, True)["req"].get_header("Authorization"))
        self.assertIsNone(self.pegar(REL1_API, True, token="")["req"].get_header("Authorization"))

    def test_nao_segue_redirecionamento(self):
        h = self.pegar(DOC, False)["handlers"]
        self.assertEqual(len(h), 1)
        self.assertIsNone(h[0]().redirect_request(None, None, 301, "", {}, "https://outro.exemplo.com/"))


if __name__ == "__main__":
    unittest.main()
