"""Testes do sync dos emails bloqueados (issue #214, corte 1). Rodar em qualquer pasta: python3 blog-src/scripts/test_bloqueados_sync.py

O D1 falso é um SQLite em memória com as migrações reais do painel; o Twenty falso guarda estado como o servidor (a lista
de "Emails bloqueados" lida com a lixeira pelo filtro WITH_TRASH, as Pessoas pelo PEOPLE_FILTER sem a lixeira, campo Email
único também contra a lixeira, DELETE que apaga de vez, totalCount, paginação por cursor, cópias como HTTP), e o Resend falso guarda o contato com `unsubscribed`, como sondado ao vivo em 28/11 (GET 200 com o campo
booleano, 404 `not_found` para quem não existe).
"""
import copy
import fcntl
import hashlib
import hmac
import http.client
import io
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import urllib.parse
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import bloqueados_sync as B  # noqa: E402
import twenty_sync as TS  # noqa: E402

MIGRATIONS = os.path.join(HERE, "..", "..", "workers", "admin", "migrations")
KEY = "k" * 40
ENV = {"CLOUDFLARE_API_TOKEN": "cf", "CLOUDFLARE_ACCOUNT_ID": "acc", "D1_DATABASE_ID": "db", "TWENTY_API_KEY": "tw",
       "TWENTY_LOCAL_URL": "http://127.0.0.1:3100", "FORGET_HMAC_KEY": KEY, "RESEND_API_KEY": "re_x"}


def h(email: str) -> str:
    """Oráculo independente do script: HMAC-SHA256 de `bloqueado-v1\\n` + email já normalizado."""
    return hmac.new(KEY.encode(), ("bloqueado-v1\n" + email).encode(), hashlib.sha256).hexdigest()


class Fake:
    def __init__(self, names=(), trash=(), contacts=None, page=200, fail=None, mutate=None, people=(), records=()):
        self.db = sqlite3.connect(":memory:")
        self.db.setlimit(sqlite3.SQLITE_LIMIT_LIKE_PATTERN_LENGTH, 50)  # mesmo limite do D1 de produção
        self.db.row_factory = sqlite3.Row
        for n in sorted(x for x in os.listdir(MIGRATIONS) if x.endswith(".sql")):
            with open(os.path.join(MIGRATIONS, n), encoding="utf-8") as fh:
                self.db.executescript(fh.read())
        rec = lambda i, n, d: {"id": i, "name": n, "origem": "MANUAL", "pessoaId": None, "deletedAt": d, "motivo": ""}
        self.records = [rec(f"r{i}", n, None) for i, n in enumerate(names)]
        self.records += [rec(f"t{i}", n, "2026-11-28T10:00:00.000Z") for i, n in enumerate(trash)]
        self.records += [{"motivo": "", "deletedAt": None, "pessoaId": None, "origem": "MANUAL", **r} for r in records]
        # Pessoas como a REST do Twenty devolve: emails {primaryEmail, additionalEmails}, `bloqueado` e lixeira.
        self.people = [{"bloqueado": False, "deletedAt": None, **copy.deepcopy(p)} for p in people]
        self.n = 0
        self.contacts = copy.deepcopy(contacts or {})
        self.page = page
        self.fail = fail  # f(method, url, data) -> (status, corpo) ou None
        self.mutate = mutate  # f(fake, url): muda o estado durante a leitura (corrida)
        self.calls = []

    def d1_rows(self):
        return sorted(r[0] for r in self.db.execute("SELECT email_hmac FROM email_bloqueado"))

    def seed(self, *hmacs):
        for x in hmacs:
            self.db.execute("INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES (?, '2026-11-20T10:00:00.000Z')", (x,))
        self.db.commit()

    def writes(self):
        return [c for c in self.calls if c[0] in ("PATCH", "POST_D1_WRITE", "DELETE") or (c[0] == "POST" and "127.0.0.1" in c[1])]

    def pessoa_recs(self):
        return sorted((r["name"], r["pessoaId"]) for r in self.records if r["origem"] == "PESSOA" and r["deletedAt"] is None)

    def __call__(self, method, url, headers, body):
        data = json.loads(body) if body else None
        u = urllib.parse.urlparse(url)
        tag = method
        if u.netloc == "api.cloudflare.com" and data and not data["sql"].lstrip().upper().startswith("SELECT"):
            tag = "POST_D1_WRITE"
        self.calls.append((tag, u.netloc + u.path, data, u.query))
        if self.mutate:
            self.mutate(self, url)
        if self.fail:
            hit = self.fail(method, url, data)
            if hit:
                return hit
        if u.netloc == "api.cloudflare.com":
            assert headers["Authorization"] == "Bearer cf" and u.path == "/client/v4/accounts/acc/d1/database/db/query"
            assert "@" not in data["sql"] and all("@" not in str(p) for p in data.get("params") or []), "email nunca vai ao D1"
            assert len(data.get("params") or []) <= 100
            cur = self.db.execute(data["sql"], data.get("params") or [])
            rows = [dict(r) for r in cur.fetchall()] if cur.description else []
            self.db.commit()
            return 200, {"success": True, "result": [{"results": rows}]}
        if u.netloc == "api.resend.com":
            assert headers["Authorization"] == "Bearer re_x"
            email = urllib.parse.unquote(u.path.split("/contacts/", 1)[1])
            c = self.contacts.get(email)
            if c is None:
                return 404, {"statusCode": 404, "message": "Contact not found", "name": "not_found"}
            if method == "PATCH":
                c.update(data)
                return 200, {"object": "contact", "id": c["id"]}
            return 200, json.loads(json.dumps({"object": "contact", "email": email, **c}))
        assert headers["Authorization"] == "Bearer tw" and u.netloc == "127.0.0.1:3100"
        if method == "POST":
            assert u.path == "/rest/emailsBloqueados" and set(data) == {"name", "origem", "pessoaId"}, data
            if any(r["name"] == data["name"] for r in self.records):  # único também contra a lixeira (sondado na 2.32)
                return 400, {"messages": ["A duplicate entry was detected"]}
            self.n += 1
            r = {"id": f"novo{self.n:03d}", "deletedAt": None, "motivo": "", **data}
            self.records.append(r)
            return 201, {"data": {"createEmailBloqueado": copy.deepcopy(r)}}
        if method == "DELETE":
            rid = urllib.parse.unquote(u.path.rsplit("/", 1)[1])
            assert u.path.startswith("/rest/emailsBloqueados/")
            before = len(self.records)
            self.records = [r for r in self.records if r["id"] != rid]
            return (200, {"data": {"deleteEmailBloqueado": {"id": rid}}}) if len(self.records) < before else (404, {})
        assert method == "GET", (method, u.path)
        q = urllib.parse.parse_qs(u.query)
        assert q["limit"] == ["200"]
        if u.path == "/rest/people":
            assert q["filter"] == ["bloqueado[eq]:true"]
            visible, key = [p for p in self.people if p["bloqueado"] is True and p["deletedAt"] is None], "people"
        else:
            assert u.path == "/rest/emailsBloqueados" and q["filter"] == ["or(deletedAt[is]:NULL,deletedAt[is]:NOT_NULL)"]
            visible, key = self.records, "emailsBloqueados"
        start = 0
        if "starting_after" in q:
            start = next(i for i, r in enumerate(visible) if r["id"] == q["starting_after"][0]) + 1
        chunk = visible[start:start + self.page]
        more = start + self.page < len(visible)
        return 200, json.loads(json.dumps({"data": {key: chunk}, "totalCount": len(visible),
                                           "pageInfo": {"hasNextPage": more, "endCursor": chunk[-1]["id"] if chunk else None}}))


