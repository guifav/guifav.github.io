"""Testes do snapshot dos rankings da Arena para o /ferramentas/llm-ranking/ (scripts/llm_ranking_snapshot.py, #113).

Rodar: python3 scripts/test_llm_ranking_snapshot.py
"""
import contextlib
import hashlib
import io
import json
import re
import os
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from datetime import date, datetime, timezone
from pathlib import Path
from unittest import mock
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_llm_ranking as B  # noqa: E402
import llm_ranking_snapshot as S  # noqa: E402

PUB = "2026-12-04T00:00:00"


def row(rk: B.Ranking, rank: int, pub: str = PUB) -> dict:
    """Uma linha do dataset no formato da config do ranking (index_score, rating ou score)."""
    base = {"model_name": f"{rk.slug}-m{rank}", "organization": "anthropic", "license": "Proprietary", "rank": rank,
            "category": rk.categoria, "leaderboard_publish_date": pub}
    v = 1500.0 - 40 * rank
    if rk.config == "agent_steerability":
        base.update(score=0.3 - 0.05 * rank, score_ci_lower=0.29 - 0.05 * rank, score_ci_upper=0.31 - 0.05 * rank,
                    session_count=7000 + rank, observation_count=9000.0)
    elif rk.config and rk.config.startswith("agent_"):
        base.update(index_score=v, index_score_ci_lower=v - 10, index_score_ci_upper=v + 10, session_count=3000 + rank)
    else:
        base.update(rating=v, rating_lower=v - 10, rating_upper=v + 10, variance=1.0, vote_count=4000.0 + rank)
    return base


def dataset(n: int = 12) -> dict[tuple[str, str], list[dict]]:
    """(config, categoria) -> linhas, para todos os rankings que vêm do dataset. No Steering Index, o último é a âncora
    (taxa 0.3 - 0.05 x n, que vale 1.000 pontos)."""
    d = {(rk.config, rk.categoria): [row(rk, i) for i in range(1, n + 1)] for rk in B.RANKINGS if rk.config}
    d[("agent_steerability", "overall")][-1]["model_name"] = B.ANCORA_STEERING
    return d


class FakeServer:
    """Imita o /filter do datasets-server para o filtro que o script usa (categoria, ordem por rank, página)."""

    def __init__(self, data, respostas=None):
        self.data, self.urls, self.respostas = data, [], list(respostas or [])

    def __call__(self, url: str):
        self.urls.append(url)
        if self.respostas:
            return self.respostas.pop(0)
        q = {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}
        assert q["dataset"] == B.DATASET and q["split"] == "latest" and q["orderby"] == '"rank"', q
        filtros = dict(re.findall(r'"(\w+)"=\'((?:[^\']|\'\')*)\'', q["where"]))
        assert set(filtros) <= {"category", "model_name"} and "category" in filtros, q["where"]
        rows = sorted(self.data[(q["config"], filtros["category"])], key=lambda r: r["rank"])
        if "model_name" in filtros:
            rows = [r for r in rows if r["model_name"] == filtros["model_name"].replace("\'\'", "\'")]
        off, length = int(q["offset"]), int(q["length"])
        body = {"rows": [{"row_idx": i, "row": r} for i, r in enumerate(rows[off:off + length])],
                "num_rows_total": len(rows)}
        return 200, json.dumps(body).encode(), {}


def fonte(server) -> S.Fonte:
    f = S.Fonte(get=server, sleep=lambda s: f.dormiu.append(s))
    f.dormiu = []
    return f


def tabela(n: int = 5, as_of: str = "2026-12-03") -> dict:
    rows = [{"modelKey": f"k{i}", "modelName": f"Modelo {i}", "lab": "OpenAI", "rank": i,
             "rankRange": {"best": 1, "worst": 3}, "index": {"value": 90.0 - i, "low": 85.0 - i, "high": 95.0 - i},
             "sampleSize": 2000 + i, "signals": {}} for i in range(1, n + 1)]
    return {"asOf": as_of, "researchUrl": "x", "rows": list(reversed(rows)), "labs": []}


def pagina_html(t: dict) -> str:
    """A página do Alignment Index como o Next.js a entrega: o payload em pedaços de self.__next_f.push."""
    payload = '0:["x"]\n5:[["$","$L75",null,' + json.dumps({"dataset": t}) + "]]\n"
    meio = len(payload) // 2
    pedacos = [payload[:meio], payload[meio:]]
    return "<html><body>" + "".join(
        f'<script>self.__next_f.push([1,{json.dumps(p)}])</script>' for p in pedacos) + "</body></html>"


def pagina_ok(url):
    assert url == B.POR_SLUG[B.ALINHAMENTO].url, url
    return pagina_html(tabela())


def pagina_falha(url):
    raise S.SnapshotError("Alignment Index: Firecrawl respondeu HTTP 402")


