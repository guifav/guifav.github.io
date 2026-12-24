"""Testes do disparo.py (issue #214, corte 2). Rodar em qualquer pasta: python3 blog-src/scripts/test_disparo.py

Falsos que repetem a semântica sondada ao vivo em 29/11:
- Twenty: `GET /rest/disparos/<id>` -> {data: {disparo}}; listagens com {data: {<plural>}, pageInfo, totalCount}, filtro por
  `disparoId[eq]:` e `name[eq]:"..."`, paginação por cursor; com `depth=1` cada ligação traz a Pessoa (`bloqueado`,
  `deletedAt`, `emails`, `name`); só PATCH do disparo é aceito;
- D1: SQLite em memória com as migrações reais do painel;
- Google: renovação do token e export do Doc em HTML;
- Resend: contatos (404 `not_found` para quem não existe), tópicos do contato, segmentos, ligações contato-segmento,
  supressões e broadcasts, com paginação `limit`/`after`/`has_more`.
"""
import copy
import fcntl
import hashlib
import hmac
import io
import json
import os
import re
import sqlite3
import sys
import tempfile
import unittest
import urllib.parse
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import disparo as D  # noqa: E402
import twenty_sync as TS  # noqa: E402

MIGRATIONS = os.path.join(HERE, "..", "..", "workers", "admin", "migrations")
KEY = "k" * 40
TOPIC = "77f2a0b8-16aa-4ac6-9840-c352559edb51"
DID = "11111111-2222-4333-8444-555555555555"
DOC_ID = "1mLCmHTO644VkrERHen3cJp8KZzzEyELXvvZg597PPJk"
ENV = {"TWENTY_API_KEY": "tw", "TWENTY_LOCAL_URL": "http://127.0.0.1:3100", "RESEND_API_KEY": "re_x", "NEWSLETTER_TOPIC_ID": TOPIC,
       "CLOUDFLARE_API_TOKEN": "cf", "CLOUDFLARE_ACCOUNT_ID": "acc", "D1_DATABASE_ID": "db", "FORGET_HMAC_KEY": KEY,
       "GOOGLE_OAUTH_FILE": "", "DISPARO_FROM": ""}

DOC = ('<html><head><style>p{}</style></head><body class="doc-content">'
       '<p><span style="font-weight:700">Assunto:</span><span>&nbsp;Juntei tudo</span></p>'
       '<p><span>Oi,</span></p><p><span></span></p>'
       '<p><span>Esse lugar é o</span><span><a href="https://www.google.com/url?q=https://guifav.dev/?utm_source%3Dx&amp;sa=D">&nbsp;</a></span>'
       '<span style="color:#1155cc"><a href="https://www.google.com/url?q=https://guifav.dev/?utm_source%3Dx&amp;sa=D">guifav.dev</a></span><span>. Veja:</span></p>'
       '<ul class="lst-kix_a1-0 start"><li><span style="font-weight:700">Blog</span><span>, textos.</span></li><li><span>YouTube:</span></li></ul>'
       '<ul class="lst-kix_a1-1 start"><li><span>@canal1</span></li><li><span>@canal2</span></li></ul>'
       '<ul class="lst-kix_a1-0"><li><span>Instagram</span></li></ul>'
       '<p><span style="font-style:italic">Abraço,</span><br><span>Guilherme</span></p></body></html>')


def h(email: str) -> str:
    """Oráculo independente: HMAC-SHA256 de `bloqueado-v1\\n` + email normalizado."""
    return hmac.new(KEY.encode(), ("bloqueado-v1\n" + email).encode(), hashlib.sha256).hexdigest()


def pessoa(pid, email, *, bloqueado=False, deleted=None, first="Ana", last="Lima"):
    return {"id": pid, "bloqueado": bloqueado, "deletedAt": deleted, "name": {"firstName": first, "lastName": last},
            "emails": {"primaryEmail": email, "additionalEmails": []}}


class Fake:
    def __init__(self, pessoas=(), *, contacts=None, supr=(), estado="MONTANDO", doc_url=None, doc_html=DOC, page=200,
                 fail=None, broadcasts=None, segments=None, disparo_extra=None):
        self.db = sqlite3.connect(":memory:")
        for n in sorted(x for x in os.listdir(MIGRATIONS) if x.endswith(".sql")):
            with open(os.path.join(MIGRATIONS, n), encoding="utf-8") as fh:
                self.db.executescript(fh.read())
        self.disparo = {"id": DID, "name": "Lançamento", "estado": estado, "deletedAt": None,
                        "documento": {"primaryLinkUrl": doc_url if doc_url is not None else f"https://docs.google.com/document/d/{DOC_ID}/edit?usp=drive_link",
                                      "primaryLinkLabel": "", "secondaryLinks": []},
                        "resendSegmentoId": "", "resendRascunhoId": "", **(disparo_extra or {})}
        if self.disparo.get("deletedAt") == "__apagar__":
            del self.disparo["deletedAt"]
        self.links = [{"id": f"l{i}", "disparoId": DID, "pessoaId": (p or {}).get("id", f"x{i}"), "pessoa": p, "deletedAt": None}
                      for i, p in enumerate(pessoas)]
        self.contacts = copy.deepcopy(contacts or {})  # email -> {id, unsubscribed, topics: {topic_id: opt_in|opt_out}}
        self.supr = list(supr)
        self.segments = copy.deepcopy(segments or [])  # [{id, name}]
        self.members = {}  # segment_id -> set(contact_id)
        self.broadcasts = copy.deepcopy(broadcasts or [])
        self.doc_html = doc_html
        self.page = page
        self.fail = fail
        self.calls = []
        self.seq = 0
        self.detail_reads = 0
        self.on_detail = None

    def seed(self, *hmacs):
        for x in hmacs:
            self.db.execute("INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES (?, '2026-11-20T10:00:00.000Z')", (x,))
        self.db.commit()

    def new_id(self, p):
        self.seq += 1
        return f"{p}{self.seq:04d}-0000-0000-0000-000000000000"

    def writes(self):
        return [c for c in self.calls if c[0] != "GET" and "cloudflare" not in c[1] and "oauth2" not in c[1]]

    def resend_writes(self):
        return [c for c in self.writes() if "api.resend.com" in c[1]]

    def twenty_writes(self):
        return [c for c in self.writes() if "127.0.0.1" in c[1]]

    def by_id(self, cid):
        return next(e for e, c in self.contacts.items() if c["id"] == cid)

    def _paged(self, items, q):
        lim = int(q.get("limit", ["100"])[0])
        after = q.get("after", [""])[0]
        i = 0 if not after else [x["id"] for x in items].index(after) + 1
        part = items[i:i + lim]
        return 200, {"object": "list", "has_more": i + lim < len(items), "data": copy.deepcopy(part)}

    def __call__(self, method, url, headers, body):
        u = urllib.parse.urlparse(url)
        q = urllib.parse.parse_qs(u.query)
        data = None
        if body:
            data = dict(urllib.parse.parse_qsl(body)) if "oauth2" in u.netloc else json.loads(body)
        self.calls.append((method, u.netloc + u.path, data, u.query))
        if self.fail:
            r = self.fail(self, method, u.netloc + u.path, data, q)
            if r is not None:
                if isinstance(r, Exception):
                    raise r
                return r
        if u.netloc == "oauth2.googleapis.com":
            return 200, {"access_token": "ya29", "expires_in": 3599}
        if u.netloc == "www.googleapis.com":
            assert headers["Authorization"] == "Bearer ya29"
            return (200, self.doc_html) if f"/files/{DOC_ID}/export" in u.path else (404, "{}")
        if u.netloc == "api.cloudflare.com":
            assert "@" not in data["sql"]
            cur = self.db.execute(data["sql"], data.get("params", []))
            rows = [dict(zip([c[0] for c in cur.description], r)) for r in cur.fetchall()] if cur.description else []
            return 200, {"success": True, "result": [{"results": rows, "success": True}]}
        if u.netloc == "127.0.0.1:3100":
            return self.twenty(method, u.path, q, data)
        if u.netloc == "api.resend.com":
            return self.resend(method, u.path, q, data)
        raise AssertionError(url)

    def twenty(self, method, path, q, data):
        if path == f"/rest/disparos/{DID}":
            if method == "GET":
                return 200, {"data": {"disparo": copy.deepcopy(self.disparo)}}
            if method == "PATCH":
                self.disparo.update(data)
                return 200, {"data": {"updateDisparo": {"id": DID}}}
        if method != "GET":
            raise AssertionError(f"escrita inesperada no Twenty: {method} {path}")
        if path == "/rest/disparos":
            m = re.fullmatch(r'name\[eq\]:"(.*)"', q["filter"][0])
            items = [copy.deepcopy(self.disparo)] if m and m.group(1) == self.disparo["name"] else []
            return 200, {"data": {"disparos": items}, "pageInfo": {"hasNextPage": False, "endCursor": None}, "totalCount": len(items)}
        if path == "/rest/destinatariosDisparo":
            assert q["filter"][0] == f"disparoId[eq]:{DID}" and q.get("depth") == ["1"]
            items = self.links
            start = int(q["starting_after"][0][1:]) if "starting_after" in q else 0
            lim = min(int(q["limit"][0]), self.page)
            part = items[start:start + lim]
            end = start + len(part)
            return 200, {"data": {"destinatariosDisparo": copy.deepcopy(part)},
                         "pageInfo": {"hasNextPage": end < len(items), "endCursor": f"c{end}"}, "totalCount": len(items)}
        raise AssertionError(path)

    def resend(self, method, path, q, data):
        if method == "GET" and path == "/broadcasts":
            return self._paged(self.broadcasts, q)
        if method == "POST" and path == "/broadcasts":
            b = {"id": self.new_id("b"), "status": "draft", **data}
            self.broadcasts.append(b)
            return 200, {"id": b["id"]}
        m = re.fullmatch(r"/broadcasts/([^/]+)", path)
        if method == "GET" and m:
            b = next(x for x in self.broadcasts if x["id"] == m.group(1))
            self.detail_reads += 1
            if self.on_detail:
                self.on_detail(self, b)
            return 200, {"object": "broadcast", **copy.deepcopy(b)}
        if method == "PATCH" and m:
            b = next(x for x in self.broadcasts if x["id"] == m.group(1))
            b.update(data)
            return 200, {"id": b["id"]}
        if method == "GET" and path == "/segments":
            return self._paged(self.segments, q)
        if method == "POST" and path == "/segments":
            s = {"id": self.new_id("s"), "name": data["name"]}
            self.segments.append(s)
            return 201, {"object": "segment", **s}
        if method == "GET" and path == "/suppressions":
            return self._paged([{"id": f"sp{i}", "email": e, "origin": "bounce"} for i, e in enumerate(self.supr)], q)
        if method == "GET" and path == "/contacts" and "segment_id" in q:
            ids = self.members.get(q["segment_id"][0], set())
            items = [{"id": c["id"], "email": e, "unsubscribed": c["unsubscribed"]} for e, c in sorted(self.contacts.items()) if c["id"] in ids]
            return self._paged(items, q)
        if method == "POST" and path == "/contacts":
            assert data["email"] not in self.contacts
            self.contacts[data["email"]] = {"id": self.new_id("c"), "unsubscribed": data["unsubscribed"], "topics": {},
                                            "first": data["first_name"], "last": data["last_name"]}
            return 201, {"object": "contact", "id": self.contacts[data["email"]]["id"]}
        m = re.fullmatch(r"/contacts/([^/]+)/topics", path)
        if method == "GET" and m:
            c = next(c for c in self.contacts.values() if c["id"] == m.group(1))
            topics = {} if c.get("sem_topico") else {TOPIC: "opt_in", **c.get("topics", {})}  # o tópico aparece com o padrão opt_in
            return 200, {"object": "list", "has_more": False,
                         "data": [{"id": t, "name": "x", "subscription": s} for t, s in topics.items()]}
        m = re.fullmatch(r"/contacts/([^/]+)/segments/([^/]+)", path)
        if m and method in ("POST", "DELETE"):
            s = self.members.setdefault(m.group(2), set())
            (s.add if method == "POST" else s.discard)(m.group(1))
            return 200, {"id": m.group(2)}
        m = re.fullmatch(r"/contacts/([^/]+)", path)
        if method == "GET" and m:
            e = urllib.parse.unquote(m.group(1))
            c = self.contacts.get(e)
            if c is None:
                return 404, {"statusCode": 404, "name": "not_found", "message": "Contact not found"}
            return 200, {"object": "contact", "id": c["id"], "email": e, "unsubscribed": c["unsubscribed"]}
        raise AssertionError(f"rota inesperada no Resend: {method} {path}")


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.oauth = os.path.join(self.tmp, "oauth.json")
        with open(self.oauth, "w") as f:
            json.dump({"client_id": "cid", "client_secret": "sec", "refresh_token": "rt"}, f)
        self.env = {**ENV, "GOOGLE_OAUTH_FILE": self.oauth}

    def run_fake(self, fake, apply=False, ref=DID, env=None):
        out = io.StringIO()
        c = TS.Clients(env or self.env, fake, sleep=lambda s: None)
        r = D.Resend("re_x", fake, sleep=lambda s: None)
        counts = D.run(c, r, env or self.env, ref, apply=apply, out=out, transport=fake, agora=lambda: "29/11/2026 18:00")
        return counts, out.getvalue()

    def assertRefused(self, fake, msg, apply=True, ref=DID):
        with self.assertRaises(D.SyncError) as ctx:
            self.run_fake(fake, apply=apply, ref=ref)
        self.assertIn(msg, str(ctx.exception))
        return str(ctx.exception)


