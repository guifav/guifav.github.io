"""Testes do disparo_engajamento_sync.py (#252). Rodar em blog-src/: python3 -m unittest scripts.test_disparo_engajamento_sync"""
from __future__ import annotations

import copy
import io
import json
import os
import sqlite3
import sys
import unittest
import urllib.parse
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import conversoes_sync as CS  # noqa: E402
import disparo_engajamento_sync as E  # noqa: E402
import twenty_sync as TS  # noqa: E402
from twenty_sync import SyncError  # noqa: E402

MIGRATIONS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "workers", "admin", "migrations")
ENV = {"CLOUDFLARE_API_TOKEN": "t", "CLOUDFLARE_ACCOUNT_ID": "a", "D1_DATABASE_ID": "d", "TWENTY_API_KEY": "k",
       "TWENTY_LOCAL_URL": "http://twenty.local"}
T0 = datetime(2026, 12, 1, 17, 47, 0, tzinfo=timezone.utc)
B1 = "92aa9b2d-198c-423b-a15e-e59f3d0bb79d"
B2 = "11111111-2222-3333-4444-555555555555"


def st(dt: datetime) -> str:
    return CS.stamp(dt)


def ev(i, signal, email="a@corp.com", *, s=0.0, ref="em-1", campanha=B1, link=None, ua=None, context="site"):
    dt = T0 + timedelta(seconds=s)
    return {"id": f"e{i}", "context": context, "email": email, "signal": signal, "ref": ref, "occurred_at": st(dt),
            "recorded_at": st(dt), "link": link, "campanha": campanha, "ua_classe": ua, "_dt": dt}


class Fake:
    """D1 (SQLite com as migrações reais) + Twenty REST/metadata com estado + Resend."""

    def __init__(self, people=(), disparos=(), links=(), fields=None, broadcasts=(), emails=None):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        for n in sorted(x for x in os.listdir(MIGRATIONS) if x.endswith(".sql")):
            with open(os.path.join(MIGRATIONS, n), encoding="utf-8") as fh:
                self.db.executescript(fh.read())
        self.people = {p["id"]: copy.deepcopy(p) for p in people}
        self.disparos = {d["id"]: copy.deepcopy(d) for d in disparos}
        self.links = {l["id"]: copy.deepcopy(l) for l in links}
        self.fields = fields if fields is not None else {n: {} for n, _ in E.OBJETOS}
        self.broadcasts = list(broadcasts)
        self.emails = emails or {}
        self.lista_emails: list[dict] = []
        self.antes_insert = None
        self.respostas_429 = 0
        self.calls: list[tuple[str, str, object]] = []
        self.fail: dict = {}
        self.extra_list_page: dict = {}

    def close(self):
        self.db.close()

    def add_event(self, e: dict):
        self.db.execute(
            "INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at, link, campanha, ua_classe) "
            "VALUES (?,?,?,?,'resend',?,?,?,?,?,?)",
            (e["id"], e["context"], e["email"], e["signal"], e["ref"], e["occurred_at"], e["recorded_at"], e["link"],
             e["campanha"], e["ua_classe"]))
        self.db.commit()

    def writes(self):
        return [c for c in self.calls if c[0] in ("PATCH",) or (c[0] == "POST" and "createOneField" in json.dumps(c[2]))
                or (c[0] == "D1" and str(c[1]).lstrip().upper().startswith(("UPDATE", "INSERT", "DELETE")))]

    def _list(self, plural, store, query):
        q = urllib.parse.parse_qs(query)
        if plural in self.fail:
            return 200, self.fail[plural]
        items = sorted(store.values(), key=lambda x: x["id"])
        items = [x for x in items if not x.get("deletedAt")]
        if plural == "destinatariosDisparo" and q.get("depth") == ["1"]:
            items = [{**x, "pessoa": copy.deepcopy(self.people.get(x["pessoaId"]))} for x in items]
        limit = int(q["limit"][0])
        after = q.get("starting_after", [""])[0]
        start = 0 if not after else int(after)
        page = items[start:start + limit]
        nxt = start + limit
        return 200, {"data": {plural: copy.deepcopy(page)}, "totalCount": len(items),
                     "pageInfo": {"hasNextPage": nxt < len(items), "endCursor": str(nxt) if nxt < len(items) else None}}

    def __call__(self, method, url, headers, body):
        u = urllib.parse.urlparse(url)
        data = json.loads(body) if body else None
        if "api.cloudflare.com" in url:
            self.calls.append(("D1", data["sql"], data.get("params")))
            if "d1_ruim" in self.fail:
                return 200, self.fail["d1_ruim"]
            if self.antes_insert and data["sql"].lstrip().upper().startswith("INSERT"):
                self.antes_insert(self)
            cur = self.db.execute(data["sql"], data.get("params") or [])
            rows = [dict(r) for r in cur.fetchall()]
            self.db.commit()
            return 200, {"success": True, "result": [{"results": rows}]}
        if "api.resend.com" in url:
            self.calls.append(("RESEND", u.path, None))
            if self.respostas_429 > 0:
                self.respostas_429 -= 1
                return 429, {}
            if u.path == "/broadcasts":
                if "has_more" in self.fail and self.fail["has_more"] is None:
                    return 200, {"object": "list", "data": [{"id": b["id"], "status": b["status"]} for b in self.broadcasts]}
                return 200, {"object": "list", "has_more": self.fail.get("has_more", False),
                             "data": [{"id": b["id"], "status": b["status"]} for b in self.broadcasts]}
            if u.path.startswith("/broadcasts/"):
                bid = u.path.rsplit("/", 1)[1]
                b = next(x for x in self.broadcasts if x["id"] == bid)
                return 200, {**b, "id": self.fail.get("detail_id", b["id"])}
            if u.path == "/emails":
                q = urllib.parse.parse_qs(u.query)
                if "lista_ruim" in self.fail:
                    return 200, self.fail["lista_ruim"]
                lista = self.lista_emails
                after = q.get("after", [None])[0]
                ini = 0 if after is None else next(i for i, m in enumerate(lista) if m["id"] == after) + 1
                if self.fail.get("sem_progresso") and after is not None:
                    ini -= 1
                lim = int(q["limit"][0])
                pag = lista[ini:ini + lim]
                return 200, {"object": "list", "has_more": ini + lim < len(lista), "data": copy.deepcopy(pag)}
            if u.path.startswith("/emails/"):
                eid = urllib.parse.unquote(u.path.rsplit("/", 1)[1])
                return 200, self.emails[eid]
            return 404, {}
        self.calls.append((method, u.path + ("?" + u.query if u.query else ""), data))
        if u.path == "/metadata":
            q = data["query"]
            if "createOneField" in q:
                f = data["variables"]["input"]["field"]
                obj = next(n for n, _ in E.OBJETOS if f"obj-{n}" == f["objectMetadataId"])
                node = {"id": f"f-{f['name']}", "name": f["name"], "type": f["type"], "options": f.get("options")}
                self.fields[obj][f["name"]] = node
                return 200, {"data": {"createOneField": node}}
            nodes = [{"node": {"id": f"obj-{n}", "nameSingular": n,
                               "fields": {"edges": [{"node": v} for v in self.fields[n].values()]}}} for n, _ in E.OBJETOS]
            return 200, {"data": {"objects": {"edges": nodes}}}
        parts = u.path.split("/")
        plural = parts[2]
        store = {"people": self.people, "disparos": self.disparos, "destinatariosDisparo": self.links}[plural]
        if method == "GET":
            return self._list(plural, store, u.query)
        if method == "PATCH":
            rid = parts[3]
            for k in data:
                obj = {"people": "person", "disparos": "disparo", "destinatariosDisparo": "destinatarioDisparo"}[plural]
                if k not in self.fields[obj]:
                    return 400, {"error": "campo inexistente"}
            store[rid].update(copy.deepcopy(data))
            return 200, {"data": {}}
        return 404, {}


def pessoa(pid, primario, *extra, **kw):
    return {"id": pid, "emails": {"primaryEmail": primario, "additionalEmails": list(extra)}, "deletedAt": None, **kw}


def disparo(did, camp=B1, estado="ENVIADO", **kw):
    return {"id": did, "estado": estado, "resendRascunhoId": camp, "deletedAt": None, "createdAt": "2026-11-29T12:00:00.000Z", **kw}


def lig(lid, did, pid):
    return {"id": lid, "disparoId": did, "pessoaId": pid, "deletedAt": None}


def clients(fake):
    return TS.Clients(ENV, fake, sleep=lambda s: None)


