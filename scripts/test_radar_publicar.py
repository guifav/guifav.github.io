#!/usr/bin/env python3
"""Testes do scripts/radar_publicar.py (issue #261, corte 3a): conferência e PR de uma edição do Radar."""
import contextlib
import ipaddress
import ssl
import socket
import http.client
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock
from urllib.parse import urljoin, urlsplit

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
    e["correcoes"] = []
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


def nome_cmd(args):
    """Nome do passo de montagem, como em P.montagem."""
    if args[0] == "npm":
        return "build do blog"
    return Path(args[1]).name + (" --check" if "--check" in args else "")


MONTAGEM = ["build_radar.py", "build_radar.py --check", "build do blog", "assemble_site.py", "build_llm_ranking.py",
            "build_sitemaps.py", "build_llms_txt.py", "check_site.py"]


def cabecalhos(*pares):
    m = http.client.HTTPMessage()
    for k, v in pares:
        m[k] = v
    return m


def cp(rc=0, out="", err=""):
    return subprocess.CompletedProcess([], rc, out, err)


class Run:
    def __init__(self, **kw):
        self.status = kw.get("status", f"?? dados/radar/{D}.json\n")
        self.na_main = kw.get("na_main", False)
        self.head = kw.get("head", SHA)
        self.remoto = kw.get("remoto", "")
        self.falha_cmd = set(kw.get("falha_cmd", ()))
        if kw.get("build_rc"):
            self.falha_cmd.add("build_radar.py")
        if kw.get("check_rc"):
            self.falha_cmd.add("build_radar.py --check")
        self.pr_sha = kw.get("pr_sha", SHA)
        self.pr_rc = kw.get("pr_rc", 0)
        self.token_rc = kw.get("token_rc", 0)
        self.token_out = kw.get("token_out", "tok-gh\n")
        self.diff = kw.get("diff", f"dados/radar/{D}.json\0radar/index.html\0radar/{D}/index.html\0")
        self.falha = kw.get("falha", set())
        self.gh_out = kw.get("gh_out")
        self.gh_err = kw.get("gh_err", "erro do gh")
        self.cmds = []
        self.entradas = []

    def __call__(self, args, entrada=None):
        self.cmds.append(list(args))
        self.entradas.append(entrada)
        if args[0] == "gh" and args[1:3] == ["auth", "token"]:
            return cp(self.token_rc, self.token_out if self.token_rc == 0 else "")
        if args[0] == "gh":
            out = self.gh_out if self.gh_out is not None else json.dumps(
                {"number": 300, "html_url": "https://github.com/guifav/guifav.github.io/pull/300", "head": {"sha": self.pr_sha}})
            return cp(self.pr_rc, out, self.gh_err if self.pr_rc else "")
        if args[0] in (sys.executable, "npm"):
            nome = nome_cmd(args)
            return cp(1 if nome in self.falha_cmd else 0, "", getattr(self, "erro_cmd", f"{nome} falhou"))
        g = args[3:]
        if g[0] in self.falha:
            return cp(128, "", getattr(self, "erro_git", f"fatal: {g[0]} falhou"))
        if g[0] == "ls-tree":
            return cp(0, f"dados/radar/{D}.json\n" if self.na_main else "")
        if g[0] == "rev-parse" and g[1].startswith(":"):
            arq = Path(args[2]) / g[1][1:]
            return cp(0, (getattr(self, "blob_indice", None) or P.blob_git(arq.read_bytes())) + "\n")
        if g[:2] == ["rev-parse", "HEAD"]:
            return cp(0, self.head + "\n")
        if g[:2] == ["rev-parse", "origin/main"]:
            return cp(0, SHA + "\n")
        if g[0] == "status":
            return cp(0, self.status.replace("\n", "\0"))
        if g[0] == "diff":
            return cp(0, self.diff)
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
        self.erro(f"dados/radar/{D}.json não está no worktree", run=Run(status=""))
        self.erro("com estado ' D'", run=Run(status=f" D dados/radar/{D}.json\n"))
        self.erro("mudança fora da edição no worktree: 'scripts/injetado.py'",
                  run=Run(status=f"?? dados/radar/{D}.json\nD  radar/index.html\nA  scripts/injetado.py\n"))
        self.conferir(run=Run(status=f"?? dados/radar/{D}.json\n?? radar/com espaço \"aspas\".html\n"))
        self.erro("mudança fora da edição no worktree: 'radar-injetado.py'",
                  run=Run(status=f"?? dados/radar/{D}.json\n?? radar-injetado.py\n"))

    def test_status_sem_renomeacao_e_separado_por_nul(self):
        run = Run()
        self.conferir(run=run)
        self.assertEqual(run.git("status")[0][4:], ["--porcelain", "--untracked-files=all", "--no-renames", "-z"])

    def test_falha_de_qualquer_git_para(self):
        for sub in ("fetch", "ls-tree", "rev-parse", "status"):
            self.erro(f"git {sub}", run=Run(falha={sub}))

    def test_edicao_no_main_por_ls_tree(self):
        run = Run()
        self.conferir(run=run)
        self.assertEqual(run.git("ls-tree")[0][4:], ["--name-only", "origin/main", "--", f"dados/radar/{D}.json"])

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
        self.erro("fora do host", {DOC: (302, "http://docs.exemplo.com:443/a", b"")})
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
        for url in ("https://github.com/exemplo-org/motor",
                    "https://github.com/exemplo-org/motor/blob/main/README.md",
                    "https://huggingface.co/datasets/exemplo-org/base", "https://huggingface.co/spaces/a/b",
                    "https://huggingface.co/blog/novidade", "https://huggingface.co/exemplo-org",
                    "https://arxiv.org/abs/2612.00514", DOC):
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
        return P.publicar(ed, self.root, run), run

    def test_ordem_dos_passos_e_saida(self):
        saida, run = self.publicar()
        self.assertEqual(saida, {"pr": 300, "url": "https://github.com/guifav/guifav.github.io/pull/300", "sha": SHA})
        seq = [nome_cmd(c) if c[0] in (sys.executable, "npm") else (c[3] if c[0] == "git" else c[1]) for c in run.cmds]
        i = seq.index("ls-remote")
        self.assertEqual(seq[i:], ["ls-remote"] + MONTAGEM + ["checkout", "add", "rev-parse", "-c", "diff", "rev-parse", "push",
                                                               "api"])
        self.assertEqual(run.git("rev-parse")[-2][4:], [f":dados/radar/{D}.json"])
        self.assertEqual(run.git("checkout")[0][-1], f"radar/{D}")
        self.assertEqual(run.git("add")[0][4:], [f"dados/radar/{D}.json", "radar"])
        commit = run.git("-c")[0]
        self.assertIn("user.name=roger-guifav", commit)
        self.assertIn("user.email=roger-guifav@proton.me", commit)
        self.assertEqual(run.git("push")[0][4:], ["-q", "-u", "origin", f"radar/{D}"])
        self.assertEqual(run.git("ls-remote")[0][4:], ["--heads", "origin", f"refs/heads/radar/{D}"])
        self.assertEqual(run.git("diff")[0][4:], ["--name-only", "--no-renames", "-z", "origin/main", "HEAD"])

    def test_comandos_da_montagem(self):
        m = dict(P.montagem(self.root))
        sc = self.root / "scripts"
        self.assertEqual(list(m), MONTAGEM)
        self.assertEqual(m["build do blog"], ["npm", "--prefix", str(self.root / "blog-src"), "run", "build"])
        self.assertEqual(m["build_llm_ranking.py"], [sys.executable, str(sc / "build_llm_ranking.py"), "--snapshot",
                                                     P.SNAPSHOT_LLM, "--site", str(self.root / "_site")])
        self.assertEqual(m["check_site.py"], [sys.executable, str(sc / "check_site.py")])

    def test_falha_em_qualquer_passo_da_montagem_para_antes_do_ramo(self):
        for nome in MONTAGEM:
            run = Run(falha_cmd={nome})
            ed = self.conferir(run=run)
            with self.assertRaises(P.PublicarError) as cm:
                P.publicar(ed, self.root, run)
            self.assertIn(f"{nome}: {nome} falhou", str(cm.exception))
            self.assertEqual(run.git("checkout"), [], nome)
            self.assertFalse(any(c[:2] == ["gh", "api"] for c in run.cmds), nome)
            feitos = [nome_cmd(c) for c in run.cmds if c[0] in (sys.executable, "npm")]
            self.assertEqual(feitos, MONTAGEM[:MONTAGEM.index(nome) + 1])

    def test_pedido_do_pr(self):
        _s, run = self.publicar()
        i = next(k for k, c in enumerate(run.cmds) if c[:2] == ["gh", "api"])
        self.assertEqual(run.cmds[i], ["gh", "api", "--hostname", "github.com", "repos/guifav/guifav.github.io/pulls",
                                       "--input", "-"])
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
                P.publicar(ed, self.root, run)
            self.assertEqual(run.git("checkout"), [])
            self.assertFalse(any(c[0] == "gh" and c[1] == "api" for c in run.cmds))

    def test_ramo_ja_existe_no_origin(self):
        run = Run(remoto=f"{SHA}\trefs/heads/radar/{D}\n")
        ed = self.conferir(run=run)
        with self.assertRaises(P.PublicarError) as cm:
            P.publicar(ed, self.root, run)
        self.assertIn("já existe no origin", str(cm.exception))
        self.assertEqual(run.git("checkout"), [])
        self.assertFalse([c for c in run.cmds if c[0] in (sys.executable, "npm")], "nenhuma página gerada")

    def test_pr_falha_ou_aponta_outro_head(self):
        for kw, msg in (({"pr_rc": 1}, "abrir o PR"), ({"pr_sha": "c" * 40}, "aponta para outro head")):
            run = Run(**kw)
            ed = self.conferir(run=run)
            with self.assertRaises(P.PublicarError) as cm:
                P.publicar(ed, self.root, run)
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
        self.assertFalse([c for c in run.cmds if c[0] in (sys.executable, "npm")])
        self.assertFalse([c for c in run.cmds if c[:2] == ["gh", "api"]])

    def test_publicar_imprime_json(self):
        rc, out, _ = self.main([D, "--publicar"])
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out), {"pr": 300, "url": "https://github.com/guifav/guifav.github.io/pull/300", "sha": SHA})

    def test_erro_vira_rc_1_sem_traceback(self):
        rc, out, err = self.main([D, "--publicar"], Run(na_main=True))
        self.assertEqual((rc, out), (1, ""))
        self.assertIn("radar_publicar: a edição de 2026-12-07 já está no origin/main", err)

    def test_token_do_gh_quando_nao_ha_variavel(self):
        run = Run()
        self.main([D], run)
        self.assertIn(["gh", "auth", "token", "--hostname", "github.com"], run.cmds)
        for r in (Run(token_rc=1), Run(token_out="  \n")):
            with mock.patch.dict("os.environ", {}, clear=True), self.assertRaises(P.PublicarError) as cm:
                P._token(r)
            self.assertIn("sem token do GitHub", str(cm.exception))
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

    def test_nao_segue_redirecionamento_sem_proxy_e_so_endereco_publico(self):
        h = self.pegar(DOC, False)["handlers"]
        self.assertEqual(len(h), 3)
        self.assertIsNone(h[0]().redirect_request(None, None, 301, "", {}, "https://outro.exemplo.com/"))
        self.assertIsInstance(h[1], urllib.request.ProxyHandler)
        self.assertEqual(h[1].proxies, {})
        self.assertIsInstance(h[2], P._HttpsPublico)


