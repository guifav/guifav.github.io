"""Testes do código do botão "Adicionar ao disparo" (blog-src/scripts/twenty/adicionar_ao_disparo.ts, #214 corte 2).

Roda a função de verdade no Node (remoção de tipos nativa do Node 24) contra um cliente falso do Twenty que guarda
disparos e ligações em memória e pagina como a API. Sem node, os testes são pulados.
"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest

AQUI = os.path.dirname(os.path.abspath(__file__))
FONTE = os.path.join(AQUI, "twenty", "adicionar_ao_disparo.ts")
IMPORT = "import { CoreApiClient } from 'twenty-client-sdk/core';"

HARNESS = r"""
import { executar, main } from './fn.mts';
const caso = JSON.parse(process.argv[2]);
const st = { disparos: caso.disparos, links: caso.links.map((l, i) => ({ id: 'l' + i, ...l })), creates: [], singles: [], updates: [], reads: 0, falhas: caso.falhas || {} };
let seq = 1000;
const a0 = (q) => q.destinatariosDisparo.__args.filter.disparoId.eq;
const client = {
  async query(q) {
    if (q.disparos) {
      st.dreads = (st.dreads || 0) + 1;
      const id = q.disparos.__args.filter.id.eq;
      const d = st.disparos.find((x) => x.id === id);
      if (st.falhas.inicialFalha && st.dreads === 1) throw new Error('falha inicial de transporte');
      if (st.falhas.inicialSemEstado && st.dreads === 1) return { disparos: { edges: d ? [{ node: { id: d.id, name: d.name } }] : [] } };
      if (st.falhas.relidoSemEstado && st.dreads === 2) return { disparos: { edges: d ? [{ node: { id: d.id } }] : [] } };
      if (st.falhas.relidoFalha && st.dreads === 2) throw new Error('boom');
      return { disparos: { edges: d ? [{ node: { ...d } }] : [] } };
    }
    if (q.destinatariosDisparo && q.destinatariosDisparo.__args.filter.chave) {
      const ch = q.destinatariosDisparo.__args.filter.chave.eq;
      if (st.falhas.releituraErrada) return { destinatariosDisparo: { edges: [{ node: { id: 'lx', chave: 'd2:outra' } }] } };
      return { destinatariosDisparo: { edges: st.links.filter((l) => l.chave === ch).map((l) => ({ node: { id: l.id, chave: l.chave } })) } };
    }
    if (q.destinatariosDisparo) {
      st.reads++;
      if (st.falhas.leitura === st.reads) throw new Error('boom');
      if (st.falhas.enviaDuranteLeitura && st.reads === 1) st.disparos.find((x) => x.id === a0(q)).estado = 'ENVIADO';
      const a = q.destinatariosDisparo.__args;
      const todos = st.links.filter((l) => l.disparoId === a.filter.disparoId.eq);
      const ini = a.after ? Number(a.after.slice(1)) : 0;
      const pag = todos.slice(ini, ini + a.first);
      const fim = ini + pag.length;
      let conn = { totalCount: todos.length + (st.falhas.totalMuda && st.reads > 1 ? 1 : 0), pageInfo: { hasNextPage: fim < todos.length, endCursor: 'c' + fim }, edges: pag.map((l) => ({ node: { id: l.id, disparoId: l.disparoId, pessoaId: l.pessoaId } })) };
      if (st.falhas.listagemErrada) conn.edges.push(...st.links.filter((l) => l.disparoId !== a.filter.disparoId.eq).map((l) => ({ node: { id: l.id, disparoId: l.disparoId, pessoaId: l.pessoaId } })));
      if (st.falhas.listagemErrada) conn.totalCount = conn.edges.length;
      if (st.falhas.cursorParado && st.reads > 1) conn.pageInfo.endCursor = a.after;
      if (st.falhas.semPageInfo) delete conn.pageInfo;
      if (st.falhas.totalErrado) conn.totalCount = todos.length + 5;
      if (st.falhas.pessoaIdRuim) conn.edges = conn.edges.map((e) => ({ node: { ...e.node, pessoaId: 'a b' } }));
      if (st.falhas.pessoaNaoTexto) conn.edges = conn.edges.map((e) => ({ node: { ...e.node, pessoaId: 7 } }));
      if (st.falhas.idRepetido && st.reads > 1) conn.edges = conn.edges.map((e, i) => (i === 0 ? { node: { ...e.node, id: 'l0' } } : e));
      if (st.falhas.cursorCiclo && st.reads === 3) conn.pageInfo.endCursor = 'c200'; // volta a um cursor já visto, não ao atual
      return { destinatariosDisparo: conn };
    }
    throw new Error('query inesperada ' + Object.keys(q));
  },
  async mutation(m) {
    if (m.createDestinatariosDisparo) {
      const data = m.createDestinatariosDisparo.__args.data;
      st.creates.push(data.length);
      if (st.falhas.criacao === st.creates.length) throw new Error('boom');
      if (st.falhas.outroClique && !st.outroFeito) {
        // outro clique leu a mesma lista e criou antes destes pares
        st.outroFeito = true;
        for (const pid of st.falhas.outroClique) st.links.push({ id: 'o' + pid, disparoId: data[0].disparoId, pessoaId: pid, chave: data[0].disparoId + ':' + pid });
      }
      // chave única: o lote inteiro é recusado e desfeito se alguma chave já existe (sondado ao vivo em 29/11)
      if (data.some((d) => d.chave && st.links.some((l) => l.chave === d.chave))) throw new Error('A duplicate entry was detected');
      const out = data.map((d) => { const l = { id: 'n' + (seq++), ...d }; st.links.push(l); return { id: l.id }; });
      if (st.falhas.loteSemId === st.creates.length) return { createDestinatariosDisparo: out.map(() => ({ id: null })) };
      return { createDestinatariosDisparo: st.falhas.criacaoCurta === st.creates.length ? out.slice(1) : out };
    }
    if (m.createDestinatarioDisparo) {
      const d = m.createDestinatarioDisparo.__args.data;
      st.singles.push(d.pessoaId);
      if (st.falhas.unitaria && st.falhas.unitaria === d.pessoaId) throw new Error('boom');
      if (d.chave && st.links.some((l) => l.chave === d.chave)) throw new Error('A duplicate entry was detected');
      if (st.falhas.unitariaSemIdSemGravar === d.pessoaId) return { createDestinatarioDisparo: { id: null } };
      const l = { id: 'n' + (seq++), ...d }; st.links.push(l);
      if (st.falhas.unitariaSemId === d.pessoaId) return { createDestinatarioDisparo: { id: null } };
      return { createDestinatarioDisparo: { id: l.id } };
    }
    if (m.updateDisparo) {
      if (st.falhas.registroFalha) throw new Error('twenty fora');
      st.updates.push(m.updateDisparo.__args.data.ultimaAdicao);
      const d = st.disparos.find((x) => x.id === m.updateDisparo.__args.id);
      Object.assign(d, m.updateDisparo.__args.data);
      return { updateDisparo: { id: d.id } };
    }
    throw new Error('mutation inesperada ' + Object.keys(m));
  },
};
let ret = null, erro = null;
try { ret = await executar(caso.params, client, () => new Date('2026-11-29T18:30:00Z')); } catch (e) { erro = String(e.message); }
console.log(JSON.stringify({ ret, erro, reads: st.reads, links: st.links, creates: st.creates, singles: st.singles, updates: st.updates, mainExport: typeof main }));
"""


def pessoa(pid, first="Ana", last="Lima"):
    return {"id": pid, "name": {"firstName": first, "lastName": last}, "emails": {"primaryEmail": pid + "@x.com"}}


@unittest.skipUnless(shutil.which("node"), "node ausente")
class AdicionarAoDisparoTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.mkdtemp()
        with open(FONTE, encoding="utf-8") as f:
            src = f.read()
        assert src.count(IMPORT) == 1
        with open(os.path.join(cls.dir, "fn.mts"), "w", encoding="utf-8") as f:
            f.write(src.replace(IMPORT, "class CoreApiClient { constructor() { throw new Error('cliente real proibido no teste'); } }"))
        with open(os.path.join(cls.dir, "h.mjs"), "w", encoding="utf-8") as f:
            f.write(HARNESS)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def run_case(self, selecionados, links=(), estado="MONTANDO", falhas=None, disparo=None, disparos=None):
        caso = {
            "params": {"disparo": disparo if disparo is not None else {"id": "d1", "name": "Teste"}, "selecionados": selecionados},
            "disparos": disparos if disparos is not None else [{"id": "d1", "name": "Teste", "estado": estado}, {"id": "d2", "name": "Outro", "estado": "MONTANDO"}],
            "links": list(links),
            "falhas": falhas or {},
        }
        p = subprocess.run(["node", "--no-warnings", os.path.join(self.dir, "h.mjs"), json.dumps(caso)],
                           capture_output=True, text=True, timeout=60, cwd=self.dir)
        self.assertEqual(p.returncode, 0, p.stderr)
        return json.loads(p.stdout.strip().splitlines()[-1])

    def links_de(self, out, disparo="d1"):
        return sorted(l["pessoaId"] for l in out["links"] if l["disparoId"] == disparo)

    def test_adds_selected_people_once(self):
        out = self.run_case([pessoa("p1"), pessoa("p2", "Bia", "")])
        self.assertIsNone(out["erro"])
        self.assertEqual(out["ret"], {"ok": True, "disparo": "Teste", "selecionadas": 2, "adicionadas": 2, "jaEstavam": 0})
        self.assertEqual(self.links_de(out), ["p1", "p2"])
        nomes = sorted(l["name"] for l in out["links"])
        self.assertEqual(nomes, ["Ana Lima · Teste", "Bia · Teste"])
        self.assertEqual(out["updates"], ["29/11/2026, 15:30: 2 selecionadas, 2 adicionadas, 0 já estavam"])
        self.assertEqual(out["mainExport"], "function")

    def test_single_create_answer_without_id_is_reconciled(self):
        # r9 (Kimi P1): 2xx sem id válido na criação unitária consulta o par antes de contar quem ficou de fora.
        out = self.run_case([pessoa("p1"), pessoa("p2")], falhas={"criacao": 1, "unitariaSemId": "p1"})
        self.assertIsNone(out["erro"])
        self.assertEqual(out["ret"], {"ok": True, "disparo": "Teste", "selecionadas": 2, "adicionadas": 2, "jaEstavam": 0})
        self.assertEqual(self.links_de(out), ["p1", "p2"])
        out = self.run_case([pessoa("p1"), pessoa("p2")], falhas={"criacao": 1, "unitariaSemIdSemGravar": "p1"})
        self.assertIn("0 adicionadas, 0 já estavam; ERRO ao criar ligações, 2 ficaram de fora", out["erro"])
        self.assertEqual(self.links_de(out), [])
        out = self.run_case([pessoa("p1"), pessoa("p2")], falhas={"criacao": 1, "unitariaSemId": "p2", "unitaria": "p3"})
        self.assertEqual(out["ret"]["adicionadas"], 2)

    def test_link_of_another_disparo_in_the_listing_refuses(self):
        # r6 (Kimi P2): ligação fora do filtro não vira "já estava".
        out = self.run_case([pessoa("p1"), pessoa("p2")], links=[{"disparoId": "d2", "pessoaId": "p1"}], falhas={"listagemErrada": True})
        self.assertIn("ligação do disparo fora do formato", out["erro"])
        self.assertEqual(out["creates"], [])
        self.assertEqual(self.links_de(out), [])

    def test_reread_by_key_with_another_pair_is_not_already_there(self):
        # r6 (Kimi P2, agy P4): a releitura por chave só aceita o par pedido.
        out = self.run_case([pessoa("p1"), pessoa("p2")], falhas={"criacao": 1, "unitaria": "p1", "releituraErrada": True})
        self.assertIn("ERRO ao criar ligações", out["erro"])
        self.assertIsNone(out["ret"])
        self.assertEqual(self.links_de(out), [])

    def test_batch_answer_without_ids_is_redone_one_by_one(self):
        out = self.run_case([pessoa("p1"), pessoa("p2")], falhas={"loteSemId": 1})
        self.assertEqual(out["singles"], ["p1", "p2"])
        self.assertEqual(out["ret"]["jaEstavam"], 2)  # os pares criados pelo lote aparecem na releitura
        self.assertEqual(self.links_de(out), ["p1", "p2"])

    def test_selection_with_an_invalid_item_refuses_before_creating(self):
        # r6 (Kimi P2): item sem id válido não é descartado em silêncio.
        for ruim in ({}, {"id": ""}, {"id": 7}, None, 3, {"id": "a b"}, {"id": "../x"}):
            with self.subTest(ruim=ruim):
                out = self.run_case([pessoa("p1"), ruim])
                self.assertIn("1 itens da seleção sem id válido", out["erro"])
                self.assertEqual(out["creates"], [])
                self.assertEqual(self.links_de(out), [])
                self.assertEqual(len(out["updates"]), 1)

    def test_failure_or_odd_answer_on_the_first_read_records_the_summary(self):
        # r6 (Kimi P2, agy P4): a primeira leitura também passa por recusar, com a contagem.
        for falha, msg in (("inicialFalha", "falha ao ler o disparo; 2 selecionadas"), ("inicialSemEstado", "disparo fora do formato; 2 selecionadas")):
            with self.subTest(falha):
                out = self.run_case([pessoa("p1"), pessoa("p2")], falhas={falha: True})
                self.assertIn(msg, out["erro"])
                self.assertEqual(out["reads"], 0)
                self.assertEqual(out["creates"], [])
                self.assertEqual(len(out["updates"]), 1)
                self.assertIn(msg, out["updates"][0])

    def test_sent_disparo_is_refused_before_reading_links(self):
        out = self.run_case([pessoa("p1")], estado="ENVIADO")
        self.assertIn("disparo já enviado", out["erro"])
        self.assertEqual(out["reads"], 0)

    def test_reread_of_the_disparo_out_of_format_or_failing_adds_nobody(self):
        for falha, msg in (("relidoSemEstado", "disparo relido fora do formato"), ("relidoFalha", "falha ao reler o disparo")):
            with self.subTest(falha):
                out = self.run_case([pessoa("p1")], falhas={falha: True})
                self.assertIn(msg, out["erro"])
                self.assertEqual(out["creates"], [])
                self.assertEqual(self.links_de(out), [])

    def test_disparo_sent_while_reading_links_adds_nobody(self):
        # r5 (Kimi P2): o estado é relido depois da paginação e antes da primeira criação.
        out = self.run_case([pessoa("p1"), pessoa("p2")], falhas={"enviaDuranteLeitura": True})
        self.assertIn("disparo já enviado", out["erro"])
        self.assertEqual(self.links_de(out), [])
        self.assertEqual(out["creates"], [])

    def test_skips_pairs_already_linked_and_repeated_selection(self):
        out = self.run_case([pessoa("p1"), pessoa("p2"), pessoa("p1")],
                            links=[{"disparoId": "d1", "pessoaId": "p1"}, {"disparoId": "d2", "pessoaId": "p2"}])
        self.assertEqual(out["ret"]["adicionadas"], 1)
        self.assertEqual(out["ret"]["jaEstavam"], 1)
        self.assertEqual(out["ret"]["selecionadas"], 2)
        self.assertEqual(self.links_de(out), ["p1", "p2"])
        self.assertEqual(self.links_de(out, "d2"), ["p2"])  # a mesma pessoa em outro disparo continua lá

    def test_rerun_is_idempotent(self):
        sel = [pessoa("p%d" % i) for i in range(3)]
        out = self.run_case(sel, links=[{"disparoId": "d1", "pessoaId": "p%d" % i} for i in range(3)])
        self.assertEqual((out["ret"]["adicionadas"], out["ret"]["jaEstavam"]), (0, 3))
        self.assertEqual(out["creates"], [])

    def test_reads_every_page_before_creating(self):
        # 450 ligações existentes (3 páginas de 200) e a seleção inclui a última delas: só a nova entra.
        links = [{"disparoId": "d1", "pessoaId": "e%d" % i} for i in range(450)]
        out = self.run_case([pessoa("e449"), pessoa("novo")], links=links)
        self.assertEqual((out["ret"]["adicionadas"], out["ret"]["jaEstavam"]), (1, 1))

    def test_creates_in_batches_of_50(self):
        out = self.run_case([pessoa("p%d" % i) for i in range(120)])
        self.assertEqual(out["creates"], [50, 50, 20])
        self.assertEqual(out["ret"]["adicionadas"], 120)

    def test_accepts_people_object_and_id_list(self):
        out = self.run_case({"people": [pessoa("p1")]})
        self.assertEqual(self.links_de(out), ["p1"])
        out = self.run_case(["p1", "p2"], disparo="d1")
        self.assertEqual(self.links_de(out), ["p1", "p2"])
        self.assertTrue(all(l["name"] == "Contato · Teste" for l in out["links"]))

    def test_refusals_write_the_summary_and_create_nothing(self):
        casos = {
            "sem_selecao": ({"selecionados": []}, "nenhuma pessoa selecionada"),
            "enviado": ({"estado": "ENVIADO"}, "disparo já enviado; 1 selecionadas"),
            "leitura_falha": ({"falhas": {"leitura": 1}}, "falha ao ler as ligações"),
            "leitura_falha_pagina_2": ({"falhas": {"leitura": 2}, "links": [{"disparoId": "d1", "pessoaId": "e%d" % i} for i in range(250)]}, "falha ao ler as ligações"),
            "sem_pageinfo": ({"falhas": {"semPageInfo": True}}, "fora do formato"),
            "total_errado": ({"falhas": {"totalErrado": True}}, "li 0 de 5 ligações"),
            "total_muda": ({"falhas": {"totalMuda": True}, "links": [{"disparoId": "d1", "pessoaId": "e%d" % i} for i in range(250)]}, "o total de ligações mudou"),
            "cursor_parado": ({"falhas": {"cursorParado": True}, "links": [{"disparoId": "d1", "pessoaId": "e%d" % i} for i in range(450)]}, "paginação das ligações parada"),
            "pessoa_id_ruim": ({"falhas": {"pessoaIdRuim": True}, "links": [{"disparoId": "d1", "pessoaId": "e1"}]}, "ligação do disparo fora do formato"),
            "pessoa_nao_texto": ({"falhas": {"pessoaNaoTexto": True}, "links": [{"disparoId": "d1", "pessoaId": "e1"}]}, "ligação do disparo fora do formato"),
            "id_repetido": ({"falhas": {"idRepetido": True}, "links": [{"disparoId": "d1", "pessoaId": "e%d" % i} for i in range(250)]}, "repetida na leitura"),
            "cursor_em_ciclo": ({"falhas": {"cursorCiclo": True}, "links": [{"disparoId": "d1", "pessoaId": "e%d" % i} for i in range(650)]}, "paginação das ligações parada"),
        }
        for nome, (kw, msg) in casos.items():
            with self.subTest(nome):
                sel = kw.pop("selecionados", [pessoa("p1")])
                links = kw.pop("links", [])
                antes = len(links)
                out = self.run_case(sel, links=links, **kw)
                self.assertIsNotNone(out["erro"])
                self.assertIn(msg, out["erro"])
                self.assertEqual(out["creates"], [])
                self.assertEqual(len(out["links"]), antes)
                self.assertEqual(len(out["updates"]), 1)
                self.assertIn(msg, out["updates"][0])

    def test_batch_refused_is_redone_one_by_one_without_duplicates(self):
        for falha in ({"criacao": 2}, {"criacaoCurta": 2}):
            with self.subTest(falha=falha):
                out = self.run_case([pessoa("p%d" % i) for i in range(120)], falhas=falha)
                self.assertIsNone(out["erro"])
                self.assertEqual(self.links_de(out), sorted("p%d" % i for i in range(120)))  # todos, cada um uma vez
                self.assertEqual(len(out["singles"]), 50)  # só o lote recusado volta uma a uma
                self.assertEqual(out["creates"], [50, 50, 20])

    def test_simultaneous_click_never_duplicates_a_pair(self):
        out = self.run_case([pessoa("p1"), pessoa("p2"), pessoa("p3")], falhas={"outroClique": ["p2"]})
        self.assertIsNone(out["erro"])
        self.assertEqual(self.links_de(out), ["p1", "p2", "p3"])  # p2 só uma vez
        self.assertEqual(out["ret"], {"ok": True, "disparo": "Teste", "selecionadas": 3, "adicionadas": 2, "jaEstavam": 1})
        self.assertEqual(out["singles"], ["p1", "p2", "p3"])  # o lote recusado é refeito uma a uma
        self.assertTrue(all(l["chave"] == "d1:" + l["pessoaId"] for l in out["links"]))

    def test_single_create_failure_that_is_not_a_duplicate_stops(self):
        out = self.run_case([pessoa("p1"), pessoa("p2"), pessoa("p3")], falhas={"criacao": 1, "unitaria": "p2"})
        self.assertIn("1 adicionadas, 0 já estavam; ERRO", out["updates"][-1])
        self.assertIn("2 ficaram de fora", out["updates"][-1])
        self.assertEqual(out["singles"], ["p1", "p2"])  # para na primeira falha

    def test_summary_survives_a_failure_to_record_it(self):
        out = self.run_case([pessoa("p1")], estado="ENVIADO", falhas={"registroFalha": True})
        self.assertIn("disparo já enviado", out["erro"])
        self.assertEqual(out["updates"], [])

    def test_unknown_or_missing_disparo_refuses_without_writing(self):
        for disparo, msg in (("", "não trouxe o disparo"), ({"id": "zz"}, "disparo não encontrado"), ({}, "não trouxe o disparo")):
            with self.subTest(disparo=disparo):
                out = self.run_case([pessoa("p1")], disparo=disparo)
                self.assertIn(msg, out["erro"])
                self.assertEqual((out["creates"], out["updates"]), ([], []))

    def test_disparo_given_as_plain_id(self):
        out = self.run_case([pessoa("p1")], disparo="d1")
        self.assertEqual(self.links_de(out), ["p1"])


if __name__ == "__main__":
    unittest.main()