class RunTest(Base):
    def full(self, **kw):
        ps = [pessoa("p1", "gui@x.com", first="Gui", last="F"),
              pessoa("p2", "bloq@x.com", bloqueado=True),
              pessoa("p3", "d1@x.com"),
              pessoa("p4", ""),
              pessoa("p5", "nao-e-email"),
              pessoa("p6", "bounce@x.com"),
              pessoa("p7", "saiu@x.com"),
              pessoa("p8", "topico@x.com"),
              pessoa("p9", "Gui@X.com "),  # mesmo email de p1 depois de normalizar
              pessoa("p10", "lixo@x.com", deleted="2026-11-01T00:00:00.000Z"),
              None,
              pessoa("p11", "novo@x.com", first="Novo", last="")]
        contacts = {"gui@x.com": {"id": "cgui", "unsubscribed": False, "topics": {TOPIC: "opt_in"}},
                    "saiu@x.com": {"id": "csaiu", "unsubscribed": True},
                    "topico@x.com": {"id": "ctop", "unsubscribed": False, "topics": {TOPIC: "opt_out", "outro": "opt_in"}}}
        f = Fake(ps, contacts=contacts, supr=["Bounce@x.com"], **kw)
        f.seed(h("d1@x.com"))
        return f

    def test_simulation_counts_every_reason_and_writes_nothing(self):
        f = self.full()
        counts, out = self.run_fake(f)
        exp = {"destinatarios": 12, "enviaveis": 2, "pessoa_ausente": 2, "bloqueado": 2, "sem_email": 1, "invalido": 2,
               "descadastrado": 2, "repetido": 1, "contatos_criar": 1, "segmento_incluir": 2, "segmento_retirar": 0}
        for k, v in exp.items():
            with self.subTest(k=k):
                self.assertEqual(counts[k], v)
        self.assertEqual(f.writes(), [])
        self.assertIn("simulação: nada foi gravado", out)
        self.assertNotIn("@", out)

    def test_apply_builds_segment_contacts_and_draft_and_records_on_the_disparo(self):
        f = self.full()
        counts, out = self.run_fake(f, apply=True)
        seg = next(s for s in f.segments if s["name"] == "disparo/" + DID)
        self.assertEqual({f.by_id(c) for c in f.members[seg["id"]]}, {"gui@x.com", "novo@x.com"})
        self.assertEqual(f.contacts["novo@x.com"]["first"], "Novo")
        self.assertFalse(f.contacts["novo@x.com"]["unsubscribed"])
        (b,) = f.broadcasts
        self.assertEqual((b["name"], b["segment_id"], b["topic_id"], b["status"]), ("disparo/" + DID, seg["id"], TOPIC, "draft"))
        self.assertEqual(b["subject"], "Juntei tudo")
        self.assertEqual(b["from"], D.DEFAULT_FROM)
        self.assertIn("{{{RESEND_UNSUBSCRIBE_URL}}}", b["html"])
        self.assertIn("{{{RESEND_UNSUBSCRIBE_URL}}}", b["text"])
        self.assertNotIn("send", b)
        d = f.disparo
        self.assertEqual((d["estado"], d["resendSegmentoId"], d["resendRascunhoId"]), ("RASCUNHO_CRIADO", seg["id"], b["id"]))
        self.assertEqual((d["totalDestinatarios"], d["enviaveis"], d["excluidosBloqueado"], d["excluidosSemEmail"],
                          d["excluidosInvalido"], d["excluidosDescadastrado"]), (12, 2, 2, 1, 2, 2))
        self.assertIn("29/11/2026 18:00: rascunho pronto no Resend; 12 destinatários, 2 vão receber", d["resultado"])
        self.assertNotIn("@", out + d["resultado"])
        self.assertFalse(any("/send" in c[1] or c[1].endswith("/emails") for c in f.calls))

    def test_rerun_is_idempotent_and_follows_the_current_list(self):
        f = self.full()
        self.run_fake(f, apply=True)
        n_contacts, (b,) = len(f.contacts), f.broadcasts
        f.links = [l for l in f.links if (l["pessoa"] or {}).get("id") != "p11"]  # tirou o novo do disparo
        f.calls.clear()
        counts, _ = self.run_fake(f, apply=True)
        self.assertEqual((counts["segmento_incluir"], counts["segmento_retirar"], counts["contatos_criar"]), (0, 1, 0))
        self.assertEqual(len(f.segments), 1)
        self.assertEqual(len(f.broadcasts), 1)
        self.assertEqual(len(f.contacts), n_contacts)
        seg = f.segments[0]
        self.assertEqual({f.by_id(c) for c in f.members[seg["id"]]}, {"gui@x.com"})
        self.assertEqual([c[0] for c in f.resend_writes()], ["DELETE", "PATCH"])
        self.assertEqual(f.broadcasts[0]["segment_id"], seg["id"])

    def test_removing_everyone_empties_the_segment_and_leaves_no_ready_draft(self):
        f = Fake([pessoa("p1", "a@x.com")])
        self.run_fake(f, apply=True)
        f.links = []
        f.calls.clear()
        counts, out = self.run_fake(f, apply=True)
        seg = f.segments[0]
        self.assertEqual(f.members[seg["id"]], set())
        self.assertEqual(counts["segmento_retirar"], 1)
        self.assertEqual([c[0] for c in f.resend_writes()], ["DELETE"])  # nada de PATCH no rascunho
        self.assertEqual(f.disparo["estado"], "MONTANDO")
        self.assertIn("ninguém para receber; segmento esvaziado", f.disparo["resultado"])
        self.assertIn("segmento esvaziado", out)

    def test_email_shared_with_a_blocked_person_never_gets_in(self):
        for ordem in (0, 1):
            with self.subTest(ordem=ordem):
                ps = [pessoa("p1", "Mesmo@x.com", bloqueado=True), pessoa("p2", "mesmo@x.com")]
                f = Fake(ps if ordem == 0 else ps[::-1] + [pessoa("p3", "c@x.com")])
                if ordem == 0:
                    self.assertRefused(f, "ninguém para receber")
                    continue
                counts, _ = self.run_fake(f, apply=True)
                self.assertEqual((counts["bloqueado"], counts["enviaveis"]), (2, 1))
                self.assertEqual({f.by_id(c) for c in f.members[f.segments[0]["id"]]}, {"c@x.com"})
        p = pessoa("p1", "outro@x.com", bloqueado=True)
        p["emails"]["additionalEmails"] = ["adicional@x.com"]
        counts, _ = self.run_fake(Fake([p, pessoa("p2", "adicional@x.com"), pessoa("p3", "c@x.com")]))
        self.assertEqual((counts["bloqueado"], counts["enviaveis"]), (2, 1))

    def test_blocked_person_counts_as_blocked_even_without_a_valid_email(self):
        sem = pessoa("p1", "", bloqueado=True)
        sem["emails"]["additionalEmails"] = ["extra@x.com"]
        counts, _ = self.run_fake(Fake([sem, pessoa("p2", "nao-e-email", bloqueado=True), pessoa("p3", "c@x.com")]))
        self.assertEqual((counts["bloqueado"], counts["sem_email"], counts["invalido"], counts["enviaveis"]), (2, 0, 0, 1))

    def test_topic_opt_out_between_reads_stops_before_the_draft(self):
        f = Fake([pessoa("p1", "a@x.com")], contacts={"a@x.com": {"id": "ca", "unsubscribed": False}})

        def sai_do_topico(fake, method, url, data, q):
            if method == "POST" and "/segments/" in url:
                fake.contacts["a@x.com"]["topics"] = {TOPIC: "opt_out"}
            return None
        f.fail = sai_do_topico
        self.assertRefused(f, "o segmento relido não bate")
        self.assertEqual(f.broadcasts, [])

    def test_draft_sent_during_the_run_is_not_patched(self):
        f = Fake([pessoa("p1", "a@x.com")], broadcasts=[{"id": "b1", "name": "disparo/" + DID, "status": "draft"}])

        def envia_na_segunda(fake, b):
            if fake.detail_reads == 2:
                b["status"] = "sent"
        f.on_detail = envia_na_segunda
        counts, out = self.run_fake(f, apply=True)
        self.assertEqual(counts["ja_enviado"], 1)
        self.assertFalse(any(c[0] == "PATCH" and "broadcasts" in c[1] for c in f.calls))
        self.assertEqual(f.disparo["estado"], "ENVIADO")
        self.assertIn("rascunho não alterado", out)

    def test_sent_keeps_the_previous_summary(self):
        f = Fake([pessoa("p1", "a@x.com")])
        self.run_fake(f, apply=True)
        antes = f.disparo["resultado"]
        f.broadcasts[0]["status"] = "sent"
        self.run_fake(f, apply=True)
        self.assertEqual(f.disparo["estado"], "ENVIADO")
        self.assertEqual(f.disparo["resultado"], "29/11/2026 18:00: o Resend já enviou este disparo; nada foi alterado\n" + antes)
        self.assertIn("1 vão receber", f.disparo["resultado"])

    def test_already_sent_path_only_writes_after_its_reads(self):
        f = Fake([pessoa("p1", "a@x.com")], broadcasts=[{"id": "b1", "name": "disparo/" + DID, "status": "sent"}])
        self.run_fake(f, apply=True)
        seq = [(c[0], c[1].split("/")[-1] if "resend" in c[1] else c[1].rsplit("/", 2)[-2]) for c in f.calls]
        self.assertEqual([c[0] for c in f.calls], ["GET", "GET", "GET", "PATCH"])
        self.assertTrue(f.calls[2][1].endswith("/broadcasts/b1"))
        self.assertTrue(f.calls[3][1].endswith(f"/rest/disparos/{DID}"))
        del seq

    def test_malformed_resend_items_refuse_without_writing(self):
        casos = {
            "supressao_sem_email": {"supr_raw": [{"id": "sp1", "address": "a@x.com"}]},
            "supressao_email_nulo": {"supr_raw": [{"id": "sp1", "email": None}]},
            "supressao_email_numero": {"supr_raw": [{"id": "sp1", "email": 7}]},
            "broadcast_sem_status": {"broadcasts": [{"id": "b1", "name": "disparo/" + DID}]},
            "broadcast_status_nulo": {"broadcasts": [{"id": "b1", "name": "disparo/" + DID, "status": None}]},
            "segmento_sem_nome": {"segments": [{"id": "s-existente"}]},
            "topico_ausente": {"contacts": {"a@x.com": {"id": "ca", "unsubscribed": False, "sem_topico": True}}},
            "segmento_com_email_repetido": {"dup": True},
            # r2 (Kimi P2): texto que o normalize recusa também é formato inesperado.
            "supressao_email_invalido": {"supr_raw": [{"id": "sp1", "email": "nao-e-email@"}]},
            # r2 (agy P3): o detalhe precisa ser do mesmo broadcast.
            "detalhe_sem_id": {"detalhe": {"status": "draft", "name": "disparo/" + DID}},
            "detalhe_outro_id": {"detalhe": {"id": "b2", "status": "draft", "name": "disparo/" + DID}},
        }
        for nome, kw in casos.items():
            with self.subTest(nome):
                supr_raw = kw.pop("supr_raw", None)
                dup = kw.pop("dup", False)
                detalhe = kw.pop("detalhe", None)
                if detalhe is not None:
                    kw["broadcasts"] = [{"id": "b1", "name": "disparo/" + DID, "status": "draft"}]
                f = Fake([pessoa("p1", "a@x.com")], **kw)
                if detalhe is not None:
                    f.fail = lambda fake, m, u, d, q, x=detalhe: (200, {"object": "broadcast", **x}) if m == "GET" and u.endswith("/broadcasts/b1") else None
                if supr_raw is not None:
                    f.fail = lambda fake, m, u, d, q, s=supr_raw: (200, {"object": "list", "has_more": False, "data": s}) if u.endswith("/suppressions") else None
                if dup:
                    f.segments = [{"id": "s1", "name": "disparo/" + DID}]
                    f.contacts = {"a@x.com": {"id": "ca", "unsubscribed": False}, "A@x.com": {"id": "cA", "unsubscribed": True}}
                    f.members = {"s1": {"ca", "cA"}}
                with self.assertRaises(D.SyncError) as ctx:
                    self.run_fake(f, apply=True)
                self.assertNotIn("@", str(ctx.exception))
                self.assertEqual(f.writes(), [])

    def test_person_without_deletedat_key_is_a_format_error(self):
        # r2 (agy P3): Pessoa presente sem a chave deletedAt não vira "pessoa ausente" (esvaziaria o segmento).
        p = pessoa("p1", "a@x.com")
        del p["deletedAt"]
        f = Fake([p, pessoa("p2", "b@x.com")])
        self.assertRefused(f, "Pessoa do disparo fora do formato")
        self.assertEqual(f.writes(), [])

    def test_create_that_commits_then_answers_429_is_not_repeated(self):
        # r8 (Kimi P1): POST /segments e POST /broadcasts não são idempotentes; depois de um 429, relista pelo nome
        # antes de repetir. Se a tentativa anterior gravou, para (a execução seguinte reconcilia pelo nome).
        for rota, lista in (("/segments", "segments"), ("/broadcasts", "broadcasts")):
            for gravou in (True, False):
                with self.subTest(rota=rota, gravou=gravou):
                    f = Fake([pessoa("p1", "a@x.com")])
                    n = {"post": 0}

                    def hook(fake, method, url, data, q, rota=rota, gravou=gravou):
                        if method == "POST" and url == "api.resend.com" + rota:
                            n["post"] += 1
                            if n["post"] == 1:
                                if gravou:
                                    fake.resend(method, rota, q, data)
                                return 429, {"statusCode": 429, "name": "rate_limit_exceeded"}
                        return None
                    f.fail = hook
                    if gravou:
                        self.assertRefused(f, "pode ter sido criado antes do 429")
                        self.assertEqual(n["post"], 1)
                    else:
                        counts, _ = self.run_fake(f, apply=True)
                        self.assertEqual(counts["enviaveis"], 1)
                        self.assertEqual(n["post"], 2)
                    nome = "disparo/" + DID
                    self.assertEqual(len([x for x in getattr(f, lista) if x.get("name") == nome]), 1)
                    if gravou:  # a execução seguinte reconcilia pelo nome, sem duplicar
                        f.fail = None
                        f.calls.clear()
                        self.run_fake(f, apply=True)
                        self.assertEqual(len([x for x in f.segments if x.get("name") == nome]), 1)
                        self.assertEqual(len([x for x in f.broadcasts if x.get("name") == nome]), 1)

    def test_link_without_person_id_or_person_without_id_refuses(self):
        # r7 (Kimi P2): pessoaId ausente e Pessoa presente sem id não viram "pessoa ausente" (que tiraria do segmento).
        def sem_chave(f):
            del f.links[0]["pessoaId"]
            del f.links[0]["pessoa"]["id"]

        def pessoa_sem_id(f):
            f.links[0]["pessoaId"] = None
            del f.links[0]["pessoa"]["id"]

        def pid_nulo_com_pessoa(f):
            f.links[0]["pessoaId"] = None

        def pid_malformado(f):
            f.links[0]["pessoaId"] = f.links[0]["pessoa"]["id"] = "a b"
        def sem_chave_e_sem_pessoa(f):
            del f.links[0]["pessoaId"]
            f.links[0]["pessoa"] = None
        for nome, muda in (("sem_chave_pessoaId", sem_chave), ("sem_chave_e_sem_pessoa", sem_chave_e_sem_pessoa), ("pessoa_sem_id", pessoa_sem_id),
                           ("pessoaId_nulo_com_pessoa", pid_nulo_com_pessoa), ("pessoaId_malformado", pid_malformado)):
            with self.subTest(nome):
                f = Fake([pessoa("p1", "a@x.com"), pessoa("p2", "b@x.com")],
                         contacts={"a@x.com": {"id": "ca", "unsubscribed": False}, "b@x.com": {"id": "cb", "unsubscribed": False}},
                         segments=[{"id": "s1", "name": "disparo/" + DID}])
                f.members = {"s1": {"ca", "cb"}}
                muda(f)
                self.assertRefused(f, "destinat")
                self.assertEqual(f.writes(), [])
                self.assertEqual(f.members["s1"], {"ca", "cb"})

    def test_malformed_resend_ids_refuse_before_any_write(self):
        # r6 (Kimi P2): todo id do Resend precisa caber nas rotas permitidas já na leitura, antes da primeira escrita.
        for ruim in ("bad/id", "", "a b", "x?y", 7):
            with self.subTest(ruim=ruim):
                f = Fake([pessoa("p1", "a@x.com"), pessoa("p2", "b@x.com")],
                         contacts={"a@x.com": {"id": "ca", "unsubscribed": False}, "b@x.com": {"id": "cb", "unsubscribed": False},
                                   "c@x.com": {"id": ruim, "unsubscribed": False}},
                         segments=[{"id": "s1", "name": "disparo/" + DID}])
                f.members = {"s1": {"cb", ruim}}  # a entra (inclusão planejada) e c sai (id malformado)
                self.assertRefused(f, "fora do formato")
                self.assertEqual(f.writes(), [])

    def test_repeated_person_link_is_validated_too(self):
        # r5 (Kimi P2): a segunda ligação da mesma Pessoa passa pela mesma validação de formato.
        for nome, muda in (("sem_bloqueado", lambda p: p.pop("bloqueado")), ("sem_deletedat", lambda p: p.pop("deletedAt")),
                           ("emails_ruins", lambda p: p.__setitem__("emails", None))):
            with self.subTest(nome):
                segunda = pessoa("p1", "a@x.com")
                muda(segunda)
                f = Fake([pessoa("p1", "a@x.com"), segunda, pessoa("p2", "b@x.com")])
                self.assertRefused(f, "fora do formato" if nome != "sem_bloqueado" else "campo Bloqueado vazio")
                self.assertEqual(f.writes(), [])

    def test_link_without_the_person_key_is_a_format_error(self):
        # r5 (agy P3): ligação sem a chave pessoa (depth ignorado) não vira "pessoa ausente".
        f = Fake([pessoa("p1", "a@x.com")])
        del f.links[0]["pessoa"]
        self.assertRefused(f, "destinatário com Pessoa fora do formato")
        self.assertEqual(f.writes(), [])

    def test_oauth_file_that_is_not_an_object_is_a_format_error(self):
        # r5 (agy P4): JSON válido que não é objeto vira SyncError, não AttributeError.
        for conteudo in ("[]", "null", '"x"'):
            with self.subTest(conteudo=conteudo):
                with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
                    fh.write(conteudo)
                try:
                    with self.assertRaises(D.SyncError) as ctx:
                        D.ler_doc(DOC_ID, fh.name, lambda *a: (_ for _ in ()).throw(AssertionError("sem rede")))
                    self.assertIn("credencial do Google", str(ctx.exception))
                finally:
                    os.unlink(fh.name)

    def test_crm_change_during_the_run_stops_before_the_draft(self):
        # r4 (Kimi P1): bloqueio, lixeira ou ligação removida no Twenty durante a execução não chegam ao rascunho.
        def bloqueia(fake):
            fake.links[0]["pessoa"]["bloqueado"] = True

        def lixeira(fake):
            fake.links[0]["pessoa"]["deletedAt"] = "2026-11-29T18:00:00.000Z"

        def desliga(fake):
            del fake.links[0]

        for nome, muda in (("bloqueio", bloqueia), ("lixeira", lixeira), ("ligacao_removida", desliga)):
            with self.subTest(nome):
                f = Fake([pessoa("p1", "a@x.com"), pessoa("p2", "b@x.com")])

                def no_segmento(fake, method, url, data, q, muda=muda):
                    if method == "POST" and url.endswith("/segments"):
                        muda(fake)
                    return None
                f.fail = no_segmento
                self.assertRefused(f, "o disparo mudou no CRM durante a execução")
                self.assertEqual(f.broadcasts, [])
                self.assertNotEqual(f.disparo["estado"], "RASCUNHO_CRIADO")
                self.assertIn("ERRO depois de começar a gravar no Resend", f.disparo["resultado"])

    def test_blocked_field_is_checked_even_in_the_trash(self):
        # r4 (Kimi P1): Pessoa na lixeira também precisa de Bloqueado booleano (falha fechada).
        for v in ("__sem__", "true", 1, [], {}, None):
            with self.subTest(v=v):
                lixo = pessoa("p1", "mesmo@x.com", deleted="2026-11-01T00:00:00.000Z")
                if v == "__sem__":
                    del lixo["bloqueado"]
                else:
                    lixo["bloqueado"] = v
                f = Fake([lixo, pessoa("p2", "mesmo@x.com")])
                self.assertRefused(f, "campo Bloqueado vazio")
                self.assertEqual(f.writes(), [])

    def test_contact_read_with_another_email_refuses_before_writing(self):
        # r4 (Kimi P2): o contato devolvido precisa ser o do email pedido.
        for resposta in ({"object": "contact", "id": "cb", "email": "b@x.com", "unsubscribed": False},
                         {"object": "contact", "id": "cb", "unsubscribed": False}):
            with self.subTest(resposta=resposta):
                f = Fake([pessoa("p1", "a@x.com")])
                f.fail = lambda fake, m, u, d, q, x=resposta: (200, x) if m == "GET" and u.endswith("/contacts/a@x.com") else None
                msg = self.assertRefused(f, "contato do Resend fora do formato")
                self.assertNotIn("@", msg)
                self.assertEqual(f.writes(), [])

    def test_429_on_contact_creation_rereads_before_retrying(self):
        # r4 (agy P3): no 429 do POST /contacts, a releitura do contato se repete antes de cada nova tentativa.
        f = Fake([pessoa("p1", "a@x.com")])
        estado = {"n": 0}

        def limita(fake, method, url, data, q):
            if method == "POST" and url.endswith("/contacts"):
                estado["n"] += 1
                if estado["n"] == 1:
                    fake.contacts["a@x.com"] = {"id": "ca", "unsubscribed": True}  # apareceu e saiu durante a espera
                    return 429, {"statusCode": 429, "name": "rate_limit_exceeded"}
            return None
        f.fail = limita
        self.assertRefused(f, "apareceu no Resend durante a execução")
        self.assertEqual(estado["n"], 1)
        self.assertTrue(f.contacts["a@x.com"]["unsubscribed"])
        self.assertEqual(f.broadcasts, [])
        # Controle: 429 sem ninguém aparecer cria normalmente, com a releitura entre as duas tentativas.
        g = Fake([pessoa("p1", "a@x.com")])
        estado["n"] = 0
        g.fail = lambda fake, method, url, data, q: ((estado.__setitem__("n", estado["n"] + 1) or (429, {"name": "rate_limit_exceeded"}))
                                                     if method == "POST" and url.endswith("/contacts") and estado["n"] == 0 else None)
        counts, _ = self.run_fake(g, apply=True)
        self.assertEqual(counts["enviaveis"], 1)
        seq = [(c[0], c[1].split("api.resend.com")[-1]) for c in g.calls if "api.resend.com" in c[1] and "/contacts" in c[1] and "segment" not in c[1]]
        i = seq.index(("POST", "/contacts"))
        self.assertEqual(seq[i:i + 3], [("POST", "/contacts"), ("GET", "/contacts/a@x.com"), ("POST", "/contacts")])
        self.assertEqual(len(g.broadcasts), 1)

    def test_json_content_type_in_any_case(self):
        # r4 (agy P4): Content-Type JSON em maiúsculas ainda é JSON.
        class R:
            status = 200
            headers = {"Content-Type": "Application/JSON; charset=utf-8"}

            def read(self):
                return b'{"ok": true}'

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False
        orig = D.urllib.request.urlopen
        D.urllib.request.urlopen = lambda req, timeout=60: R()
        try:
            self.assertEqual(D._texto_transport("GET", "https://api.resend.com/x", {}, None), (200, {"ok": True}))
        finally:
            D.urllib.request.urlopen = orig

    def test_person_with_odd_deletedat_is_a_format_error(self):
        # r3 (agy P4): deletedAt só pode ser nulo ou texto não vazio.
        for v in ("", False, 0, 5):
            with self.subTest(v=v):
                f = Fake([pessoa("p1", "a@x.com", deleted=v), pessoa("p2", "b@x.com")])
                self.assertRefused(f, "Pessoa do disparo fora do formato")
                self.assertEqual(f.writes(), [])

    def test_blocked_person_in_the_trash_still_blocks_its_emails(self):
        # r3 (Kimi P1): Pessoa bloqueada na lixeira continua barrando os emails dela (principal e adicional) em outra Pessoa.
        lixo = pessoa("p1", "Mesmo@x.com", bloqueado=True, deleted="2026-11-01T00:00:00.000Z")
        lixo["emails"]["additionalEmails"] = ["adicional@x.com"]
        f = Fake([lixo, pessoa("p2", "mesmo@x.com"), pessoa("p3", "adicional@x.com"), pessoa("p4", "c@x.com")])
        counts, _ = self.run_fake(f, apply=True)
        self.assertEqual((counts["pessoa_ausente"], counts["bloqueado"], counts["enviaveis"]), (1, 2, 1))
        self.assertEqual({f.by_id(c) for c in f.members[f.segments[0]["id"]]}, {"c@x.com"})
        # Na lixeira sem bloqueio, não barra ninguém.
        livre = pessoa("p1", "mesmo@x.com", deleted="2026-11-01T00:00:00.000Z")
        counts, _ = self.run_fake(Fake([livre, pessoa("p2", "mesmo@x.com")]))
        self.assertEqual((counts["pessoa_ausente"], counts["bloqueado"], counts["enviaveis"]), (1, 0, 1))

    def test_contact_that_appears_before_its_creation_is_not_reactivated(self):
        # r3 (Kimi P1): o POST /contacts é upsert; quem apareceu no Resend (e saiu) entre as leituras não é reativado.
        f = Fake([pessoa("p1", "a@x.com")])

        def aparece(fake, method, url, data, q):
            if method == "POST" and url.endswith("/segments") and "a@x.com" not in fake.contacts:
                fake.contacts["a@x.com"] = {"id": "ca", "unsubscribed": True}
            return None
        f.fail = aparece
        self.assertRefused(f, "apareceu no Resend durante a execução")
        self.assertFalse(any(c[0] == "POST" and c[1].endswith("/contacts") for c in f.calls))
        self.assertTrue(f.contacts["a@x.com"]["unsubscribed"])
        self.assertEqual(f.broadcasts, [])
        self.assertIn("ERRO depois de começar a gravar no Resend", f.disparo["resultado"])

    def test_topic_listed_twice_refuses(self):
        # r2 (Kimi P1): o tópico repetido na resposta, mesmo com o mesmo estado, é formato inesperado.
        for estados in (("opt_in", "opt_out"), ("opt_in", "opt_in")):
            with self.subTest(estados=estados):
                f = Fake([pessoa("p1", "a@x.com")], contacts={"a@x.com": {"id": "ca", "unsubscribed": False}})
                f.fail = lambda fake, m, u, d, q, e=estados: (200, {"object": "list", "has_more": False, "data": [
                    {"id": TOPIC, "name": "x", "subscription": e[0]}, {"id": TOPIC, "name": "x", "subscription": e[1]}]}) if u.endswith("/topics") else None
                self.assertRefused(f, "tópicos do contato fora do formato")
                self.assertEqual(f.writes(), [])

    def test_sent_while_emptying_the_segment_is_marked_sent(self):
        # r2 (Kimi P1, agy P4): envio durante a última retirada não volta o disparo a "Montando".
        f = Fake([pessoa("p1", "a@x.com")])
        self.run_fake(f, apply=True)
        antes = f.disparo["resultado"]
        f.links = []

        def envia_no_delete(fake, method, url, data, q):
            if method == "DELETE" and "/segments/" in url:
                fake.broadcasts[0]["status"] = "sent"
            return None
        f.fail = envia_no_delete
        counts, out = self.run_fake(f, apply=True)
        self.assertEqual(counts["ja_enviado"], 1)
        self.assertEqual(f.disparo["estado"], "ENVIADO")
        self.assertTrue(f.disparo["resultado"].endswith("\n" + antes))
        self.assertIn("enviado durante a execução", out)

    def test_unexpected_failure_after_writing_is_recorded(self):
        # r2 (Kimi P2): exceção que não é SyncError depois da primeira escrita também fica no Resultado, sem detalhe.
        f = Fake([pessoa("p1", "a@x.com")])

        def quebra(fake, method, url, data, q):
            if method == "POST" and "/segments/" in url:
                return RuntimeError("detalhe com a@x.com")
            return None
        f.fail = quebra
        with self.assertRaises(RuntimeError):
            self.run_fake(f, apply=True)
        self.assertIn("ERRO depois de começar a gravar no Resend (falha inesperada: RuntimeError)", f.disparo["resultado"])
        self.assertNotIn("@", f.disparo["resultado"])

    def test_failure_to_record_the_error_keeps_the_original_error(self):
        # r2 (agy P4): falha de transporte ao gravar o erro no Twenty não mascara o erro do Resend.
        f = Fake([pessoa("p1", "a@x.com")])

        def dupla(fake, method, url, data, q):
            if method == "POST" and url.endswith("/contacts"):
                return 422, {"statusCode": 422, "name": "validation_error", "message": "x"}
            if method == "PATCH" and "127.0.0.1" in url:
                return TimeoutError("twenty timeout")
            return None
        f.fail = dupla
        with self.assertRaises(D.SyncError):
            self.run_fake(f, apply=True)

    def test_disparo_by_exact_name(self):
        f = Fake([pessoa("p1", "a@x.com")])
        counts, _ = self.run_fake(f, ref="Lançamento")
        self.assertEqual(counts["enviaveis"], 1)
        self.assertRefused(Fake([pessoa("p1", "a@x.com")]), "0 disparos com esse nome", ref="Outro")

    def test_same_person_linked_twice_counts_once(self):
        p = pessoa("p1", "")
        counts, _ = self.run_fake(Fake([p, p, pessoa("p2", "a@x.com")]))
        self.assertEqual((counts["repetido"], counts["sem_email"], counts["enviaveis"]), (1, 1, 1))

    def test_two_disparos_with_the_same_name_refuse(self):
        f = Fake([pessoa("p1", "a@x.com")])
        orig = f.twenty

        def dobra(method, path, q, data):
            st, body = orig(method, path, q, data)
            if path == "/rest/disparos" and body["data"]["disparos"]:
                outro = {**body["data"]["disparos"][0], "id": "99999999-2222-4333-8444-555555555555"}
                body = {**body, "data": {"disparos": body["data"]["disparos"] + [outro]}, "totalCount": 2}
            return st, body
        f.twenty = dobra
        self.assertRefused(f, "2 disparos com esse nome", ref="Lançamento")
        self.assertEqual(f.writes(), [])

    def test_resend_lists_are_read_to_the_last_page(self):
        supr = [f"s{i}@x.com" for i in range(150)] + ["a@x.com"]  # o email do destinatário está na 2ª página
        counts, _ = self.run_fake(Fake([pessoa("p1", "a@x.com"), pessoa("p2", "b@x.com")], supr=supr))
        self.assertEqual((counts["invalido"], counts["enviaveis"]), (1, 1))

    def test_reads_every_page_of_links(self):
        ps = [pessoa(f"p{i}", f"u{i}@x.com") for i in range(5)]
        counts, _ = self.run_fake(Fake(ps, page=2))
        self.assertEqual((counts["destinatarios"], counts["enviaveis"]), (5, 5))

    def test_sent_broadcast_is_never_touched(self):
        bc = [{"id": "bsent", "name": "disparo/" + DID, "status": "sent"}]
        f = Fake([pessoa("p1", "a@x.com")], broadcasts=bc)
        counts, out = self.run_fake(f, apply=True)
        self.assertEqual(counts["ja_enviado"], 1)
        self.assertEqual(f.resend_writes(), [])
        self.assertEqual(f.disparo["estado"], "ENVIADO")
        f2 = Fake([pessoa("p1", "a@x.com")], broadcasts=bc)
        self.run_fake(f2, apply=False)
        self.assertEqual(f2.writes(), [])
        f3 = Fake([pessoa("p1", "a@x.com")], estado="ENVIADO")
        self.run_fake(f3, apply=True)
        self.assertEqual(f3.writes(), [])

    def test_nobody_left_refuses_without_writing(self):
        f = Fake([pessoa("p1", "a@x.com", bloqueado=True)])
        self.assertRefused(f, "ninguém para receber")
        self.assertEqual(f.writes(), [])

    def test_d1_block_is_checked_again_before_the_draft(self):
        f = Fake([pessoa("p1", "a@x.com"), pessoa("p2", "b@x.com")])

        def bloqueia_no_meio(fake, method, url, data, q):
            if method == "POST" and url.endswith("/contacts") is False and "/segments/" in url and not fake.db.execute("SELECT 1 FROM email_bloqueado").fetchall():
                fake.seed(h("b@x.com"))
            return None
        f.fail = bloqueia_no_meio
        self.assertRefused(f, "lista de bloqueados: rascunho não criado")
        self.assertEqual(f.broadcasts, [])
        self.assertIn("ERRO depois de começar a gravar no Resend", f.disparo["resultado"])

    def test_segment_reread_mismatch_stops_before_the_draft(self):
        f = Fake([pessoa("p1", "a@x.com"), pessoa("p2", "b@x.com")])

        def perde_um(fake, method, url, data, q):
            if method == "POST" and "/segments/" in url and url.split("/")[-3] == fake.contacts.get("b@x.com", {}).get("id"):
                return 200, {"id": "x"}  # responde sucesso sem incluir
            return None
        f.fail = perde_um
        self.assertRefused(f, "o segmento relido não bate")
        self.assertEqual(f.broadcasts, [])
        self.assertIn("Rode de novo", f.disparo["resultado"])
        self.assertNotEqual(f.disparo["estado"], "RASCUNHO_CRIADO")

    def test_read_failures_write_nothing(self):
        def resp(cond, r):
            return lambda fake, m, url, data, q: r if cond(m, url, q) else None
        casos = {
            "twenty_destinatarios": resp(lambda m, u, q: "destinatariosDisparo" in u, (500, {})),
            "twenty_total_errado": resp(lambda m, u, q: "destinatariosDisparo" in u,
                                        (200, {"data": {"destinatariosDisparo": []}, "pageInfo": {"hasNextPage": False}, "totalCount": 3})),
            "google_token": resp(lambda m, u, q: "oauth2" in u, (400, {"error": "invalid_grant"})),
            "google_export": resp(lambda m, u, q: "googleapis.com/drive" in u, (403, "<html>")),
            "d1": resp(lambda m, u, q: "cloudflare" in u, (200, {"success": True, "result": []})),
            "supressoes": resp(lambda m, u, q: u.endswith("/suppressions"), (200, {"data": [], "has_more": None})),
            "contato_404_estranho": resp(lambda m, u, q: "/contacts/" in u and "@" in u, (404, {})),
            "topicos": resp(lambda m, u, q: u.endswith("/topics"), (200, {"data": [{"id": TOPIC, "subscription": "?"}], "has_more": False})),
            "segmentos": resp(lambda m, u, q: u.endswith("/segments") and m == "GET", (500, {})),
            "broadcasts": resp(lambda m, u, q: u.endswith("/broadcasts") and m == "GET", (200, {"data": "x", "has_more": False})),
            "transporte": resp(lambda m, u, q: u.endswith("/suppressions"), OSError("caiu")),
        }
        for nome, fail in casos.items():
            with self.subTest(nome):
                f = Fake([pessoa("p1", "a@x.com", first="A"), pessoa("p2", "b@x.com")],
                         contacts={"b@x.com": {"id": "cb", "unsubscribed": False}}, fail=fail)
                with self.assertRaises(D.SyncError):
                    self.run_fake(f, apply=True)
                self.assertEqual(f.writes(), [])

    def test_disparo_validation(self):
        casos = {
            "sem_documento": ({"doc_url": ""}, "Documento do disparo vazio"),
            "nao_google_doc": ({"doc_url": "https://example.com/doc"}, "não é um Google Doc"),
            "arquivo_do_drive": ({"doc_url": f"https://drive.google.com/file/d/{DOC_ID}/view"}, "não é um Google Doc"),
            "dominio_parecido": ({"doc_url": f"https://docs.google.com.evil.example/document/d/{DOC_ID}/edit"}, "não é um Google Doc"),
            "estado_vazio": ({"estado": None}, "Estado vazio"),
            "lixeira": ({"disparo_extra": {"deletedAt": "2026-11-01T00:00:00Z"}}, "disparo na lixeira"),
            "sem_deletedat": ({"disparo_extra": {"deletedAt": "__apagar__"}}, "disparo na lixeira ou fora do formato"),
            "outro_id": ({"disparo_extra": {"id": "99999999-2222-4333-8444-555555555555"}}, "disparo não encontrado"),
        }
        for nome, (kw, msg) in casos.items():
            with self.subTest(nome):
                f = Fake([pessoa("p1", "a@x.com")], **kw)
                self.assertRefused(f, msg)
                self.assertEqual(f.writes(), [])

    def test_link_in_trash_or_name_mismatch_refuses(self):
        f = Fake([pessoa("p1", "a@x.com")])
        f.links[0]["deletedAt"] = "2026-11-01T00:00:00.000Z"
        self.assertRefused(f, "destinatário fora do formato")
        f = Fake([pessoa("p1", "a@x.com")])
        orig = f.twenty

        def outro_nome(method, path, q, data):
            st, body = orig(method, path, q, data)
            if path == "/rest/disparos" and body["data"]["disparos"]:
                body["data"]["disparos"][0]["name"] = "Outro"
            return st, body
        f.twenty = outro_nome
        self.assertRefused(f, "outro nome", ref="Lançamento")

    def test_person_with_empty_bloqueado_or_bad_emails_refuses(self):
        p = pessoa("p1", "a@x.com")
        p["bloqueado"] = None
        self.assertRefused(Fake([p]), "Bloqueado vazio")
        p = pessoa("p1", "a@x.com")
        p["emails"] = {"additionalEmails": []}
        self.assertRefused(Fake([p]), "emails fora do formato")

    def test_doc_problems_refuse_before_any_write(self):
        casos = {
            "sem_assunto": (DOC.replace("Assunto:", "Titulo:"), 'precisa ser "Assunto: ..."'),
            "imagem": (DOC.replace("<p><span>Oi,</span></p>", '<p><span><img src="https://x/y.png"></span></p>'), "<img>"),
            "tabela": (DOC.replace("<p><span>Oi,</span></p>", "<table><tr><td>x</td></tr></table>"), "<table>"),
            "link_js": (DOC.replace("https://www.google.com/url?q=https://guifav.dev/?utm_source%3Dx&amp;sa=D\">guifav", "javascript:alert(1)\">guifav"), "link fora da lista"),
            "link_js_com_host": (DOC.replace("https://www.google.com/url?q=https://guifav.dev/?utm_source%3Dx&amp;sa=D\">guifav", "javascript://x%0aalert(1)\">guifav"), "link fora da lista"),
            "link_js_embrulhado": (DOC.replace("https://www.google.com/url?q=https://guifav.dev/?utm_source%3Dx&amp;sa=D\">guifav", "https://www.google.com/url?q=javascript://x%250aalert(1)&amp;sa=D\">guifav"), "link fora da lista"),
            "so_assunto": ('<html><body><p><span>Assunto: x</span></p></body></html>', "sem texto depois do assunto"),
            "assunto_com_quebra": (DOC.replace("<span>&nbsp;Juntei tudo</span>", "<span>&nbsp;Juntei tudo</span><br><span>Oi pessoal</span>"), "sozinho na primeira linha"),
            # r2 (agy P4): retorno de carro avulso também é quebra.
            "assunto_com_retorno": (DOC.replace("<span>&nbsp;Juntei tudo</span>", "<span>&nbsp;Juntei tudo&#13;Oi pessoal</span>"), "sozinho na primeira linha"),
            "link_com_espaco_dentro": (DOC.replace("https://www.google.com/url?q=https://guifav.dev/?utm_source%3Dx&amp;sa=D\">guifav", "https://www.google.com/url?q=https://guifav.dev/a%0d%0aSet-Cookie:x&amp;sa=D\">guifav"), "caractere de controle"),
        }
        for nome, (doc, msg) in casos.items():
            with self.subTest(nome):
                f = Fake([pessoa("p1", "a@x.com")], doc_html=doc)
                self.assertRefused(f, msg)
                self.assertEqual(f.writes(), [])

    def test_preview_files_in_simulation(self):
        f = Fake([pessoa("p1", "a@x.com")])
        out = io.StringIO()
        D.run(TS.Clients(self.env, f, sleep=lambda s: None), D.Resend("re_x", f, sleep=lambda s: None), self.env, DID,
              out=out, preview_dir=os.path.join(self.tmp, "prev"), transport=f)
        with open(os.path.join(self.tmp, "prev", "email.html"), encoding="utf-8") as fh:
            self.assertIn("Oi,", fh.read())
        self.assertEqual(f.writes(), [])