class IdentidadeTest(Base):
    """Rodada 1 do #269: a mesma release ou o mesmo modelo escrito de outra forma não escapa da data nem da repetição."""

    def api_rel(self, quando="2026-12-06T09:00:00Z"):
        return (200, "", json.dumps({"draft": False, "published_at": quando}).encode())

    def test_porta_443_explicita_e_escape_nao_reservado(self):
        for url in ("https://github.com:443/exemplo-org/motor/releases/tag/v2.0.0",
                    "https://GitHub.com/exemplo-org/motor/releases/tag/v2.0.0/",
                    "https://github.com/%65xemplo-org/motor/releases/tag/v2.0.0",
                    "https://github.com//exemplo-org/motor/releases//tag/v2.0.0"):
            r = Rede({REL1_API: self.api_rel()})
            self.assertEqual(P.data_da_fonte(r, url), datetime(2026, 12, 6, 9, tzinfo=timezone.utc), url)
        for url in ("https://huggingface.co:443/exemplo-org/Modelo-7B", "https://huggingface.co/exemplo-org/Modelo-7B//",
                    "https://huggingface.co/exemplo-org/Modelo-7B/tree/main", "https://huggingface.co/%65xemplo-org/Modelo-7B"):
            r = Rede()
            self.assertIsNotNone(P.data_da_fonte(r, url), url)
            self.assertEqual(r.chamadas, [(HF1_API, True)], url)

    def test_fonte_tardia_com_porta_443_e_recusada(self):
        e = edicao()
        url = "https://github.com:443/exemplo-org/motor/releases/tag/v2.0.0"
        e["sinais"][0]["fontes"] = [{"nome": "Motor", "url": url}]
        self.escrever(e)
        self.erro("depois das 07:00", rede=Rede({url: (200, "", b""), REL1_API: self.api_rel(z(LIMITE))}))

    def test_outra_porta_barra(self):
        for url in ("https://github.com:8443/exemplo-org/motor/releases/tag/v2.0.0", "https://huggingface.co:444/a/b"):
            with self.assertRaises(P.PublicarError) as cm:
                P.data_da_fonte(Rede(), url)
            self.assertIn("porta", str(cm.exception))

    def test_releases_sem_tag_fixa_barra(self):
        for url in ("https://github.com/exemplo-org/motor/releases", "https://github.com/exemplo-org/motor/releases/latest",
                    "https://github.com/exemplo-org/motor/releases/download/v2.0.0/motor.tar.gz",
                    "https://github.com/exemplo-org/motor/releases/tag"):
            r = Rede()
            with self.assertRaises(P.PublicarError) as cm:
                P.data_da_fonte(r, url)
            self.assertIn("sem tag fixa", str(cm.exception), url)
            self.assertEqual(r.chamadas, [], url)

    def test_releases_sem_tag_barra_antes_da_rede(self):
        e = edicao()
        e["sinais"][0]["fontes"] = [{"nome": "Motor", "url": "https://github.com/exemplo-org/motor/releases/latest"}]
        self.escrever(e)
        r = Rede()
        self.erro("sem tag fixa", rede=r)
        self.assertEqual(r.chamadas, [])

    def test_chave_ignora_caixa_porta_escape_e_barras(self):
        self.assertEqual(P.chave("https://github.com/Ray-Project/Ray/releases/tag/ray-2.61.0"),
                         P.chave("https://github.com:443/ray-project/%72ay/releases/tag/ray-2.61.0/"))
        self.assertNotEqual(P.chave(REL1), P.chave(REL1.replace("v2.0.0", "V2.0.0")))
        self.assertEqual(P.chave("https://Docs.exemplo.com:443/a//b/"), P.chave("https://docs.exemplo.com/a/%62"))
        self.assertNotEqual(P.chave("https://docs.exemplo.com/a%2Fb"), P.chave("https://docs.exemplo.com/a/b"))
        self.assertNotEqual(P.chave("https://docs.exemplo.com:8443/a"), P.chave("https://docs.exemplo.com/a"))
        self.assertNotEqual(P.chave("https://docs.exemplo.com/a?x=1"), P.chave("https://docs.exemplo.com/a"))
        self.assertEqual(P.chave("https://github.com/a/b/releases/latest")[0], "url")

    def test_repetida_escrita_de_outra_forma(self):
        for url in ("https://github.com/ray-project/%72ay/releases/tag/ray-2.61.0",
                    "https://huggingface.co/qwen/qwen4-35b-a3b/tree/main"):
            e = edicao()
            e["sinais"][0]["fontes"] = [{"nome": "Repetida", "url": url}]
            self.escrever(e)
            r = Rede()
            self.erro("já saiu na edição", rede=r)
            self.assertEqual(r.chamadas, [], url)

    def test_redirecionamento_para_outra_url_barra_pedindo_a_final(self):
        casos = (("https://github.com/ray-project/ray/commit/abc123", "/ray-project/ray/releases/tag/ray-2.61.0"),
                 ("https://github.com/exemplo-org/motor/commit/abc123", "/exemplo-org/motor/releases/tag/v2.0.0"),
                 ("https://github.com/exemplo-org/motor/releases/tag/v1.9.0", "/exemplo-org/motor/releases/tag/v2.0.0"),
                 (DOC, "/guia/outra-pagina"))
        for url, destino in casos:
            e = edicao()
            e["sinais"][0]["fontes"] = [{"nome": "Alias", "url": url}]
            self.escrever(e)
            final = "https://" + urlsplit(url).netloc + destino
            self.erro(f"redireciona para {final}; publique a URL final",
                      rede=Rede({url: (302, destino, b""), final: (200, "", b"")}))

    def test_redirecionamento_equivalente_passa_e_data_pela_publicada(self):
        url = "https://github.com/Exemplo-Org/Motor/releases/tag/v2.0.0/"
        e = edicao()
        e["sinais"][0]["fontes"] = [{"nome": "Motor", "url": url}]
        self.escrever(e)
        final = "https://github.com/exemplo-org/motor/releases/tag/v2.0.0"
        api = "https://api.github.com/repos/Exemplo-Org/Motor/releases/tags/v2.0.0"
        ed = self.conferir(rede=Rede({url: (301, final, b""), final: (200, "", b""), api: self.api_rel()}))
        self.assertEqual(ed["_datas"][url], datetime(2026, 12, 6, 9, tzinfo=timezone.utc))

    def test_alias_antigo_e_url_final_nova(self):
        """Sonda do Kimi na rodada 3: com a regra da URL final, a edição antiga não guarda alias."""
        for d_ant, url in (("2026-12-06", "https://docs.exemplo.com/alias"),):
            e = edicao()
            e["sinais"][1]["fontes"] = [{"nome": "Alias", "url": url}]
            self.escrever(e)
            self.erro("publique a URL final", rede=Rede({url: (302, "/guia/novidade", b""),
                                                          "https://docs.exemplo.com/guia/novidade": (200, "", b"")}))

    def test_nome_fora_do_formato(self):
        for url, msg in (("https://github.com/dono_com_sublinhado/motor/releases/tag/v1", "sem tag fixa"),
                         ("https://github.com/dono/repo%20com%20espaco/releases/tag/v1", "sem tag fixa"),
                         ("https://huggingface.co/-org/modelo", "fora do formato"),
                         ("https://huggingface.co/org/-modelo", "fora do formato")):
            with self.assertRaises(P.PublicarError) as cm:
                P.data_da_fonte(Rede(), url)
            self.assertIn(msg, str(cm.exception), url)
        r = Rede()
        self.assertIsNotNone(P.data_da_fonte(r, "https://github.com/exemplo-org/motor/RELEASES/TAG/v2.0.0"))
        self.assertEqual(r.chamadas, [(REL1_API, True)])

    def test_hf_reservado_em_caixa_alta(self):
        self.assertIsNone(P.data_da_fonte(Rede(), "https://huggingface.co/Datasets/org/base"))