class ColetarTest(unittest.TestCase):
    def test_collects_every_ranking_and_validates(self):
        f = fonte(FakeServer(dataset()))
        snap, avisos = S.coletar(f, "2026-12-08", pagina_ok)
        B.validar(snap, date(2026, 12, 8))
        self.assertEqual(avisos, [])
        self.assertEqual(set(snap["rankings"]), set(B.POR_SLUG))
        self.assertEqual(f.chamadas, len(B.RANKINGS))  # 19 rankings e a âncora do Steering Index
        self.assertEqual(f.dormiu, [S.PAUSA] * (f.chamadas - 1))
        a = snap["rankings"]["agent"]
        self.assertEqual((a["publicacao"], a["total"]), ("2026-12-04", 12))
        self.assertEqual(a["top"][0], {"posicao": 1, "modelo": "agent-m1", "organizacao": "anthropic",
                                       "licenca": "Proprietary", "nota": 1460.0, "inferior": 1450.0,
                                       "superior": 1470.0, "amostra": 3001})
        self.assertEqual(snap["rankings"]["chat-text"]["top"][1]["amostra"], 4002)
        self.assertIsInstance(snap["rankings"]["chat-text"]["top"][1]["amostra"], int)
        # Steering Index: taxa 0.25 (IC 0.24 a 0.26) e âncora com taxa -0.3 -> 1.550 pontos (1.540 a 1.560).
        st = snap["rankings"]["agent-steerability"]["top"][0]
        self.assertEqual((round(st["nota"], 6), round(st["inferior"], 6), round(st["superior"], 6), st["amostra"]),
                         (1550.0, 1540.0, 1560.0, 7001))
        self.assertEqual(len(snap["rankings"]["agent"]["top"]), 5)

    def test_each_ranking_asks_its_config_and_category(self):
        srv = FakeServer(dataset())
        S.coletar(fonte(srv), "2026-12-08", pagina_ok)
        pedidos = [(q["config"][0], q["where"][0], q["length"][0]) for q in
                   (parse_qs(urlsplit(u).query) for u in srv.urls)]
        esperado = []
        for rk in B.RANKINGS:
            if rk.config:
                esperado.append((rk.config, f'"category"=\'{rk.categoria}\'', str(B.TOP)))
            if rk.ancora:
                esperado.append((rk.config, f'"category"=\'{rk.categoria}\' AND "model_name"=\'{rk.ancora}\'', "2"))
        self.assertEqual(pedidos, esperado)

    def test_steering_anchor_problems_fail_the_round(self):
        # Sem a âncora na mesma publicação, o Steering Index não tem escala: a rodada falha (a página fica com o
        # último dado bom e o wrapper manda o alerta), em vez de publicar pontos inventados.
        def sem(d):
            d[("agent_steerability", "overall")].pop()

        def duas(d):
            d[("agent_steerability", "overall")][-2]["model_name"] = B.ANCORA_STEERING

        def outra_data(d):
            d[("agent_steerability", "overall")][-1]["leaderboard_publish_date"] = "2026-12-03T00:00:00"

        def sem_taxa(d):
            d[("agent_steerability", "overall")][-1]["score"] = None
        for mexe, trecho in ((sem, "aparece 0 vezes"), (duas, "aparece 2 vezes"), (outra_data, "outra publicação"),
                             (sem_taxa, "sem taxa numérica")):
            d = dataset()
            mexe(d)
            with self.subTest(trecho=trecho):
                with self.assertRaises(S.SnapshotError) as cm:
                    S.coletar(fonte(FakeServer(d)), "2026-12-08", pagina_ok)
                self.assertIn(f"agent-steerability: ", str(cm.exception))
                self.assertIn(trecho, str(cm.exception))

    def test_anchor_conversion(self):
        top = [{"nota": 0.2302, "inferior": 0.2107, "superior": 0.2497, "x": 1}]
        m = S.ancorar(top, -0.0927)[0]
        self.assertEqual((round(m["nota"], 1), round(m["inferior"], 1), round(m["superior"], 1), m["x"]),
                         (1322.9, 1303.4, 1342.4, 1))
        self.assertEqual(top[0]["nota"], 0.2302)  # não muda a lista recebida

    def test_alignment_from_the_page(self):
        snap, _ = S.coletar(fonte(FakeServer(dataset())), "2026-12-08", pagina_ok)
        al = snap["rankings"][B.ALINHAMENTO]
        self.assertEqual((al["publicacao"], al["total"]), ("2026-12-03", 5))
        self.assertEqual(al["top"][0], {"posicao": 1, "modelo": "Modelo 1", "organizacao": "OpenAI", "licenca": "",
                                        "nota": 89.0, "inferior": 84.0, "superior": 94.0, "amostra": 2001})
        self.assertEqual([m["modelo"] for m in al["top"]], [f"Modelo {i}" for i in range(1, 6)])

    def test_alignment_failure_reuses_the_previous_snapshot_and_warns(self):
        antes, _ = S.coletar(fonte(FakeServer(dataset())), "2026-12-07", pagina_ok)
        snap, avisos = S.coletar(fonte(FakeServer(dataset())), "2026-12-08", pagina_falha, antes)
        self.assertEqual(snap["rankings"][B.ALINHAMENTO], antes["rankings"][B.ALINHAMENTO])
        self.assertEqual(avisos, ["aviso: Alignment Index reaproveitado da publicação de 2026-12-03 "
                                  "(Alignment Index: Firecrawl respondeu HTTP 402)"])
        B.validar(snap, date(2026, 12, 8))

    def test_alignment_failure_without_previous_snapshot_fails(self):
        for antes in (None, {}, {"rankings": {}}, {"rankings": None}, [], {"rankings": [1]}):
            with self.subTest(antes=antes):
                with self.assertRaises(S.SnapshotError) as cm:
                    S.coletar(fonte(FakeServer(dataset())), "2026-12-08", pagina_falha, antes)
                self.assertIn("sem snapshot anterior", str(cm.exception))

    def test_alignment_table_that_fails_validation_is_not_used(self):
        t = tabela()
        next(r for r in t["rows"] if r["rank"] == 1)["index"] = {"value": 99.0, "low": 1.0, "high": 2.0}
        antes, _ = S.coletar(fonte(FakeServer(dataset())), "2026-12-07", pagina_ok)
        snap, avisos = S.coletar(fonte(FakeServer(dataset())), "2026-12-08", lambda u: pagina_html(t), antes)
        self.assertEqual(snap["rankings"][B.ALINHAMENTO], antes["rankings"][B.ALINHAMENTO])
        self.assertIn("nota fora do intervalo", avisos[0])

    def test_more_than_one_date_fails(self):
        d = dataset()
        d[("webdev", "overall")][1]["leaderboard_publish_date"] = "2026-12-01T00:00:00"
        with self.assertRaises(S.SnapshotError) as cm:
            S.coletar(fonte(FakeServer(d)), "2026-12-08", pagina_ok)
        self.assertIn("code-webdev: mais de uma data", str(cm.exception))

    def test_bad_publish_date_fails(self):
        for v in (None, "22/11/2026", "2026-11-31", 20261204):
            d = dataset()
            for r in d[("text_to_image", "overall")]:
                r["leaderboard_publish_date"] = v
            with self.subTest(v=v):
                with self.assertRaises(S.SnapshotError):
                    S.coletar(fonte(FakeServer(d)), "2026-12-08", pagina_ok)

    def test_too_few_rows_fails(self):
        d = dataset()
        d[("video_edit", "overall")] = d[("video_edit", "overall")][:2]
        with self.assertRaises(S.SnapshotError) as cm:
            S.coletar(fonte(FakeServer(d)), "2026-12-08", pagina_ok)
        self.assertIn("video-video-edit: a fonte devolveu 2 linhas de 2", str(cm.exception))

    def test_ranks_must_be_exactly_one_to_five(self):
        # r1 do #273 (Kimi P1), ampliado no r1 do #280 (agy P4) para o top 5: posições da fonte com lacuna, repetidas
        # ou de outro tipo publicariam como 1º um modelo que a fonte não pôs em 1º, inclusive na 4ª e na 5ª linha.
        for ranks in ([2, 3, 4, 5, 6], [1, 1, 2, 3, 4], [1, 2, 3, 4, 6], [1, 2, 3, 4, True], [1.0, 2, 3, 4, 5],
                      [1, 2, 3, 5, 5]):
            d = dataset()
            for r, k in zip(d[("search", "overall")], ranks):
                r["rank"] = k
            with self.subTest(ranks=ranks):
                with self.assertRaises(S.SnapshotError) as cm:
                    S.coletar_hf(fonte(FakeServer(d)), B.POR_SLUG["chat-search"])
                self.assertIn("chat-search: posições da fonte", str(cm.exception))

    def test_steering_with_ready_points_fails_instead_of_converting_twice(self):
        # r1 do #280 (agy P2): se a config do Steering passar a trazer index_score (ou rating), converter a taxa daria
        # pontos 1.000 vezes maiores; a rodada falha.
        for col in ("index_score", "rating"):
            d = dataset()
            for r in d[("agent_steerability", "overall")]:
                r[col] = 1300.0
            with self.subTest(col=col):
                with self.assertRaises(S.SnapshotError) as cm:
                    S.coletar_hf(fonte(FakeServer(d)), B.POR_SLUG["agent-steerability"])
                self.assertIn("não traz só a taxa", str(cm.exception))

    def test_anchor_conversion_rejects_non_numbers(self):
        # r1 do #280 (agy P3): None, texto ou bool na taxa viram SnapshotError (antes: TypeError ou bool virando 1.0).
        for ruim in (None, "0.2", True, float("nan")):
            with self.subTest(ruim=ruim):
                with self.assertRaises(S.SnapshotError):
                    S.ancorar([{"nota": ruim, "inferior": 0.1, "superior": 0.3}], -0.09)
                with self.assertRaises(S.SnapshotError):  # r2 do #280 (agy P4): a taxa da âncora também
                    S.ancorar([{"nota": 0.2, "inferior": 0.1, "superior": 0.3}], ruim)

    def test_alignment_with_bad_ranks_or_future_date_reuses_the_previous(self):
        # r1 do #273 (Kimi P1 e P2): o Alignment novo passa pela validação completa (posições 1..3 e data) antes de
        # entrar; o que falha cai no reaproveitamento do anterior, com aviso, em vez de derrubar a rodada.
        antes, _ = S.coletar(fonte(FakeServer(dataset())), "2026-12-07", pagina_ok)
        lacuna = tabela()
        next(r for r in lacuna["rows"] if r["rank"] == 3)["rank"] = 9
        for t, trecho in ((lacuna, "posições da fonte"), (tabela(as_of="2026-12-10"), "depois da conferência")):
            with self.subTest(trecho=trecho):
                snap, avisos = S.coletar(fonte(FakeServer(dataset())), "2026-12-08", lambda u, t=t: pagina_html(t), antes)
                self.assertEqual(snap["rankings"][B.ALINHAMENTO], antes["rankings"][B.ALINHAMENTO])
                self.assertEqual(len(avisos), 1)
                self.assertIn(trecho, avisos[0])
                B.validar(snap, date(2026, 12, 8))

    def test_ranks_out_of_order_fail(self):
        srv = FakeServer(dataset())
        orig = srv.__call__

        def troca(url):
            st, body, h = orig(url)
            data = json.loads(body)
            if "config=search" in url:
                data["rows"][0]["row"]["rank"], data["rows"][1]["row"]["rank"] = 2, 1
            return st, json.dumps(data).encode(), h
        with self.assertRaises(S.SnapshotError) as cm:
            S.coletar(fonte(troca), "2026-12-08", pagina_ok)
        self.assertIn("chat-search: posições da fonte [2, 1, 3, 4, 5]", str(cm.exception))

    def test_missing_organization_or_license_become_empty(self):
        d = dataset()
        d[("search", "overall")][0].update(organization=None, license=None)
        snap, _ = S.coletar(fonte(FakeServer(d)), "2026-12-08", pagina_ok)
        m = snap["rankings"]["chat-search"]["top"][0]
        self.assertEqual((m["organizacao"], m["licenca"]), ("", ""))
        B.validar(snap, date(2026, 12, 8))

    def test_check_day_is_the_day_in_brasilia(self):
        utc = timezone.utc
        self.assertEqual(S.hoje_brt(datetime(2026, 11, 29, 2, 59, tzinfo=utc)), date(2026, 11, 28))
        self.assertEqual(S.hoje_brt(datetime(2026, 11, 29, 3, 0, tzinfo=utc)), date(2026, 11, 29))
        self.assertIsInstance(S.hoje_brt(), date)
        with mock.patch.object(S, "hoje_brt", return_value=date(2026, 12, 7)):
            snap, _ = S.coletar(fonte(FakeServer(dataset())), pagina=pagina_ok)
        self.assertEqual(snap["verificado_em"], "2026-12-07")