class DocTest(unittest.TestCase):
    def test_converts_google_doc(self):
        assunto, blocos, pre = D.Doc(DOC).convert()
        self.assertEqual(assunto, "Juntei tudo")
        self.assertIsNone(pre)  # #275: sem linha de pre-header, o automático
        html = "".join(b[0] for b in blocos)
        texto = "\n\n".join(b[1] for b in blocos)
        self.assertIn('<a href="https://guifav.dev/?utm_source=x">guifav.dev</a>', html)  # #229: sem estilo, azul do leitor
        self.assertEqual(html.count("<a "), 1)  # o link só com espaço vira espaço
        self.assertIn("<strong>Blog</strong>", html)
        self.assertIn("<em>Abraço,</em><br>Guilherme", html)
        # YouTube com sub-lista aninhada dentro do próprio <li>, e Instagram de volta no nível 0
        self.assertRegex(html, r"YouTube:<ul [^>]*><li [^>]*>@canal1</li><li [^>]*>@canal2</li></ul></li><li [^>]*>Instagram</li></ul>")
        self.assertIn("guifav.dev (https://guifav.dev/?utm_source=x). Veja:", texto)
        self.assertIn("- YouTube:\n  - @canal1\n  - @canal2\n- Instagram", texto)
        self.assertNotIn("Assunto", html)

    def test_mixed_lists_keep_nesting_and_numbering(self):
        doc = ('<html><body><p><span>Assunto: a</span></p>'
               '<ol class="lst-kix_m-0"><li><span>Primeiro</span></li></ol>'
               '<ul class="lst-kix_n-1"><li><span>Subitem</span></li></ul>'
               '<ol class="lst-kix_m-0"><li><span>Segundo</span></li></ol></body></html>')
        _, blocos, _ = D.Doc(doc).convert()
        self.assertEqual(len(blocos), 1)
        self.assertRegex(blocos[0][0], r"^<ol [^>]*><li [^>]*>Primeiro<ul [^>]*><li [^>]*>Subitem</li></ul></li><li [^>]*>Segundo</li></ol>$")
        self.assertEqual(blocos[0][1], "1. Primeiro\n  - Subitem\n2. Segundo")

    def test_list_type_change_at_the_same_level_opens_a_new_list(self):
        doc = ('<html><body><p><span>Assunto: a</span></p>'
               '<ul class="lst-kix_m-0"><li><span>Marcador</span></li></ul>'
               '<ol class="lst-kix_n-0"><li><span>Numerado</span></li></ol></body></html>')
        _, blocos, _ = D.Doc(doc).convert()
        self.assertRegex(blocos[0][0], r"^<ul [^>]*><li [^>]*>Marcador</li></ul><ol [^>]*><li [^>]*>Numerado</li></ol>$")
        self.assertEqual(blocos[0][1], "- Marcador\n1. Numerado")

    def test_link_spaces_at_the_ends_are_trimmed(self):
        self.assertEqual(D._href("  https://guifav.dev/  "), "https://guifav.dev/")
        self.assertEqual(D._href("https://www.google.com/url?q=%20https://guifav.dev/x%20&sa=D"), "https://guifav.dev/x")

    def test_list_level_never_jumps(self):
        doc = ('<html><body><p><span>Assunto: a</span></p><ul class="lst-kix_z-2"><li><span>fundo</span></li></ul></body></html>')
        _, blocos, _ = D.Doc(doc).convert()
        self.assertEqual(blocos[0][0].count("<ul "), 1)
        self.assertEqual(blocos[0][1], "- fundo")

    def test_plain_email_only_bold_italic_underline_spacing_and_indent(self):
        # #229 (decisão do Gui): sem fundo, cartão, fonte, tamanho ou cor; títulos em negrito no tamanho do texto, com
        # uma linha em branco antes; sublinhado do Doc vira <u>; linha horizontal vira * * *.
        doc = ('<html><body><p><span>Assunto: a</span></p>'
               '<h1><span>Título</span></h1><h2><span style="font-weight:400">Sub</span></h2>'
               '<p><span style="text-decoration:underline">sublinhado</span><span> e </span>'
               '<span style="font-weight:700;font-style:italic;text-decoration:underline">tudo</span></p><hr>'
               '<ul class="lst-kix_a-0"><li><span>item</span></li></ul></body></html>')
        _, blocos, _ = D.Doc(doc).convert()
        corpo = "".join(b[0] for b in blocos)
        self.assertIn('<p style="margin:32px 0 16px;"><strong>Título</strong></p>', corpo)
        self.assertIn('<p style="margin:32px 0 16px;"><strong>Sub</strong></p>', corpo)
        self.assertIn("<u>sublinhado</u> e ", corpo)
        self.assertRegex(corpo, r"<(strong|em|u)>(<(strong|em|u)>){2}tudo(</(strong|em|u)>){3}")
        self.assertIn('<p style="margin:0 0 16px;">* * *</p>', corpo)
        self.assertIn('<ul style="margin:0 0 16px;padding-left:24px;"><li style="margin:0 0 6px;">item</li></ul>', corpo)
        self.assertNotRegex(corpo, r"<h[1-6]|<hr|font-|color|background")
        self.assertEqual([b[1] for b in blocos], ["Título", "Sub", "sublinhado e tudo", "* * *", "- item"])
        html, _ = D.render("a", blocos)
        self.assertNotRegex(html, r"font-|background|<table|border|Georgia|max-width:600")
        # Só o rodapé tem cor: cinza claro no texto e nos dois links (decisão do Gui, 23/12/2026).
        antes, rodape = html.split('<p style="margin:32px 0 0;color:#999999;">')
        self.assertNotIn("color", antes)
        self.assertEqual(rodape, D.FOOTER + '<br>'
                         '<a href="{{{RESEND_UNSUBSCRIBE_URL}}}" style="color:#999999;">Sair da lista</a> &middot; '
                         '<a href="https://guifav.dev/privacidade/" style="color:#999999;">Privacidade</a></p>'
                         '</div></body></html>')
        self.assertLess(html.index("* * *"), html.index(D.FOOTER))

    def test_render_is_a_letter_with_footer(self):
        html, texto = D.render("Assunto", [("<p>x</p>", "x" * 50)])
        self.assertIn(D.FOOTER, html)
        self.assertIn("Sair da lista", html)
        self.assertIn("https://guifav.dev/privacidade/", texto)
        with self.assertRaises(D.SyncError):
            D.render("a", [("<p>" + "x" * 120000 + "</p>", "x")])