class ErrosControladosTest(Base):
    """Rodada 1 do #269: toda resposta inesperada vira PublicarError, nunca traceback."""

    def test_data_inexistente_no_calendario(self):
        for v in ("2026-02-30T09:00:00Z", "2026-99-99T99:99:99Z"):
            with self.assertRaises(P.PublicarError) as cm:
                P._instante(v, "fonte x")
            self.assertIn("inexistente", str(cm.exception))

    def test_data_inexistente_pela_cli(self):
        rede = Rede({REL1_API: (200, "", b'{"draft": false, "published_at": "2026-02-30T09:00:00Z"}')})
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), mock.patch.dict("os.environ", {}, clear=True):
            rc = P.main([D], root=self.root, rede=rede, run=Run(), agora=AGORA)
        self.assertEqual(rc, 1)
        self.assertIn("data de publicação inexistente", err.getvalue())

    def test_resposta_do_gh_inesperada(self):
        for out in ("", "<html>", "[]", '{"head": null}', json.dumps({"head": {"sha": SHA}}),
                    json.dumps({"head": {"sha": SHA}, "number": "300", "html_url": "https://github.com/guifav/guifav.github.io/pull/300"}),
                    json.dumps({"head": {"sha": SHA}, "number": True, "html_url": "https://github.com/guifav/guifav.github.io/pull/300"}),
                    json.dumps({"head": {"sha": SHA}, "number": 300, "html_url": "https://github.com/outro/repo/pull/300"}),
                    json.dumps({"head": {"sha": 1}, "number": 300, "html_url": "https://github.com/guifav/guifav.github.io/pull/300"})):
            run = Run(gh_out=out)
            ed = self.conferir(run=run)
            with self.assertRaises(P.PublicarError) as cm:
                P.publicar(ed, self.root, run)
            self.assertIn("abrir o PR: resposta", str(cm.exception), out)

    def test_commit_com_caminho_fora_da_edicao_nao_sobe(self):
        for diff, msg in ((f"dados/radar/{D}.json\0scripts/injetado.py\0", "mudança fora da edição no commit"),
                          (f"dados/radar/{D}.json\0radar-injetado.py\0", "mudança fora da edição no commit"),
                          ("radar/index.html\0", f"dados/radar/{D}.json não está no commit")):
            run = Run(diff=diff)
            ed = self.conferir(run=run)
            with self.assertRaises(P.PublicarError) as cm:
                P.publicar(ed, self.root, run)
            self.assertIn(msg, str(cm.exception))
            self.assertEqual(run.git("push"), [])
            self.assertFalse(any(c[:2] == ["gh", "api"] for c in run.cmds))

    def test_falha_de_git_na_publicacao_para(self):
        for sub in ("ls-remote", "checkout", "add", "-c", "diff", "push"):
            run = Run()
            ed = self.conferir(run=run)
            run.falha = {sub}
            with self.assertRaises(P.PublicarError) as cm:
                P.publicar(ed, self.root, run)
            self.assertIn(f"git {sub}", str(cm.exception))
            self.assertFalse(any(c[:2] == ["gh", "api"] for c in run.cmds), sub)

    def test_run_sem_executavel_ou_com_timeout(self):
        with self.assertRaises(P.PublicarError) as cm:
            P._run(["/caminho/que/nao/existe/gh", "auth", "token"])
        self.assertIn("gh auth: não executou (FileNotFoundError)", str(cm.exception))
        with mock.patch.object(P.subprocess, "run", side_effect=subprocess.TimeoutExpired(["git", "status"], 600)):
            with self.assertRaises(P.PublicarError) as cm:
                P._run(["git", "status"])
        self.assertIn(f"git status: passou de {P.TIMEOUT_CMD} s", str(cm.exception))
        with mock.patch.object(P.subprocess, "run", side_effect=PermissionError()):
            with self.assertRaises(P.PublicarError):
                P._run(["git", "status"])

    def test_main_sem_gh_no_path_nao_da_traceback(self):
        def run(args, entrada=None):
            raise P.PublicarError("gh auth: não executou (FileNotFoundError)")
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), mock.patch.dict("os.environ", {}, clear=True):
            rc = P.main([D], root=self.root, rede=Rede(), run=run, agora=AGORA)
        self.assertEqual(rc, 1)
        self.assertIn("não executou", err.getvalue())

    def test_token_falho_para_antes_de_tudo(self):
        run = Run(token_rc=1)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), mock.patch.dict("os.environ", {}, clear=True):
            rc = P.main([D, "--publicar"], root=self.root, rede=Rede(), run=run, agora=AGORA)
        self.assertEqual(rc, 1)
        self.assertIn("sem token do GitHub", err.getvalue())
        self.assertEqual(run.cmds, [["gh", "auth", "token", "--hostname", "github.com"]])

    def test_redirecionamento_para_url_invalida(self):
        with self.assertRaises(P.PublicarError) as cm:
            P.conferir_url(Rede({DOC: (301, "https://[::1/x", b"")}), DOC)
        self.assertIn("URL inválida", str(cm.exception))

    def test_barra_vertical_na_url_da_tabela(self):
        e = edicao()
        e["sinais"][0]["fontes"] = [{"nome": "Busca", "url": "https://docs.exemplo.com/busca?q=a|b"}]
        corpo = P.corpo_pr({**e, "_datas": {}})
        self.assertIn("| https://docs.exemplo.com/busca?q=a%7Cb | sem data verificável |", corpo)