def run(fake, apply=False, key=KEY):
    out = io.StringIO()
    counts = B.run(TS.Clients(ENV, fake, sleep=lambda s: None), B.Resend("re_x", fake, sleep=lambda s: None), key, apply=apply, out=out)
    return counts, out.getvalue()


SUB = {"id": "c1", "unsubscribed": False}


class NormalizeTest(unittest.TestCase):
    def test_strip_and_lower(self):
        self.assertEqual(B.normalize("  Fulano.Tal@Exemplo.COM \n"), "fulano.tal@exemplo.com")

    def test_rejects_like_the_worker(self):
        for bad in ("", "sem-arroba", "a@b", "a b@x.com", "a@-x.com", "a@x-.com", "ação@x.com", "a@x.com\x00", None, 3,
                    "a" * 65 + "@x.com", "a@" + "b" * 64 + ".com", "x@" + ".".join(["a" * 60] * 5) + ".com"):
            self.assertIsNone(B.normalize(bad), bad)

    def test_unicode_digits_refused(self):
        self.assertIsNone(B.normalize("a@x\u0661.com"))  # dígito árabe: o \d do Python aceitaria

    def test_hmac_vector(self):
        # Vetor literal, conferido também do lado do Worker (corte 1b): mesma chave, prefixo e normalização.
        self.assertEqual(B.bloqueado_hmac("  Fulano@Exemplo.com ", "k" * 40), h("fulano@exemplo.com"))
        self.assertEqual(h("fulano@exemplo.com"), hmac.new(b"k" * 40, b"bloqueado-v1\nfulano@exemplo.com", hashlib.sha256).hexdigest())

    def test_hmac_refuses_short_key_and_bad_email(self):
        with self.assertRaisesRegex(B.SyncError, "curta"):
            B.bloqueado_hmac("a@x.com", "k" * 31)
        with self.assertRaisesRegex(B.SyncError, "email inválido"):
            B.bloqueado_hmac("nao-e-email", KEY)


class RunTest(unittest.TestCase):
    def test_simulation_writes_nothing(self):
        f = Fake(["a@x.com"], contacts={"a@x.com": dict(SUB)})
        counts, out = run(f)
        self.assertEqual(f.d1_rows(), [])
        self.assertEqual(f.writes(), [])
        self.assertEqual((counts["d1_incluir"], counts["resend_descadastrar"]), (1, 1))
        self.assertIn("simulação: nada foi gravado", out)
        self.assertFalse(f.contacts["a@x.com"]["unsubscribed"])

    def test_apply_inserts_hmacs_and_unsubscribes(self):
        f = Fake(["  A@X.com ", "b@y.com", "c@z.com"],
                 contacts={"a@x.com": dict(SUB), "b@y.com": {"id": "c2", "unsubscribed": True}})
        counts, out = run(f, apply=True)
        self.assertEqual(f.d1_rows(), sorted([h("a@x.com"), h("b@y.com"), h("c@z.com")]))
        self.assertTrue(f.contacts["a@x.com"]["unsubscribed"])
        patches = [c for c in f.calls if c[0] == "PATCH"]
        self.assertEqual(len(patches), 1)  # só quem ainda não estava descadastrado
        self.assertEqual(patches[0][2], {"unsubscribed": True})
        self.assertEqual((counts["bloqueados"], counts["resend_sem_contato"], counts["resend_ja_descadastrado"]), (3, 1, 1))
        self.assertNotIn("@", out)
        stamps = [r[0] for r in f.db.execute("SELECT incluido_em FROM email_bloqueado")]
        self.assertTrue(all(len(s) == 24 and s.endswith("Z") and s[19] == "." for s in stamps), stamps)

    def test_missing_contact_is_never_created(self):
        f = Fake(["a@x.com"])
        run(f, apply=True)
        self.assertEqual([c for c in f.calls if c[1].startswith("api.resend.com") and c[0] != "GET"], [])

    def test_removed_and_trashed_leave_d1_but_resend_untouched(self):
        f = Fake(["fica@x.com"], trash=["lixeira@x.com"],
                 contacts={"lixeira@x.com": {"id": "c3", "unsubscribed": True}, "fica@x.com": {"id": "c4", "unsubscribed": True}})
        f.seed(h("fica@x.com"), h("lixeira@x.com"), h("apagado@x.com"))
        counts, _ = run(f, apply=True)
        self.assertEqual(f.d1_rows(), [h("fica@x.com")])
        self.assertEqual(counts["d1_retirar"], 2)
        self.assertTrue(f.contacts["lixeira@x.com"]["unsubscribed"])  # o descadastro fica
        self.assertEqual([c for c in f.calls if c[0] == "PATCH"], [])
        self.assertEqual([c for c in f.calls if "lixeira" in c[1]], [])  # quem saiu nem é consultado no Resend

    def test_empty_name_records_are_not_read(self):
        f = Fake(["", "a@x.com"])
        counts, _ = run(f, apply=True)
        self.assertEqual(counts["bloqueados"], 1)
        self.assertEqual(counts["email_invalido"], 0)

    def test_invalid_and_repeated_are_counted_and_skipped(self):
        f = Fake(["nao e email", "a@x.com", " A@x.com", "b@x.com"])
        counts, out = run(f, apply=True)
        self.assertEqual((counts["email_invalido"], counts["email_repetido"], counts["bloqueados"]), (1, 1, 2))
        self.assertEqual(f.d1_rows(), sorted([h("a@x.com"), h("b@x.com")]))
        self.assertIn("email_invalido: 1", out)

    def test_zero_counters_are_always_printed(self):
        _, out = run(Fake(["a@x.com"], contacts={"a@x.com": {"id": "c", "unsubscribed": True}}))
        for k in ("email_invalido: 0", "email_repetido: 0", "email_na_lixeira: 0", "resend_sem_contato: 0", "d1_retirar: 0",
                  "resend_descadastrar: 0", "twenty_criar: 0", "twenty_apagar: 0"):
            self.assertIn(k, out)

    def test_second_run_is_noop(self):
        f = Fake(["a@x.com"], contacts={"a@x.com": dict(SUB)})
        run(f, apply=True)
        f.calls.clear()
        counts, _ = run(f, apply=True)
        self.assertEqual(f.writes(), [])
        self.assertEqual((counts["d1_incluir"], counts["d1_retirar"], counts["resend_descadastrar"]), (0, 0, 0))

    def test_pagination_and_chunking(self):
        names = [f"p{i}@x.com" for i in range(130)]
        f = Fake(names, page=50)
        f.seed(*[h(f"velho{i}@x.com") for i in range(60)])
        counts, _ = run(f, apply=True)
        self.assertEqual(f.d1_rows(), sorted(h(n) for n in names))
        self.assertEqual((counts["d1_incluir"], counts["d1_retirar"]), (130, 60))
        twenty_gets = [c for c in f.calls if c[1].endswith("/rest/emailsBloqueados")]
        self.assertEqual(len(twenty_gets), 3)
        d1_writes = [c for c in f.calls if c[0] == "POST_D1_WRITE"]
        self.assertEqual(len(d1_writes), 3 + 2)  # 130 em lotes de 50 + 60 em lotes de 50
        self.assertTrue(all(len(c[2]["params"]) <= 50 for c in d1_writes))

    def test_inserts_happen_before_deletes(self):
        f = Fake(["novo@x.com"])
        f.seed(h("velho@x.com"))
        run(f, apply=True)
        kinds = [c[2]["sql"].split()[0] for c in f.calls if c[0] == "POST_D1_WRITE"]
        self.assertEqual(kinds, ["INSERT", "DELETE"])

    def test_empty_list_in_twenty_empties_d1(self):
        f = Fake([])
        f.seed(h("a@x.com"))
        counts, _ = run(f, apply=True)
        self.assertEqual(f.d1_rows(), [])
        self.assertEqual(counts["bloqueados"], 0)


