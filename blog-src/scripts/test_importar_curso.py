"""Regressões da importação de #306. Tudo em memória, sem rede."""
import json
import secrets
import sqlite3
import unittest

from curso_firestore import Doc, Google, ROOT
import importar_curso as imp


OLD = "2026-11-01T09:00:00.000Z"
T0 = "2026-12-16T03:00:00.000000Z"
T1 = "2026-12-16T05:00:00.000000Z"
ALICE = "aluna@example.org"
BOB = "aluno@example.org"
DAY = "week-1-day-0"


def signup(uid="U1", email=ALICE, updated=OLD, **extras):
    fields = dict(email=email, googleUid=uid, status="active", createdAt=OLD, source="web_email_form")
    return Doc(("drip_subscribers", "id"), {**fields, **extras}, updated, OLD)


def lesson(uid="U1", day=DAY, updated=OLD, done=True):
    return Doc(("users", uid, "progress", day), {"completed": done, "updatedAt": updated}, updated, OLD)


class Source:
    def __init__(self):
        self.docs = dict(users=[], progress=[lesson()], drip_subscribers=[signup()])
        self.identities = {"U1": ALICE}
        self.now = T0

    def snapshot(self, since=None):
        return self.now, self.docs

    def accounts(self, ids):
        return {k: v for k, v in self.identities.items() if k in ids}