class RedeErrosTest(unittest.TestCase):
    """Rede.get com o urllib trocado: cada falha de transporte vira PublicarError sem o token na mensagem."""

    def get(self, exc, url=REL1_API):
        class Op:
            def open(self, req, timeout):
                raise exc

        with mock.patch.object(P.urllib.request, "build_opener", lambda *h: Op()):
            return P.Rede("segredo-do-token").get(url, api=True)

    def test_falhas_de_transporte(self):
        for exc in (ValueError("url"), OSError("rede"), urllib.error.URLError("dns"), http.client.IncompleteRead(b"x"),
                    http.client.BadStatusLine("x"), http.client.InvalidURL("x"), http.client.LineTooLong("x"),
                    TimeoutError()):
            with self.assertRaises(P.PublicarError) as cm:
                self.get(exc)
            self.assertIn("sem resposta", str(cm.exception), exc)
            self.assertIn(type(exc).__name__, str(cm.exception))
            self.assertNotIn("segredo", str(cm.exception))

    def test_http_error_devolve_o_status(self):
        exc = urllib.error.HTTPError(REL1_API, 404, "x", None, None)
        self.assertEqual(self.get(exc), (404, "", b""))

    def test_token_so_em_https(self):
        visto = {}

        class Op:
            def open(self, req, timeout):
                visto["req"] = req
                raise OSError("x")

        with mock.patch.object(P.urllib.request, "build_opener", lambda *h: Op()):
            with self.assertRaises(P.PublicarError) as cm:
                P.Rede("segredo").get("http://api.github.com/repos/a/b", api=True)
        self.assertIn("só https", str(cm.exception))
        self.assertNotIn("req", visto)
        with mock.patch.object(P.urllib.request, "build_opener", lambda *h: Op()):
            with self.assertRaises(P.PublicarError):
                P.Rede("segredo").get("https://API.github.com/repos/a/b", api=True)
        self.assertEqual(visto["req"].get_header("Authorization"), "Bearer segredo")


class Rodada2Test(Base):
    """Rodada 2 do #269."""

    def test_fonte_em_forma_de_api_barra_antes_da_rede(self):
        for url in ("https://api.github.com/repos/ray-project/ray/releases/tags/ray-2.61.0",
                    "https://api.github.com/repos/exemplo-org/motor/releases/latest",
                    "https://huggingface.co/api/models/Qwen/Qwen4-35B-A3B", "https://huggingface.co/API/models/a/b"):
            e = edicao()
            e["sinais"][0]["fontes"] = [{"nome": "API", "url": url}]
            self.escrever(e)
            r = Rede()
            self.erro("forma de API", rede=r)
            self.assertEqual(r.chamadas, [], url)

    def test_redirecionamento_para_forma_de_api_barra(self):
        url = "https://huggingface.co/exemplo-org/atalho"
        e = edicao()
        e["sinais"][1]["fontes"] = [{"nome": "Atalho", "url": url}]
        self.escrever(e)
        self.erro("forma de API", rede=Rede({url: (302, "/api/models/exemplo-org/Modelo-7B", b""),
                                             "https://huggingface.co/api/models/exemplo-org/atalho":
                                             (200, "", b'{"createdAt": "2026-12-05T12:00:00.000Z"}')}))

    def test_token_das_variaveis_com_espacos_e_github_token(self):
        for env, esperado in (({"GH_TOKEN": "  \n", "GITHUB_TOKEN": " real "}, "real"), ({"GITHUB_TOKEN": "gt"}, "gt"),
                              ({"GH_TOKEN": " gh\n"}, "gh")):
            with mock.patch.dict("os.environ", env, clear=True):
                r = Run()
                self.assertEqual(P._token(r), esperado)
                self.assertEqual(r.cmds, [])
        with mock.patch.dict("os.environ", {"GH_TOKEN": " ", "GITHUB_TOKEN": "\n"}, clear=True):
            r = Run(token_out="")
            with self.assertRaises(P.PublicarError):
                P._token(r)
            self.assertEqual(r.cmds, [["gh", "auth", "token", "--hostname", "github.com"]])

    def test_html_url_nao_string(self):
        run = Run(gh_out=json.dumps({"head": {"sha": SHA}, "number": 300, "html_url": None}))
        ed = self.conferir(run=run)
        with self.assertRaises(P.PublicarError) as cm:
            P.publicar(ed, self.root, run)
        self.assertIn("resposta inesperada", str(cm.exception))

    def test_leitura_das_edicoes_falha(self):
        for exc in (PermissionError("x"), UnicodeDecodeError("utf-8", b"\xff", 0, 1, "x")):
            with mock.patch.object(P.B, "carregar", side_effect=exc):
                self.erro("travas do gerador")

    def test_run_saida_fora_de_utf8_cwd_e_path(self):
        with self.assertRaises(P.PublicarError) as cm:
            P._run([sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'\\xff\\xfe')"])
        self.assertIn("saída fora de UTF-8", str(cm.exception))
        antes = os.getcwd()
        os.chdir(self.root)  # o teste não pode depender do diretório de onde a suíte roda
        try:
            r = P._run([sys.executable, "-c", "import os; print(os.getcwd()); print(os.environ['PATH']); "
                        "print(os.environ['ASTRO_TELEMETRY_DISABLED'])"])
        finally:
            os.chdir(antes)
        cwd, path, astro = r.stdout.splitlines()
        self.assertEqual(Path(cwd), P.B.ROOT)
        self.assertEqual(astro, "1")
        if Path(P.NODE_DIR).is_dir():
            self.assertTrue(path.startswith(P.NODE_DIR + os.pathsep))


class Rodada2RedeTest(unittest.TestCase):
    def capturar(self, url, api, exc=None, token="tok"):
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
                if exc:
                    raise exc
                return Resp()

        with mock.patch.object(P.urllib.request, "build_opener", lambda *h: Op()):
            visto["r"] = P.Rede(token).get(url, api=api)
        return visto

    def test_token_e_accept_so_na_api_do_github(self):
        req = self.capturar(REL1_API, False)["req"]
        self.assertIsNone(req.get_header("Authorization"))
        self.assertEqual(req.get_header("Accept"), "*/*")
        req = self.capturar(REL1_API, True)["req"]
        self.assertEqual(req.get_header("Accept"), "application/vnd.github+json")
        req = self.capturar(HF1_API, True)["req"]
        self.assertEqual(req.get_header("Accept"), "application/json")
        self.assertIsNone(req.get_header("Authorization"))

    def test_http_error_3xx_devolve_location_e_fecha(self):
        fechado = []

        class Err(urllib.error.HTTPError):
            def close(self):
                fechado.append(True)

        exc = Err(DOC, 301, "Moved", cabecalhos(("Location", "/novo")), None)
        self.assertEqual(self.capturar(DOC, False, exc)["r"], (301, "/novo", b""))
        self.assertEqual(fechado, [True])


class Rodada3Test(Base):
    """Rodada 3 do #269."""

    def test_location_com_barra_invertida_ou_controle_barra(self):
        for local in ("/\\fora.example/x", "\\\\fora.example/x", "/a\tb", "/a b", "/a\x00", "/a\x7f"):
            with self.assertRaises(P.PublicarError) as cm:
                P.conferir_url(Rede({DOC: (301, local, b"")}), DOC)
            self.assertIn("barra invertida, espaço ou caractere de controle", str(cm.exception), repr(local))

    def test_fonte_com_barra_invertida_credencial_ou_porta_invalida_barra_antes_da_rede(self):
        """O gerador já barra essas fontes (travas do passo 2); conferir_url barra de novo antes do primeiro GET."""
        for url, msg in (("https://docs.exemplo.com/a\\b", "barra invertida"), ("https://u:s@docs.exemplo.com/a", "credencial"),
                         ("https://u@docs.exemplo.com/a", "credencial"), ("https://docs.exemplo.com:99999/a", "URL inválida")):
            r = Rede()
            with self.assertRaises(P.PublicarError) as cm:
                P.conferir_url(r, url)
            self.assertIn(msg, str(cm.exception), url)
            self.assertEqual(r.chamadas, [], url)
            e = edicao()
            e["sinais"][1]["fontes"] = [{"nome": "X", "url": url}]
            self.escrever(e)
            self.erro("travas do gerador", rede=Rede())

    def test_redirecionamento_com_443_explicita_nas_duas_direcoes(self):
        r = Rede({DOC: (301, "https://docs.exemplo.com:443/guia/novidade/", b""),
                  "https://docs.exemplo.com:443/guia/novidade/": (200, "", b"")})
        self.assertEqual(P.conferir_url(r, DOC), "https://docs.exemplo.com:443/guia/novidade/")
        u443 = "https://docs.exemplo.com:443/guia/novidade"
        r = Rede({u443: (301, "https://DOCS.exemplo.com/guia/novidade/", b""),
                  "https://DOCS.exemplo.com/guia/novidade/": (200, "", b"")})
        self.assertEqual(P.conferir_url(r, u443), "https://DOCS.exemplo.com/guia/novidade/")
        with self.assertRaises(P.PublicarError):
            P.conferir_url(Rede({DOC: (301, "https://docs.exemplo.com:8443/x", b"")}), DOC)
        with self.assertRaises(P.PublicarError):
            P.conferir_url(Rede({DOC: (301, "https://u@docs.exemplo.com/x", b"")}), DOC)

    def test_chave_query_fragmento_e_pontos(self):
        base = "https://docs.exemplo.com/busca"
        self.assertEqual(P.chave(base + "?q=a"), P.chave(base + "?q=%61"))
        self.assertEqual(P.chave(base + "?q=%2f"), P.chave(base + "?q=%2F"))
        self.assertNotEqual(P.chave(base + "?q=%2F"), P.chave(base + "?q=/"))
        self.assertEqual(P.chave("https://arxiv.org/abs/./2612.00514"), P.chave("https://arxiv.org/abs/2612.00514"))
        self.assertEqual(P.chave("https://arxiv.org/x/../abs/%2e/2612.00514"), P.chave("https://arxiv.org/abs/2612.00514"))
        self.assertEqual(P.chave("https://docs.exemplo.com/../a"), P.chave("https://docs.exemplo.com/a"))
        # o fragmento conta (seções de um changelog de página única), com os escapes normalizados
        self.assertNotEqual(P.chave(base + "#v1"), P.chave(base + "#v2"))
        self.assertNotEqual(P.chave(base + "#v1"), P.chave(base))
        self.assertEqual(P.chave(base + "#%761"), P.chave(base + "#v1"))
        self.assertEqual(P.chave("https://docs.exemplo.com:99999/a")[0], "url")
        self.assertEqual(P.identidade("https://github.com/a/b/x/../releases/tag/v1"), ("gh", "a", "b", "v1"))

    def test_query_escapada_repetida_no_fluxo_completo(self):
        """Sonda da sombra na rodada 3: ?q=a numa edição anterior e ?q=%61 na nova."""
        e5 = json.loads((self.root / "dados" / "radar" / "2026-12-05.json").read_text(encoding="utf-8"))
        e5["sinais"][0]["fontes"].append({"nome": "Busca", "url": "https://docs.exemplo.com/busca?q=a"})
        (self.root / "dados" / "radar" / "2026-12-05.json").write_text(json.dumps(e5, ensure_ascii=False), encoding="utf-8")
        e = edicao()
        e["sinais"][1]["fontes"] = [{"nome": "Busca", "url": "https://docs.exemplo.com/busca?q=%61"}]
        self.escrever(e)
        r = Rede()
        self.erro("já saiu na edição de 2026-12-05", rede=r)
        self.assertEqual(r.chamadas, [])

    def test_token_redigido_na_mensagem_de_erro(self):
        segredo = "ghp_" + "x" * 36
        run = Run(gh_out="", pr_rc=1, gh_err=f"HTTP 401: Authorization: Bearer {segredo}")
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), \
                mock.patch.dict("os.environ", {"GH_TOKEN": segredo}, clear=True):
            rc = P.main([D, "--publicar"], root=self.root, rede=Rede(), run=run, agora=AGORA)
        self.assertEqual(rc, 1)
        self.assertNotIn(segredo, err.getvalue() + out.getvalue())
        self.assertIn("Bearer ***", err.getvalue())

    def test_main_roda_no_root_recebido(self):
        vistos = []

        def falso(args, entrada=None, cwd=None, token=""):
            vistos.append(cwd)
            raise P.PublicarError("parar")

        with mock.patch.object(P, "_run", falso), mock.patch.dict("os.environ", {}, clear=True), \
                contextlib.redirect_stderr(io.StringIO()):
            P.main([D], root=self.root, rede=Rede(), agora=AGORA)
        self.assertEqual(vistos, [self.root])

    def test_run_decodifica_utf8_mesmo_com_locale_ascii(self):
        r = P._run([sys.executable, "-c", "import sys; sys.stdout.buffer.write('p\\u00e1gina'.encode('utf-8'))"])
        self.assertEqual(r.stdout, "página")
        with mock.patch.object(P.subprocess, "run", wraps=P.subprocess.run) as sr:
            P._run([sys.executable, "-c", "pass"])
        self.assertEqual(sr.call_args.kwargs["encoding"], "utf-8")