OCULTO = re.compile(r'<div style="display:none;max-height:0;overflow:hidden;opacity:0;">(.*?)</div>', re.S)
CORPO_PRE = ('<p><span>Duas coisas boas que preparei para voce:</span></p>'  # 40 caracteres: o automático pula
             '<p><span>Primeiro item, com texto suficiente para ser escolhido como previa automatica.</span></p>'
             '<ul class="lst-kix_p-0"><li><span>um item</span></li></ul>'
             '<p><span>Abraço</span></p>')


def doc_pre(*linhas: str, corpo: str = CORPO_PRE) -> str:
    """Doc com o Assunto, as linhas dadas (HTML de parágrafos) logo abaixo dele e o corpo."""
    return '<html><body><p><span>Assunto: Coisas boas</span></p>' + "".join(linhas) + corpo + "</body></html>"


def oculto(html: str) -> str:
    (m,) = OCULTO.findall(html)
    return m


def corpo_visivel(html: str) -> str:
    """O HTML do email sem o pre-header oculto."""
    return OCULTO.sub("", html, count=1)


class PreheaderTest(unittest.TestCase):
    """#275: linha opcional "Pre-header: ..." logo abaixo do Assunto vira a prévia oculta do email."""

    def convert_render(self, doc):
        assunto, blocos, pre = D.Doc(doc).convert()
        html, texto = D.render(assunto, blocos, pre)
        return assunto, blocos, pre, html, texto

    def test_explicit_preheader_is_hidden_and_absent_from_body_and_text(self):
        doc = doc_pre('<p><span style="font-weight:700">Pre-header:</span><span>&nbsp;Pra fechar bem esse ano</span></p>')
        assunto, blocos, pre, html, texto = self.convert_render(doc)
        self.assertEqual(assunto, "Coisas boas")
        self.assertEqual(pre, "Pra fechar bem esse ano")
        self.assertEqual(oculto(html), "Pra fechar bem esse ano")
        self.assertEqual(html.count("Pra fechar bem esse ano"), 1)  # só no oculto
        self.assertNotIn("Pra fechar", corpo_visivel(html))
        self.assertNotRegex(html, r"(?i)pr[eé][ -]?header")
        self.assertNotIn("Pra fechar", texto)
        self.assertNotRegex(texto, r"(?i)pr[eé][ -]?header")
        # o corpo é o mesmo de um Doc sem a linha
        _, blocos_sem, pre_sem = D.Doc(doc_pre()).convert()
        self.assertEqual(blocos, blocos_sem)
        self.assertIsNone(pre_sem)
        self.assertEqual(blocos[0][1], "Duas coisas boas que preparei para voce:")

    def test_without_preheader_the_automatic_choice_is_unchanged(self):
        assunto, blocos, pre, html, texto = self.convert_render(doc_pre())
        self.assertIsNone(pre)
        # primeiro bloco com mais de 40 caracteres; a abertura de exatamente 40 é pulada, como antes
        self.assertEqual(oculto(html), "Primeiro item, com texto suficiente para ser escolhido como previa automatica.")
        self.assertEqual(D.render(assunto, blocos), (html, texto))  # sem o argumento, o mesmo email
        # nenhum bloco acima de 40: o primeiro bloco
        b = [("<p>a</p>", "curto"), ("<p>b</p>", "x" * 40)]
        self.assertEqual(oculto(D.render("a", b)[0]), "curto")
        # acima de 200: corta em 197, tira o espaço do fim e põe reticências
        self.assertEqual(oculto(D.render("a", [("<p>x</p>", "y" * 300)])[0]), "y" * 197 + "...")
        self.assertEqual(oculto(D.render("a", [("<p>x</p>", "a" * 196 + " " + "b" * 50)])[0]), "a" * 196 + "...")
        self.assertEqual(oculto(D.render("a", [("<p>x</p>", "z" * 200)])[0]), "z" * 200)
        # quebra de linha do bloco automático vira espaço
        self.assertEqual(oculto(D.render("a", [("<p>x</p>", "linha um bem comprida aqui\nlinha dois bem comprida")])[0]),
                         "linha um bem comprida aqui linha dois bem comprida")

    def test_label_variants(self):
        rotulos = ["Pre-header:", "pre-header:", "PRE-HEADER:", "Pre-header :", "Preheader:", "preheader :",
                   "Pré-header:", "pré-header:", "PRÉ-HEADER:", "Pre header:", "Pré header :", "Préheader:",
                   "Pre-header&nbsp;:", "Pre-header:&nbsp;&nbsp;", "Pre - header:"]
        for r in rotulos:
            with self.subTest(r):
                _, blocos, pre, html, texto = self.convert_render(doc_pre(f"<p><span>{r} Prévia certa</span></p>"))
                self.assertEqual(pre, "Prévia certa")
                self.assertEqual(oculto(html), "Prévia certa")
                self.assertNotIn("Prévia certa", corpo_visivel(html))
                self.assertNotIn("Prévia certa", texto)
                self.assertEqual(len(blocos), 4)

    def test_label_split_across_spans_and_blank_paragraph_between(self):
        doc = doc_pre('<p><span></span></p>',
                      '<p><span style="font-weight:700">Pré</span><span style="font-weight:700">-header</span>'
                      '<span>: Pra </span><span style="font-style:italic">fechar</span></p>')
        _, _, pre, html, _ = self.convert_render(doc)
        self.assertEqual(pre, "Pra fechar")
        self.assertEqual(oculto(html), "Pra fechar")

    def test_not_a_label_stays_in_the_body(self):
        # parecido, mas não é o rótulo: fica no corpo e o automático segue valendo
        for linha in ("Preheaders: x", "Pre-headers: x", "O pre-header: x", "Pre-header sem dois pontos",
                      "Prefácio: x", "Pre_header: x"):
            with self.subTest(linha):
                _, blocos, pre, html, _ = self.convert_render(doc_pre(f"<p><span>{linha}</span></p>"))
                self.assertIsNone(pre)
                self.assertEqual(blocos[0][1], linha)

    def test_empty_preheader_refuses(self):
        for linha in ("Pre-header:", "Pre-header:&nbsp;", "Pre-header:   ", "Pré-header :"):
            with self.subTest(linha):
                with self.assertRaisesRegex(D.SyncError, r'"Pre-header:" sem texto'):
                    D.Doc(doc_pre(f"<p><span>{linha}</span></p>")).convert()

    def test_preheader_with_line_break_refuses(self):
        casos = {
            "br": '<p><span>Pre-header: Pra fechar</span><br><span>bem esse ano</span></p>',
            "br_logo_depois_do_rotulo": '<p><span>Pre-header:</span><br><span>Pra fechar</span></p>',
            "retorno": '<p><span>Pre-header: Pra fechar&#13;bem esse ano</span></p>',
            "nova_linha": '<p><span>Pre-header: Pra fechar&#10;bem</span></p>',
        }
        for nome, linha in casos.items():
            with self.subTest(nome):
                with self.assertRaisesRegex(D.SyncError, "pre-header precisa ficar numa linha só"):
                    D.Doc(doc_pre(linha)).convert()

    def test_preheader_over_the_limit_refuses_without_truncating(self):
        no_limite = "a" * 199 + "b"
        _, _, pre, html, _ = self.convert_render(doc_pre(f"<p><span>Pre-header: {no_limite}</span></p>"))
        self.assertEqual(pre, no_limite)
        self.assertEqual(len(oculto(html)), 200)
        self.assertEqual(oculto(html), no_limite)
        with self.assertRaisesRegex(D.SyncError, r"pre-header com 201 caracteres: o máximo é 200"):
            D.Doc(doc_pre(f"<p><span>Pre-header: {no_limite}c</span></p>")).convert()
        # entidade conta como um caractere (o texto do Doc, não o HTML do export)
        _, _, pre, _, _ = self.convert_render(doc_pre(f"<p><span>Pre-header: {'&amp;' * 200}</span></p>"))
        self.assertEqual(pre, "&" * 200)

    def test_preheader_out_of_position_refuses(self):
        linha = "<p><span>Pre-header: Pra fechar</span></p>"
        casos = {
            "depois_do_primeiro_paragrafo": doc_pre(corpo='<p><span>Oi,</span></p>' + linha + CORPO_PRE),
            "no_fim": doc_pre(corpo=CORPO_PRE + linha),
            "repetido": doc_pre(linha, linha),
            "depois_de_lista": doc_pre(corpo='<ul class="lst-kix_p-0"><li><span>item</span></li></ul>' + linha + CORPO_PRE),
            "depois_de_linha_horizontal": doc_pre(corpo="<hr>" + linha + CORPO_PRE),
            "em_item_de_lista": doc_pre(corpo='<ul class="lst-kix_p-0"><li><span>Pre-header: x</span></li></ul>' + CORPO_PRE),
            "lista_logo_abaixo_do_assunto": doc_pre('<ol class="lst-kix_p-0"><li><span>Preheader: x</span></li></ol>'),
            "titulo_no_meio": doc_pre(corpo=CORPO_PRE + "<h2><span>Pré-header: x</span></h2>"),
        }
        for nome, doc in casos.items():
            with self.subTest(nome):
                with self.assertRaisesRegex(D.SyncError, "logo abaixo da linha do Assunto"):
                    D.Doc(doc).convert()

    def test_preheader_as_heading_right_below_the_subject(self):
        for tag in ("p", "h1", "h2", "h3"):
            with self.subTest(tag):
                _, blocos, pre, html, _ = self.convert_render(doc_pre(f"<{tag}><span>Pre-header: Titulado</span></{tag}>"))
                self.assertEqual(pre, "Titulado")
                self.assertNotIn("Titulado", corpo_visivel(html))
                self.assertEqual(len(blocos), 4)

    def test_line_breaks_at_the_ends_of_the_preheader_line_refuse(self):
        # r1 (Astra P2, Kimi P1): o strip do bloco apagava a quebra das pontas e a linha passava
        casos = {
            "br_no_fim": "<p><span>Pre-header: texto</span><br></p>",
            "br_no_comeco": "<p><br><span>Pre-header: texto</span></p>",
            "nova_linha_no_comeco": "<p><span>&#10;Pre-header: texto</span></p>",
            "retorno_no_fim": "<p><span>Pre-header: texto&#13;</span></p>",
            "br_no_fim_em_titulo": "<h2><span>Pre-header: texto</span><br></h2>",
        }
        for nome, linha in casos.items():
            with self.subTest(nome):
                with self.assertRaisesRegex(D.SyncError, "pre-header precisa ficar numa linha só"):
                    D.Doc(doc_pre(linha)).convert()

    def test_label_after_a_break_or_broken_inside_never_reaches_the_body(self):
        # r1 (Astra P2): rótulo no começo de uma linha depois de <br>; (Kimi P1): quebra dentro do rótulo
        rotulos = {
            "depois_de_br": "<span>Oi,</span><br><span>Pre-header: previa</span>",
            "depois_de_retorno": "<span>Oi,&#13;Preheader : previa</span>",
            "quebra_antes_dos_dois_pontos": "<span>Pre-header</span><br><span>: previa</span>",
            "quebra_no_meio_do_rotulo": "<span>Pré</span><br><span>-header: previa</span>",
            "retorno_antes_dos_dois_pontos": "<span>Pre-header&#13;: previa</span>",
        }
        for nome, inline in rotulos.items():
            for tag in ("p", "h1", "h2", "h3"):
                with self.subTest(nome, tag=tag, posicao="logo abaixo do Assunto"):
                    with self.assertRaisesRegex(D.SyncError, "pre-header precisa ficar numa linha só"):
                        D.Doc(doc_pre(f"<{tag}>{inline}</{tag}>")).convert()
                with self.subTest(nome, tag=tag, posicao="no corpo"):
                    with self.assertRaisesRegex(D.SyncError, "logo abaixo da linha do Assunto"):
                        D.Doc(doc_pre(corpo=CORPO_PRE + f"<{tag}>{inline}</{tag}>")).convert()
            for lst in ("ul", "ol"):
                with self.subTest(nome, tag=lst):
                    with self.assertRaisesRegex(D.SyncError, "logo abaixo da linha do Assunto"):
                        D.Doc(doc_pre(corpo=f'<{lst} class="lst-kix_p-0"><li>{inline}</li></{lst}>' + CORPO_PRE)).convert()

    def test_label_with_whitespace_after_the_break_is_found(self):
        # r2 (Kimi, cobertura): espaço depois da quebra não esconde o rótulo
        inline = "<span>Oi,</span><br><span>&nbsp; Pre-header: previa</span>"
        for tag in ("p", "h3"):
            with self.subTest(tag):
                with self.assertRaisesRegex(D.SyncError, "logo abaixo da linha do Assunto"):
                    D.Doc(doc_pre(corpo=CORPO_PRE + f"<{tag}>{inline}</{tag}>")).convert()
        with self.subTest("li"):
            with self.assertRaisesRegex(D.SyncError, "logo abaixo da linha do Assunto"):
                D.Doc(doc_pre(corpo=f'<ul class="lst-kix_p-0"><li>{inline}</li></ul>' + CORPO_PRE)).convert()

    def test_every_non_empty_block_closes_the_position(self):
        # r2 (Kimi, cobertura): qualquer bloco com texto entre o Assunto e a linha fecha a posição; vazios não
        linha = "<p><span>Pre-header: previa</span></p>"
        cheios = {"p": "<p><span>Oi</span></p>", "h1": "<h1><span>T</span></h1>", "h2": "<h2><span>T</span></h2>",
                  "h3": "<h3><span>T</span></h3>", "ul": '<ul class="lst-kix_p-0"><li><span>i</span></li></ul>',
                  "ol": '<ol class="lst-kix_p-0"><li><span>i</span></li></ol>', "hr": "<hr>"}
        for nome, bloco in cheios.items():
            with self.subTest(nome):
                with self.assertRaisesRegex(D.SyncError, "logo abaixo da linha do Assunto"):
                    D.Doc(doc_pre(bloco, linha)).convert()
        vazios = {"p": "<p><span></span></p>", "p_nbsp": "<p><span>&nbsp; </span></p>", "h2": "<h2><span></span></h2>",
                  "ul": '<ul class="lst-kix_p-0"><li><span></span></li></ul>', "ol_sem_item": '<ol class="lst-kix_p-0"></ol>'}
        for nome, bloco in vazios.items():
            with self.subTest(nome):
                _, _, pre, _, _ = self.convert_render(doc_pre(bloco, linha))
                self.assertEqual(pre, "previa")

    def test_label_inside_a_link_is_found_and_link_text_is_the_preview(self):
        # r2 (Astra P2): o texto do email acrescenta "(url)" depois do link, e o rótulo deixava de casar
        a = '<a href="https://www.google.com/url?q=https://example.com/&amp;sa=D">'
        rotulo_link = f"<span>{a}Pre-header</a></span><span>: Minha previa</span>"
        _, blocos, pre, html, texto = self.convert_render(doc_pre(f"<p>{rotulo_link}</p>"))
        self.assertEqual(pre, "Minha previa")
        self.assertNotIn("Minha previa", corpo_visivel(html))
        self.assertNotIn("example.com", html + texto)
        self.assertEqual(len(blocos), 4)
        # r2 (Kimi P1): rótulo com os dois pontos dentro do link; a URL não entra na prévia
        _, _, pre, html, _ = self.convert_render(doc_pre(f"<p><span>{a}Pre-header:</a></span><span> Minha previa</span></p>"))
        self.assertEqual(pre, "Minha previa")
        self.assertNotIn("example.com", html)
        for tag in ("p", "h1", "h2", "h3"):
            with self.subTest(tag):
                with self.assertRaisesRegex(D.SyncError, "logo abaixo da linha do Assunto"):
                    D.Doc(doc_pre(corpo=CORPO_PRE + f"<{tag}>{rotulo_link}</{tag}>")).convert()
        for lst in ("ul", "ol"):
            with self.subTest(lst):
                with self.assertRaisesRegex(D.SyncError, "logo abaixo da linha do Assunto"):
                    D.Doc(doc_pre(corpo=f'<{lst} class="lst-kix_p-0"><li>{rotulo_link}</li></{lst}>' + CORPO_PRE)).convert()
        # link no texto da prévia: fica só o texto do link, sem a URL
        _, _, pre, html, _ = self.convert_render(
            doc_pre(f'<p><span>Pre-header: Veja </span><span>{a}o blog</a></span><span> hoje</span></p>'))
        self.assertEqual(pre, "Veja o blog hoje")
        self.assertEqual(oculto(html), "Veja o blog hoje")
        # espaços seguidos dentro da prévia viram um, como no resto do texto do email
        _, _, pre, _, _ = self.convert_render(doc_pre("<p><span>Pre-header: Pra&nbsp;&nbsp; \tfechar</span></p>"))
        self.assertEqual(pre, "Pra fechar")
        # o limite conta o texto visível
        _, _, pre, _, _ = self.convert_render(doc_pre(f'<p><span>Pre-header: </span><span>{a}{"x" * 200}</a></span></p>'))
        self.assertEqual(pre, "x" * 200)

    def test_break_in_the_middle_of_a_body_line_without_label_is_untouched(self):
        # quebra comum no corpo continua como antes, inclusive com "header" no meio da frase
        _, blocos, pre, _, _ = self.convert_render(
            doc_pre(corpo='<p><span>Oi,</span><br><span>o header: da página</span></p>' + CORPO_PRE))
        self.assertIsNone(pre)
        self.assertEqual(blocos[0][1], "Oi,\no header: da página")

    def test_preheader_text_is_html_escaped(self):
        doc = doc_pre('<p><span>Pre-header: &lt;b&gt;Oi&lt;/b&gt; &amp; "aspas" &lt;/div&gt;&lt;script&gt;x&lt;/script&gt;</span></p>')
        _, _, pre, html, _ = self.convert_render(doc)
        self.assertEqual(pre, '<b>Oi</b> & "aspas" </div><script>x</script>')
        self.assertEqual(oculto(html), "&lt;b&gt;Oi&lt;/b&gt; &amp; &quot;aspas&quot; &lt;/div&gt;&lt;script&gt;x&lt;/script&gt;")
        self.assertNotIn("<script>", html)
        self.assertNotIn("<b>Oi", html)

    def test_only_subject_and_preheader_refuses(self):
        with self.assertRaisesRegex(D.SyncError, "sem texto depois do assunto"):
            D.Doc(doc_pre("<p><span>Pre-header: x</span></p>", corpo="")).convert()