class LinhaTest(unittest.TestCase):
    RK = B.POR_SLUG["chat-text"]

    def test_sample(self):
        r = row(self.RK, 1)
        for v, esperado in ((4255.0, 4255), (7, 7)):
            r["vote_count"] = v
            self.assertEqual(S.linha(r, 1, "x")["amostra"], esperado)
        for v in (4255.5, "10", None, True, float("nan"), float("inf")):
            r["vote_count"] = v
            with self.subTest(v=v):
                with self.assertRaises(S.SnapshotError):
                    S.linha(r, 1, "x")

    def test_columns_by_config(self):
        self.assertEqual(S.linha(row(B.POR_SLUG["agent"], 1), 1, "x")["nota"], 1460.0)
        self.assertEqual(S.linha(row(B.POR_SLUG["agent-steerability"], 1), 1, "x")["superior"], 0.26)
        self.assertEqual(S.linha(row(self.RK, 1), 1, "x")["inferior"], 1450.0)

    def test_missing_field_and_bad_row(self):
        r = row(self.RK, 1)
        del r["rating_upper"]
        with self.assertRaises(S.SnapshotError):
            S.linha(r, 1, "x")
        r = row(self.RK, 1)
        del r["vote_count"]
        with self.assertRaises(S.SnapshotError) as cm:
            S.linha(r, 1, "x")
        self.assertIn("sem coluna de nota ou de amostra", str(cm.exception))
        with self.assertRaises(S.SnapshotError):
            S.linha(None, 1, "x")

    def test_quote(self):
        self.assertEqual(S._q("a'b"), "'a''b'")