class EngajamentoTest(unittest.TestCase):
    def test_precedencia_dos_status(self):
        ent = ev(0, "email_entregue")
        ab = ev(1, "email_aberto", s=3600)
        cl = ev(2, "email_clicado", s=3700, link="https://guifav.dev/")
        casos = [
            ([], "SEM_REGISTRO"),
            ([ent], "ENTREGUE"),
            ([ent, ab], "ABRIU"),
            ([ent, ab, cl], "CLICOU"),
            ([ent, ab, cl, ev(3, "email_respondido", s=4000)], "RESPONDEU"),
            ([ent, ab, cl, ev(3, "email_respondido", s=4000), ev(4, "email_bounce", s=5)], "DEVOLVIDO"),
            ([ent, ab, cl, ev(4, "email_bounce", s=5), ev(5, "email_spam", s=9000)], "SPAM"),
        ]
        for envio, esperado in casos:
            self.assertEqual(E.engajamento_do_envio(envio, envio)["status"], esperado, esperado)
        desc = ev(6, "email_descadastro", s=7200, ref="topico", campanha=None)
        r = E.engajamento_do_envio([ent, ab, cl], [ent, ab, cl, desc])
        self.assertEqual(r["status"], "DESCADASTROU")
        # Spam vence descadastro; descadastro vence devolução.
        self.assertEqual(E.engajamento_do_envio([ent, ev(5, "email_spam", s=99)], [ent, desc])["status"], "SPAM")
        self.assertEqual(E.engajamento_do_envio([ent, ev(4, "email_bounce", s=5)], [ent, desc])["status"], "DESCADASTROU")

    def test_janela_do_descadastro(self):
        ent = ev(0, "email_entregue")
        def com(segundos):
            d = ev(6, "email_descadastro", s=segundos, ref="conta", campanha=None)
            return E.engajamento_do_envio([ent], [ent, d])["status"]
        self.assertEqual(com(0), "DESCADASTROU")
        self.assertEqual(com(7 * 86400), "DESCADASTROU")
        self.assertEqual(com(7 * 86400 + 0.001), "ENTREGUE")
        self.assertEqual(com(-1), "ENTREGUE")
        # Sem entrega não há como atribuir o descadastro ao envio.
        d = ev(6, "email_descadastro", s=10, ref="conta", campanha=None)
        self.assertEqual(E.engajamento_do_envio([], [d])["status"], "SEM_REGISTRO")
        # Reinscrição não é descadastro.
        r = ev(7, "email_reinscricao", s=10, ref="conta", campanha=None)
        self.assertEqual(E.engajamento_do_envio([ent], [ent, r])["status"], "ENTREGUE")

    def test_filtro_humano_igual_ao_da_regua(self):
        ent = ev(0, "email_entregue")
        maq = ev(1, "email_aberto", s=1)            # 1 s depois da entrega: máquina
        rajada = [ev(10 + i, "email_clicado", s=30 + i * 0.1, link=f"https://guifav.dev/{i}") for i in range(3)]
        r = E.engajamento_do_envio([ent, maq] + rajada, [ent, maq] + rajada)
        self.assertEqual((r["status"], r["cliquesHumanos"], r["primeiraAbertura"], r["linksClicados"]), ("ENTREGUE", 0, None, ""))
        self.assertTrue(r["abriu_bruto"] and r["clicou_bruto"] and r["entregue"])
        # Clique humano sem abertura registrada: primeira interação = o clique; destinos distintos, ordenados.
        c1 = ev(20, "email_clicado", s=7200, link="https://guifav.dev/ferramentas/")
        c2 = ev(21, "email_clicado", s=7210, link="https://guifav.dev/ferramentas/")
        c3 = ev(22, "email_clicado", s=7230, link=None)
        r = E.engajamento_do_envio([ent, c1, c2, c3], [])
        self.assertEqual(r["status"], "CLICOU")
        self.assertEqual(r["cliquesHumanos"], 3)
        self.assertEqual(r["primeiraAbertura"], c1["_dt"])
        self.assertEqual(r["linksClicados"], "(sem destino), https://guifav.dev/ferramentas/")
        # Abertura humana mais cedo que o clique vira a primeira interação.
        ab = ev(23, "email_aberto", s=3600)
        self.assertEqual(E.engajamento_do_envio([ent, ab, c1], [])["primeiraAbertura"], ab["_dt"])
        # Clique de scanner pela classe do navegador.
        sc = ev(24, "email_clicado", s=9000, ua="scanner")
        self.assertEqual(E.engajamento_do_envio([ent, sc], [])["status"], "ENTREGUE")

    def test_links_clicados_no_limite_nao_corta(self):
        link = "https://guifav.dev/" + "y" * (E.LINKS_MAX - len("https://guifav.dev/"))
        r = E.engajamento_do_envio([ev(1, "email_clicado", s=500, link=link)], [])
        self.assertEqual(r["linksClicados"], link)
        self.assertEqual(len(link), E.LINKS_MAX)

    def test_links_clicados_cortado(self):
        cl = [ev(i, "email_clicado", s=100 + i * 10, link="https://guifav.dev/" + "x" * 300 + str(i)) for i in range(10)]
        r = E.engajamento_do_envio(cl, [])
        self.assertEqual(len(r["linksClicados"]), E.LINKS_MAX)
        self.assertTrue(r["linksClicados"].endswith("…"))

    def test_email_invalido_e_ultimo_engajamento(self):
        b = ev(1, "email_bounce", s=10)
        def por(*evs):
            out = {}
            for e in evs:
                out.setdefault(e["email"], []).append(e)
            return out
        self.assertEqual(E.email_invalido("a@corp.com", por(b)), b["_dt"])
        self.assertIsNone(E.email_invalido("a@corp.com", por(b, ev(2, "email_entregue", s=11, ref="em-2"))))
        self.assertEqual(E.email_invalido("a@corp.com", por(ev(2, "email_entregue", s=9, ref="em-2"), b)), b["_dt"])
        self.assertIsNone(E.email_invalido("outro@corp.com", por(b)))
        self.assertIsNone(E.email_invalido("a@corp.com", por(ev(2, "email_entregue", s=9))))
        # #259: entrega da PRÓPRIA mensagem devolvida (devolução assíncrona; a carga histórica data a devolução na criação
        # do email, antes da entrega) não desfaz; entrega posterior de outra mensagem desfaz.
        mesma = ev(5, "email_entregue", s=70)  # ref em-1, o mesmo da devolução b
        self.assertEqual(E.email_invalido("a@corp.com", por(b, mesma)), b["_dt"])
        outra = ev(6, "email_entregue", s=70, ref="em-2")
        self.assertIsNone(E.email_invalido("a@corp.com", por(b, mesma, outra)))
        # Entrega sem ref (fora do formato do webhook) não prova que é outra mensagem: não desfaz.
        for ref in (None, ""):
            self.assertEqual(E.email_invalido("a@corp.com", por(b, ev(7, "email_entregue", s=80, ref=ref))), b["_dt"], ref)
        # Entrega no mesmo instante não desfaz; vale a devolução mais recente (devolução, entrega, nova devolução).
        self.assertEqual(E.email_invalido("a@corp.com", por(b, ev(2, "email_entregue", s=10, ref="em-2"))), b["_dt"])
        b2 = ev(3, "email_bounce", s=30, ref="em-3")
        self.assertEqual(E.email_invalido("a@corp.com", por(b, ev(2, "email_entregue", s=20, ref="em-2"), b2)), b2["_dt"])
        # A entrega posterior que desfaz não pode ser de nenhuma das mensagens devolvidas (nem da mais antiga).
        self.assertEqual(E.email_invalido("a@corp.com", por(b, b2, ev(4, "email_entregue", s=40))), b2["_dt"])
        # Último engajamento humano entre todos os emails da Pessoa; máquina e robô não contam; resposta conta.
        evs = por(ev(0, "email_entregue"), ev(1, "email_aberto", s=1),
                  ev(2, "email_aberto", s=500, email="b@corp.com", ref="em-2"),
                  ev(3, "email_respondido", s=900, email="c@corp.com", ref="em-3"))
        self.assertEqual(E.ultimo_engajamento(["a@corp.com"], evs), None)
        self.assertEqual(E.ultimo_engajamento(["a@corp.com", "b@corp.com"], evs), T0 + timedelta(seconds=500))
        self.assertEqual(E.ultimo_engajamento(["b@corp.com", "c@corp.com"], evs), T0 + timedelta(seconds=900))