class FailClosedTest(unittest.TestCase):
    """Toda leitura incompleta ou fora do formato interrompe antes de qualquer escrita."""

    def assertNoWrites(self, f, regex, **kw):
        f.seed(h("velho@x.com"))
        with self.assertRaisesRegex(B.SyncError, regex):
            run(f, apply=True, **kw)
        self.assertEqual(f.writes(), [])
        self.assertEqual(f.d1_rows(), [h("velho@x.com")])

    def _twenty(self, status, body):
        return lambda m, url, d: (status, body) if "127.0.0.1" in url else None

    def test_object_missing(self):
        self.assertNoWrites(Fake(["a@x.com"], fail=self._twenty(404, {"messages": ["not found"]})), "Twenty respondeu 404")

    def test_listing_without_list(self):
        self.assertNoWrites(Fake(["a@x.com"], fail=self._twenty(200, {"data": {}, "totalCount": 1, "pageInfo": {"hasNextPage": False}})),
                            "listagem de emails bloqueados inválida")

    def test_listing_without_has_next_page(self):
        body = {"data": {"emailsBloqueados": []}, "totalCount": 0, "pageInfo": {}}
        self.assertNoWrites(Fake(["a@x.com"], fail=self._twenty(200, body)), "listagem de emails bloqueados inválida")

    def test_listing_without_total(self):
        body = {"data": {"emailsBloqueados": [{"id": "r", "name": "a@x.com"}]}, "pageInfo": {"hasNextPage": False}}
        self.assertNoWrites(Fake(fail=self._twenty(200, body)), "listagem de emails bloqueados inválida")

    def test_total_bool_is_not_a_count(self):
        body = {"data": {"emailsBloqueados": [{"id": "r", "name": "a@x.com"}]}, "totalCount": True, "pageInfo": {"hasNextPage": False}}
        self.assertNoWrites(Fake(fail=self._twenty(200, body)), "listagem de emails bloqueados inválida")

    def test_short_read_against_total(self):
        body = {"data": {"emailsBloqueados": [{"id": "r", "name": "a@x.com"}]}, "totalCount": 2, "pageInfo": {"hasNextPage": False}}
        self.assertNoWrites(Fake(fail=self._twenty(200, body)), "incompleta")

    def test_record_without_name(self):
        base = {"id": "r", "name": "a@x.com", "origem": "MANUAL", "pessoaId": None, "deletedAt": None}
        for falta in ("name", "origem", "pessoaId", "deletedAt"):
            rec = {k: v for k, v in base.items() if k != falta}
            body = {"data": {"emailsBloqueados": [rec]}, "totalCount": 1, "pageInfo": {"hasNextPage": False}}
            with self.subTest(falta=falta):
                self.assertNoWrites(Fake(fail=self._twenty(200, body)), "fora do formato")
        for campo, valor in (("name", 3), ("origem", "OUTRA"), ("pessoaId", 7), ("deletedAt", True)):
            body = {"data": {"emailsBloqueados": [{**base, campo: valor}]}, "totalCount": 1, "pageInfo": {"hasNextPage": False}}
            with self.subTest(campo=campo):
                self.assertNoWrites(Fake(fail=self._twenty(200, body)), "fora do formato")

    def test_cursor_without_progress(self):
        body = {"data": {"emailsBloqueados": [{"id": "r", "name": "a@x.com"}]}, "totalCount": 5,
                "pageInfo": {"hasNextPage": True, "endCursor": ""}}
        self.assertNoWrites(Fake(fail=self._twenty(200, body)), "sem progresso")

    def test_cursor_repeated_on_next_page(self):
        n = {"i": 0}

        def fail(m, url, d):
            if "127.0.0.1" in url:  # toda página diz que há mais e devolve o mesmo cursor (registros diferentes)
                n["i"] += 1
                return 200, {"data": {"emailsBloqueados": [{"id": f"r{n['i']}", "name": "a@x.com"}]}, "totalCount": 500,
                             "pageInfo": {"hasNextPage": True, "endCursor": "c1"}}
            return None
        f = Fake(fail=fail)
        self.assertNoWrites(f, "sem progresso")
        self.assertEqual(len([c for c in f.calls if "127.0.0.1" in c[1]]), 2)

    def test_total_changes_mid_read(self):
        def mutate(fake, url):
            if "starting_after" in url and len(fake.records) == 3:
                fake.records.append({"id": "novo", "name": "novo@x.com", "deletedAt": None})
        self.assertNoWrites(Fake(["a@x.com", "b@x.com", "c@x.com"], page=2, mutate=mutate), "mudou durante a leitura")

    def test_d1_read_fails_before_resend(self):
        f = Fake(["a@x.com"], contacts={"a@x.com": dict(SUB)},
                 fail=lambda m, url, d: (500, {"success": False}) if "cloudflare" in url and d["sql"].startswith("SELECT") else None)
        with self.assertRaisesRegex(B.SyncError, "D1 respondeu 500"):
            run(f, apply=True)
        self.assertEqual([c for c in f.calls if "resend" in c[1]], [])
        self.assertFalse(f.contacts["a@x.com"]["unsubscribed"])

    def test_bad_d1_row(self):
        f = Fake(["a@x.com"], fail=lambda m, url, d: (200, {"success": True, "result": [{"results": [{"email_hmac": "zz"}]}]})
                 if "cloudflare" in url and d["sql"].startswith("SELECT") else None)
        with self.assertRaisesRegex(B.SyncError, "fora do formato"):
            run(f, apply=True)
        self.assertEqual(f.writes(), [])

    def test_resend_read_error_blocks_all_writes(self):
        f = Fake(["a@x.com", "b@x.com"], contacts={"a@x.com": dict(SUB)},
                 fail=lambda m, url, d: (500, {}) if "resend" in url and "b@x.com" in url else None)
        self.assertNoWrites(f, "Resend respondeu 500 ao ler contato")

    def test_resend_contact_without_flag(self):
        f = Fake(["a@x.com"], fail=lambda m, url, d: (200, {"object": "contact", "id": "c"}) if "resend" in url else None)
        self.assertNoWrites(f, "ao ler contato")

    def test_short_key_refused_before_any_read(self):
        f = Fake(["a@x.com"])
        with self.assertRaisesRegex(B.SyncError, "curta"):
            run(f, apply=True, key="k" * 31)
        self.assertEqual(f.calls, [])