class Rodada4Test(Base):
    """Rodada 4 do #269."""

    def test_token_na_edicao_barra_antes_da_rede_e_de_qualquer_escrita(self):
        segredo = "tok-" + "s" * 20
        gerais = ("ghp_" + "a" * 36, "github_pat_" + "b" * 30, "gho_" + "c" * 40)
        casos = [("resumo", segredo, segredo)] + [("resumo", g, "") for g in gerais] + [
            ("url", "https://docs.exemplo.com/a?t=" + segredo, segredo), ("nome", "Nome " + gerais[0], "")]
        for campo, valor, token in casos:
            e = edicao()
            if campo == "url":
                e["sinais"][1]["fontes"] = [{"nome": "X", "url": valor}]
            else:
                e[campo] = valor
            self.escrever(e)
            r, run = Rede(), Run()
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), \
                    mock.patch.dict("os.environ", {"GH_TOKEN": token} if token else {}, clear=True):
                rc = P.main([D, "--publicar"], root=self.root, rede=r, run=run, agora=AGORA)
            self.assertEqual(rc, 1, valor)
            self.assertIn("contém um token do GitHub", err.getvalue(), valor)
            self.assertNotIn(valor if campo != "url" else segredo, err.getvalue() + out.getvalue())
            self.assertEqual(r.chamadas, [], valor)
            self.assertFalse([c for c in run.cmds if c[0] in (sys.executable, "npm") or c[3:4] in (["checkout"], ["push"])])

    def test_texto_comum_parecido_nao_barra(self):
        e = edicao(resumo=edicao()["resumo"] + " O prefixo ghp_ aparece em documentação.")
        self.escrever(e)
        self.conferir()

    def test_pr_com_numero_e_url_coerentes(self):
        base = "https://github.com/guifav/guifav.github.io/pull/"
        for numero, url in ((300, base + "999"), (300, base + "300/files"), (300, base + "300?x=1"), (0, base + "0"),
                            (-1, base + "-1"), (True, base + "True"), (1.0, base + "1.0")):
            run = Run(gh_out=json.dumps({"head": {"sha": SHA}, "number": numero, "html_url": url}))
            ed = self.conferir(run=run)
            with self.assertRaises(P.PublicarError) as cm:
                P.publicar(ed, self.root, run)
            self.assertIn("resposta inesperada", str(cm.exception), url)