class RunTest(unittest.TestCase):
    def setUp(self):
        self.f = Fake(
            people=[pessoa("p1", "a@corp.com"), pessoa("p2", "b@corp.com", "b2@corp.com"), pessoa("p3", "c@corp.com"),
                    pessoa("p4", "d@corp.com", deletedAt="2026-12-01T00:00:00.000Z")],
            disparos=[disparo("d1"), disparo("d2", camp=B2), disparo("d3", camp=None, estado="RASCUNHO"), disparo("d4", estado="MONTANDO"),
                      disparo("d5", camp="não-uuid", estado="MONTANDO")],
            links=[lig("l1", "d1", "p1"), lig("l2", "d1", "p2"), lig("l3", "d2", "p1"), lig("l4", "d4", "p3"),
                   lig("l5", "d1", "p4")],
        )
        for e in [ev(0, "email_entregue"), ev(1, "email_aberto", s=3600),
                  ev(2, "email_clicado", s=3700, link="https://guifav.dev/ferramentas/"),
                  ev(3, "email_entregue", email="b2@corp.com", ref="em-2"), ev(4, "email_aberto", email="b2@corp.com", ref="em-2", s=1),
                  ev(5, "email_entregue", ref="em-3", campanha=B2), ev(6, "email_bounce", email="c@corp.com", ref="em-4", campanha=None)]:
            self.f.add_event({k: v for k, v in e.items() if k != "_dt"})

    def tearDown(self):
        self.f.close()

    def test_simulacao_nao_grava_e_conta(self):
        out = io.StringIO()
        n = E.run(clients(self.f), out=out)
        self.assertEqual(self.f.writes(), [])
        self.assertEqual((n["disparos_enviados"], n["destinatarios"]), (2, 3))
        self.assertEqual(n["emails_invalidos"], 1)
        self.assertIn("simulação", out.getvalue())
        self.assertNotIn("@", out.getvalue())

    def test_apply_cria_campos_grava_e_segunda_rodada_nao_escreve(self):
        E.run(clients(self.f), apply=True, out=io.StringIO())
        f = self.f
        self.assertEqual(set(f.fields["person"]), set(E.PERSON_FIELDS))
        self.assertEqual(set(f.fields["disparo"]), set(E.DISPARO_FIELDS))
        self.assertEqual(set(f.fields["destinatarioDisparo"]), set(E.DEST_FIELDS))
        self.assertEqual(f.links["l1"]["engajamento"], "CLICOU")
        self.assertEqual(f.links["l1"]["cliquesHumanos"], 1)
        self.assertEqual(f.links["l1"]["linksClicados"], "https://guifav.dev/ferramentas/")
        self.assertEqual(f.links["l1"]["primeiraAbertura"], st(T0 + timedelta(seconds=3600)))
        self.assertEqual(f.links["l2"]["engajamento"], "ENTREGUE")  # abertura de máquina no email adicional
        self.assertEqual(f.links["l3"]["engajamento"], "ENTREGUE")
        self.assertNotIn("engajamento", f.links["l4"])  # disparo MONTANDO
        self.assertNotIn("engajamento", f.links["l5"])  # pessoa na lixeira
        d1 = f.disparos["d1"]
        self.assertEqual({k: d1[k] for k, _ in E.DISPARO_TOTAIS}, {
            "engEntregues": 2, "engAbriramBruto": 2, "engAbriram": 1, "engClicaramBruto": 1, "engClicaram": 1,
            "engResponderam": 0, "engDevolvidos": 0, "engDescadastraram": 0, "engSpam": 0})
        self.assertNotIn("engEntregues", f.disparos["d3"])
        self.assertEqual((f.people["p1"]["disparosEngajados"], f.people["p2"]["disparosEngajados"]), ("1 de 2", "0 de 1"))
        self.assertEqual(f.people["p1"]["emailUltimoEngajamento"], st(T0 + timedelta(seconds=3700)))
        self.assertIs(f.people["p3"]["emailInvalido"], True)
        self.assertIn("2026-12-01", f.people["p3"]["emailInvalidoDetalhe"])
        self.assertNotIn("emailInvalido", f.people["p1"])  # já falso por padrão: não escreve
        f.calls.clear()
        n = E.run(clients(f), apply=True, out=io.StringIO())
        self.assertEqual(f.writes(), [])
        self.assertEqual((n["destinatarios_atualizados"], n["disparos_atualizados"], n["pessoas_atualizadas"]), (0, 0, 0))

    def test_resposta_sem_abertura_conta_como_engajamento(self):
        # Linha real como o Email Worker do #253 grava (origem `resposta`, sem ref); a origem só entra no CHECK com a 0021,
        # então o teste desliga o CHECK para inserir e o sync lê pela consulta real.
        self.f.db.execute("PRAGMA ignore_check_constraints = ON")
        self.f.db.execute(
            "INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at, campanha, mensagem) "
            "VALUES ('rp:1', 'site', 'b@corp.com', 'email_respondido', 'resposta', NULL, ?, ?, ?, '<m@ses>')",
            (st(T0 + timedelta(hours=2)), st(T0 + timedelta(hours=2)), B1))
        self.f.db.execute("PRAGMA ignore_check_constraints = OFF")
        self.f.db.commit()
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.people["p2"]["emailUltimoEngajamento"], st(T0 + timedelta(hours=2)))
        self.assertEqual(self.f.links["l2"]["engajamento"], "RESPONDEU")
        self.assertEqual(self.f.people["p2"]["disparosEngajados"], "1 de 1")
        self.assertEqual(self.f.disparos["d1"]["engResponderam"], 1)

    def test_resposta_do_curso_nao_alimenta_disparo_nem_ultimo_engajamento_da_pessoa(self):
        self.f.db.execute(
            "INSERT INTO engagement_events (id, context, email, signal, source, occurred_at, recorded_at, campanha, mensagem) "
            "VALUES ('rp:curso', 'curso:chatgpt-no-dia-a-dia', 'b@corp.com', 'email_respondido', 'resposta', ?, ?, ?, '<c@ses>')",
            (st(T0), st(T0), B1))
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertIsNone(self.f.people["p2"].get("emailUltimoEngajamento"))
        self.assertEqual(self.f.links["l2"]["engajamento"], "ENTREGUE")
        self.assertEqual(self.f.people["p2"]["disparosEngajados"], "0 de 1")
        self.assertEqual(self.f.disparos["d1"]["engResponderam"], 0)

    def test_troca_do_email_principal_desmarca(self):
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertIs(self.f.people["p3"]["emailInvalido"], True)
        self.f.people["p3"]["emails"] = {"primaryEmail": "c.novo@corp.com", "additionalEmails": ["c@corp.com"]}
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertIs(self.f.people["p3"]["emailInvalido"], False)
        self.assertEqual(self.f.people["p3"]["emailInvalidoDetalhe"], "")
        # Entrega posterior no mesmo endereço também desmarca.
        self.f.people["p3"]["emails"] = {"primaryEmail": "c@corp.com", "additionalEmails": []}
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertIs(self.f.people["p3"]["emailInvalido"], True)
        e = ev(9, "email_entregue", email="c@corp.com", ref="em-9", s=50)
        self.f.add_event({k: v for k, v in e.items() if k != "_dt"})
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertIs(self.f.people["p3"]["emailInvalido"], False)

    def test_troca_do_principal_sem_manter_o_antigo_preserva_o_historico(self):
        E.run(clients(self.f), apply=True, out=io.StringIO())
        antes_l1, antes_d1 = dict(self.f.links["l1"]), dict(self.f.disparos["d1"])
        self.assertEqual(antes_l1["emailsEnvio"], "a@corp.com")
        self.assertEqual(self.f.links["l2"]["emailsEnvio"], "b2@corp.com")
        self.f.people["p1"]["emails"] = {"primaryEmail": "a.novo@corp.com", "additionalEmails": None}
        n = E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.links["l1"], antes_l1)
        self.assertEqual({k: self.f.disparos["d1"][k] for k, _ in E.DISPARO_TOTAIS}, {k: antes_d1[k] for k, _ in E.DISPARO_TOTAIS})
        self.assertEqual(self.f.people["p1"]["disparosEngajados"], "1 de 2")
        self.assertEqual(n["destinatarios_atualizados"], 0)
        # O histórico só cresce: sem eventos do endereço antigo nesta leitura, ele continua gravado.
        self.f.db.execute("DELETE FROM engagement_events WHERE email = 'a@corp.com' AND ref = 'em-3'")
        self.f.db.commit()
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.links["l3"]["emailsEnvio"], "a@corp.com")
        # Último engajamento usa também os endereços do histórico: abertura nova no endereço antigo avança a data.
        e = ev(41, "email_aberto", ref="em-1", s=200000)
        self.f.add_event({k: v for k, v in e.items() if k != "_dt"})
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.people["p1"]["emailUltimoEngajamento"], st(T0 + timedelta(seconds=200000)))
        # Valor editado à mão com lixo: só os endereços válidos contam, e o campo é reescrito limpo.
        self.f.links["l1"]["emailsEnvio"] = "lixo, a@corp.com,  "
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual((self.f.links["l1"]["emailsEnvio"], self.f.links["l1"]["engajamento"]), ("a@corp.com", "CLICOU"))

    def test_repetida_de_menor_id_herda_o_historico_do_par(self):
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.links["l1"]["emailsEnvio"], "a@corp.com")
        # Ligação repetida nova, com id menor, e troca do principal sem manter o antigo; abertura nova no antigo.
        self.f.links["l0"] = {**lig("l0", "d1", "p1"), "emailsEnvio": "outro@corp.com"}  # a união dos dois é que vale
        self.f.people["p1"]["emails"] = {"primaryEmail": "a.novo@corp.com", "additionalEmails": None}
        e = ev(50, "email_aberto", ref="em-1", s=300000)
        self.f.add_event({k: v for k, v in e.items() if k != "_dt"})
        n = E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(n["ligacoes_repetidas"], 1)
        self.assertEqual((self.f.links["l0"]["engajamento"], self.f.links["l0"]["emailsEnvio"]), ("CLICOU", "a@corp.com, outro@corp.com"))
        self.assertEqual((self.f.disparos["d1"]["engEntregues"], self.f.disparos["d1"]["engAbriram"]), (2, 1))
        self.assertEqual(self.f.people["p1"]["disparosEngajados"], "1 de 2")
        self.assertEqual(self.f.people["p1"]["emailUltimoEngajamento"], st(T0 + timedelta(seconds=300000)))

    def test_repetidas_recebem_os_mesmos_valores_e_sobrevivem_a_remocao_da_canonica(self):
        self.f.links["l9"] = lig("l9", "d1", "p1")
        E.run(clients(self.f), apply=True, out=io.StringIO())
        campos = ("engajamento", "primeiraAbertura", "cliquesHumanos", "linksClicados", "respondeu", "emailsEnvio")
        self.assertEqual({k: self.f.links["l9"].get(k) for k in campos}, {k: self.f.links["l1"].get(k) for k in campos})
        self.assertEqual(self.f.links["l9"]["engajamento"], "CLICOU")
        self.f.calls.clear()
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.writes(), [])
        # A canônica (l1) vai para a lixeira e o principal muda: l9 já tem histórico e valores.
        self.f.links["l1"]["deletedAt"] = "2026-12-03T00:00:00.000Z"
        self.f.people["p1"]["emails"] = {"primaryEmail": "a.novo@corp.com", "additionalEmails": None}
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.links["l9"]["engajamento"], "CLICOU")
        self.assertEqual(self.f.disparos["d1"]["engAbriram"], 1)
        self.assertEqual(self.f.people["p1"]["disparosEngajados"], "1 de 2")
        # Depois do congelamento também.
        self.f.db.execute("DELETE FROM engagement_events")
        self.f.db.commit()
        E.run(clients(self.f), apply=True, out=io.StringIO(), agora=datetime(2027, 12, 10, tzinfo=timezone.utc))
        self.assertEqual(self.f.people["p1"]["disparosEngajados"], "1 de 2")

    def test_disparo_sem_campo_estado_para(self):
        self.f.disparos["d1"].pop("estado")
        with self.assertRaises(SyncError):
            E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.writes(), [])

    def test_pessoa_sem_disparo_e_congelado_com_repetidas(self):
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.people["p3"].get("disparosEngajados", ""), "")  # p3 só está num disparo MONTANDO
        # Congelado: engajou se qualquer ligação do par tinha abertura ou resposta.
        self.f.links["l9"] = {**lig("l9", "d1", "p2"), "respondeu": True}  # a repetida (id maior) é que tinha a resposta
        self.f.db.execute("DELETE FROM engagement_events")
        self.f.db.commit()
        E.run(clients(self.f), apply=True, out=io.StringIO(), agora=datetime(2027, 12, 10, tzinfo=timezone.utc))
        self.assertEqual(self.f.people["p2"]["disparosEngajados"], "1 de 1")
        # Disparo congelado continua alimentando o último engajamento pelos emails do envio (endereço que saiu da Pessoa).
        self.f.people["p1"]["emails"] = {"primaryEmail": "a.novo@corp.com", "additionalEmails": None}
        e = ev(60, "email_aberto", ref="em-77", campanha=None, s=86400 * 300)
        self.f.add_event({k: v for k, v in e.items() if k != "_dt"})
        E.run(clients(self.f), apply=True, out=io.StringIO(), agora=datetime(2027, 12, 10, tzinfo=timezone.utc))
        self.assertEqual(self.f.people["p1"]["emailUltimoEngajamento"], st(T0 + timedelta(days=300)))

    def test_disparo_enviado_sem_broadcast_valido_para_sem_escrever(self):
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.people["p1"]["disparosEngajados"], "1 de 2")
        for camp in (None, "", "não-uuid"):
            self.f.disparos["d2"]["resendRascunhoId"] = camp
            self.f.calls.clear()
            with self.assertRaises(SyncError, msg=str(camp)):
                E.run(clients(self.f), apply=True, out=io.StringIO())
            self.assertEqual(self.f.writes(), [])
        self.assertEqual(self.f.people["p1"]["disparosEngajados"], "1 de 2")
        # UUID em maiúsculas é normalizado e aceito.
        self.f.disparos["d2"]["resendRascunhoId"] = B2.upper()
        E.run(clients(self.f), apply=True, out=io.StringIO())

    def test_disparo_enviado_sem_data_de_criacao_para(self):
        self.f.disparos["d1"]["createdAt"] = None
        with self.assertRaises(SyncError):
            E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.writes(), [])

    def test_retencao_nao_regride_o_que_ja_foi_gravado(self):
        # Rodada com tudo no registro; depois a retenção de 365 dias apaga os eventos e o disparo envelhece.
        agora = datetime(2026, 12, 3, tzinfo=timezone.utc)
        E.run(clients(self.f), apply=True, out=io.StringIO(), agora=agora)
        antes_l1, antes_d1 = dict(self.f.links["l1"]), dict(self.f.disparos["d1"])
        antes_p1, antes_p3 = dict(self.f.people["p1"]), dict(self.f.people["p3"])
        self.assertEqual((antes_l1["engajamento"], antes_p3["emailInvalido"]), ("CLICOU", True))
        self.f.db.execute("DELETE FROM engagement_events")
        self.f.db.commit()
        depois = datetime(2027, 12, 10, tzinfo=timezone.utc)  # 376 dias depois da criação dos disparos
        n = E.run(clients(self.f), apply=True, out=io.StringIO(), agora=depois)
        self.assertEqual(n["disparos_congelados"], 2)
        self.assertEqual(self.f.links["l1"], antes_l1)
        self.assertEqual(self.f.disparos["d1"], antes_d1)
        self.assertEqual(self.f.people["p1"]["disparosEngajados"], antes_p1["disparosEngajados"])
        self.assertEqual(self.f.people["p1"]["emailUltimoEngajamento"], antes_p1["emailUltimoEngajamento"])
        self.assertIs(self.f.people["p3"]["emailInvalido"], True)
        # Disparo com exatamente CONGELA_DIAS ainda é recalculado (fronteira); um segundo a mais congela.
        criado = E.H.parse_iso_dt(self.f.disparos["d1"]["createdAt"])
        for delta, congelados in ((timedelta(days=E.CONGELA_DIAS), 0), (timedelta(days=E.CONGELA_DIAS, seconds=1), 2)):
            n = E.run(clients(self.f), out=io.StringIO(), agora=criado + delta)
            self.assertEqual(n["disparos_congelados"], congelados, delta)
        # Sem a devolução no registro, a marca só sai com prova: entrega ao principal a partir do dia seguinte.
        e = ev(9, "email_entregue", email="c@corp.com", ref="em-9", s=3600 * 5)  # mesmo dia (UTC) da devolução: não prova
        self.f.add_event({k: v for k, v in e.items() if k != "_dt"})
        E.run(clients(self.f), apply=True, out=io.StringIO(), agora=depois)
        self.assertIs(self.f.people["p3"]["emailInvalido"], True)
        e = ev(10, "email_entregue", email="c@corp.com", ref="em-10", s=86400 * 2)
        self.f.add_event({k: v for k, v in e.items() if k != "_dt"})
        E.run(clients(self.f), apply=True, out=io.StringIO(), agora=depois)
        self.assertIs(self.f.people["p3"]["emailInvalido"], False)
        # Fronteira: entrega às 23:59:59.999 do dia do detalhe não prova; à 00:00 do dia seguinte prova.
        dia = "2026-12-01"
        evs = {"c@corp.com": [{"id": "x", "signal": "email_entregue", "_dt": datetime(2026, 12, 1, 23, 59, 59, 999000, tzinfo=timezone.utc)}]}
        detalhe = f"Devolução definitiva em {dia} no email principal c@corp.com"
        self.assertTrue(E.manter_invalido(detalhe, "c@corp.com", evs))
        evs["c@corp.com"][0]["_dt"] = datetime(2026, 12, 2, tzinfo=timezone.utc)
        self.assertFalse(E.manter_invalido(detalhe, "c@corp.com", evs))
        for ruim in ("Devolução definitiva em 2026-02-30 no email principal c@corp.com", detalhe + "\n", None, 7):
            self.assertFalse(E.manter_invalido(ruim, "c@corp.com", {}), ruim)
        self.assertTrue(E.manter_invalido(detalhe, "c@corp.com", {}))
        # Detalhe fora do formato não sustenta a marca.
        self.f.people["p3"].update(emailInvalido=True, emailInvalidoDetalhe="marcado à mão")
        E.run(clients(self.f), apply=True, out=io.StringIO(), agora=depois)
        self.assertIs(self.f.people["p3"]["emailInvalido"], False)

    def test_resposta_com_spam_sem_abertura_sobrevive_ao_congelamento(self):
        self.f.db.execute(
            "INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at, campanha) "
            "VALUES ('sp1', 'site', 'b@corp.com', 'email_spam', 'resend', 'em-5', ?, ?, ?)", (st(T0), st(T0), B1))
        orig = E.ler_eventos
        resposta = ev(30, "email_respondido", email="b@corp.com", ref="em-5", s=600)
        E.ler_eventos = lambda c: orig(c) + [resposta]
        try:
            agora = datetime(2026, 12, 3, tzinfo=timezone.utc)
            E.run(clients(self.f), apply=True, out=io.StringIO(), agora=agora)
        finally:
            E.ler_eventos = orig
        self.assertEqual((self.f.links["l2"]["engajamento"], self.f.links["l2"]["respondeu"]), ("SPAM", True))
        self.assertEqual(self.f.people["p2"]["disparosEngajados"], "1 de 1")
        self.f.db.execute("DELETE FROM engagement_events")
        self.f.db.commit()
        E.run(clients(self.f), apply=True, out=io.StringIO(), agora=datetime(2027, 12, 10, tzinfo=timezone.utc))
        self.assertEqual(self.f.people["p2"]["disparosEngajados"], "1 de 1")

    def test_ultimo_engajamento_avanca_e_ligacoes_em_ordem_fixa(self):
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.people["p1"]["emailUltimoEngajamento"], st(T0 + timedelta(seconds=3700)))
        e = ev(40, "email_aberto", ref="em-1", s=90000)
        self.f.add_event({k: v for k, v in e.items() if k != "_dt"})
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.people["p1"]["emailUltimoEngajamento"], st(T0 + timedelta(seconds=90000)))
        # Ligação repetida para o mesmo par: a de menor id é a que recebe os dados, em qualquer ordem da listagem.
        self.f.links["l0"] = lig("l0", "d1", "p1")
        self.f.links["l1"]["engajamento"] = "ENTREGUE"  # a ligação que deixou de valer fica como está
        for reverso in (False, True):
            vivas = [{**x, "pessoa": copy.deepcopy(self.f.people.get(x["pessoaId"]))}
                     for x in sorted(self.f.links.values(), key=lambda x: x["id"], reverse=reverso)]
            self.f.fail["destinatariosDisparo"] = {"data": {"destinatariosDisparo": vivas}, "totalCount": len(vivas), "pageInfo": {"hasNextPage": False}}
            self.f.calls.clear()
            E.run(clients(self.f), apply=True, out=io.StringIO())
            self.assertEqual(self.f.links["l0"].get("engajamento"), "CLICOU")
        # Na ordem invertida, nada a escrever: a mesma ligação (l0) continua sendo a que vale.
        self.assertEqual([w for w in self.f.writes() if "destinatariosDisparo" in str(w[1])], [])

    def test_spam_e_descadastro_contam_os_dois_e_totais_brutos(self):
        for e in [ev(20, "email_descadastro", email="b@corp.com", ref="conta", campanha=None, s=3600),
                  ev(21, "email_spam", email="b2@corp.com", ref="em-2", s=3605),
                  ev(22, "email_clicado", email="b2@corp.com", ref="em-2", s=20, link="https://guifav.dev/x/"),
                  ev(23, "email_bounce", email="a@corp.com", ref="em-1", s=5)]:
            self.f.add_event({k: v for k, v in e.items() if k != "_dt"})
        E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.links["l2"]["engajamento"], "SPAM")
        d1 = self.f.disparos["d1"]
        self.assertEqual((d1["engSpam"], d1["engDescadastraram"], d1["engDevolvidos"]), (1, 1, 1))
        self.assertEqual((d1["engClicaramBruto"], d1["engClicaram"]), (2, 1))  # clique de robô (20 s após a entrega) só no bruto

    def test_ligacao_na_lixeira_e_ligacao_repetida(self):
        self.f.links["l7"] = lig("l7", "d1", "p1")
        # A REST normalmente esconde a lixeira; se uma ligação apagada vier, não conta.
        vivas = [{**x, "pessoa": copy.deepcopy(self.f.people.get(x["pessoaId"]))} for x in sorted(self.f.links.values(), key=lambda x: x["id"])]
        apagada = {**lig("l0", "d1", "p3"), "deletedAt": "2026-12-02T00:00:00.000Z", "pessoa": copy.deepcopy(self.f.people["p3"])}
        self.f.fail["destinatariosDisparo"] = {"data": {"destinatariosDisparo": [apagada] + vivas},
                                               "totalCount": len(vivas) + 1, "pageInfo": {"hasNextPage": False}}
        n = E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual((n["destinatarios"], n["ligacoes_repetidas"]), (3, 1))
        self.assertEqual(self.f.disparos["d1"]["engEntregues"], 2)
        self.assertEqual(self.f.people["p1"]["disparosEngajados"], "1 de 2")
        # A repetida recebe os mesmos valores da canônica; a da lixeira nunca é lida.
        self.assertEqual(self.f.links["l7"]["engajamento"], self.f.links["l1"]["engajamento"])

    def test_d1_fora_do_contrato_para_sem_escrever(self):
        for ruim in ({"success": True, "result": []}, {"success": True, "result": [{}]},
                     {"success": True, "result": [{"results": [], "success": False}]}, {"success": False},
                     {"success": True, "result": [{"results": [{"id": "x", "email": "a@b.com", "signal": "email_aberto", "occurred_at": "ontem"}]}]}):
            f = Fake(people=self.f.people.values(), disparos=self.f.disparos.values(), links=self.f.links.values())
            f.fail["d1_ruim"] = ruim
            with self.assertRaises(SyncError, msg=str(ruim)):
                E.run(clients(f), apply=True, out=io.StringIO())
            self.assertEqual([w for w in f.writes() if w[0] != "D1"], [], ruim)
            f.close()

    def test_leitura_invalida_para_sem_escrever(self):
        ruins = {
            "disparos": {"data": {"disparos": "x"}, "pageInfo": {"hasNextPage": False}},
            "destinatariosDisparo": {"data": {"destinatariosDisparo": [{"id": "l1"}, {"id": "l1"}]}, "pageInfo": {"hasNextPage": False}},
            "people": {"data": {"people": []}, "pageInfo": {}},
        }
        for plural, resp in ruins.items():
            f = Fake(people=self.f.people.values(), disparos=self.f.disparos.values(), links=self.f.links.values())
            f.fail[plural] = resp
            with self.assertRaises(SyncError, msg=plural):
                E.run(clients(f), apply=True, out=io.StringIO())
            self.assertEqual(f.writes(), [], plural)
            f.close()
        # Id repetido na listagem e disparo na lixeira devolvido pela listagem.
        f = Fake(disparos=[disparo("d1")])
        f.fail["disparos"] = {"data": {"disparos": [disparo("d1"), disparo("d1")]}, "totalCount": 2, "pageInfo": {"hasNextPage": False}}
        with self.assertRaises(SyncError):
            E.run(clients(f), apply=True, out=io.StringIO())
        f.close()
        f = Fake(people=[pessoa("p1", "a@corp.com")], links=[lig("l1", "d1", "p1")])
        f.fail["disparos"] = {"data": {"disparos": [disparo("d1", deletedAt="2026-12-02T00:00:00.000Z")]},
                              "totalCount": 1, "pageInfo": {"hasNextPage": False}}
        n = E.run(clients(f), apply=True, out=io.StringIO())
        self.assertEqual((n["disparos_enviados"], n["destinatarios"]), (0, 0))
        f.close()
        # totalCount diferente do lido.
        f = Fake(disparos=[disparo("d1")])
        f.fail["disparos"] = {"data": {"disparos": [disparo("d1")]}, "totalCount": 2, "pageInfo": {"hasNextPage": False}}
        with self.assertRaises(SyncError):
            E.run(clients(f), apply=True, out=io.StringIO())
        f.close()
        # Total ausente, booleano ou diferente do lido; pessoa repetida.
        for resp in ({"data": {"people": [pessoa("p1", "a@corp.com")]}, "pageInfo": {"hasNextPage": False}},
                     {"data": {"people": [pessoa("p1", "a@corp.com")]}, "totalCount": True, "pageInfo": {"hasNextPage": False}},
                     {"data": {"people": [pessoa("p1", "a@corp.com")]}, "totalCount": 2, "pageInfo": {"hasNextPage": False}},
                     {"data": {"people": [pessoa("p1", "a@corp.com"), pessoa("p1", "a@corp.com")]}, "totalCount": 2,
                      "pageInfo": {"hasNextPage": False}},
                     {"data": {"people": [{**pessoa("p1", "a@corp.com"), "id": ""}]}, "totalCount": 1, "pageInfo": {"hasNextPage": False}},
                     {"data": "x", "totalCount": 0, "pageInfo": {"hasNextPage": False}}):
            f = Fake(disparos=[disparo("d1")])
            f.fail["people"] = resp
            with self.assertRaises(SyncError, msg=str(resp)):
                E.run(clients(f), apply=True, out=io.StringIO())
            self.assertEqual(f.writes(), [])
            f.close()
        # Pessoa expandida diferente do pessoaId da ligação: para sem escrever.
        f = Fake(people=[pessoa("p1", "a@corp.com"), pessoa("p2", "b@corp.com")], disparos=[disparo("d1")])
        e = ev(1, "email_aberto", email="b@corp.com", s=3600)
        f.add_event({k: v for k, v in e.items() if k != "_dt"})
        f.fail["destinatariosDisparo"] = {"data": {"destinatariosDisparo": [{**lig("l1", "d1", "p1"), "pessoa": pessoa("p2", "b@corp.com")}]},
                                          "totalCount": 1, "pageInfo": {"hasNextPage": False}}
        with self.assertRaises(SyncError):
            E.run(clients(f), apply=True, out=io.StringIO())
        self.assertEqual(f.writes(), [])
        f.close()
        # Campanha fora do formato no registro: para sem escrever.
        f = Fake(people=[pessoa("p1", "a@corp.com")], disparos=[disparo("d1")], links=[lig("l1", "d1", "p1")])
        f.db.execute("INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at, campanha) "
                     "VALUES ('x1', 'site', 'a@corp.com', 'email_aberto', 'resend', 'em-1', ?, ?, ?)",
                     (st(T0), st(T0), "------------------------------------"))
        f.db.commit()
        with self.assertRaises(SyncError):
            E.run(clients(f), apply=True, out=io.StringIO())
        self.assertEqual(f.writes(), [])
        f.close()
        # Pessoa expandida ausente ou fora do formato com pessoaId ativo; pessoaId ausente: para sem escrever.
        for ruim in ({"pessoa": None}, {"pessoa": "p1"}, {"pessoa": []}, {"pessoaId": None, "pessoa": None},
                     {"pessoaId": "", "pessoa": {"id": ""}}, {"pessoa": {"id": "p1", "emails": None}},
                     {"pessoa": {"id": "p1"}}):
            f = Fake(people=[pessoa("p1", "a@corp.com")], disparos=[disparo("d1")])
            item = {**lig("l1", "d1", "p1"), "pessoa": pessoa("p1", "a@corp.com"), **ruim}
            f.fail["destinatariosDisparo"] = {"data": {"destinatariosDisparo": [item]}, "totalCount": 1, "pageInfo": {"hasNextPage": False}}
            if ruim == {"pessoaId": None, "pessoa": None}:
                n = E.run(clients(f), apply=True, out=io.StringIO())  # sem pessoaId nem pessoa: ligação de Pessoa apagada
                self.assertEqual(n["destinatarios"], 0, ruim)
            else:
                with self.assertRaises(SyncError, msg=str(ruim)):
                    E.run(clients(f), apply=True, out=io.StringIO())
                self.assertEqual(f.writes(), [], ruim)
            f.close()
        # pessoaId ausente, vazio ou não texto com pessoa nula: para sem escrever (só nulo explícito é Pessoa apagada).
        for item in ({k: v for k, v in lig("l9", "d1", "p9").items() if k != "pessoaId"}, {**lig("l9", "d1", "p9"), "pessoaId": ""},
                     {**lig("l9", "d1", "p9"), "pessoaId": 5}):
            f = Fake(people=[pessoa("p1", "a@corp.com")], disparos=[disparo("d1")])
            f.fail["destinatariosDisparo"] = {"data": {"destinatariosDisparo": [{**item, "pessoa": None}]},
                                              "totalCount": 1, "pageInfo": {"hasNextPage": False}}
            with self.assertRaises(SyncError, msg=str(item)):
                E.run(clients(f), apply=True, out=io.StringIO())
            self.assertEqual(f.writes(), [])
            f.close()
        # Listagem sem a chave `pessoa` (depth ignorado) é erro mesmo quando o pessoaId não está ativo.
        f = Fake(people=[pessoa("p1", "a@corp.com")], disparos=[disparo("d1")])
        f.fail["destinatariosDisparo"] = {"data": {"destinatariosDisparo": [lig("l9", "d1", "p9")]},
                                          "totalCount": 1, "pageInfo": {"hasNextPage": False}}
        with self.assertRaises(SyncError):
            E.run(clients(f), apply=True, out=io.StringIO())
        f.close()
        # Pessoa apagada (fora da listagem) com pessoa null na ligação: ignorada, sem erro.
        f = Fake(people=[pessoa("p1", "a@corp.com")], disparos=[disparo("d1")])
        f.fail["destinatariosDisparo"] = {"data": {"destinatariosDisparo": [{**lig("l9", "d1", "p9"), "pessoa": None}]},
                                          "totalCount": 1, "pageInfo": {"hasNextPage": False}}
        self.assertEqual(E.run(clients(f), apply=True, out=io.StringIO())["destinatarios"], 0)
        f.close()
        # Pessoas sem o campo emails no formato: para sem escrever.
        for emails in (None, "a@corp.com", {"primaryEmail": None, "additionalEmails": None}, {"primaryEmail": "a@corp.com", "additionalEmails": "x"},
                       {"primaryEmail": "a@corp.com", "additionalEmails": [1]}, {"primaryEmail": "a@corp.com"},
                       {"primaryEmail": "a@corp.com", "additionalEmails": ""}, {"primaryEmail": "a@corp.com", "additionalEmails": {}}):
            f = Fake(people=[{**pessoa("p1", "a@corp.com"), "emails": emails}], disparos=[disparo("d1")])
            with self.assertRaises(SyncError, msg=str(emails)):
                E.run(clients(f), apply=True, out=io.StringIO())
            self.assertEqual(f.writes(), [])
            f.close()
        f = Fake(people=[{k: v for k, v in pessoa("p1", "a@corp.com").items() if k != "emails"}], disparos=[disparo("d1")])
        with self.assertRaises(SyncError):
            E.run(clients(f), apply=True, out=io.StringIO())
        f.close()
        # Ligação sem a pessoa inline (depth=1 ignorado) é erro, não ausência.
        f = Fake(people=[pessoa("p1", "a@corp.com")], disparos=[disparo("d1")], links=[lig("l1", "d1", "p1")])
        f.fail["destinatariosDisparo"] = {"data": {"destinatariosDisparo": [lig("l1", "d1", "p1")]}, "totalCount": 1,
                                          "pageInfo": {"hasNextPage": False}}
        with self.assertRaises(SyncError):
            E.run(clients(f), apply=True, out=io.StringIO())
        self.assertEqual(f.writes(), [])
        f.close()

    def test_campo_com_tipo_errado_para(self):
        self.f.fields["person"]["emailInvalido"] = {"id": "x", "name": "emailInvalido", "type": "TEXT", "options": None}
        with self.assertRaises(SyncError):
            E.run(clients(self.f), apply=True, out=io.StringIO())
        self.assertEqual(self.f.writes(), [])
        self.f.fields["person"].pop("emailInvalido")
        self.f.fields["destinatarioDisparo"]["engajamento"] = {"id": "y", "name": "engajamento", "type": "SELECT",
                                                               "options": [{"value": "ABRIU"}]}
        with self.assertRaises(SyncError):
            E.run(clients(self.f), apply=True, out=io.StringIO())

    def test_cursor_fora_do_formato_ou_em_ciclo_para(self):
        for info in ({"hasNextPage": True, "endCursor": 123}, {"hasNextPage": True, "endCursor": ""}):
            f = Fake(people=[pessoa("p1", "a@corp.com")])
            f.fail["people"] = {"data": {"people": [pessoa("p1", "a@corp.com")]}, "totalCount": 1, "pageInfo": info}
            with self.assertRaises(SyncError):
                E._listar(clients(f), "people")
            f.close()
        # Ciclo c1 -> c2 -> c1: para no primeiro cursor repetido.
        f = Fake()
        pags = {"": ("a", "c1"), "c1": ("b", "c2"), "c2": ("c", "c1")}
        chamadas = []
        def resp(method, url, headers, body):
            chamadas.append(url)
            q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
            pid, nxt = pags[q.get("starting_after", [""])[0]]
            return 200, {"data": {"people": [pessoa(pid, f"{pid}@corp.com")]}, "totalCount": 9, "pageInfo": {"hasNextPage": True, "endCursor": nxt}}
        with self.assertRaises(SyncError):
            E._listar(TS.Clients(ENV, resp, sleep=lambda s: None), "people")
        self.assertEqual(len(chamadas), 3)
        f.close()

    def test_total_que_muda_entre_paginas_para(self):
        def resp(method, url, headers, body):
            q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
            if q.get("starting_after", [""])[0] == "":
                return 200, {"data": {"people": [pessoa("a", "a@corp.com")]}, "totalCount": 3, "pageInfo": {"hasNextPage": True, "endCursor": "c1"}}
            return 200, {"data": {"people": [pessoa("b", "b@corp.com")]}, "totalCount": 2, "pageInfo": {"hasNextPage": False}}
        with self.assertRaises(SyncError):
            E._listar(TS.Clients(ENV, resp, sleep=lambda s: None), "people")

    def test_paginacao_completa(self):
        f = Fake(people=[pessoa(f"p{i:03d}", f"u{i}@corp.com") for i in range(450)])
        E.run(clients(f), out=io.StringIO())
        gets = [c for c in f.calls if c[0] == "GET" and c[1].startswith("/rest/people")]
        self.assertEqual(len(gets), 3)
        f.close()