class ResendTest(unittest.TestCase):
    def test_patch_failure_after_d1_is_an_error(self):
        f = Fake(["a@x.com"], contacts={"a@x.com": dict(SUB)},
                 fail=lambda m, url, d: (500, {}) if m == "PATCH" else None)
        with self.assertRaisesRegex(B.SyncError, "ao descadastrar"):
            run(f, apply=True)
        self.assertEqual(f.d1_rows(), [h("a@x.com")])  # o D1 já protege os Workers

    def test_429_retries_then_succeeds(self):
        seen = {"n": 0}

        def fail(m, url, d):
            if "resend" in url and m == "GET" and seen["n"] < 2:
                seen["n"] += 1
                return 429, {}
            return None
        sleeps = []
        f = Fake(["a@x.com"], contacts={"a@x.com": {"id": "c", "unsubscribed": True}}, fail=fail)
        B.run(TS.Clients(ENV, f, sleep=lambda s: None), B.Resend("re_x", f, sleep=sleeps.append), KEY, apply=True, out=io.StringIO())
        self.assertEqual(sleeps.count(1), 2)

    def test_429_persistent(self):
        f = Fake(["a@x.com"], fail=lambda m, url, d: (429, {}) if "resend" in url else None)
        with self.assertRaisesRegex(B.SyncError, "429 persistente"):
            run(f, apply=True)
        self.assertEqual(len([c for c in f.calls if "resend" in c[1]]), 4)

    def test_transport_error_is_sync_error(self):
        def fail(m, url, d):
            if "resend" in url:
                raise OSError("reset")
        with self.assertRaisesRegex(B.SyncError, "Resend sem resposta"):
            run(Fake(["a@x.com"], fail=fail))

    def test_pacing_between_calls(self):
        clock = {"t": 0.0}
        sleeps = []

        def sleep(s):
            sleeps.append(s)
            clock["t"] += s
        f = Fake(["a@x.com", "b@x.com", "c@x.com"])
        r = B.Resend("re_x", f, sleep=sleep, now=lambda: clock["t"])
        B.run(TS.Clients(ENV, f, sleep=lambda s: None), r, KEY, out=io.StringIO())
        self.assertEqual(sleeps, [0.25, 0.25])

    def test_email_path_keeps_at_sign_and_escapes_the_rest(self):
        f = Fake(["a+b@x.com"])
        run(f)
        self.assertIn("api.resend.com/contacts/a%2Bb@x.com", [c[1] for c in f.calls])


class MainTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.lock = os.path.join(self.tmp, "lock")

    def _env(self, **over):
        env = {**ENV, "BLOQUEADOS_SYNC_LOCK": self.lock, **over}
        return mock.patch.dict(os.environ, env, clear=False)

    def test_missing_env(self):
        with self._env(RESEND_API_KEY=""), redirect_stderr(io.StringIO()) as err:
            self.assertEqual(B.main([], transport=Fake()), 2)
        self.assertIn("RESEND_API_KEY", err.getvalue())

    def test_short_key_in_main(self):
        f = Fake(["a@x.com"])
        with self._env(FORGET_HMAC_KEY="k" * 31), redirect_stderr(io.StringIO()) as err:
            self.assertEqual(B.main([], transport=f), 2)
        self.assertIn("curta demais", err.getvalue())
        self.assertEqual(f.calls, [])

    def test_bad_argument(self):
        with self._env(), redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as cm:
                B.main(["--aplicar"], transport=Fake())
        self.assertEqual(cm.exception.code, 2)

    def test_apply_flag_reaches_writes(self):
        f = Fake(["a@x.com"], contacts={"a@x.com": dict(SUB)})
        with self._env(), redirect_stdout(io.StringIO()) as out:
            self.assertEqual(B.main(["--apply"], transport=f, sleep=lambda s: None), 0)
        self.assertEqual(f.d1_rows(), [h("a@x.com")])
        self.assertTrue(f.contacts["a@x.com"]["unsubscribed"])
        self.assertIn("gravado", out.getvalue())
        self.assertNotIn("@", out.getvalue())

    def test_without_apply_simulates(self):
        f = Fake(["a@x.com"], contacts={"a@x.com": dict(SUB)})
        with self._env(), redirect_stdout(io.StringIO()):
            self.assertEqual(B.main([], transport=f, sleep=lambda s: None), 0)
        self.assertEqual(f.writes(), [])

    def test_lock_busy(self):
        held = open(self.lock, "a")
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        f = Fake(["a@x.com"])
        try:
            with self._env(), redirect_stderr(io.StringIO()) as err:
                self.assertEqual(B.main(["--apply"], transport=f), 1)
        finally:
            held.close()
        self.assertIn("lock ocupado", err.getvalue())
        self.assertEqual(f.calls, [])

    def test_lock_held_until_last_write(self):
        state = {}

        def fail(m, url, d):
            if m == "PATCH":  # a última escrita da execução
                probe = open(self.lock, "a")
                try:
                    fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    state["livre"] = True
                except OSError:
                    state["livre"] = False
                finally:
                    probe.close()
            return None
        f = Fake(["a@x.com"], contacts={"a@x.com": dict(SUB)}, fail=fail)
        with self._env(), redirect_stdout(io.StringIO()):
            self.assertEqual(B.main(["--apply"], transport=f, sleep=lambda s: None), 0)
        self.assertEqual(state, {"livre": False})
        probe = open(self.lock, "a")
        fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)  # solto no fim
        probe.close()

    def test_errors_never_print_emails(self):
        f = Fake(["segredo@x.com"], fail=lambda m, url, d: (500, {"message": "segredo@x.com"}) if "resend" in url else None)
        with self._env(), redirect_stderr(io.StringIO()) as err, redirect_stdout(io.StringIO()) as out:
            self.assertEqual(B.main(["--apply"], transport=f, sleep=lambda s: None), 1)
        self.assertNotIn("@", err.getvalue() + out.getvalue())

    def test_unexpected_exception_is_generic(self):
        def fail(m, url, d):
            raise RuntimeError("segredo@x.com")
        with self._env(), redirect_stderr(io.StringIO()) as err:
            self.assertEqual(B.main([], transport=Fake(["a@x.com"], fail=fail), sleep=lambda s: None), 1)
        self.assertEqual(err.getvalue().strip(), "ERRO: falha inesperada (RuntimeError)")