class Rodada5Test(Base):
    """Rodada 5 do #269."""

    SEGREDO = "ghp_" + "s" * 36

    def publicar_com(self, campo, valor, env):
        e = edicao()
        if campo == "url":
            e["sinais"][1]["fontes"] = [{"nome": "X", "url": valor}]
        else:
            e[campo] = valor
        bruto = json.dumps(e, ensure_ascii=False)
        return self.publicar_bruto(bruto, env)

    def publicar_bruto(self, bruto, env):
        (self.root / "dados" / "radar" / f"{D}.json").write_text(bruto, encoding="utf-8")
        r, run = Rede(), Run()
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), mock.patch.dict("os.environ", env, clear=True):
            rc = P.main([D, "--publicar"], root=self.root, rede=r, run=run, agora=AGORA)
        return rc, out.getvalue() + err.getvalue(), r, run

    def assert_barrado(self, rc, saida, r, run, segredo):
        self.assertEqual(rc, 1)
        self.assertIn("contém um token do GitHub", saida)
        self.assertNotIn(segredo, saida)
        self.assertEqual(r.chamadas, [])
        self.assertEqual([c for c in run.cmds if c[0] != "gh"], [], "nem fetch, nem montagem, nem escrita")

    def test_token_com_escape_json_ou_de_url_barra_antes_de_qualquer_rede(self):
        tok = "tok-" + "t" * 24
        for env, segredo, bruto_de in (
                ({"GH_TOKEN": tok}, tok, lambda b: b.replace(tok, "\\u0074ok-" + "t" * 24)),
                ({}, self.SEGREDO, lambda b: b.replace(self.SEGREDO, "\\u0067hp_" + "s" * 36)),
                ({}, self.SEGREDO, lambda b: b.replace(self.SEGREDO, "ghp\\u005f" + "s" * 36))):
            e = edicao(resumo=edicao()["resumo"] + " " + segredo)
            bruto = bruto_de(json.dumps(e, ensure_ascii=False))
            self.assertNotIn(segredo, bruto)
            self.assert_barrado(*self.publicar_bruto(bruto, env), segredo)
        for url in ("https://docs.exemplo.com/a?t=%67hp_" + "s" * 36, "https://docs.exemplo.com/a?t=ghp%5F" + "s" * 36,
                    "https://docs.exemplo.com/a?t=ghp%255F" + "s" * 36, "https://docs.exemplo.com/a?t=" + tok.replace("-", "%2D")):
            self.assert_barrado(*self.publicar_com("url", url, {"GH_TOKEN": tok}), self.SEGREDO if "hp" in url else tok)

    def test_token_escapado_dentro_de_lista_ou_em_chave(self):
        esc = "\\u0067hp_" + "s" * 36
        e = edicao()
        e["sinais"][0]["fontes"][0]["nome"] = "MARCA"
        bruto = json.dumps(e, ensure_ascii=False).replace("MARCA", esc)
        self.assert_barrado(*self.publicar_bruto(bruto, {}), self.SEGREDO)
        bruto = json.dumps(edicao(), ensure_ascii=False)
        bruto = bruto[:-1] + ', "' + esc + '": 1}'
        self.assert_barrado(*self.publicar_bruto(bruto, {}), self.SEGREDO)

    def test_token_colado_a_prefixo_barra(self):
        for valor in ("chave_" + self.SEGREDO, "id_github_pat_" + "y" * 30, "x" + self.SEGREDO):
            self.assert_barrado(*self.publicar_com("resumo", valor, {}), valor[-30:])

    def test_json_invalido_ou_fora_de_utf8(self):
        rc, saida, r, run = self.publicar_bruto("{", {})
        self.assertEqual(rc, 1)
        self.assertIn("JSON inválido", saida)
        self.assertEqual([c for c in run.cmds if c[0] != "gh"], [])
        (self.root / "dados" / "radar" / f"{D}.json").write_bytes(b'{"a": "\xff"}')
        r, run = Rede(), Run()
        with contextlib.redirect_stderr(io.StringIO()) as err, mock.patch.dict("os.environ", {}, clear=True):
            rc = P.main([D], root=self.root, rede=r, run=run, agora=AGORA)
        self.assertEqual(rc, 1)
        self.assertIn(f"dados/radar/{D}.json: leitura falhou (UnicodeDecodeError)", err.getvalue())

    def test_edicao_ausente_continua_com_a_mensagem_do_repositorio(self):
        (self.root / "dados" / "radar" / f"{D}.json").unlink(missing_ok=True)
        self.erro(f"dados/radar/{D}.json não está no worktree", run=Run(status=""))

    def test_redacao_de_qualquer_token_e_das_variaveis(self):
        outro = "github_pat_" + "z" * 30
        self.assertEqual(P.redigir(f"a {self.SEGREDO} b {outro} c segredo-a d segredo-b", "segredo-a", "segredo-b", ""),
                         "a *** b *** c *** d ***")
        url = "https://docs.exemplo.com/a?t=" + self.SEGREDO
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), \
                mock.patch.dict("os.environ", {"GH_TOKEN": "gh-env", "GITHUB_TOKEN": "outra-env"}, clear=True), \
                mock.patch.object(P, "conferir", side_effect=P.PublicarError(f"fonte {url}: HTTP 404 outra-env gh-env")):
            rc = P.main([D], root=self.root, rede=Rede(), run=Run(), agora=AGORA)
        self.assertEqual(rc, 1)
        self.assertNotIn(self.SEGREDO, err.getvalue())
        self.assertNotIn("outra-env", err.getvalue())
        self.assertNotIn("gh-env", err.getvalue())

    def test_token_so_para_gh_e_git(self):
        """Montagem (npm e Python) sem credencial; gh e git (helper gh auth git-credential) com o token escolhido."""
        cod = "import os; print(repr(os.environ.get('GH_TOKEN'))); print(repr(os.environ.get('GITHUB_TOKEN')))"
        bindir = self.root / "bin"
        bindir.mkdir()
        for nome in ("gh", "git", "npm"):
            f = bindir / nome
            f.write_text(f"#!{sys.executable}\n{cod}\n", encoding="utf-8")
            f.chmod(0o755)
        for env in ({"GH_TOKEN": " \n ", "GITHUB_TOKEN": "gt-env"}, {"GH_TOKEN": "gh-env"}, {}):
            with mock.patch.dict("os.environ", env, clear=True):
                for nome in ("gh", "git"):
                    r = P._run([str(bindir / nome)], token="escolhido")
                    self.assertEqual(r.stdout.splitlines(), ["'escolhido'", "None"], (nome, env))
                    r = P._run([str(bindir / nome)])
                    self.assertEqual(r.stdout.splitlines(), ["None", "None"], (nome, env))
                for args in ([str(bindir / "npm")], [sys.executable, "-c", cod]):
                    r = P._run(args, token="escolhido")
                    self.assertEqual(r.stdout.splitlines(), ["None", "None"], (args[0], env))

    def test_main_liga_o_token_escolhido_ao_run_padrao(self):
        vistos = []

        def falso(args, entrada=None, cwd=None, token=""):
            vistos.append((args[:2], token))
            if args[:2] == ["git", "-C"]:
                raise P.PublicarError("parar")
            return cp(0, "")

        with mock.patch.object(P, "_run", falso), contextlib.redirect_stderr(io.StringIO()), \
                mock.patch.dict("os.environ", {"GH_TOKEN": " \n", "GITHUB_TOKEN": "gt"}, clear=True):
            P.main([D], root=self.root, rede=Rede(), agora=AGORA)
        self.assertEqual(vistos[-1], (["git", "-C"], "gt"))


class Rodada6Test(Base):
    """Rodada 6 do #269."""

    SEGREDO = "ghp_" + "s" * 36

    def test_location_ambigua_barra(self):
        for local in ("///evil.com/x", "////evil.com/x", "//evil.com/x", "//docs.exemplo.com/x", "https:///evil.com/x",
                      "HTTPS:///evil.com/x", "https:evil.com/x", "https:/evil.com/x"):
            with self.assertRaises(P.PublicarError) as cm:
                P.conferir_url(Rede({DOC: (301, local, b"")}), DOC)
            self.assertIn("redirecionamento ambíguo", str(cm.exception), local)
        ok = "https://docs.exemplo.com/guia/outra"
        self.assertEqual(P.conferir_url(Rede({DOC: (301, "HTTPS://docs.exemplo.com/guia/outra", b""), ok: (200, "", b"")}),
                                        DOC), ok)
        self.assertEqual(P.conferir_url(Rede({DOC: (301, "outra", b""), ok: (200, "", b"")}), DOC), ok)

    def test_chave_repetida_no_json_barra(self):
        e = edicao()
        bruto = json.dumps(e, ensure_ascii=False)
        bruto = '{"resumo": "\\u0067hp_' + "s" * 36 + '", ' + bruto[1:]
        rc, saida, r, run = Rodada5Test.publicar_bruto(self, bruto, {})
        self.assertEqual(rc, 1)
        self.assertIn("chave repetida no JSON", saida)
        self.assertEqual([c for c in run.cmds if c[0] != "gh"], [])
        self.assertEqual(r.chamadas, [])

    def test_link_simbolico_barra(self):
        alvo = self.root / "fora.json"
        arq = self.root / "dados" / "radar" / f"{D}.json"
        alvo.write_text(arq.read_text(encoding="utf-8"), encoding="utf-8")
        arq.unlink()
        arq.symlink_to(alvo)
        r, run = Rede(), Run()
        with self.assertRaises(P.PublicarError) as cm:
            P.conferir(D, self.root, r, run, AGORA)
        self.assertIn("link simbólico", str(cm.exception))
        self.assertEqual(run.cmds, [])

    def test_saida_longa_com_token_na_fronteira_nao_vaza(self):
        tok = "tok-" + "s" * 36  # token sem forma de token do GitHub: só a troca exata o redige
        casos = [({"gh_err": "E" * 280 + segredo + " fim", "pr_rc": 1}, segredo, env) for segredo, env in
                 ((self.SEGREDO, {}), (tok, {"GH_TOKEN": tok}))]
        casos += [({"falha": {"push"}}, segredo, env) for segredo, env in ((self.SEGREDO, {}), (tok, {"GH_TOKEN": tok}))]
        for falha, segredo, env in casos:
            run = Run(**falha)
            if "falha" in falha:
                run.erro_git = "G" * 280 + segredo + " fim"
            ed = self.conferir(run=run)
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), \
                    mock.patch.object(P, "conferir", return_value=ed), mock.patch.dict("os.environ", env, clear=True):
                rc = P.main([D, "--publicar"], root=self.root, rede=Rede(), run=run, agora=AGORA)
            self.assertEqual(rc, 1)
            self.assertNotIn("ssssssssss", err.getvalue(), falha)
            self.assertIn("***", err.getvalue(), falha)
        tok_env = {"GH_TOKEN": tok}
        run = Run(falha_cmd={"build do blog"})
        run.erro_cmd = "inicio " + tok + "X" * 280
        ed = self.conferir(run=run)
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err, \
                mock.patch.object(P, "conferir", return_value=ed), mock.patch.dict("os.environ", tok_env, clear=True):
            self.assertEqual(P.main([D, "--publicar"], root=self.root, rede=Rede(), run=run, agora=AGORA), 1)
        self.assertNotIn("ssssssssss", err.getvalue())
        self.assertIn("build do blog: inicio ***XXX", err.getvalue())
        longo = "inicio " + self.SEGREDO + " " + "X" * 2000 + " " + self.SEGREDO + " fim"
        msg = P.encurtar(P.redigir(longo))
        self.assertNotIn("sss", msg)
        self.assertTrue(msg.startswith("inicio *** X") and msg.endswith("X *** fim") and "[...]" in msg, msg[:40])
        self.assertEqual(P.redigir("a " + self.SEGREDO + self.SEGREDO + " b ghp_curto c gho_x d github_pat_y"),
                         "a *** b *** c *** d ***")
        self.assertEqual(P.encurtar("curta"), "curta")
        self.assertEqual(len(P.encurtar("a" * 5000)), 600 + len(" [...] ") + 600)

    def test_falha_ao_ler_ou_fechar_http_error(self):
        class Err(urllib.error.HTTPError):
            def close(self):
                raise OSError("close")

        class Op:
            def open(self, req, timeout):
                raise Err(DOC, 301, "Moved", cabecalhos(("Location", "/x")), None)

        with mock.patch.object(P.urllib.request, "build_opener", lambda *h: Op()):
            with self.assertRaises(P.PublicarError) as cm:
                P.Rede().get(DOC)
        self.assertIn("não fechou (OSError)", str(cm.exception))

        class Cab:
            def get_all(self, *a):
                raise ValueError("cabeçalho")

            def __bool__(self):
                return True

        class Op2:
            def open(self, req, timeout):
                raise urllib.error.HTTPError(DOC, 302, "Found", Cab(), None)

        with mock.patch.object(P.urllib.request, "build_opener", lambda *h: Op2()):
            with self.assertRaises(P.PublicarError) as cm:
                P.Rede().get(DOC)
        self.assertIn("ilegível (ValueError)", str(cm.exception))