class AlinhamentoTest(unittest.TestCase):
    def test_reads_the_table_from_the_payload(self):
        self.assertEqual(S.tabela_alinhamento(pagina_html(tabela()))["asOf"], "2026-12-03")

    def test_escaped_quotes_inside_the_payload(self):
        t = tabela()
        t["rows"][0]["modelName"] = 'Modelo "Aspas"'
        self.assertEqual(sorted(r["modelName"] for r in S.tabela_alinhamento(pagina_html(t))["rows"])[0],
                         'Modelo "Aspas"')

    def test_page_without_the_table(self):
        for html in ("<html></html>", '<script>self.__next_f.push([1,"nada aqui"])</script>'):
            with self.subTest(html=html):
                with self.assertRaises(S.SnapshotError) as cm:
                    S.tabela_alinhamento(html)
                self.assertIn("não tem a tabela", str(cm.exception))

    def test_broken_table(self):
        html = '<script>self.__next_f.push([1,"{\\"dataset\\":{\\"asOf\\":\\"2026-12-03\\", quebrado"])</script>'
        with self.assertRaises(S.SnapshotError) as cm:
            S.tabela_alinhamento(html)
        self.assertIn("tabela ilegível", str(cm.exception))

    def test_table_without_fields(self):
        for t in ({"rows": []}, {"asOf": "2026-12-03", "rows": [{"rank": 1}]}, {"asOf": "x", "rows": []}):
            with self.subTest(t=t):
                with self.assertRaises(S.SnapshotError):
                    S.alinhamento(t)

    def test_sorted_by_rank_and_total(self):
        al = S.alinhamento(tabela(7))
        self.assertEqual((al["total"], [m["posicao"] for m in al["top"]]), (7, [1, 2, 3, 4, 5]))


class FirecrawlTest(unittest.TestCase):
    class Resp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def test_null_data_falls_back_to_the_previous(self):
        # r1 do #273 (Kimi P2): "data": null do Firecrawl vira SnapshotError e cai no reaproveitamento.
        antes, _ = S.coletar(fonte(FakeServer(dataset())), "2026-12-07", pagina_ok)

        def pagina(url):
            return S.pagina_firecrawl(url, "k", lambda req, timeout: self.Resp(b'{"data": null}'))
        snap, avisos = S.coletar(fonte(FakeServer(dataset())), "2026-12-08", pagina, antes)
        self.assertEqual(snap["rankings"][B.ALINHAMENTO], antes["rankings"][B.ALINHAMENTO])
        self.assertIn("Firecrawl não devolveu o HTML", avisos[0])

    def test_without_key(self):
        with mock.patch.dict(os.environ, {}, clear=True), self.assertRaises(S.SnapshotError) as cm:
            S.pagina_firecrawl("https://x/")
        self.assertIn("sem FIRECRAWL_API_KEY", str(cm.exception))

    def test_asks_for_raw_html_with_the_key(self):
        pedidos = []

        def urlopen(req, timeout):
            pedidos.append(req)
            return self.Resp(json.dumps({"success": True, "data": {"rawHtml": "<html>ok</html>"}}).encode())
        self.assertEqual(S.pagina_firecrawl("https://arena/x", "chave", urlopen), "<html>ok</html>")
        self.assertEqual(pedidos[0].full_url, S.FIRECRAWL)
        self.assertEqual(pedidos[0].get_header("Authorization"), "Bearer chave")
        self.assertEqual(json.loads(pedidos[0].data), {"url": "https://arena/x", "formats": ["rawHtml"]})
        with mock.patch.dict(os.environ, {"FIRECRAWL_API_KEY": "do-ambiente"}):
            S.pagina_firecrawl("https://arena/x", urlopen=urlopen)
        self.assertEqual(pedidos[1].get_header("Authorization"), "Bearer do-ambiente")

    def test_failures(self):
        def http(code):
            def urlopen(req, timeout):
                raise urllib.error.HTTPError(req.full_url, code, "x", {}, io.BytesIO(b""))
            return urlopen

        def corpo(b):
            return lambda req, timeout: self.Resp(b)

        def rede(req, timeout):
            raise TimeoutError("lento")
        casos = ((http(402), "HTTP 402"), (rede, "Firecrawl falhou"), (corpo(b"{"), "Firecrawl falhou"),
                 (corpo(b"[]"), "não devolveu o HTML"), (corpo(b'{"data": {}}'), "não devolveu o HTML"),
                 (corpo(b'{"data": {"rawHtml": ""}}'), "não devolveu o HTML"),
                 (corpo(b'{"success": false, "data": null}'), "não devolveu o HTML"),
                 (corpo(b'{"data": []}'), "não devolveu o HTML"))
        for urlopen, msg in casos:
            with self.subTest(msg=msg):
                with self.assertRaises(S.SnapshotError) as cm:
                    S.pagina_firecrawl("https://x/", "k", urlopen)
                self.assertIn(msg, str(cm.exception))