class RoundOneTest(unittest.TestCase):
    """Achados da rodada 1 do PR #216 (Kimi: ciclo de cursor, envelope do D1, trim do JS; agy: 404, HTTPException e bordas)."""

    def assertNoWrites(self, f, regex):
        f.seed(h("velho@x.com"))
        with self.assertRaisesRegex(B.SyncError, regex):
            run(f, apply=True)
        self.assertEqual(f.writes(), [])
        self.assertEqual(f.d1_rows(), [h("velho@x.com")])

    def test_cursor_cycle_c1_c2_c1_is_refused(self):
        # Sonda do Kimi: a terceira página volta ao cursor c1 e repete os registros da segunda (totalCount 6, para o total não
        # interromper antes da checagem de repetição).
        pages = {"": (["r1", "r2"], "c1"), "c1": (["r3", "r4"], "c2"), "c2": (["r3", "r4"], "c1")}
        names = {"r1": "a@x.com", "r2": "b@x.com", "r3": "c@x.com", "r4": "d@x.com"}

        def fail(m, url, d):
            if "127.0.0.1" not in url:
                return None
            q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
            ids, nxt = pages[q.get("starting_after", [""])[0]]
            return 200, {"data": {"emailsBloqueados": [{"id": i, "name": names[i]} for i in ids]}, "totalCount": 6,
                         "pageInfo": {"hasNextPage": True, "endCursor": nxt}}
        self.assertNoWrites(Fake(fail=fail), "repetido|sem progresso")

    def test_cursor_seen_before_is_refused_even_with_new_records(self):
        cursors = {"": "c1", "c1": "c2", "c2": "c1"}
        n = {"i": 0}

        def fail(m, url, d):
            if "127.0.0.1" not in url:
                return None
            n["i"] += 1
            q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
            cur = q.get("starting_after", [""])[0]
            return 200, {"data": {"emailsBloqueados": [{"id": f"r{n['i']}", "name": f"p{n['i']}@x.com"}]}, "totalCount": 9,
                         "pageInfo": {"hasNextPage": True, "endCursor": cursors[cur]}}
        self.assertNoWrites(Fake(fail=fail), "sem progresso")

    def test_repeated_record_with_fresh_cursors_is_refused(self):
        # Cursores sempre novos, mas a segunda página repete r2 e o total bate (4 linhas lidas, r4 nunca veio).
        pages = {"": (["r1", "r2"], "c1", True), "c1": (["r2", "r3"], "c2", False)}

        def fail(m, url, d):
            if "127.0.0.1" not in url:
                return None
            q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
            ids, nxt, more = pages[q.get("starting_after", [""])[0]]
            return 200, {"data": {"emailsBloqueados": [{"id": i, "name": f"{i}@x.com"} for i in ids]}, "totalCount": 4,
                         "pageInfo": {"hasNextPage": more, "endCursor": nxt}}
        self.assertNoWrites(Fake(fail=fail), "repetido")

    def test_record_without_id_is_refused(self):
        body = {"data": {"emailsBloqueados": [{"name": "a@x.com"}]}, "totalCount": 1, "pageInfo": {"hasNextPage": False}}
        self.assertNoWrites(Fake(fail=lambda m, url, d: (200, body) if "127.0.0.1" in url else None), "sem id")

    def test_more_records_than_total_is_refused(self):
        body = {"data": {"emailsBloqueados": [{"id": "r1", "name": "a@x.com"}, {"id": "r2", "name": "b@x.com"}]}, "totalCount": 1,
                "pageInfo": {"hasNextPage": False}}
        self.assertNoWrites(Fake(fail=lambda m, url, d: (200, body) if "127.0.0.1" in url else None), "incompleta")

    def test_has_next_page_must_be_boolean(self):
        for v in ("false", 0, None):
            body = {"data": {"emailsBloqueados": []}, "totalCount": 0, "pageInfo": {"hasNextPage": v}}
            with self.subTest(v=v):
                self.assertNoWrites(Fake(fail=lambda m, url, d: (200, body) if "127.0.0.1" in url else None), "inválida")

    def test_d1_envelope_must_be_complete(self):
        envelopes = {"sem_result": {"success": True}, "results_ausente": {"success": True, "result": [{}]},
                     "result_vazio": {"success": True, "result": []}, "success_ausente": {"result": [{"results": []}]},
                     "success_string": {"success": "true", "result": [{"results": []}]},
                     "results_nao_lista": {"success": True, "result": [{"results": {}}]},
                     "dois_results": {"success": True, "result": [{"results": []}, {"results": []}]}}
        for name, env in envelopes.items():
            with self.subTest(name):
                f = Fake(["a@x.com"], contacts={"a@x.com": dict(SUB)},
                         fail=lambda m, url, d, env=env: (200, env) if "cloudflare" in url and d["sql"].startswith("SELECT") else None)
                with self.assertRaisesRegex(B.SyncError, "D1 respondeu"):
                    run(f, apply=True)
                self.assertEqual(f.writes(), [])
                self.assertFalse(f.contacts["a@x.com"]["unsubscribed"])

    def test_d1_write_with_bad_envelope_is_an_error(self):
        f = Fake(["a@x.com"], fail=lambda m, url, d: (200, {"success": True}) if "cloudflare" in url and d["sql"].startswith("INSERT") else None)
        with self.assertRaisesRegex(B.SyncError, "fora do formato"):
            run(f, apply=True)

    def test_insert_tolerates_a_concurrent_insert_of_the_same_hmac(self):
        def mutate(fake, url):
            last = fake.calls[-1]
            if last[0] == "POST_D1_WRITE" and last[2]["sql"].startswith("INSERT"):
                fake.db.execute("INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES (?, '2026-11-20T10:00:00.000Z')",
                                (h("a@x.com"),))
        f = Fake(["a@x.com", "b@x.com"], mutate=mutate)
        run(f, apply=True)
        self.assertEqual(f.d1_rows(), sorted([h("a@x.com"), h("b@x.com")]))

    def test_js_trim_set(self):
        self.assertEqual(B.normalize("\ufeffA@x.com\ufeff"), "a@x.com")
        self.assertEqual(B.normalize("\u3000\u00a0\t a@x.com\u2028\u2029\u205f"), "a@x.com")
        for raw in ("\x1ca@x.com", "a@x.com\x1f", "\x85a@x.com", "a@x.com\x85"):
            self.assertIsNone(B.normalize(raw), repr(raw))
        self.assertEqual(B.JS_TRIM, "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
                                    "\u2028\u2029\u202f\u205f\u3000\ufeff")

    def test_normalize_matches_the_worker_function(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node ausente")
        samples = ["  A@X.com ", "\ufeffa@x.com\ufeff", "\x1ca@x.com", "\x85a@x.com", "\u3000a@x.com", "a@x\u0661.com",
                   "\u212aelvin@x.com", "a" * 64 + "@x.com", "a" * 65 + "@x.com", "a@" + "b" * 63 + ".com", "a@" + "b" * 64 + ".com",
                   "x@" + ".".join(["a" * 60] * 4) + ".com", "a@-x.com", "a@x-.com", "a b@x.com", "a@x", "", "\u0130@x.com",
                   "a/b@x.com", "a+b@x.com", "\u1680a@x.com\u180e"]
        email_ts = os.path.join(HERE, "..", "..", "workers", "newsletter", "src", "email.ts")
        js = ("import { normalizeEmail } from " + json.dumps("file://" + os.path.abspath(email_ts)) + ";"
              "const xs = JSON.parse(process.argv[1]); console.log(JSON.stringify(xs.map((x) => normalizeEmail(x))));")
        r = subprocess.run([node, "--input-type=module", "-e", js, json.dumps(samples)], capture_output=True, text=True, timeout=60)
        if r.returncode != 0 and "Unknown file extension" in r.stderr:
            self.skipTest("node sem suporte a .ts")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual([B.normalize(x) for x in samples], json.loads(r.stdout))

    def test_resend_404_without_not_found_is_an_error(self):
        for body in ({}, {"name": "outro"}, {"statusCode": 404}):
            with self.subTest(body=body):
                f = Fake(["a@x.com"], fail=lambda m, url, d, body=body: (404, body) if "resend" in url else None)
                self.assertNoWrites(f, "Resend respondeu 404 ao ler contato")

    def test_http_exception_is_a_sync_error(self):
        def fail(m, url, d):
            if "resend" in url:
                raise http.client.IncompleteRead(b"x")
        with self.assertRaisesRegex(B.SyncError, "Resend sem resposta em GET contato \\(IncompleteRead\\)"):
            run(Fake(["a@x.com"], fail=fail))

    def test_unsubscribed_must_be_boolean(self):
        for v in ("false", 0, None):
            with self.subTest(v=v):
                f = Fake(["a@x.com"], fail=lambda m, url, d, v=v: (200, {"object": "contact", "id": "c", "unsubscribed": v})
                         if "resend" in url else None)
                self.assertNoWrites(f, "ao ler contato")

    def test_slash_in_email_is_escaped_in_the_path(self):
        f = Fake(["a/b@x.com"])
        run(f)
        self.assertIn("api.resend.com/contacts/a%2Fb@x.com", [c[1] for c in f.calls])

    def test_lock_path_unreachable(self):
        f = Fake(["a@x.com"])
        with mock.patch.dict(os.environ, {**ENV, "BLOQUEADOS_SYNC_LOCK": "/nao/existe/lock"}), redirect_stderr(io.StringIO()) as err:
            self.assertEqual(B.main([], transport=f), 1)
        self.assertEqual(err.getvalue().strip(), "ERRO: arquivo de lock inacessível")
        self.assertEqual(f.calls, [])


def pessoa(pid, primary, extra=(), bloqueado=True, deleted=None):
    return {"id": pid, "emails": {"primaryEmail": primary, "additionalEmails": list(extra)}, "bloqueado": bloqueado, "deletedAt": deleted}


def precs(*items):
    """Registros de origem PESSOA já existentes: (id, name, pessoaId[, deletedAt])."""
    return [{"id": i[0], "name": i[1], "origem": "PESSOA", "pessoaId": i[2], "deletedAt": i[3] if len(i) > 3 else None} for i in items]


class PessoaBloqueadaTest(unittest.TestCase):
    """Decisão do Gui (29/11): campo `bloqueado` na Pessoa; todos os emails atuais dela ficam bloqueados e aparecem na lista."""

    def test_marked_person_blocks_all_her_emails_and_appears_in_the_list(self):
        f = Fake(people=[pessoa("p1", "Ana@X.com", ["ana.pessoal@y.com"]), pessoa("p2", "nao@x.com", bloqueado=False)],
                 contacts={"ana@x.com": dict(SUB), "ana.pessoal@y.com": {"id": "c2", "unsubscribed": False}})
        counts, out = run(f, apply=True)
        self.assertEqual(f.d1_rows(), sorted([h("ana@x.com"), h("ana.pessoal@y.com")]))
        self.assertEqual(f.pessoa_recs(), [("ana.pessoal@y.com", "p1"), ("ana@x.com", "p1")])
        self.assertTrue(f.contacts["ana@x.com"]["unsubscribed"] and f.contacts["ana.pessoal@y.com"]["unsubscribed"])
        self.assertEqual((counts["pessoas_bloqueadas"], counts["bloqueados"], counts["twenty_criar"]), (1, 2, 2))
        self.assertNotIn("@", out)

    def test_unmarking_removes_d1_and_person_records_but_keeps_manual_and_resend(self):
        f = Fake(["manual@x.com"], people=[pessoa("p1", "ana@x.com", bloqueado=False)],
                 records=precs(("q1", "ana@x.com", "p1")), contacts={"ana@x.com": {"id": "c", "unsubscribed": True}})
        f.seed(h("ana@x.com"), h("manual@x.com"))
        counts, _ = run(f, apply=True)
        self.assertEqual(f.d1_rows(), [h("manual@x.com")])
        self.assertEqual(f.pessoa_recs(), [])
        self.assertEqual([r["name"] for r in f.records], ["manual@x.com"])
        self.assertTrue(f.contacts["ana@x.com"]["unsubscribed"])
        self.assertEqual([c for c in f.calls if c[0] == "PATCH"], [])
        self.assertEqual(counts["twenty_apagar"], 1)

    def test_new_email_on_the_person_is_blocked_next_cycle_and_removed_email_leaves(self):
        f = Fake(people=[pessoa("p1", "ana@x.com", ["velho@x.com"])])
        run(f, apply=True)
        f.people[0]["emails"]["additionalEmails"] = ["novo@x.com"]
        counts, _ = run(f, apply=True)
        self.assertEqual(f.d1_rows(), sorted([h("ana@x.com"), h("novo@x.com")]))
        self.assertEqual(f.pessoa_recs(), [("ana@x.com", "p1"), ("novo@x.com", "p1")])
        self.assertEqual((counts["twenty_criar"], counts["twenty_apagar"], counts["d1_retirar"]), (1, 1, 1))

    def test_manual_record_with_same_email_gets_no_person_record(self):
        f = Fake([" ANA@x.com"], people=[pessoa("p1", "ana@x.com")])
        counts, _ = run(f, apply=True)
        self.assertEqual(f.d1_rows(), [h("ana@x.com")])
        self.assertEqual(f.pessoa_recs(), [])
        self.assertEqual((counts["twenty_criar"], counts["bloqueados"]), (0, 1))

    def test_trashed_manual_record_with_the_same_text_is_counted_and_d1_still_blocks(self):
        f = Fake(trash=["ana@x.com"], people=[pessoa("p1", "ana@x.com")])
        counts, out = run(f, apply=True)
        self.assertEqual(f.d1_rows(), [h("ana@x.com")])
        self.assertEqual(counts["email_na_lixeira"], 1)
        self.assertEqual([c for c in f.calls if c[0] == "POST" and "127.0.0.1" in c[1]], [])
        self.assertIn("email_na_lixeira: 1", out)

    def test_trashed_person_record_is_deleted_and_recreated(self):
        f = Fake(people=[pessoa("p1", "ana@x.com")], records=precs(("q1", "ana@x.com", "p1", "2026-11-28T10:00:00.000Z")))
        counts, _ = run(f, apply=True)
        self.assertEqual(f.pessoa_recs(), [("ana@x.com", "p1")])
        self.assertEqual((counts["twenty_apagar"], counts["twenty_criar"], counts["email_na_lixeira"]), (1, 1, 0))
        kinds = [c[0] for c in f.calls if "127.0.0.1" in c[1] and c[0] != "GET"]
        self.assertEqual(kinds, ["DELETE", "POST"])  # apaga antes de criar, para liberar o campo único

    def test_record_linked_to_the_wrong_person_is_replaced(self):
        f = Fake(people=[pessoa("p1", "ana@x.com")], records=precs(("q1", "ana@x.com", "p9")))
        run(f, apply=True)
        self.assertEqual(f.pessoa_recs(), [("ana@x.com", "p1")])

    def test_duplicate_person_records_keep_one(self):
        f = Fake(people=[pessoa("p1", "ana@x.com")], records=precs(("q1", "ana@x.com", "p1"), ("q2", "Ana@x.com", "p1")))
        counts, _ = run(f, apply=True)
        self.assertEqual([r["id"] for r in f.records if r["origem"] == "PESSOA"], ["q1"])
        self.assertEqual((counts["twenty_apagar"], counts["twenty_criar"]), (1, 0))

    def test_email_shared_by_two_marked_people_gets_one_record(self):
        f = Fake(people=[pessoa("p2", "b@x.com", ["comum@x.com"]), pessoa("p1", "a@x.com", ["comum@x.com"])])
        run(f, apply=True)
        self.assertEqual(f.pessoa_recs(), [("a@x.com", "p1"), ("b@x.com", "p2"), ("comum@x.com", "p1")])

    def test_trashed_person_does_not_block(self):
        f = Fake(people=[pessoa("p1", "ana@x.com", deleted="2026-11-28T10:00:00.000Z")])
        counts, _ = run(f, apply=True)
        self.assertEqual((f.d1_rows(), counts["bloqueados"]), ([], 0))

    def test_invalid_email_on_the_person_is_counted(self):
        f = Fake(people=[pessoa("p1", "ana@x.com", ["nao e email"])])
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["email_invalido"], counts["bloqueados"]), (1, 1))

    def test_person_without_primary_email(self):
        f = Fake(people=[pessoa("p1", "", ["extra@x.com"])])
        counts, _ = run(f, apply=True)
        self.assertEqual((f.pessoa_recs(), counts["email_invalido"]), ([("extra@x.com", "p1")], 0))

    def test_order_d1_then_twenty_then_resend(self):
        f = Fake(people=[pessoa("p1", "ana@x.com")], records=precs(("q1", "velho@x.com", "p1")), contacts={"ana@x.com": dict(SUB)})
        f.seed(h("velho@x.com"))
        run(f, apply=True)
        seq = [("D1:" + c[2]["sql"].split()[0]) if c[0] == "POST_D1_WRITE" else ("TW:" + c[0]) if "127.0.0.1" in c[1] else "RS:" + c[0]
               for c in f.writes()]
        self.assertEqual(seq, ["D1:INSERT", "D1:DELETE", "TW:DELETE", "TW:POST", "RS:PATCH"])

    def test_twenty_create_failure_after_d1_is_an_error(self):
        f = Fake(people=[pessoa("p1", "ana@x.com")], fail=lambda m, url, d: (500, {}) if m == "POST" and "127.0.0.1" in url else None)
        with self.assertRaisesRegex(B.SyncError, "Twenty respondeu 500 em POST \\(criar registro de pessoa\\)"):
            run(f, apply=True)
        self.assertEqual(f.d1_rows(), [h("ana@x.com")])

    def test_simulation_and_idempotence(self):
        f = Fake(people=[pessoa("p1", "ana@x.com")])
        counts, _ = run(f)
        self.assertEqual((f.writes(), counts["twenty_criar"]), ([], 1))
        run(f, apply=True)
        f.calls.clear()
        counts, _ = run(f, apply=True)
        self.assertEqual(f.writes(), [])
        self.assertEqual((counts["twenty_criar"], counts["twenty_apagar"], counts["d1_incluir"]), (0, 0, 0))

    def test_manual_records_are_never_deleted(self):
        f = Fake(["a@x.com", "nao e email"], trash=["b@x.com"], people=[pessoa("p1", "a@x.com", bloqueado=False)])
        run(f, apply=True)
        self.assertEqual(sorted(r["id"] for r in f.records), ["r0", "r1", "t0"])

    def test_people_listing_failures_refuse_without_writes(self):
        ok_rec = {"data": {"emailsBloqueados": []}, "totalCount": 0, "pageInfo": {"hasNextPage": False}}
        casos = {
            "sem_bloqueado": [{"id": "p1", "deletedAt": None, "emails": {"primaryEmail": "a@x.com", "additionalEmails": []}}],
            "bloqueado_falso": [{"id": "p1", "deletedAt": None, "bloqueado": False, "emails": {"primaryEmail": "a@x.com", "additionalEmails": []}}],
            "emails_nao_dict": [{"id": "p1", "deletedAt": None, "bloqueado": True, "emails": "a@x.com"}],
            "adicionais_nao_lista": [{"id": "p1", "deletedAt": None, "bloqueado": True, "emails": {"primaryEmail": "a@x.com", "additionalEmails": "b@x.com"}}],
            "adicional_nao_texto": [{"id": "p1", "deletedAt": None, "bloqueado": True, "emails": {"primaryEmail": "a@x.com", "additionalEmails": [3]}}],
            "sem_principal": [{"id": "p1", "deletedAt": None, "bloqueado": True, "emails": {"additionalEmails": ["b@x.com"]}}],
            "sem_adicionais": [{"id": "p1", "deletedAt": None, "bloqueado": True, "emails": {"primaryEmail": "a@x.com"}}],
            "emails_vazio": [{"id": "p1", "deletedAt": None, "bloqueado": True, "emails": {}}],
            "sem_deletedAt": [{"id": "p1", "bloqueado": True, "emails": {"primaryEmail": "a@x.com", "additionalEmails": []}}],
            "na_lixeira": [{"id": "p1", "deletedAt": "2026-11-28T10:00:00.000Z", "bloqueado": True,
                            "emails": {"primaryEmail": "a@x.com", "additionalEmails": []}}],
            "principal_nao_texto": [{"id": "p1", "deletedAt": None, "bloqueado": True, "emails": {"primaryEmail": 3, "additionalEmails": []}}],
        }
        for nome, ppl in casos.items():
            def fail(m, url, d, ppl=ppl):
                if "/rest/people" in url:
                    return 200, {"data": {"people": ppl}, "totalCount": len(ppl), "pageInfo": {"hasNextPage": False}}
                if "/rest/emailsBloqueados" in url:
                    return 200, ok_rec
                return None
            with self.subTest(nome):
                f = Fake(fail=fail)
                f.seed(h("velho@x.com"))
                with self.assertRaisesRegex(B.SyncError, "pessoa"):
                    run(f, apply=True)
                self.assertEqual(f.writes(), [])

    def test_people_pagination_is_strict(self):
        pages = {"": (["p1"], "c1", True), "c1": (["p1"], "c2", False)}

        def fail(m, url, d):
            if "/rest/people" not in url:
                return None
            q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
            ids, nxt, more = pages[q.get("starting_after", [""])[0]]
            return 200, {"data": {"people": [pessoa(i, f"{i}@x.com") for i in ids]}, "totalCount": 2,
                         "pageInfo": {"hasNextPage": more, "endCursor": nxt}}
        f = Fake(fail=fail)
        with self.assertRaisesRegex(B.SyncError, "pessoas bloqueadas repetido"):
            run(f, apply=True)
        self.assertEqual(f.writes(), [])