class PreheaderRunTest(Base):
    """#275 pelo ponto de entrada: o rascunho e a prévia em arquivo levam o pre-header; recusas antes de gravar."""

    def test_apply_draft_and_preview_carry_the_explicit_preheader(self):
        doc = doc_pre('<p><span style="font-weight:700">Pre-header:</span><span>&nbsp;Pra fechar bem esse ano</span></p>')
        f = Fake([pessoa("p1", "a@x.com")], doc_html=doc)
        out = io.StringIO()
        prev = os.path.join(self.tmp, "prev")
        D.run(TS.Clients(self.env, f, sleep=lambda s: None), D.Resend("re_x", f, sleep=lambda s: None), self.env, DID,
              apply=True, out=out, preview_dir=prev, transport=f, agora=lambda: "08/12/2026 18:00")
        (b,) = f.broadcasts
        self.assertEqual(b["subject"], "Coisas boas")
        self.assertEqual(oculto(b["html"]), "Pra fechar bem esse ano")
        self.assertNotIn("Pra fechar", corpo_visivel(b["html"]))
        self.assertNotIn("Pra fechar", b["text"])
        self.assertNotRegex(b["html"] + b["text"], r"(?i)pr[eé][ -]?header")
        with open(os.path.join(prev, "email.html"), encoding="utf-8") as fh:
            self.assertEqual(fh.read(), b["html"])
        with open(os.path.join(prev, "email.txt"), encoding="utf-8") as fh:
            self.assertEqual(fh.read(), b["text"])

    def test_apply_without_preheader_keeps_the_automatic_one(self):
        f = Fake([pessoa("p1", "a@x.com")], doc_html=doc_pre())
        self.run_fake(f, apply=True)
        (b,) = f.broadcasts
        self.assertEqual(oculto(b["html"]), "Primeiro item, com texto suficiente para ser escolhido como previa automatica.")

    def test_preheader_problems_refuse_before_any_write(self):
        casos = {
            "vazio": (doc_pre("<p><span>Pre-header:</span></p>"), '"Pre-header:" sem texto'),
            "quebra": (doc_pre("<p><span>Pre-header: a</span><br><span>b</span></p>"), "numa linha só"),
            "longo": (doc_pre(f"<p><span>Pre-header: {'x' * 201}</span></p>"), "201 caracteres"),
            "fora_de_posicao": (doc_pre(corpo=CORPO_PRE + "<p><span>Pre-header: x</span></p>"), "logo abaixo da linha do Assunto"),
            "br_no_fim": (doc_pre("<p><span>Pre-header: x</span><br></p>"), "numa linha só"),
            "rotulo_depois_de_br_no_corpo": (doc_pre(corpo=CORPO_PRE + "<p><span>Oi</span><br><span>Pre-header: x</span></p>"),
                                             "logo abaixo da linha do Assunto"),
            "rotulo_em_link_no_corpo": (doc_pre(corpo=CORPO_PRE + '<p><span><a href="https://www.google.com/url?q=https://example.com/'
                                                '&amp;sa=D">Pre-header</a></span><span>: x</span></p>'), "logo abaixo da linha do Assunto"),
        }
        for nome, (doc, msg) in casos.items():
            with self.subTest(nome):
                f = Fake([pessoa("p1", "a@x.com")], doc_html=doc)
                self.assertRefused(f, msg)
                self.assertEqual(f.writes(), [])