class PreencherCampanhaTest(unittest.TestCase):
    def setUp(self):
        bc = {"id": B1, "status": "sent", "from": "Guilherme | Expert Insights <insights@expert.guifav.dev>",
              "subject": "Juntei tudo", "created_at": "2026-12-01 17:46:13.475563+00", "sent_at": "2026-12-01 17:47:39.929754+00"}
        outro = {**bc, "id": B2, "subject": "Outro assunto"}
        rasc = {**bc, "id": "33333333-3333-3333-3333-333333333333", "status": "draft"}
        self.f = Fake(broadcasts=[bc, outro, rasc], emails={
            "em-ok": {"id": "em-ok", "from": bc["from"], "subject": "Juntei tudo", "created_at": "2026-12-01 17:46:27.39+00"},
            "em-fim": {"id": "em-fim", "from": bc["from"], "subject": "Juntei tudo", "created_at": "2026-12-01 17:57:39.929754+00"},
            "em-depois": {"id": "em-depois", "from": bc["from"], "subject": "Juntei tudo", "created_at": "2026-12-01 17:57:39.93+00"},
            "em-antes": {"id": "em-antes", "from": bc["from"], "subject": "Juntei tudo", "created_at": "2026-12-01 17:46:13+00"},
            "em-material": {"id": "em-material", "from": "insights@guifav.dev", "subject": "Seu material", "created_at": "2026-12-01 18:00:00+00"},
        })
        for i, ref in enumerate(["em-ok", "em-fim", "em-depois", "em-antes", "em-material"]):
            e = ev(i, "email_entregue", ref=ref, campanha=None)
            self.f.add_event({k: v for k, v in e.items() if k != "_dt"})
        e = ev(9, "email_aberto", ref="em-ok", campanha=None, s=100)
        self.f.add_event({k: v for k, v in e.items() if k != "_dt"})
        # Evento do mesmo email que já tem campanha: nunca é sobrescrito.
        e = ev(8, "email_clicado", ref="em-ok", campanha=B2, s=200)
        self.f.add_event({k: v for k, v in e.items() if k != "_dt"})

    def tearDown(self):
        self.f.close()

    def resend(self):
        return E.Resend("re_x", self.f, sleep=lambda s: None)

    def test_casa_so_dentro_da_janela_e_grava_com_apply(self):
        n = E.preencher_campanha(clients(self.f), self.resend(), out=io.StringIO())
        self.assertEqual((n["refs_sem_campanha"], n["casados"], n["sem_broadcast"], n["ambiguos"], n["gravados"]), (5, 2, 3, 0, 0))
        self.assertEqual(self.f.writes(), [])
        # Rascunho não entra: só broadcasts enviados têm detalhe lido.
        self.assertNotIn(("RESEND", "/broadcasts/33333333-3333-3333-3333-333333333333", None), self.f.calls)
        E.preencher_campanha(clients(self.f), self.resend(), apply=True, out=io.StringIO())
        rows = {r[0]: r[1] for r in self.f.db.execute("SELECT id, campanha FROM engagement_events")}
        self.assertEqual(rows, {"e0": B1, "e1": B1, "e2": None, "e3": None, "e4": None, "e9": B1, "e8": B2})

    def test_teste_anterior_com_o_mesmo_texto_perde_para_o_mais_recente(self):
        # Disparo de teste com o mesmo remetente e assunto, criado 45 min antes e ainda dentro da janela: vence o real.
        self.f.broadcasts[1].update(subject="Juntei tudo", created_at="2026-12-01 17:01:12+00", sent_at="2026-12-01 17:50:07+00")
        n = E.preencher_campanha(clients(self.f), self.resend(), apply=True, out=io.StringIO())
        self.assertEqual((n["casados"], n["ambiguos"]), (4, 0))
        rows = {r[0]: r[1] for r in self.f.db.execute("SELECT id, campanha FROM engagement_events")}
        # Dentro da janela dos dois, vence o real (criado por último); fora da janela do real, só o teste casa.
        self.assertEqual((rows["e0"], rows["e1"], rows["e2"], rows["e3"]), (B1, B1, B2, B2))

    def test_contrato_do_resend_nas_cargas(self):
        # has_more ausente nos broadcasts; id de broadcast fora do formato; email sem remetente ou assunto não casa.
        orig = copy.deepcopy(self.f.broadcasts)
        self.f.fail["has_more"] = None
        with self.assertRaises(SyncError):
            E.preencher_campanha(clients(self.f), self.resend(), apply=True, out=io.StringIO())
        self.f.fail.pop("has_more")
        self.f.broadcasts[0]["id"] = "../x"
        with self.assertRaises(SyncError):
            E.preencher_campanha(clients(self.f), self.resend(), apply=True, out=io.StringIO())
        self.f.broadcasts = orig
        self.f.emails["em-ok"]["subject"] = None
        self.f.broadcasts[0]["subject"] = None  # assunto ausente dos dois lados não é casamento
        self.f.emails["em-fim"]["from"] = ""
        n = E.preencher_campanha(clients(self.f), self.resend(), out=io.StringIO())
        self.assertEqual((n["casados"], n["sem_broadcast"]), (0, 5))
        # 429 é repetido e a carga segue.
        self.f.respostas_429 = 2
        E.preencher_campanha(clients(self.f), self.resend(), out=io.StringIO())

    def test_broadcast_enviado_sem_data_para_e_gravados_conta_linhas(self):
        e = ev(7, "email_bounce", ref="em-ok", campanha=None, s=300)
        self.f.add_event({k: v for k, v in e.items() if k != "_dt"})
        n = E.preencher_campanha(clients(self.f), self.resend(), apply=True, out=io.StringIO())
        self.assertEqual((n["casados"], n["gravados"]), (2, 4))  # em-ok: entrega, abertura e devolução; em-fim: entrega
        self.assertEqual(self.f.db.execute("SELECT campanha FROM engagement_events WHERE id = 'e7'").fetchone()[0], B1)
        self.f.broadcasts[0]["sent_at"] = None
        with self.assertRaises(SyncError):
            E.preencher_campanha(clients(self.f), self.resend(), apply=True, out=io.StringIO())

    def test_criacao_igual_ao_inicio_do_broadcast_casa(self):
        self.f.emails["em-antes"]["created_at"] = "2026-12-01 17:46:13.475563+00"
        n = E.preencher_campanha(clients(self.f), self.resend(), out=io.StringIO())
        self.assertEqual(n["casados"], 3)

    def test_ambiguo_nao_grava(self):
        self.f.broadcasts[1]["subject"] = "Juntei tudo"
        n = E.preencher_campanha(clients(self.f), self.resend(), apply=True, out=io.StringIO())
        self.assertEqual((n["casados"], n["ambiguos"]), (0, 2))
        self.assertEqual([r[0] for r in self.f.db.execute("SELECT id FROM engagement_events WHERE campanha IS NOT NULL")], ["e8"])

    def test_respostas_fora_do_contrato_param(self):
        self.f.fail["has_more"] = True
        with self.assertRaises(SyncError):
            E.preencher_campanha(clients(self.f), self.resend(), apply=True, out=io.StringIO())
        self.f.fail.pop("has_more")
        self.f.fail["detail_id"] = B2
        with self.assertRaises(SyncError):
            E.preencher_campanha(clients(self.f), self.resend(), apply=True, out=io.StringIO())
        self.f.fail.pop("detail_id")
        self.f.emails["em-ok"] = {**self.f.emails["em-ok"], "id": "outro"}
        with self.assertRaises(SyncError):
            E.preencher_campanha(clients(self.f), self.resend(), apply=True, out=io.StringIO())
        self.assertEqual(self.f.writes(), [])