class Rodada7Test(Base):
    """Rodada 7 do #269."""

    def test_endereco_nao_publico_barra(self):
        for ips in (["127.0.0.1"], ["10.0.0.5"], ["192.168.1.1"], ["169.254.169.254"], ["100.64.0.1"], ["::1"],
                    ["fe80::1%eth0"], ["fd00::1"], ["8.8.8.8", "127.0.0.1"], ["224.0.0.1"], ["0.0.0.0"]):
            infos = [(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in ips]
            with mock.patch.object(P.socket, "getaddrinfo", return_value=infos):
                with self.assertRaises(P.PublicarError) as cm:
                    P._resolver("publico-mas-interno.exemplo.com", 443)
            self.assertIn("não público", str(cm.exception), ips)
        infos = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("140.82.112.3", 443))]
        with mock.patch.object(P.socket, "getaddrinfo", return_value=infos):
            self.assertEqual(P._resolver("github.com", 443), ["140.82.112.3"])
        for exc in (socket.gaierror("x"), UnicodeError("x")):
            with mock.patch.object(P.socket, "getaddrinfo", side_effect=exc):
                with self.assertRaises(P.PublicarError) as cm:
                    P._resolver("x.exemplo.com", 443)
            self.assertIn("não resolveu", str(cm.exception))
        with mock.patch.object(P.socket, "getaddrinfo", return_value=[]):
            with self.assertRaises(P.PublicarError):
                P._resolver("x.exemplo.com", 443)

    def test_conexao_usa_o_endereco_validado_com_sni_do_host(self):
        visto = {}

        class Ctx:
            def wrap_socket(self, sock, server_hostname):
                visto["sni"] = server_hostname
                return sock

        def criar(endereco, timeout):
            visto["endereco"] = endereco
            return "sock"

        c = P._ConexaoPublica("docs.exemplo.com", 443, timeout=5, context=Ctx())
        with mock.patch.object(P, "_resolver", return_value=["203.0.113.10"]) as res, \
                mock.patch.object(P.socket, "create_connection", criar):
            c.connect()
        res.assert_called_once_with("docs.exemplo.com", 443)
        self.assertEqual(visto, {"endereco": ("203.0.113.10", 443), "sni": "docs.exemplo.com"})
        with mock.patch.object(P, "_resolver", side_effect=P.PublicarError("interno")), \
                mock.patch.object(P.socket, "create_connection", criar) as cc:
            visto.clear()
            with self.assertRaises(P.PublicarError):
                P._ConexaoPublica("docs.exemplo.com", 443, context=Ctx()).connect()
        self.assertEqual(visto, {})

    def test_hostname_que_resolve_para_loopback_pela_rede_de_verdade(self):
        """Ponta a ponta com o urllib real: nenhum socket é aberto para o endereço interno."""
        infos = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]
        with mock.patch.object(P.socket, "getaddrinfo", return_value=infos), \
                mock.patch.object(P.socket, "create_connection", side_effect=AssertionError("conectou")) as cc:
            with self.assertRaises(P.PublicarError) as cm:
                P.Rede().get("https://interno.exemplo.com/x")
        self.assertIn("não público", str(cm.exception))
        cc.assert_not_called()

    def test_location_com_esquema_e_query_ou_fragmento_sem_host(self):
        for local in ("https://?", "https://#", "https://?evil.com", "https://#evil.com", "https:?x"):
            with self.assertRaises(P.PublicarError) as cm:
                P.conferir_url(Rede({DOC: (302, local, b"")}), DOC)
            self.assertIn("ambíguo", str(cm.exception), local)

    def test_varios_location_barram(self):
        class Op:
            def open(self, req, timeout):
                raise urllib.error.HTTPError(DOC, 302, "Found", cabecalhos(("Location", "/multi/"),
                                                                           ("Location", "https://evil.example/x")), None)

        with mock.patch.object(P.urllib.request, "build_opener", lambda *h: Op()):
            with self.assertRaises(P.PublicarError) as cm:
                P.Rede().get(DOC)
        self.assertIn("2 cabeçalhos Location", str(cm.exception))

        class Op1:
            def open(self, req, timeout):
                raise urllib.error.HTTPError(DOC, 404, "Not Found", cabecalhos(), None)

        with mock.patch.object(P.urllib.request, "build_opener", lambda *h: Op1()):
            self.assertEqual(P.Rede().get(DOC), (404, "", b""))

        class Op2:
            def open(self, req, timeout):
                raise urllib.error.HTTPError(DOC, 404, "Not Found", None, None)

        with mock.patch.object(P.urllib.request, "build_opener", lambda *h: Op2()):
            self.assertEqual(P.Rede().get(DOC), (404, "", b""))

    def test_fonte_http_barra_em_conferir_url(self):
        r = Rede()
        with self.assertRaises(P.PublicarError) as cm:
            P.conferir_url(r, "http://docs.exemplo.com/a")
        self.assertIn("precisa usar https", str(cm.exception))
        self.assertEqual(r.chamadas, [])

    def test_json_aninhado_demais(self):
        with self.assertRaises(P.PublicarError) as cm:
            P.sem_segredo("[" * 5000 + "]" * 5000, "tok", "x.json")
        self.assertIn("aninhado demais", str(cm.exception))
        with mock.patch.object(P, "_textos", side_effect=RecursionError()):
            with self.assertRaises(P.PublicarError):
                P.sem_segredo("[[1]]", "tok", "x.json")

    def test_redigir_maior_primeiro(self):
        self.assertEqual(P.redigir("erro pre-tok-pos e tok", "tok", "pre-tok-pos"), "erro *** e ***")

    def test_fifo_barra_sem_travar(self):
        arq = self.root / "dados" / "radar" / f"{D}.json"
        arq.unlink()
        os.mkfifo(arq)
        run, res = Run(), {}

        def alvo():
            try:
                P.conferir(D, self.root, Rede(), run, AGORA)
            except P.PublicarError as e:
                res["erro"] = str(e)

        th = threading.Thread(target=alvo, daemon=True)
        th.start()
        th.join(5)
        if th.is_alive():  # travou lendo o FIFO: destrava com um escritor e reprova
            with open(arq, "w") as f:
                f.write("{}")
            th.join(5)
            self.fail("conferir travou lendo o FIFO")
        self.assertIn("não é arquivo comum", res.get("erro", ""))
        self.assertEqual(run.cmds, [])

    def test_arquivo_trocado_depois_da_conferencia_ou_na_montagem_nao_sobe(self):
        arq = self.root / "dados" / "radar" / f"{D}.json"
        trocado = json.dumps(edicao(resumo=edicao()["resumo"] + " Trocado depois."), ensure_ascii=False)

        class TrocaNaMontagem(Run):
            def __call__(self, args, entrada=None):
                if args[0] == sys.executable and Path(args[1]).name == "check_site.py":
                    arq.write_text(trocado, encoding="utf-8")
                return super().__call__(args, entrada)

        for quando, msg in (("antes", "mudou depois da conferência"), ("montagem", "mudou durante a montagem"),
                            ("indice", "no índice do git não é o conteúdo conferido")):
            self.escrever(edicao())
            run = TrocaNaMontagem() if quando == "montagem" else Run()
            ed = self.conferir(run=run)
            if quando == "antes":
                arq.write_text(trocado, encoding="utf-8")
            if quando == "indice":
                run.blob_indice = "0" * 40
            with self.assertRaises(P.PublicarError) as cm:
                P.publicar(ed, self.root, run)
            self.assertIn(msg, str(cm.exception), quando)
            self.assertEqual(run.git("-c"), [], quando)
            self.assertEqual(run.git("push"), [], quando)

    def test_blob_igual_ao_do_git_e_blob_vazio_barra(self):
        self.assertEqual(P.blob_git(b"abc\n"), "8baef1b4abc478178b004d62031cf7fe6db6f903")  # git hash-object
        arq = self.root / "dados" / "radar" / f"{D}.json"
        blob = P.blob_git(arq.read_bytes())
        P.mesmo_arquivo(self.root, D, blob, "x")
        with self.assertRaises(P.PublicarError):
            P.mesmo_arquivo(self.root, D, "", "x")
        arq.unlink()
        with self.assertRaises(P.PublicarError):  # ausente e sem blob conferido: não pode passar por "" == ""
            P.mesmo_arquivo(self.root, D, "", "x")

    def test_arquivo_trocado_durante_a_conferencia(self):
        arq = self.root / "dados" / "radar" / f"{D}.json"
        e = edicao(resumo=edicao()["resumo"] + " Trocado no meio.")
        real = P.B.carregar

        def carregar(pasta):
            eds = real(pasta)
            arq.write_text(json.dumps(e, ensure_ascii=False), encoding="utf-8")
            return eds

        with mock.patch.object(P.B, "carregar", carregar):
            self.erro("mudou durante a conferência")