class RoundTwoTest(unittest.TestCase):
    """Achados da rodada 2 do PR #216 (Kimi P1 e agy P3: success da instrução; agy P4: transporte do D1, data, fronteiras)."""

    def test_inner_success_false_on_select_refuses_without_writes(self):
        f = Fake(["a@x.com"], contacts={"a@x.com": dict(SUB)},
                 fail=lambda m, url, d: (200, {"success": True, "result": [{"results": [], "success": False}]})
                 if "cloudflare" in url and d["sql"].startswith("SELECT") else None)
        with self.assertRaisesRegex(B.SyncError, "instrução em falha"):
            run(f, apply=True)
        self.assertEqual(f.writes(), [])
        self.assertFalse(f.contacts["a@x.com"]["unsubscribed"])

    def test_inner_success_false_on_insert_stops_before_delete_twenty_and_resend(self):
        f = Fake(people=[pessoa("p1", "ana@x.com")], contacts={"ana@x.com": dict(SUB)},
                 fail=lambda m, url, d: (200, {"success": True, "result": [{"results": [], "success": False}]})
                 if "cloudflare" in url and d["sql"].startswith("INSERT") else None)
        f.seed(h("velho@x.com"))
        with self.assertRaisesRegex(B.SyncError, "instrução em falha"):
            run(f, apply=True)
        self.assertEqual([c[0] for c in f.writes()], ["POST_D1_WRITE"])
        self.assertEqual(f.d1_rows(), [h("velho@x.com")])
        self.assertFalse(f.contacts["ana@x.com"]["unsubscribed"])

    def test_inner_success_true_or_absent_is_accepted(self):
        for inner in ({"results": [], "success": True}, {"results": []}):
            with self.subTest(inner=inner):
                f = Fake(["a@x.com"], fail=lambda m, url, d, inner=inner: (200, {"success": True, "result": [inner]})
                         if "cloudflare" in url and d["sql"].startswith("SELECT") else None)
                counts, _ = run(f)
                self.assertEqual(counts["d1_incluir"], 1)

    def test_d1_transport_error_is_a_sync_error(self):
        for exc in (OSError("reset"), http.client.IncompleteRead(b"x"), TimeoutError()):
            def fail(m, url, d, exc=exc):
                if "cloudflare" in url:
                    raise exc
            with self.subTest(exc=type(exc).__name__):
                with self.assertRaisesRegex(B.SyncError, f"D1 sem resposta \\({type(exc).__name__}\\)"):
                    run(Fake(["a@x.com"], fail=fail))

    def test_data_that_is_not_an_object_is_an_invalid_listing(self):
        for inner in ([], "x", 3):
            body = {"data": inner, "totalCount": 0, "pageInfo": {"hasNextPage": False}}
            with self.subTest(inner=inner):
                f = Fake(fail=lambda m, url, d, body=body: (200, body) if "127.0.0.1" in url else None)
                with self.assertRaisesRegex(B.SyncError, "listagem de emails bloqueados inválida"):
                    run(f, apply=True)

    def test_email_length_boundary(self):
        local = "a" * 64
        dom = ".".join(["b" * 63, "c" * 63, "d" * 57]) + ".com"  # 64 + 1 + 189 = 254
        e254 = f"{local}@{dom}"
        self.assertEqual(len(e254), 254)
        self.assertEqual(B.normalize(e254), e254)
        e255 = f"{local}@" + ".".join(["b" * 63, "c" * 63, "d" * 58]) + ".com"  # rótulos válidos; só o total passa do teto
        self.assertEqual(len(e255), 255)
        self.assertIsNone(B.normalize(e255))

    def test_key_length_boundary(self):
        self.assertEqual(len(B.bloqueado_hmac("a@x.com", "k" * 32)), 64)
        counts, _ = run(Fake(["a@x.com"]), key="k" * 32)
        self.assertEqual(counts["bloqueados"], 1)
        with self.assertRaisesRegex(B.SyncError, "curta"):
            run(Fake(["a@x.com"]), key="k" * 31)

    def test_max_pages_exceeded(self):
        n = {"i": 0}

        def fail(m, url, d):
            if "127.0.0.1" not in url:
                return None
            n["i"] += 1
            return 200, {"data": {"emailsBloqueados": [{"id": f"r{n['i']}", "name": "a@x.com", "origem": "MANUAL", "pessoaId": None,
                                                        "deletedAt": None}]}, "totalCount": 10_000,
                         "pageInfo": {"hasNextPage": True, "endCursor": f"c{n['i']}"}}
        f = Fake(fail=fail)
        with self.assertRaisesRegex(B.SyncError, "paginação sem fim"):
            run(f, apply=True)
        self.assertEqual(n["i"], 100)
        self.assertEqual(B.MAX_PAGES, 100)
        self.assertEqual(f.writes(), [])