FKEY = "k" * 40


class PreencherDevolucoesTest(unittest.TestCase):
    DESDE = datetime(2026, 11, 27, 14, 45, tzinfo=timezone.utc)

    def setUp(self):
        self.f = Fake()
        site = "Guilherme | Expert Insights <insights@expert.guifav.dev>"
        base = datetime(2026, 12, 1, 17, 47, tzinfo=timezone.utc)
        def item(i, last, frm=site, horas=0):
            return {"id": f"em-{i:03d}", "from": frm, "last_event": last,
                    "created_at": (base - timedelta(hours=horas, seconds=i)).strftime("%Y-%m-%d %H:%M:%S.%f+00")}
        self.f.lista_emails = (
            [item(i, "bounced") for i in range(1, 151)]                       # 150 devoluções do site (2 páginas)
            + [item(200, "delivered"), item(201, "bounced", frm="infra@guifav.dev"),
               item(202, "bounced", horas=24 * 5)]                             # antes do `desde`: para aqui
            + [item(203, "bounced", horas=24 * 6)]
        )
        for m in self.f.lista_emails:
            self.f.emails[m["id"]] = {"id": m["id"], "to": [f"P{m['id']}@Corp.com"], "message_id": f"<{m['id']}@ses>",
                                      "bounce": {"type": "Permanent", "message": "user unknown"}}
        self.f.emails["em-002"]["bounce"]["type"] = "Transient"
        self.f.emails["em-003"]["to"] = ["a@corp.com", "b@corp.com"]
        self.f.emails["em-004"]["message_id"] = "sem formato"
        self.f.db.execute("INSERT INTO heating_optout (email_hmac, opted_out_at) VALUES (?, '2026-11-30T00:00:00.000Z')",
                          (CS.heating_optout_hmac("pem-005@corp.com", FKEY),))
        self.f.db.commit()

    def tearDown(self):
        self.f.close()

    def run_(self, apply):
        return E.preencher_devolucoes(clients(self.f), E.Resend("re_x", self.f, sleep=lambda s: None), FKEY, self.DESDE,
                                      apply=apply, out=io.StringIO(), agora=T0)

    def rows(self):
        return {r["ref"]: dict(r) for r in self.f.db.execute("SELECT * FROM engagement_events WHERE signal = 'email_bounce'")}

    def test_simulacao_e_apply(self):
        n = self.run_(False)
        self.assertEqual({k: n[k] for k in ("emails_lidos", "devolvidos_site", "permanentes", "temporarios", "varios_destinatarios", "gravados")},
                         {"emails_lidos": 152, "devolvidos_site": 150, "permanentes": 148, "temporarios": 1, "varios_destinatarios": 1, "gravados": 0})
        self.assertEqual(self.f.writes(), [])
        self.assertNotIn(("RESEND", "/emails/em-202", None), self.f.calls)  # antes do `desde`: nem lê o detalhe
        n = self.run_(True)
        self.assertEqual((n["gravados"], n["nao_gravados"]), (147, 1))
        rows = self.rows()
        self.assertEqual(len(rows), 147)  # pem-005 tem oposição: o INSERT não grava
        self.assertNotIn("em-005", rows)
        r1 = rows["em-001"]
        self.assertEqual((r1["email"], r1["context"], r1["source"], r1["mensagem"], r1["campanha"]),
                         ("pem-001@corp.com", "site", "resend", "<em-001@ses>", None))
        self.assertEqual(r1["occurred_at"], "2026-12-01T17:46:59.000Z")
        self.assertEqual(r1["recorded_at"], CS.stamp(T0))
        self.assertTrue(r1["id"].startswith("rsb:") and len(r1["id"]) == 68)
        self.assertIsNone(rows["em-004"]["mensagem"])
        self.assertNotIn("em-002", rows)
        self.assertNotIn("em-003", rows)
        self.assertNotIn("user unknown", json.dumps(rows))
        # Segunda rodada: nada novo (já gravados não são reenviados ao D1).
        self.f.calls.clear()
        n = self.run_(True)
        self.assertEqual((n["ja_gravados"], n["gravados"], n["nao_gravados"]), (147, 0, 1))
        self.assertEqual(len(self.rows()), 147)

    def test_corrida_com_o_webhook_e_limites(self):
        # O webhook grava a mesma devolução entre a leitura e o INSERT: a instrução recusa, sem linha duplicada.
        def webhook(f):
            if not f.db.execute("SELECT 1 FROM engagement_events WHERE id = 'rs:web'").fetchone():
                f.db.execute("INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at) "
                             "VALUES ('rs:web', 'site', 'pem-001@corp.com', 'email_bounce', 'resend', 'em-001', "
                             "'2026-12-01T17:47:00.000Z', '2026-12-01T17:47:00.000Z')")
                f.db.commit()
        self.f.antes_insert = webhook
        n = self.run_(True)
        self.assertEqual(self.f.db.execute("SELECT count(*) FROM engagement_events WHERE ref = 'em-001'").fetchone()[0], 1)
        self.assertEqual((n["gravados"], n["nao_gravados"]), (146, 2))
        # Email criado exatamente no `desde` entra.
        self.f.antes_insert = None
        self.f.lista_emails[-2]["created_at"] = "2026-11-27 14:45:00+00"
        n = self.run_(False)
        self.assertEqual(n["devolvidos_site"], 151)
        # Página vazia com has_more verdadeiro: para sem gravar.
        self.f.fail["lista_ruim"] = {"data": [], "has_more": True}
        with self.assertRaises(SyncError):
            self.run_(True)

    def test_formatos_ruins_na_carga_de_devolucoes(self):
        self.f.emails["em-001"]["bounce"] = "Permanent"
        n = self.run_(False)
        self.assertEqual(n["temporarios"], 2)  # bounce fora do formato não é tratado como definitivo
        orig = E.BS.d1
        for ruim in ([{"ref": 1, "email": "a@b.com"}], ["x"], [{"ref": "em-1"}]):
            E.BS.d1 = lambda c, sql, params=None, _r=ruim: _r if sql.startswith("SELECT ref, email") else orig(c, sql, params)
            try:
                with self.assertRaises(SyncError, msg=str(ruim)):
                    self.run_(True)
            finally:
                E.BS.d1 = orig
        self.assertEqual(self.rows(), {})

    def test_leitura_das_gravadas_antes_de_escrever_e_id_vazio(self):
        # A leitura das devoluções já gravadas acontece uma vez, antes do primeiro INSERT.
        self.run_(True)
        sqls = [c[1] for c in self.f.calls if c[0] == "D1"]
        primeiro_insert = next(i for i, q in enumerate(sqls) if q.lstrip().upper().startswith("INSERT"))
        self.assertEqual(sum(1 for q in sqls if q.startswith("SELECT ref, email")), 1)
        self.assertLess(next(i for i, q in enumerate(sqls) if q.startswith("SELECT ref, email")), primeiro_insert)
        self.f.fail["lista_ruim"] = {"data": [{"id": "", "created_at": "2026-12-01 10:00:00+00"}], "has_more": False}
        with self.assertRaises(SyncError):
            self.run_(True)

    def test_nao_duplica_devolucao_do_webhook(self):
        e = ev(1, "email_bounce", email="pem-001@corp.com", ref="em-001", campanha=None)
        self.f.add_event({k: v for k, v in e.items() if k != "_dt"})
        n = self.run_(True)
        self.assertEqual(n["ja_gravados"], 1)
        self.assertEqual(self.f.db.execute("SELECT count(*) FROM engagement_events WHERE ref = 'em-001'").fetchone()[0], 1)

    def test_respostas_fora_do_contrato_param(self):
        for ruim in ({"data": "x", "has_more": False}, {"data": [], "has_more": "sim"},
                     {"data": [{"id": "a", "created_at": "2026-12-01 10:00:00+00"}] * 2, "has_more": False},
                     {"data": [{"id": "a", "created_at": "ontem"}], "has_more": False}):
            self.f.fail["lista_ruim"] = ruim
            with self.assertRaises(SyncError, msg=str(ruim)):
                self.run_(True)
        self.f.fail.pop("lista_ruim")
        self.f.fail["sem_progresso"] = True
        with self.assertRaises(SyncError):
            self.run_(True)
        self.f.fail.pop("sem_progresso")
        self.f.emails["em-001"]["id"] = "outro"
        with self.assertRaises(SyncError):
            self.run_(True)
        self.assertEqual(self.rows(), {})