class Rodada8Test(Base):
    """Rodada 8 do #269."""

    def test_ipv6_que_embute_ou_traduz_para_interno_barra(self):
        for ip in ("64:ff9b::7f00:1", "64:ff9b::a00:1", "64:ff9b::a9fe:a9fe", "64:ff9b::808:808", "64:ff9b:1::a00:1",
                   "::ffff:0:7f00:1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "2002:7f00:1::1", "2002:a00:1::1", "2002:808:808::1",
                   "2001:0:4136:e378:8000:63bf:3fff:fdd2", "fec0::1", "4000::1", "::1", "fe80::1", "fd00::1", "::",
                   "ff02::1", "100::1", "2001:db8::1"):
            self.assertFalse(P._publico(ipaddress.ip_address(ip)), ip)
        for ip in ("2606:4700::6810:84e5", "2a03:2880:f10c:83:face:b00c:0:25de", "::ffff:8.8.8.8",
                   "8.8.8.8", "140.82.112.3"):
            self.assertTrue(P._publico(ipaddress.ip_address(ip)), ip)
        for ip in ("127.0.0.1", "10.0.0.1", "100.64.0.1", "169.254.169.254", "224.0.0.1", "0.0.0.0", "192.0.2.1"):
            self.assertFalse(P._publico(ipaddress.ip_address(ip)), ip)

    def test_resolver_devolve_todos_sem_repetir(self):
        infos = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("140.82.112.3", 443)),
                 (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("140.82.112.3", 443)),
                 (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2606:4700::6810:84e5", 443, 0, 0))]
        with mock.patch.object(P.socket, "getaddrinfo", return_value=infos):
            self.assertEqual(P._resolver("x.exemplo.com", 443), ["140.82.112.3", "2606:4700::6810:84e5"])

    def test_conexao_tenta_o_proximo_e_fecha_o_socket_se_o_tls_falha(self):
        tentados = []

        class Sock:
            fechado = False

            def close(self):
                Sock.fechado = True

        def criar(endereco, timeout):
            tentados.append(endereco[0])
            if endereco[0] == "203.0.113.10":
                raise OSError("recusou")
            return Sock()

        class Ctx:
            def __init__(self, falha=False):
                self.falha = falha

            def wrap_socket(self, sock, server_hostname):
                if self.falha:
                    raise ssl.SSLError("certificado")
                return sock

        with mock.patch.object(P, "_resolver", return_value=["203.0.113.10", "203.0.113.11"]), \
                mock.patch.object(P.socket, "create_connection", criar):
            c = P._ConexaoPublica("docs.exemplo.com", 443, context=Ctx())
            c.connect()
            self.assertEqual(tentados, ["203.0.113.10", "203.0.113.11"])
            self.assertIsInstance(c.sock, Sock)
            tentados.clear()
            with self.assertRaises(ssl.SSLError):
                P._ConexaoPublica("docs.exemplo.com", 443, context=Ctx(True)).connect()
            self.assertEqual(tentados, ["203.0.113.10", "203.0.113.11"])
            self.assertTrue(Sock.fechado)
        with mock.patch.object(P, "_resolver", return_value=["203.0.113.10"]), \
                mock.patch.object(P.socket, "create_connection", criar):
            with self.assertRaises(OSError) as cm:
                P._ConexaoPublica("docs.exemplo.com", 443, context=Ctx()).connect()
            self.assertIn("recusou", str(cm.exception))

    def test_json_aninhado_da_api_ou_do_gh(self):
        fundo = ("[" * 200_000 + "]" * 200_000)
        with self.assertRaises(P.PublicarError) as cm:
            P._json(Rede({REL1_API: (200, "", fundo.encode())}), REL1_API, "x")
        self.assertIn("ilegível", str(cm.exception))
        with self.assertRaises(P.PublicarError) as cm:
            P._pr(fundo)
        self.assertIn("ilegível", str(cm.exception))
        run = Run(gh_out=fundo)
        ed = self.conferir(run=Run())
        with contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()) as err, \
                mock.patch.object(P, "conferir", return_value=ed), mock.patch.dict("os.environ", {"GH_TOKEN": "tok"}):
            self.assertEqual(P.main([D, "--publicar"], root=self.root, rede=Rede(), run=run, agora=AGORA), 1)
        self.assertIn("resposta ilegível do gh", err.getvalue())
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
            r = Rede({REL1_API: (200, "", fundo.encode())})
            self.assertEqual(P.main([D], root=self.root, rede=r, run=Run(), agora=AGORA), 1)
        self.assertIn("resposta ilegível da API", err.getvalue())

    def test_segmento_vazio_conta_ao_resolver_ponto_ponto(self):
        base = "https://github.com/a/b/releases/tag/v1"
        self.assertEqual(P.identidade("https://github.com/a/b//../releases/tag/v1"), ("gh", "a", "b", "v1"))
        self.assertEqual(P.identidade("https://huggingface.co/org/modelo//.."), ("hf", "org", "modelo"))
        for u_ in ("https://github.com/a/b//../releases/tag/v1", "https://github.com//a/b/releases/tag/v1",
                   "https://github.com/a/b/x/../releases/tag/v1"):
            self.assertEqual(P.chave(u_), P.chave(base), u_)
            self.assertEqual(urlsplit(urljoin(u_, ".")).path.rstrip("/").split("/")[-1], "tag")  # mesma leitura do urljoin
        self.assertNotEqual(P.chave("https://github.com/a/b/c//../releases/tag/v1"), P.chave(base))

    def test_redirecionamento_herda_o_fragmento(self):
        doc = "https://docs.exemplo.com/changelog#v2"
        r = Rede({doc: (301, "/changelog/", b""), "https://docs.exemplo.com/changelog/#v2": (200, "", b"")})
        self.assertEqual(P.conferir_url(r, doc), "https://docs.exemplo.com/changelog/#v2")
        r = Rede({doc: (301, "/changelog/#v3", b""), "https://docs.exemplo.com/changelog/#v3": (200, "", b"")})
        self.assertEqual(P.conferir_url(r, doc), "https://docs.exemplo.com/changelog/#v3")  # o do Location vale
        self.assertNotEqual(P.chave("https://docs.exemplo.com/changelog/#v3"), P.chave(doc))
        self.assertEqual(P.chave("https://docs.exemplo.com/changelog/#v2"), P.chave(doc))


if __name__ == "__main__":
    unittest.main()