class TransporteTest(unittest.TestCase):
    def ok(self):
        return 200, json.dumps({"rows": [], "num_rows_total": 0}).encode(), {}

    def test_retries_429_with_retry_after_and_5xx(self):
        srv = FakeServer({}, [(429, b"", {"retry-after": "7"}), (503, b"", {}), self.ok()])
        f = fonte(srv)
        self.assertEqual(f.filtrar("webdev", "x", "y", 0, 1)["rows"], [])
        self.assertEqual(f.dormiu, [7.0, S.PAUSA, 20.0, S.PAUSA])
        self.assertEqual(len(srv.urls), 3)

    def test_body_outside_utf8_is_a_snapshot_error(self):
        # r3 do #273 (agy P4): 200 com bytes que não são JSON em UTF-8 vira SnapshotError, não UnicodeDecodeError.
        f = fonte(FakeServer({}, [(200, b"\xff\xfe{invalid}", {})]))
        with self.assertRaises(S.SnapshotError) as cm:
            f.filtrar("webdev", "x", "y", 0, 1)
        self.assertIn("JSON inválido", str(cm.exception))

    def test_retry_after_is_capped(self):
        f = fonte(FakeServer({}, [(429, b"", {"retry-after": "100000"}), self.ok()]))
        f.filtrar("webdev", "x", "y", 0, 1)
        self.assertIn(120.0, f.dormiu)

    def test_gives_up_without_sleeping_after_the_last_attempt(self):
        f = fonte(FakeServer({}, [(429, b"", {})] * S.TENTATIVAS))
        with self.assertRaises(S.SnapshotError) as cm:
            f.filtrar("webdev", "x", "y", 0, 1)
        self.assertIn("depois de 5 tentativas (último status 429)", str(cm.exception))
        self.assertEqual(f.dormiu, [10.0, S.PAUSA, 20.0, S.PAUSA, 30.0, S.PAUSA, 40.0, S.PAUSA])

    def test_transport_failure_is_retried(self):
        f = fonte(FakeServer({}, [(0, b"", {}), self.ok()]))
        self.assertEqual(f.filtrar("webdev", "x", "y", 0, 1)["rows"], [])
        self.assertEqual(f.dormiu, [10.0, S.PAUSA])

    def test_http_get_maps_transport_errors_to_status_0(self):
        import http.client

        def raising(exc):
            def urlopen(req, timeout):
                raise exc
            return urlopen
        for exc in (urllib.error.URLError("dns"), TimeoutError("lento"), ConnectionResetError("reset"),
                    http.client.IncompleteRead(b"x"), http.client.RemoteDisconnected("fim")):
            with self.subTest(exc=type(exc).__name__):
                self.assertEqual(S.http_get("https://exemplo/", urlopen=raising(exc)), (0, b"", {}))

    def test_http_get_keeps_the_http_status(self):
        class Broken(io.BytesIO):
            def read(self, *a):
                raise ConnectionResetError("no meio")

        def urlopen(req, timeout):
            raise urllib.error.HTTPError("https://exemplo/", 503, "x", {"Retry-After": "3"}, Broken())
        status, body, headers = S.http_get("https://exemplo/", urlopen=urlopen)
        self.assertEqual((status, body, headers.get("retry-after")), (503, b"", "3"))

    def test_other_status_fails_at_once(self):
        srv = FakeServer({}, [(404, b"", {}), self.ok()])
        with self.assertRaises(S.SnapshotError) as cm:
            fonte(srv).filtrar("webdev", "x", "y", 0, 1)
        self.assertIn("HTTP 404", str(cm.exception))
        self.assertEqual(len(srv.urls), 1)

    def test_bad_bodies(self):
        for body in (b"{", b"[]", json.dumps({"rows": None}).encode()):
            with self.subTest(body=body):
                with self.assertRaises(S.SnapshotError):
                    fonte(FakeServer({}, [(200, body, {})])).filtrar("webdev", "x", "y", 0, 1)

    def test_total_guard(self):
        srv = FakeServer({}, [(200, json.dumps({"rows": [], "num_rows_total": "x"}).encode(), {})])
        with self.assertRaises(S.SnapshotError):
            S.coletar_hf(fonte(srv), B.POR_SLUG["agent"])