class MainTest(unittest.TestCase):
    def test_variaveis_faltando(self):
        old = dict(os.environ)
        try:
            for k in list(os.environ):
                if k in E.REQUIRED_ENV or k in ("RESEND_API_KEY", "FORGET_HMAC_KEY", "HEATING_EMAIL_DESDE", "CONVERSOES_SYNC_LOCK"):
                    os.environ.pop(k)
            err = io.StringIO()
            sys_stderr, sys.stderr = sys.stderr, err
            try:
                self.assertEqual(E.main([]), 2)
                os.environ.update(ENV)
                self.assertEqual(E.main(["--preencher-campanha"]), 2)
                os.environ["RESEND_API_KEY"] = "re_x"
                self.assertEqual(E.main(["--preencher-devolucoes"]), 2)
            finally:
                sys.stderr = sys_stderr
            self.assertIn("RESEND_API_KEY", err.getvalue())
            self.assertIn("FORGET_HMAC_KEY, HEATING_EMAIL_DESDE", err.getvalue())
            # Chave curta, lock ocupado e erro inesperado: saída 1 com mensagem curta, sem traceback.
            os.environ.update(FORGET_HMAC_KEY="curta", HEATING_EMAIL_DESDE="2026-11-27T00:00:00.000Z")
            err2 = io.StringIO()
            sys_stderr, sys.stderr = sys.stderr, err2
            orig_lock = E.H._acquire_lock
            try:
                self.assertEqual(E.main(["--preencher-devolucoes"], transport=lambda *a: (500, {})), 1)
                def ocupado(*a, **k):
                    raise SyncError("lock ocupado")
                E.H._acquire_lock = ocupado
                self.assertEqual(E.main([], transport=lambda *a: (500, {})), 1)
                E.H._acquire_lock = orig_lock
                def quebra(*a):
                    raise KeyError("x")
                os.environ["CONVERSOES_SYNC_LOCK"] = os.path.join(os.environ.get("TMPDIR", "/tmp"), "lock-teste-252")
                self.assertEqual(E.main([], transport=quebra), 1)
            finally:
                E.H._acquire_lock = orig_lock
                sys.stderr = sys_stderr
            self.assertIn("FORGET_HMAC_KEY", err2.getvalue())
            self.assertIn("erro: lock ocupado", err2.getvalue())
            self.assertIn("erro inesperado: KeyError", err2.getvalue())
        finally:
            os.environ.clear()
            os.environ.update(old)


if __name__ == "__main__":
    unittest.main()