class TestImport(unittest.TestCase):
    def setUp(self):
        self.key = secrets.token_hex(32)
        self.source = Source()
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys=ON")
        for path in sorted((imp.PROGRAM.parents[1] / "workers/admin/migrations").glob("*.sql")):
            self.db.executescript(path.read_text(encoding="utf-8"))

    def d1(self, sql, params=()):
        return [dict(r) for r in self.db.execute(sql, params)]

    def apply(self, since=None):
        return imp.run(self, self.source, self.key, since=since, apply=True)[1]

    def progress(self):
        return self.d1("SELECT aula,uid,assistida_em FROM curso_progresso ORDER BY aula")

    def sub(self):
        return self.d1("SELECT * FROM curso_inscricao")[0]

    def forget(self):
        self.d1("INSERT INTO curso_esquecido(context,email_hmac,forgotten_at) VALUES(?,?,?)",
                [imp.CONTEXT, imp.HS.curso_esquecido_hmac(imp.CONTEXT, ALICE, self.key), OLD])

    def test_catalogo_e_fidelidade(self):
        # A edição do texto na #321 preserva os vínculos de progresso migrados na #306.
        # scripts/test_build_chatgpt_dia_a_dia.py confere o conteúdo das páginas com o JSON.
        expected = [
            ("week-1-day-0", 1),
            ("week-1-day-1", 2),
            ("week-1-day-2", 3),
            ("week-1-day-3", 4),
            ("week-1-day-4", 5),
            ("week-1-day-5", 6),
            ("week-1-day-6", 7),
            ("week-1-day-7", 8),
            ("week-2-day-8", 9),
            ("week-2-day-9", 10),
            ("week-2-day-10", 11),
            ("week-2-day-11", 12),
            ("week-2-day-12", 13),
            ("week-2-day-13", 14),
            ("week-2-day-14", 15),
            ("week-3-day-15", 16),
            ("week-3-day-16", 17),
            ("week-3-day-17", 18),
            ("week-3-day-18", 19),
            ("week-3-day-19", 20),
            ("week-3-day-20", 21),
            ("week-3-day-21", 22),
            ("week-4-day-22", 23),
            ("week-4-day-23", 24),
            ("week-4-day-24", 25),
            ("week-4-day-25", 26),
            ("week-4-day-26", 27),
            ("week-4-day-27", 28),
            ("week-4-day-28", 29),
            ("week-4-day-29", 30),
            ("week-4-day-30", 31),
        ]
        self.assertEqual(list(imp.lessons().items()), expected)
        program = json.loads(imp.PROGRAM.read_text(encoding="utf-8"))
        self.assertEqual([(d["id"], d["aula"]) for w in program["weeks"] for d in w["days"]], expected)

    def test_dry_run_e_repeticao(self):
        _, stats = imp.run(self, self.source, self.key)
        self.assertEqual(stats["aulas_previstas"], 1)
        self.assertFalse(self.d1("SELECT * FROM curso_inscricao"))
        self.assertFalse(self.progress())
        self.apply()
        self.assertEqual([r["aula"] for r in self.progress()], [0, 1])
        before = list(self.db.iterdump())
        self.apply()
        self.assertEqual(before, list(self.db.iterdump()))
        self.assertEqual(self.apply(T0)["no_lote"], 0)
        self.assertEqual(before, list(self.db.iterdump()))

    def test_delta_nao_recria_aula_nem_reativa_descadastro(self):
        self.apply()
        self.db.executescript("DELETE FROM curso_progresso WHERE aula=1; UPDATE curso_inscricao SET status='unsubscribed',emails=0;")
        self.source.now = T1
        self.source.docs["drip_subscribers"] = [signup(updated=T1, name="Teste")]
        self.source.docs["progress"].append(lesson(day="week-4-day-30", updated=T1))
        self.apply(T0)
        self.assertEqual([r["aula"] for r in self.progress()], [0, 31])
        self.assertEqual((self.sub()["status"], self.sub()["emails"]), ("unsubscribed", 0))

    def test_descadastro_e_desmarcacao_na_origem_prevalecem(self):
        self.apply()
        self.source.now = T1
        self.source.docs["drip_subscribers"] = [signup(updated=T1, status="unsubscribed")]
        self.source.docs["progress"] = [lesson(updated=T1, done=False)]
        self.apply(T0)
        self.assertEqual((self.sub()["status"], self.sub()["emails"]), ("unsubscribed", 0))
        self.assertEqual([r["aula"] for r in self.progress()], [0])

    def test_uniao_preserva_uid_de_inscricao_e_data_mais_antiga(self):
        self.source.identities["U2"] = ALICE
        self.source.docs["users"] = [Doc(("users", "U2"), {"role": "outro", "uid": "U2"}, T0, OLD)]
        self.source.docs["progress"] = [lesson(updated=T0), lesson("U2"), lesson("U2", "week-4-day-30")]
        counts = self.apply()
        self.assertEqual(counts["perfis_preservados"], 1)
        self.assertEqual(counts["aulas"], 2)
        self.assertEqual([r["uid"] for r in self.progress()], ["U1"] * 3)
        self.assertEqual(self.progress()[1]["assistida_em"], OLD)

    def test_orfao_e_inscricao_sem_uid_com_email_confirmado(self):
        self.source.docs["drip_subscribers"] = [signup(None, origem={"canal": "busca", "fonte": "google"})]
        self.apply()
        self.assertEqual(self.sub()["uid"], "U1")
        self.assertEqual(self.sub()["origin_source"], "google")
        self.assertEqual(len(self.progress()), 2)

    def test_sem_conta_so_inscricao_e_conta_sem_inscricao_lead(self):
        self.source.docs["drip_subscribers"] = [signup(None, BOB, sentDayIds=["week-2-day-8", DAY], lastSentAt=OLD)]
        self.apply()
        rows = {r["email"]: r for r in self.d1("SELECT * FROM curso_inscricao")}
        self.assertEqual((rows[BOB]["uid"], rows[BOB]["proxima_aula"], rows[BOB]["ultimo_email_em"]), (None, 10, OLD))
        self.assertEqual((rows[ALICE]["status"], rows[ALICE]["emails"]), ("lead", 0))
        self.assertEqual(self.d1("SELECT DISTINCT email FROM curso_progresso"), [{"email": ALICE}])

    def test_sequencia_sem_conta_esgotada_e_reparo_do_lote_anterior(self):
        self.source.docs["drip_subscribers"] = [signup(None, BOB, sentDayIds=["week-4-day-30"])]
        self.source.docs["progress"] = []
        self.apply()
        self.assertEqual((self.sub()["proxima_aula"], self.sub()["emails"], self.sub()["status"]), (32, 0, "active"))
        self.db.execute("UPDATE curso_inscricao SET emails=1")
        self.assertEqual(imp.encerrar_sequencias(self, self.key), 1)
        self.assertEqual(self.sub()["emails"], 1)
        self.assertEqual(self.apply(T0)["sequencias_anteriores_esgotadas"], 1)
        self.assertEqual(self.sub()["emails"], 0)
        self.assertEqual(self.apply(T0)["sequencias_anteriores_esgotadas"], 0)

    def test_delta_esgotado_respeita_reativacao_mais_recente_no_site(self):
        self.source.docs["progress"] = []
        self.source.docs["drip_subscribers"] = [signup(None, sentDayIds=["week-4-day-30"])]
        self.apply()
        self.source.now = T1
        self.db.execute("UPDATE curso_inscricao SET emails=1, proxima_aula=1, opcao_em=?",
                        ("2026-12-16T04:30:00.000Z",))
        def delta(status, at="2026-12-16T04:00:00.000Z"):
            self.source.docs["drip_subscribers"] = [
                signup(None, updated=at, status=status, sentDayIds=["week-4-day-30"])]
            self.assertEqual(self.apply(T0)["no_lote"], 1)
            row = self.sub()
            return row["status"], row["emails"], row["proxima_aula"]

        self.assertEqual(delta("active"), ("active", 1, 1))
        self.assertEqual(delta("churned"), ("active", 1, 1))
        self.assertEqual(delta("active", T1), ("active", 0, 32))
        self.db.execute("UPDATE curso_inscricao SET emails=1, proxima_aula=1")
        self.assertEqual(delta("bounced"), ("bounced", 0, 1))
        self.assertEqual(delta("unsubscribed"), ("unsubscribed", 0, 1))

    def test_reparo_respeita_opcao_e_esquecimento_concorrentes(self):
        self.source.docs["drip_subscribers"] = [signup(None, ALICE, sentDayIds=["week-4-day-30"])]
        self.source.docs["progress"] = []
        self.apply()
        self.db.execute("UPDATE curso_inscricao SET emails=1, opcao_em=?", (T0,))
        self.assertEqual(imp.encerrar_sequencias(self, self.key, True), 0)
        self.db.execute("UPDATE curso_inscricao SET opcao_em=NULL")
        self.forget()
        imp.encerrar_sequencias(self, self.key, True)
        self.assertEqual(self.sub()["emails"], 1)

    def test_pendencia_isola_a_conta_e_nao_perde_inscricoes_validas(self):
        self.source.docs["users"] = [Doc(("users", "U1"), {"email": BOB}, OLD, OLD)]
        self.source.docs["drip_subscribers"].append(signup(None, BOB))
        self.assertGreater(self.apply()["pendencias"], 0)
        self.source.identities.clear()
        self.assertGreater(self.apply()["pendencias"], 0)
        self.assertEqual(self.d1("SELECT email FROM curso_inscricao"), [{"email": BOB}])
        self.assertFalse(self.progress())

    def test_delta_concorrente_respeita_marca_e_desmarca_no_site(self):
        self.apply()
        self.db.executescript("DELETE FROM curso_progresso WHERE aula=1; UPDATE curso_inscricao SET aulas_locais=3;")
        self.d1("INSERT INTO curso_progresso VALUES(?,?,2,?,?)", [imp.SLUG, ALICE, "U1", OLD])
        self.source.now = T1
        self.source.docs["progress"] = [lesson(updated=T1), lesson(day="week-1-day-1", updated=T1, done=False)]
        self.apply(T0)
        self.assertEqual([r["aula"] for r in self.progress()], [0, 2])

    def conferir_retomada(self, since):
        self.source.now = T1
        self.source.docs["progress"] = [lesson(updated=T1)]
        self.source.docs["drip_subscribers"].append(signup("U2", BOB, T1))
        self.assertGreater(self.apply(since)["pendencias"], 0)
        self.assertEqual([r["aula"] for r in self.progress()], [0, 1])
        self.source.identities["U2"] = BOB
        self.source.docs["progress"] = [lesson(updated=T1, done=False)]
        self.assertEqual(self.apply(since)["pendencias"], 0)
        self.assertEqual([r["aula"] for r in self.progress()], [0, 0])

    def test_retomada_de_lote_inicial_apos_desmarcacao_no_app(self):
        self.conferir_retomada(None)

    def test_retomada_de_delta_apos_desmarcacao_no_app(self):
        self.conferir_retomada(T0)

    def test_checkpoint_novo_com_inscricao_da_previa(self):
        from unittest.mock import patch
        from tempfile import TemporaryDirectory
        from pathlib import Path
        self.d1("""INSERT INTO curso_inscricao(curso,email,uid,criada_em,status,fonte,aulas_locais)
                VALUES(?,?,?,?,'active','site',3)""", [imp.SLUG, ALICE, "UidDoSite", imp.stamp(T1)])
        for n in [0, 2]:
            self.d1("INSERT INTO curso_progresso VALUES(?,?,?,?,?)", [imp.SLUG, ALICE, n, "UidDoSite", imp.stamp(T1)])
        with TemporaryDirectory() as d:
            path = Path(d) / "checkpoint"
            with (patch.object(imp.TS, "Clients", return_value=self),
                  patch.object(imp, "Google", return_value=self.source),
                  patch.object(imp, "access_token", return_value=None),
                  patch.dict(imp.os.environ, FORGET_HMAC_KEY=self.key),
                  patch.object(imp.sys, "argv", ["importador", "--checkpoint", str(path), "--apply"]),
                  patch("builtins.print")):
                self.assertEqual(imp.main(), 0)
                self.assertEqual(path.read_text().strip(), T0)
                self.assertEqual(imp.main(), 0)
        self.assertEqual(self.sub()["uid"], "U1")
        self.assertEqual(self.sub()["criada_em"], OLD)
        self.assertEqual(self.sub()["emails"], 1)
        self.assertEqual([r["aula"] for r in self.progress()], [0, 2])
        self.assertEqual([r["uid"] for r in self.progress()], ["U1", "U1"])

    def test_uid_historico_no_delta_prevalece_sobre_login_do_site(self):
        self.d1("""INSERT INTO curso_inscricao(curso,email,uid,criada_em,status,fonte)
                VALUES(?,?,?,?,'unsubscribed','site')""", [imp.SLUG, ALICE, "UidDoSite", OLD])
        self.d1("INSERT INTO curso_progresso VALUES(?,?,0,?,?)", [imp.SLUG, ALICE, "UidDoSite", OLD])
        self.source.now = T1
        self.source.docs["progress"] = [lesson(updated=T1)]
        self.apply(T0)
        self.assertEqual(self.sub()["uid"], "U1")
        self.assertEqual(self.sub()["status"], "unsubscribed")
        self.assertEqual([r["uid"] for r in self.progress()], ["U1", "U1"])
        self.source.identities["U2"] = ALICE
        self.source.docs["drip_subscribers"] = [signup("U2", updated=T1)]
        self.apply(T0)
        self.assertEqual(self.sub()["uid"], "U1")

    def test_campos_invalidos_isolam_apenas_a_inscricao_afetada(self):
        for invalid in (dict(origem={"canal": "invalido"}), dict(sentDayIds=None),
                        dict(lastSentAt="inválido"), dict(createdAt=None), dict(name=["inválido"])):
            self.source.docs["drip_subscribers"] = [signup(**invalid), signup(None, BOB)]
            self.assertGreater(self.apply()["pendencias"], 0)
            self.assertEqual(self.d1("SELECT email FROM curso_inscricao"), [{"email": BOB}])
            self.assertFalse(self.progress())

    def test_delta_sem_conta_avanca_sem_retroceder(self):
        self.source.docs["drip_subscribers"] = [signup(None, BOB, sentDayIds=[DAY])]
        self.source.docs["progress"] = []
        self.apply()
        self.assertEqual(self.sub()["proxima_aula"], 2)
        self.source.now = T1
        for dias in ([DAY, "week-1-day-1"], [DAY]):
            self.source.docs["drip_subscribers"] = [signup(None, BOB, updated=T1, sentDayIds=dias)]
            self.apply(T0)
            self.assertEqual(self.sub()["proxima_aula"], 3)

    def test_esquecido_inclusive_entre_leitura_e_gravacao(self):
        rows, _ = imp.plan(self.source.docs, self.source.accounts)
        self.forget()
        self.assertEqual(self.apply()["esquecidos"], 1)
        digest = imp.HS.curso_esquecido_hmac(imp.CONTEXT, ALICE, self.key)
        imp.write(self, *rows[0], [imp.CONTEXT, digest])
        self.assertFalse(self.d1("SELECT * FROM curso_inscricao"))
        self.assertFalse(self.progress())

    def test_delta_por_update_time_so_le_a_aula_alterada(self):
        google = Google(None)
        fetched = []
        def api(url, body):
            if url.endswith("/accounts:lookup"):
                return {} if "/tenants/" in url else {"users": [{"localId": "U1", "email": ALICE}]}
            if url.endswith(":batchGet"):
                self.assertEqual(body["readTime"], T1)
                fetched.extend(body["documents"])
                return [{"found": {"name": name, "fields": {"completed": {"booleanValue": True},
                          "updatedAt": {"timestampValue": OLD}}, "updateTime": T1, "createTime": OLD}}
                        for name in body["documents"]]
            q = body["structuredQuery"]
            if q.get("limit"):
                return [{"readTime": T1}]
            self.assertEqual(body["readTime"], T1)
            if q["from"][0]["collectionId"] != "progress":
                return [{"readTime": T1}]
            self.assertEqual(q["select"]["fields"], [{"fieldPath": "__name__"}])
            return [{"document": {"name": ROOT + "users/U1/progress/" + day, "updateTime": ts, "createTime": OLD},
                     "readTime": T1} for day, ts in [(DAY, OLD), ("week-4-day-30", T1)]]
        google.post = api
        imp.run(self, google, self.key, T0, apply=True)
        self.assertEqual(fetched, [ROOT + "users/U1/progress/week-4-day-30"])
        self.assertEqual([r["aula"] for r in self.progress()], [0, 31])

    def test_tenant_e_padrao(self):
        calls = []
        google = Google(None)
        def respond(url, body):
            calls.append(url)
            uid, email = ("U1", ALICE) if "/tenants/" in url else ("U2", BOB)
            return {"users": [{"localId": uid, "email": email}]}
        google.post = respond
        self.assertEqual(google.accounts({"U1", "U2"}), {"U1": ALICE, "U2": BOB})
        self.assertEqual(len(calls), 2)


if __name__ == "__main__":
    unittest.main()