class ResendGuardTest(unittest.TestCase):
    def test_send_and_deletions_are_refused(self):
        calls = []
        r = D.Resend("re_x", lambda *a: calls.append(a) or (200, {}), sleep=lambda s: None)
        for m, p, b in (("POST", "/broadcasts/b1/send", None), ("POST", "/emails", {"to": "x"}), ("DELETE", "/contacts/c1", None),
                        ("DELETE", "/segments/s1", None), ("DELETE", "/broadcasts/b1", None),
                        ("PATCH", "/broadcasts/b1", {"send": True}), ("POST", "/broadcasts", {"scheduled_at": "x"})):
            with self.subTest(m=m, p=p):
                with self.assertRaises(D.SyncError):
                    r.call(m, p, b)
        self.assertEqual(calls, [])

    def test_error_messages_never_carry_the_email(self):
        r = D.Resend("re_x", lambda *a: (500, {}), sleep=lambda s: None)
        with self.assertRaises(D.SyncError) as ctx:
            r.contato("pessoa@x.com")
        self.assertNotIn("@x.com", str(ctx.exception))
        self.assertIn("/contacts/<email>", str(ctx.exception))
        r = D.Resend("re_x", lambda *a: (_ for _ in ()).throw(TimeoutError()), sleep=lambda s: None)
        with self.assertRaises(D.SyncError) as ctx:
            r.call("POST", "/segments", {"name": "x"})
        self.assertEqual(str(ctx.exception), "Resend sem resposta em POST /segments (TimeoutError)")

    def test_429_is_retried_then_fails(self):
        seq = [(429, {}), (200, {"data": [], "has_more": False})]
        sleeps = []
        r = D.Resend("re_x", lambda *a: seq.pop(0), sleep=sleeps.append, now=lambda: 1000.0)
        self.assertEqual(r.listar("/segments", "segmentos"), [])
        self.assertIn(D.RESEND_RETRY_S, sleeps)
        r = D.Resend("re_x", lambda *a: (429, {}), sleep=lambda s: None)
        with self.assertRaisesRegex(D.SyncError, "429 persistente"):
            r.listar("/segments", "segmentos")


