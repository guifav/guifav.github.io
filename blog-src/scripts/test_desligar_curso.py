"""O histórico autorizado é separado do perfil compartilhado."""
import unittest
from unittest.mock import Mock, patch

import curso_firestore as cf
import desligar_curso as dc


class TestInventario(unittest.TestCase):
    def setUp(self):
        self.user = ("users", "Conta")
        self.shared = ("users", "Perfil")
        self.orphan = ("users", "SemPai")
        self.scoped = (*self.shared, "progress", "week-1-day-0")
        self.other = (*self.orphan, "progress", "week-4-day-30")
        self.rows = {nome: [] for nome in dc.COLECOES}
        self.rows["users"] = [self.doc(self.user, ["email", "displayName", "updatedAt"]),
                              self.doc(self.shared, ["status", "uid", "role", "createdAt", "email", "extra"])]
        self.rows["progress"] = [self.doc(path, ["updatedAt", "completed"]) for path in [self.scoped, self.other]]
        self.docs = {"users": [cf.Doc(u, {}, "", "") for u in (self.user, self.shared)],
                     "progress": [cf.Doc(p, {}, "", "") for p in (self.scoped, self.other)],
                     "drip_subscribers": []}

    @staticmethod
    def doc(path, fields):
        return {"name": cf.ROOT + "/".join(path), "fields": dict.fromkeys(fields), "updateTime": "t"}

    def run_plan(self):
        with patch.object(dc, "listar", lambda g, nome, at: self.rows[nome]):
            return dc.inventario(None, "t", self.docs)

    def test_preserva_perfil_e_distingue_progresso_orfao(self):
        result, targets, protected = self.run_plan()
        self.assertEqual(result["aulas_sob_perfil_compartilhado"], 1)
        self.assertEqual(result["aulas_sem_pai"], 1)
        self.assertEqual(result["pais_ausentes"], 1)
        self.assertEqual(set(protected), {self.shared})
        self.assertEqual(set(targets), {self.user, self.scoped, self.other})

    def test_campo_a_mais_bloqueia_o_plano(self):
        for collection in ("users", "progress"):
            with self.subTest(collection=collection):
                row = self.rows[collection][0]
                row["fields"]["outroProduto"] = {}
                with self.assertRaises(ValueError):
                    self.run_plan()
                del row["fields"]["outroProduto"]

    def test_recusa_outro_projeto(self):
        self.rows["users"][0]["name"] = "projects/outro/databases/(default)/documents/users/Conta"
        with self.assertRaises(ValueError):
            self.run_plan()

    def test_nao_toca_outro_progress(self):
        self.rows["progress"].append(self.doc(("outra", "Conta", "progress", "week-1-day-0"), ["completed"]))
        self.assertEqual(self.run_plan()[0]["aulas"], 2)


class TestAplicacao(unittest.TestCase):
    def setUp(self):
        self.at = "2026-12-16T12:00:00Z"
        self.alvos = {("drip_subscribers", "s"): self.at,
                      ("users", "Conta"): self.at,
                      ("users", "Perfil", "progress", "week-1-day-0"): self.at}
        self.perfis = {("users", "Perfil"): self.at, ("users", "Outro"): self.at}
        self.google = Mock()
        self.google.snapshot.return_value = (self.at, {})
        self.google.post.side_effect = lambda url, body: {"commitTime": self.at, "writeResults": [{}] * len(body["writes"])}

    def aplicar(self, restante=None, perfis=None):
        with patch.object(dc, "inventario", return_value=({}, restante or {}, perfis or self.perfis)), patch("builtins.print"):
            dc.aplicar(self.google, self.alvos, self.perfis, dc.assinatura(self.alvos, self.perfis))

    def test_exige_simulacao_atual(self):
        antes = dc.assinatura(self.alvos, self.perfis)
        self.alvos[("analytics_events", "recente")] = "2026-12-16T12:00:01Z"
        with self.assertRaises(ValueError):
            dc.aplicar(self.google, self.alvos, self.perfis, antes)
        with self.assertRaises(ValueError):
            dc.conferir(self.alvos, self.perfis, self.at, "2026-12-16T12:00:02Z")
        self.google.post.assert_not_called()

    def test_precondicao_por_documento_e_curso_por_ultimo(self):
        self.alvos.update({("email_events", str(i)): self.at for i in range(401)})
        dc.conferir(self.alvos, self.perfis, self.at, self.at)
        self.aplicar()
        chamadas = self.google.post.call_args_list
        self.assertEqual([len(c.args[1]["writes"]) for c in chamadas], [400, 1, 3])
        self.assertTrue(all(c.args[0] == dc.DOCS + ":commit" for c in chamadas))
        writes = [w for c in chamadas for w in c.args[1]["writes"]]
        self.assertEqual({w["delete"] for w in writes}, {cf.ROOT + "/".join(p) for p in self.alvos})
        self.assertTrue(all(w["currentDocument"] == {"updateTime": self.at} for w in writes))

    def test_falha_no_historico_interrompe_antes_dos_perfis(self):
        self.alvos[("drip_runs", "run")] = self.at
        self.google.post.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            self.aplicar()
        self.google.post.assert_called_once()
        self.assertEqual(len(self.google.post.call_args.args[1]["writes"]), 1)

    def test_exige_releitura_pos_exclusao(self):
        with self.assertRaises(ValueError):
            self.aplicar(restante=self.alvos)
        with self.assertRaises(ValueError):
            self.aplicar(perfis={("users", "Perfil"): self.at})


if __name__ == "__main__":
    unittest.main()