class GitTest(unittest.TestCase):
    """Repositório de dados de verdade: um bare como origin e um clone."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.env = dict(os.environ, GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t",
                        GIT_COMMITTER_EMAIL="t@t")
        self.origin, self.dados = base / "origin.git", base / "dados"
        self.sh("git", "init", "-q", "--bare", "-b", "main", str(self.origin))
        self.sh("git", "clone", "-q", str(self.origin), str(self.dados))
        (self.dados / "README.md").write_text("x\n")
        self.sh("git", "-C", str(self.dados), "add", "README.md")
        self.sh("git", "-C", str(self.dados), "commit", "-q", "-m", "init")
        self.sh("git", "-C", str(self.dados), "push", "-q", "origin", "HEAD:main")
        self.sh("git", "-C", str(self.dados), "branch", "-q", "--set-upstream-to=origin/main")
        self.old = os.environ.copy()
        os.environ.update(self.env)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.old)
        self.tmp.cleanup()

    def sh(self, *cmd):
        subprocess.run(cmd, check=True, capture_output=True, env=self.env)

    def origin_log(self) -> list[str]:
        r = subprocess.run(["git", "--git-dir", str(self.origin), "log", "--format=%s", "main"], capture_output=True,
                           text=True, check=True)
        return r.stdout.split("\n")[:-1]

    def origin_file(self):
        r = subprocess.run(["git", "--git-dir", str(self.origin), "show", f"main:{S.ARQUIVO}"], capture_output=True,
                           text=True)
        return r.stdout if r.returncode == 0 else None

    def publicar(self, texto, pub="2026-12-04", git=S._git):
        S.sincronizar(self.dados, git)
        return S.gravar(self.dados, texto, pub, git)

    def test_remote_advanced_by_another_clone(self):
        outro = Path(self.tmp.name) / "outro"
        self.sh("git", "clone", "-q", str(self.origin), str(outro))
        (outro / S.ARQUIVO).write_text("b\n")
        self.sh("git", "-C", str(outro), "add", S.ARQUIVO)
        self.sh("git", "-C", str(outro), "commit", "-q", "-m", "de outro clone")
        self.sh("git", "-C", str(outro), "push", "-q", "origin", "HEAD:main")
        self.assertFalse(self.publicar("b\n"))
        self.assertEqual(self.origin_log()[0], "de outro clone")
        self.assertTrue(self.publicar("c\n", "2026-12-05"))
        self.assertEqual(self.origin_log()[:2], ["Arena, 20 rankings: publicação mais recente de 2026-12-05",
                                                 "de outro clone"])

    def test_previous_file_outside_utf8_is_overwritten(self):
        # r3 do #273 (agy P4): o arquivo do clone fora de UTF-8 é substituído, sem UnicodeDecodeError.
        S.sincronizar(self.dados, S._git)
        (self.dados / S.ARQUIVO).write_bytes(b"\xff\xfe{}")
        self.assertTrue(S.gravar(self.dados, "a\n", "2026-12-04", S._git))
        self.assertEqual(self.origin_file(), "a\n")

    def test_git_has_a_timeout_and_never_raises(self):
        vistos = {}

        def run(cmd, **kw):
            vistos.update(kw)
            raise subprocess.TimeoutExpired(cmd, kw.get("timeout"))
        with mock.patch.object(S.subprocess, "run", run):
            r = S._git(self.dados, "fetch", "-q", "origin", "main")
        self.assertEqual(vistos.get("timeout"), S.GIT_TIMEOUT)
        self.assertEqual((r.returncode, r.stderr), (1, f"não terminou em {S.GIT_TIMEOUT}s"))
        with mock.patch.object(S.subprocess, "run", side_effect=FileNotFoundError("git")):
            r = S._git(self.dados, "fetch")
        self.assertEqual(r.returncode, 1)
        self.assertTrue(r.stderr.startswith("não rodou: "), r.stderr)
        with mock.patch.object(S.subprocess, "run", run), self.assertRaises(S.SnapshotError) as cm:
            S.sincronizar(self.dados)
        self.assertEqual(str(cm.exception), f"git fetch falhou: não terminou em {S.GIT_TIMEOUT}s")

    def test_stale_index_lock_is_removed(self):
        self.assertTrue(self.publicar("a\n"))
        (self.dados / ".git" / "index.lock").write_text("")
        self.assertTrue(self.publicar("b\n", "2026-12-05"))
        self.assertFalse((self.dados / ".git" / "index.lock").exists())

    def test_writes_only_when_changed(self):
        self.assertTrue(self.publicar("a\n"))
        self.assertFalse(self.publicar("a\n"))
        self.assertEqual(len(self.origin_log()), 2)
        self.assertTrue(self.publicar("b\n", "2026-12-05"))
        self.assertEqual((len(self.origin_log()), self.origin_file()), (3, "b\n"))

    def test_commit_message_with_check_date(self):
        S.sincronizar(self.dados)
        S.gravar(self.dados, "a\n", "2026-12-04", verificado_em="2026-12-08")
        self.assertEqual(self.origin_log()[0], "Arena, 20 rankings: publicação mais recente de 2026-12-04, "
                                               "conferida em 2026-12-08")

    def test_not_a_clone(self):
        for f in (S.sincronizar, lambda d: S.gravar(d, "a\n", "2026-12-04")):
            with self.assertRaises(S.SnapshotError):
                f(Path(self.tmp.name))

    def falha(self, etapa: str):
        """git de verdade, menos a etapa pedida, que falha."""
        def git(dados, *args):
            if args[0] == etapa:
                return subprocess.CompletedProcess(args, 1, "", "falhou de propósito")
            return S._git(dados, *args)
        return git

    def test_sync_failure_stops_before_writing(self):
        with self.assertRaises(S.SnapshotError) as cm:
            S.sincronizar(self.dados, self.falha("fetch"))
        self.assertIn("git fetch falhou: falhou de propósito", str(cm.exception))

    def test_push_failure_is_published_on_the_next_run(self):
        with self.assertRaises(S.SnapshotError) as cm:
            self.publicar("a\n", git=self.falha("push"))
        self.assertIn("git push falhou", str(cm.exception))
        self.assertIsNone(self.origin_file())
        self.assertTrue(self.publicar("a\n"))
        self.assertEqual(self.origin_file(), "a\n")
        self.assertFalse(self.publicar("a\n"))

    def test_commit_or_add_failure_is_published_on_the_next_run(self):
        for etapa in ("commit", "add"):
            with self.subTest(etapa=etapa):
                texto = f"{etapa}\n"
                with self.assertRaises(S.SnapshotError):
                    self.publicar(texto, git=self.falha(etapa))
                self.assertNotEqual(self.origin_file(), texto)
                self.assertTrue(self.publicar(texto))
                self.assertEqual(self.origin_file(), texto)

    def test_local_commit_ahead_is_discarded_and_remote_wins(self):
        self.assertTrue(self.publicar("a\n"))
        (self.dados / S.ARQUIVO).write_text("lixo\n")
        self.sh("git", "-C", str(self.dados), "commit", "-qam", "commit local que não subiu")
        (self.dados / "sobra.txt").write_text("x")
        self.assertFalse(self.publicar("a\n"))
        self.assertEqual((self.dados / S.ARQUIVO).read_text(), "a\n")
        self.assertFalse((self.dados / "sobra.txt").exists())


class VersaoNoArTest(unittest.TestCase):
    V = "0123456789abcdef" * 4

    def get(self, status, body):
        vistos = []

        def fake(url):
            vistos.append(url)
            return status, body.encode(), {}
        return fake, vistos

    def test_reads_the_meta(self):
        g, vistos = self.get(200, f'<head><meta name="dados-versao" content="{self.V}"></head>')
        self.assertEqual(S.versao_no_ar(g), self.V)
        self.assertTrue(vistos[0].startswith(B.URL + "?snapshot="), vistos)

    def test_anything_else_is_unknown(self):
        for status, body in ((200, "<head></head>"), (200, f'<meta name="dados-versao" content="{self.V}">' * 2),
                             (200, f'<meta name="dados-versao" content="{self.V.upper()}">'),
                             (200, f'<meta name="dados-versao" content="{self.V[:-1]}">'),
                             (404, f'<meta name="dados-versao" content="{self.V}">'), (0, "")):
            with self.subTest(status=status, body=body[:50]):
                self.assertIsNone(S.versao_no_ar(self.get(status, body)[0]))

    def test_asks_for_fresh_html(self):
        pedidos = []

        class Resp(io.BytesIO):
            status = 200
            headers = {}

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def urlopen(req, timeout):
            pedidos.append(req)
            return Resp(f'<meta name="dados-versao" content="{self.V}">'.encode())
        self.assertEqual(S.versao_no_ar(urlopen=urlopen), self.V)
        self.assertEqual(pedidos[0].get_header("Accept"), "text/html")
        self.assertEqual(pedidos[0].get_header("Cache-control"), "no-cache")

    def test_bad_bytes_are_unknown(self):
        self.assertIsNone(S.versao_no_ar(lambda url: (200, b"\xff\xfe<meta", {})))


class MainTest(GitTest):
    HOJE = date(2026, 12, 8)

    def snap(self, data=None, hoje=HOJE, pagina=pagina_ok):
        return S.coletar(fonte(FakeServer(data or dataset())), hoje.isoformat(), pagina)[0]

    def versao(self, data=None, hoje=HOJE) -> str:
        return B.versao(self.snap(data, hoje))

    def main(self, *argv, data=None, git=S._git, no_ar="em dia", hoje=HOJE, pagina=pagina_ok):
        no_ar = self.versao(data, hoje) if no_ar == "em dia" else no_ar
        f = fonte(FakeServer(data or dataset()))
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = S.main(["--dados", str(self.dados), *argv], fonte=f, git=git, no_ar=lambda: no_ar,
                          hoje=lambda: hoje, pagina=pagina)
        return code, out.getvalue(), err.getvalue()

    def gravado(self) -> dict:
        return json.loads((self.dados / S.ARQUIVO).read_text(encoding="utf-8"))

    def test_apply_then_no_change(self):
        code, out, _ = self.main("--apply")
        self.assertEqual((code, out.strip().splitlines()[-3]), (0, "gravado"))
        B.validar(self.gravado(), self.HOJE)
        code, out, _ = self.main("--apply")
        self.assertEqual((code, out.strip().splitlines()[-3]), (0, "sem mudança"))
        self.assertEqual(len(self.origin_log()), 2)
        self.assertEqual(self.origin_log()[0], "Arena, 20 rankings: publicação mais recente de 2026-12-04, "
                                               "conferida em 2026-12-08")

    def test_summary_lists_every_ranking(self):
        code, out, _ = self.main()
        self.assertEqual(code, 0)
        self.assertIn("publicacao mais recente: 2026-12-04\n", out)
        for rk in B.RANKINGS:
            self.assertIn(f"\n{rk.slug}: ", out)
        self.assertIn("agent-alignment: 2026-12-03, 5 modelos, 1º Modelo 1\n", out)
        self.assertIn("simulação: nada foi gravado", out)
        self.assertFalse((self.dados / S.ARQUIVO).exists())

    def test_new_check_day_without_new_data_is_written_and_deployed(self):
        self.main("--apply")
        dia2 = date(2026, 12, 9)
        code, out, _ = self.main("--apply", hoje=dia2, no_ar=self.versao())
        self.assertEqual((code, out.strip().splitlines()[-3:]), (0, ["gravado", f"no ar: versão {self.versao()}", "deploy"]))
        self.assertEqual(self.gravado()["verificado_em"], "2026-12-09")

    def test_alignment_failure_writes_with_a_warning(self):
        self.main("--apply")
        code, out, err = self.main("--apply", hoje=date(2026, 12, 9), pagina=pagina_falha, no_ar=None)
        self.assertEqual((code, err), (0, ""))
        linhas = out.strip().splitlines()
        self.assertIn("aviso: Alignment Index reaproveitado da publicação de 2026-12-03 (Alignment Index: Firecrawl "
                      "respondeu HTTP 402)", linhas)
        self.assertEqual(linhas[-3:], ["gravado", "no ar: não lida", "deploy"])
        self.assertEqual(self.gravado()["rankings"][B.ALINHAMENTO], self.snap()["rankings"][B.ALINHAMENTO])

    def test_alignment_failure_reads_the_published_snapshot_not_a_local_leftover(self):
        # O anterior é o do remoto: o --apply sincroniza o clone antes de ler o arquivo.
        self.main("--apply")
        lixo = self.gravado()
        lixo["rankings"][B.ALINHAMENTO]["publicacao"] = "2026-01-01"
        (self.dados / S.ARQUIVO).write_text(json.dumps(lixo), encoding="utf-8")
        code, out, _ = self.main("--apply", hoje=date(2026, 12, 9), pagina=pagina_falha)
        self.assertEqual(code, 0)
        self.assertIn("reaproveitado da publicação de 2026-12-03", out)

    def test_alignment_failure_on_the_first_run_fails(self):
        code, out, err = self.main("--apply", pagina=pagina_falha)
        self.assertEqual(code, 1)
        self.assertIn("sem snapshot anterior para reaproveitar", err)
        self.assertIsNone(self.origin_file())

    def test_alignment_html_option(self):
        arq = Path(self.tmp.name) / "al.html"
        arq.write_text(pagina_html(tabela(as_of="2026-12-02")), encoding="utf-8")
        f = fonte(FakeServer(dataset()))
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = S.main(["--dados", str(self.dados), "--alinhamento-html", str(arq)], fonte=f, pagina=pagina_falha,
                          hoje=lambda: self.HOJE)
        self.assertEqual(code, 0)
        self.assertIn("agent-alignment: 2026-12-02, 5 modelos", out.getvalue())
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err:
            code = S.main(["--dados", str(self.dados), "--alinhamento-html", str(arq) + ".nao"],
                          fonte=fonte(FakeServer(dataset())), hoje=lambda: self.HOJE)
        self.assertEqual(code, 1)

    def test_previous_snapshot_outside_utf8_is_ignored(self):
        # r2 do #273 (agy P4): arquivo do clone corrompido não estoura UnicodeDecodeError.
        self.dados.mkdir(parents=True, exist_ok=True)
        (self.dados / S.ARQUIVO).write_bytes(b"\xff\xfe{}")
        self.assertIsNone(S.anterior(self.dados))

    def test_alignment_html_option_fails_closed(self):
        # r1 do #273 (agy P3): com --alinhamento-html, arquivo ausente ou fora de UTF-8 falha a rodada, mesmo havendo
        # snapshot anterior para reaproveitar (o operador pediu aquele HTML).
        self.main("--apply")
        ruim = Path(self.tmp.name) / "ruim.html"
        ruim.write_bytes(b"\xff\xfe<html>")
        # r2 do #273 (agy P3): HTML legível mas sem a tabela (desafio da Cloudflare) também falha, sem reaproveitar.
        bloqueio = Path(self.tmp.name) / "bloqueio.html"
        bloqueio.write_text("<html><title>Just a moment...</title></html>", encoding="utf-8")
        antes = (self.dados / S.ARQUIVO).read_bytes()
        err = io.StringIO()
        with contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(err):
            code = S.main(["--dados", str(self.dados), "--apply", "--alinhamento-html", str(bloqueio)],
                          fonte=fonte(FakeServer(dataset())), no_ar=lambda: None, hoje=lambda: self.HOJE)
        self.assertEqual(code, 1)
        self.assertNotIn("reaproveitado", out.getvalue() + err.getvalue())
        self.assertEqual((self.dados / S.ARQUIVO).read_bytes(), antes)
        for arq in (Path(self.tmp.name) / "nao-existe.html", ruim):
            with self.subTest(arq=arq.name):
                err = io.StringIO()
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
                    code = S.main(["--dados", str(self.dados), "--apply", "--alinhamento-html", str(arq)],
                                  fonte=fonte(FakeServer(dataset())), no_ar=lambda: None, hoje=lambda: self.HOJE)
                self.assertEqual(code, 1)
                self.assertIn("--alinhamento-html:", err.getvalue())

    def test_deploy_when_written(self):
        code, out, _ = self.main("--apply", no_ar="b" * 64)
        self.assertEqual((code, out.strip().splitlines()[-3:]), (0, ["gravado", "no ar: versão " + "b" * 64, "deploy"]))

    def test_no_deploy_when_nothing_changed_and_the_page_is_current(self):
        self.main("--apply")
        code, out, _ = self.main("--apply")
        v = self.versao()
        self.assertEqual((code, out.strip().splitlines()[-3:]),
                         (0, ["sem mudança", f"no ar: versão {v}", f"sem deploy: a página no ar já tem a versão {v}"]))

    def test_deploy_when_nothing_changed_but_the_page_is_behind(self):
        def push_aceito_com_timeout(dados, *args):
            r = S._git(dados, *args)
            if args[0] == "push" and r.returncode == 0:
                return subprocess.CompletedProcess(args, 1, "", f"não terminou em {S.GIT_TIMEOUT}s")
            return r
        code, out, err = self.main("--apply", git=push_aceito_com_timeout, no_ar="b" * 64)
        self.assertEqual(code, 1)
        self.assertIn("git push falhou: não terminou", err)
        self.assertNotIn("deploy", out)
        code, out, _ = self.main("--apply", no_ar="b" * 64)
        self.assertEqual((code, out.strip().splitlines()[-3:]), (0, ["sem mudança", "no ar: versão " + "b" * 64, "deploy"]))

    def test_deploy_when_the_page_version_is_unknown(self):
        self.main("--apply")
        code, out, _ = self.main("--apply", no_ar=None)
        self.assertEqual(out.strip().splitlines()[-2:], ["no ar: não lida", "deploy"])

    def test_written_file_is_what_the_version_hashes(self):
        self.main("--apply")
        self.assertEqual(hashlib.sha256((self.dados / S.ARQUIVO).read_bytes()).hexdigest(), self.versao())

    def test_dry_run_does_not_read_the_page_nor_sync(self):
        def nunca(*a):
            raise AssertionError("a simulação não lê a página no ar nem mexe no clone")
        with contextlib.redirect_stdout(io.StringIO()):
            code = S.main(["--dados", str(self.dados)], fonte=fonte(FakeServer(dataset())), no_ar=nunca, git=nunca,
                          pagina=pagina_ok, hoje=lambda: self.HOJE)
        self.assertEqual(code, 0)

    def test_invalid_source_writes_nothing(self):
        d = dataset()
        d[("webdev", "overall")][0]["rating_upper"] = 0.0  # nota fora do intervalo
        code, out, err = self.main("--apply", data=d)
        self.assertEqual(code, 1)
        self.assertIn("nota fora do intervalo", err)
        self.assertNotIn("gravado", out)
        self.assertIsNone(self.origin_file())

    def test_failed_source_keeps_the_last_check_date(self):
        self.main("--apply")
        d = dataset()
        d[("webdev", "overall")][0]["rating_upper"] = 0.0
        code, _, _ = self.main("--apply", data=d, hoje=date(2026, 12, 9))
        self.assertEqual(code, 1)
        self.assertEqual(self.gravado()["verificado_em"], "2026-12-08")

    def test_serialization_is_stable(self):
        snap = self.snap()
        self.assertEqual(S.serializar(snap), S.serializar(json.loads(S.serializar(snap))))
        self.assertTrue(S.serializar(snap).endswith("}\n"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
