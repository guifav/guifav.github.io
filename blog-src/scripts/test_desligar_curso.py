"""O histórico autorizado é separado do perfil compartilhado."""
import unittest
from unittest.mock import patch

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


if __name__ == "__main__":
    unittest.main()