class RoundThreeTest(unittest.TestCase):
    """Achados da rodada 3 do PR #216 (Kimi P1/P2 e agy P3/P4)."""

    def test_person_with_incomplete_emails_keeps_d1_and_records_intact(self):
        for emails in ({"primaryEmail": "ana@x.com"}, {}):
            with self.subTest(emails=emails):
                f = Fake(people=[pessoa("p1", "ana@x.com")], records=precs(("q1", "ana@x.com", "p1")))
                f.seed(h("ana@x.com"))
                f.people[0]["emails"] = emails
                with self.assertRaisesRegex(B.SyncError, "pessoa com emails fora do formato"):
                    run(f, apply=True)
                self.assertEqual((f.writes(), f.d1_rows(), f.pessoa_recs()), ([], [h("ana@x.com")], [("ana@x.com", "p1")]))

    def test_null_emails_of_a_person_are_empty(self):
        f = Fake(people=[pessoa("p1", "ana@x.com")])
        f.people[0]["emails"] = {"primaryEmail": None, "additionalEmails": None}
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["bloqueados"], counts["email_invalido"], f.d1_rows()), (0, 0, []))

    def test_null_origem_refuses_with_a_specific_message(self):
        f = Fake(["a@x.com"], people=[pessoa("p1", "b@x.com")])
        f.records[0]["origem"] = None
        f.seed(h("velho@x.com"))
        with self.assertRaisesRegex(B.SyncError, "Origem vazia"):
            run(f, apply=True)
        self.assertEqual((f.writes(), f.d1_rows()), ([], [h("velho@x.com")]))

    def test_existing_person_record_yields_to_a_new_manual_record(self):
        f = Fake(people=[pessoa("p1", "ana@x.com")])
        run(f, apply=True)
        self.assertEqual(f.pessoa_recs(), [("ana@x.com", "p1")])
        f.records.append({"id": "m1", "name": " Ana@x.com ", "origem": "MANUAL", "pessoaId": None, "deletedAt": None, "motivo": ""})
        counts, _ = run(f, apply=True)
        self.assertEqual(f.pessoa_recs(), [])
        self.assertEqual([r["id"] for r in f.records], ["m1"])
        self.assertEqual((counts["twenty_apagar"], counts["twenty_criar"], f.d1_rows()), (1, 0, [h("ana@x.com")]))
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["twenty_apagar"], counts["twenty_criar"]), (0, 0))

    def test_inner_success_must_be_literally_true(self):
        for v in ("true", 1):
            with self.subTest(v=v):
                f = Fake(["a@x.com"], fail=lambda m, url, d, v=v: (200, {"success": True, "result": [{"results": [], "success": v}]})
                         if "cloudflare" in url else None)
                with self.assertRaisesRegex(B.SyncError, "instrução em falha"):
                    run(f, apply=True)
                self.assertEqual(f.writes(), [])

    def test_whitespace_only_entries_are_ignored(self):
        f = Fake(["   ", "\u00a0\t"], people=[pessoa("p1", " \u2028 ", ["  ", "ana@x.com"])])
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["bloqueados"], counts["email_invalido"], f.pessoa_recs()), (1, 0, [("ana@x.com", "p1")]))

    def test_delete_escapes_the_record_id(self):
        f = Fake(people=[], records=precs(("a/b c", "ana@x.com", "p1")))
        run(f, apply=True)
        dels = [c[1] for c in f.calls if c[0] == "DELETE"]
        self.assertEqual(len(dels), 1)
        self.assertTrue(dels[0].endswith("/rest/emailsBloqueados/a%2Fb%20c"), dels[0])
        self.assertEqual(f.records, [])


class MigrationTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.setlimit(sqlite3.SQLITE_LIMIT_LIKE_PATTERN_LENGTH, 50)
        with open(os.path.join(MIGRATIONS, "0016_email_bloqueado.sql"), encoding="utf-8") as fh:
            self.db.executescript(fh.read())

    def ins(self, hm, at):
        self.db.execute("INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES (?, ?)", (hm, at))

    def test_accepts_the_d1_clock_format(self):
        self.ins("a" * 64, "2026-11-29T01:03:08.270Z")
        self.db.execute("INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))", ("b" * 64,))

    def test_rejects_bad_rows(self):
        for hm, at in (("A" * 64, "2026-11-29T01:03:08.270Z"), ("a" * 63, "2026-11-29T01:03:08.270Z"),
                       ("g" * 64, "2026-11-29T01:03:08.270Z"), ("x@y.com".ljust(64, "a"), "2026-11-29T01:03:08.270Z"),
                       ("a" * 64, "2026-11-29T01:03:08Z"), ("a" * 64, "2026-11-29 01:03:08.270Z"), ("a" * 64, "2026-11-29T01:03:08.270+")):
            with self.assertRaises(sqlite3.IntegrityError, msg=(hm, at)):
                self.ins(hm, at)

    def test_primary_key(self):
        self.ins("a" * 64, "2026-11-29T01:03:08.270Z")
        with self.assertRaises(sqlite3.IntegrityError):
            self.ins("a" * 64, "2026-11-29T01:03:09.270Z")

    def test_glob_patterns_fit_production_limit(self):
        import re
        with open(os.path.join(MIGRATIONS, "0016_email_bloqueado.sql"), encoding="utf-8") as fh:
            sql = fh.read()
        pats = re.findall(r"GLOB '([^']*)'", sql)
        self.assertTrue(pats)
        self.assertTrue(all(len(p) <= 50 for p in pats), [len(p) for p in pats])


if __name__ == "__main__":
    unittest.main()