class MainTest(Base):
    def test_missing_env_and_busy_lock(self):
        with mock.patch.dict(os.environ, {}, clear=True), redirect_stderr(io.StringIO()) as err:
            self.assertEqual(D.main([DID]), 2)
        self.assertIn("faltam variáveis", err.getvalue())
        lock = os.path.join(self.tmp, "l.lock")
        with mock.patch.dict(os.environ, {**self.env, "DISPARO_LOCK": lock}, clear=True), open(lock, "a") as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with redirect_stderr(io.StringIO()) as err:
                self.assertEqual(D.main([DID], transport=Fake([pessoa("p1", "a@x.com")])), 1)
            self.assertIn("lock ocupado", err.getvalue())

    def test_main_runs_end_to_end_and_reports_errors_without_traceback(self):
        f = Fake([pessoa("p1", "a@x.com")])
        with mock.patch.dict(os.environ, {**self.env, "DISPARO_LOCK": os.path.join(self.tmp, "l2")}, clear=True), \
                redirect_stdout(io.StringIO()) as out:
            self.assertEqual(D.main([DID, "--apply"], transport=f, sleep=lambda s: None), 0)
        self.assertIn("rascunho pronto no Resend", out.getvalue())
        f2 = Fake([pessoa("p1", "a@x.com")], doc_url="")
        with mock.patch.dict(os.environ, {**self.env, "DISPARO_LOCK": os.path.join(self.tmp, "l3")}, clear=True), \
                redirect_stderr(io.StringIO()) as err, redirect_stdout(io.StringIO()):
            self.assertEqual(D.main([DID], transport=f2, sleep=lambda s: None), 1)
        self.assertIn("ERRO: Documento do disparo vazio", err.getvalue())
        self.assertNotIn("Traceback", err.getvalue())

    def test_bad_sender_refused(self):
        with mock.patch.dict(os.environ, {**self.env, "DISPARO_FROM": "x@gmail.com"}, clear=True), redirect_stderr(io.StringIO()):
            self.assertEqual(D.main([DID]), 2)


if __name__ == "__main__":
    unittest.main()
