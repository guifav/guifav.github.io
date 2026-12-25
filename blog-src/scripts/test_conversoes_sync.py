"""Testes do sync das conversões do site com o Twenty (issue #97, fase 2). Rodar em blog-src/: python3 scripts/test_conversoes_sync.py

O D1 falso é um SQLite em memória com as migrações reais do painel (0004 em diante), e o Twenty falso guarda estado como o
servidor: devolve cópias, recusa eventoId repetido (campo único, 400 como no Twenty 2.32) e cria o campo inverso da relação.
"""
import ast
import contextlib
import copy
import fcntl
import tempfile
import io
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time
import unittest
from unittest import mock
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import conversoes_sync as S  # noqa: E402
import twenty_sync as TS  # noqa: E402

ENV = {"CLOUDFLARE_API_TOKEN": "cf", "CLOUDFLARE_ACCOUNT_ID": "acc", "D1_DATABASE_ID": "db", "TWENTY_API_KEY": "tw",
       "TWENTY_LOCAL_URL": "http://127.0.0.1:3100"}
MIGRATIONS = os.path.join(HERE, "..", "..", "workers", "admin", "migrations")
CUSTO = {"id": "CUSTO_IA", "rotulo": "Custo de IA"}
ARQ = {"id": "ARQUITETURA_IA", "rotulo": "Arquitetura de IA (RAG, SQL, contexto longo)"}
EXPERT = {"id": "EXPERT_INSIGHTS", "rotulo": "Expert Insights"}
# Rótulo de ARQ como o Twenty aceita (vírgula vira " / "): o mesmo da opção criada à mão em produção (issue #233).
ARQ_TWENTY = "Arquitetura de IA (RAG / SQL / contexto longo)"


def _js_len(s: str) -> int:
    """`length` do JS: unidades UTF-16."""
    return len(s.encode("utf-16-le")) // 2


def twenty_options_error(options):
    """Validação de opções de SELECT/MULTI_SELECT do Twenty em produção (validate-enum-flat-field-metadata.util.js,
    lida em 29/11, issue #233): rótulo obrigatório, aparado não vazio, sem vírgula, até 63 unidades UTF-16; valor, id e
    posição sem repetição. Recusa como o Twenty: HTTP 200 com `errors` (códigos METADATA_VALIDATION_FAILED e
    INVALID_FIELD_INPUT) e nada gravado. None quando as opções passam."""
    bad = []
    for o in options or []:
        lbl = o.get("label")
        # Vírgula e tamanho medidos no valor enviado, sem aparar (mais estrito que um Twenty que apare antes de medir).
        if not isinstance(lbl, str) or not lbl.strip() or "," in lbl or _js_len(lbl) > 63:
            bad.append(lbl)
    for key in ("value", "id", "position"):
        vals = [o.get(key) for o in options or [] if key != "id" or o.get("id") is not None]
        if len(set(map(str, vals))) != len(vals):
            bad.append(f"duplicado:{key}")
    if not bad:
        return None
    return 200, {"errors": [{"message": "Multiple validation errors occurred while updating field", "extensions": {
        "code": "METADATA_VALIDATION_FAILED",
        "errors": {"fieldMetadata": [{"status": "fail", "errors": [
            {"code": "INVALID_FIELD_INPUT", "message": "Label must not contain a comma", "value": b} for b in bad]}]},
        "userFriendlyMessage": "Label must not contain a comma"}}], "data": None}


def hexid(n: int) -> str:
    return f"{n:064x}"


class Fake:
    """D1 pela API da Cloudflare (SQLite com as migrações reais) e Twenty local (metadata GraphQL e REST), em memória."""

    def __init__(self, people=(), schema=False, fail=None, listing=None, db_path=":memory:", companies=()):
        self.db = sqlite3.connect(db_path)
        # Os mesmos limites do D1 de produção (medidos em 28/11): 5 termos num SELECT composto e 50 caracteres de padrão.
        self.db.setlimit(sqlite3.SQLITE_LIMIT_COMPOUND_SELECT, 5)
        self.db.setlimit(sqlite3.SQLITE_LIMIT_LIKE_PATTERN_LENGTH, 50)
        self.db.row_factory = sqlite3.Row
        mig_files = sorted(n for n in os.listdir(MIGRATIONS) if n.endswith(".sql") and n >= "0004")
        for name in mig_files:
            with open(os.path.join(MIGRATIONS, name), encoding="utf-8") as fh:
                self.db.executescript(fh.read())
        self.people = {p["id"]: copy.deepcopy(p) for p in people}
        self.companies = {comp["id"]: copy.deepcopy(comp) for comp in companies}
        self.person_fields = {n: {"id": f"pf-{n}", "name": n, "type": t, "options": None}
                              for n, t in (("name", "FULL_NAME"), ("emails", "EMAILS"), ("company", "RELATION"))}
        self.conv_obj = None
        self.conv_fields: dict = {}
        self.convs: dict = {}
        self.calls = []
        self.fail = fail  # f(method, path, data) -> (status, corpo) ou None
        self.listing = listing  # substitui a listagem de conversões: f(query) -> (status, corpo)
        self.n = 0
        self.db_close = self.db.close
        if schema:
            S.ensure_schema(TS.Clients(ENV, self, sleep=lambda s: None),
                            {"person_id": "obj-person", "person": self._fields_of("person"), "conv_id": None, "conv": {}},
                            {"CUSTO_IA": "Custo de IA"})
            self.calls.clear()

    # ---- D1 ----
    def add(self, n, email, action="material_download", material="planilha-custos-ia", interests=(CUSTO,), when="2026-11-24T10:00:00.000Z",
            verified=None, ga=None, request_id=None, file=None, synced=None, raw_interests=None, origem=None, twenty_person_id=None):
        if verified is None:
            verified = 0 if action == "material_request" else 1
        if action == "material_download" and file is None:
            file = material
        o = origem or {}  # colunas da migração 0006 (issue #114), pelo nome da coluna
        self.db.execute("INSERT INTO conversions (id, email, action, material, interests, occurred_at, synced_at, verified, "
                        "ga_client_id, request_id, file, " + ", ".join(S.ORIGEM_COLS) + ", twenty_person_id) "
                        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (hexid(n) if isinstance(n, int) else n, email, action, material,
                         raw_interests if raw_interests is not None else json.dumps(list(interests)), when, synced, verified,
                         ga, request_id, file, *(o.get(k) for k in S.ORIGEM_COLS), twenty_person_id))

    def __del__(self):
        self.db_close()

    def row(self, n):
        r = self.db.execute("SELECT * FROM conversions WHERE id = ?", (hexid(n),)).fetchone()
        return dict(r) if r else None

    def pending(self):
        return sorted(r[0] for r in self.db.execute("SELECT id FROM conversions WHERE synced_at IS NULL"))

    def add_identity(self, uid: str, email: str, linked_at: str = "2026-11-27T10:00:00.000Z"):
        self.db.execute(
            "INSERT INTO site_identities (uid, email, linked_at) VALUES (?, ?, ?)",
            (uid, email.strip().lower(), linked_at),
        )
        self.db.commit()

    def add_profile(
        self,
        email: str,
        *,
        name: str | None = None,
        role: str | None = None,
        company: str | None = None,
        company_website: str | None = None,
        updated_at: str = "2026-12-10T10:00:00.000Z",
        crm_name: str | None = None,
        crm_role: str | None = None,
        crm_company_id: str | None = None,
        crm_synced_at: str | None = None,
    ):
        self.db.execute(
            "INSERT INTO user_profiles (email, name, role, company, company_website, updated_at, "
            "crm_name, crm_role, crm_company_id, crm_synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(email) DO UPDATE SET name = excluded.name, role = excluded.role, "
            "company = excluded.company, company_website = excluded.company_website, updated_at = excluded.updated_at",
            (email.strip().lower(), name, role, company, company_website, updated_at,
             crm_name, crm_role, crm_company_id, crm_synced_at),
        )
        self.db.commit()

    def profile_row(self, email: str):
        r = self.db.execute("SELECT * FROM user_profiles WHERE email = ?", (email.strip().lower(),)).fetchone()
        return dict(r) if r else None

    # ---- transporte ----
    def __call__(self, method, url, headers, body):
        data = json.loads(body) if body else None
        u = urllib.parse.urlparse(url)
        self.calls.append((method, u.path, data, u.query))
        if self.fail:
            hit = self.fail(method, u.path, data)
            if hit:
                return hit
        if u.netloc == "api.cloudflare.com":
            assert headers["Authorization"] == "Bearer cf" and u.path == "/client/v4/accounts/acc/d1/database/db/query"
            assert "@" not in data["sql"], "email só por parâmetro"
            cur = self.db.execute(data["sql"], data.get("params") or [])
            rows = [dict(r) for r in cur.fetchall()] if cur.description else []
            self.db.commit()
            return 200, {"success": True, "result": [{"results": rows}]}
        assert headers["Authorization"] == "Bearer tw" and u.netloc == "127.0.0.1:3100"
        st, res = self._twenty(method, u, data)
        return st, json.loads(json.dumps(res))  # como HTTP: o cliente nunca recebe os objetos do servidor

    def _fields_of(self, obj):
        src = self.person_fields if obj == "person" else self.conv_fields
        return {k: copy.deepcopy(v) for k, v in src.items()}

    def _twenty(self, method, u, data):
        if u.path == "/metadata":
            q = data["query"]
            v = data.get("variables") or {}
            if "createOneObject" in q:
                assert self.conv_obj is None
                o = v["input"]["object"]
                self.conv_obj = {"id": "obj-conv", **o}
                self.conv_fields = {"name": {"id": "cf-name", "name": "name", "type": "TEXT", "options": None}}
                return 200, {"data": {"createOneObject": {"id": "obj-conv"}}}
            if "createOneField" in q:
                f = v["input"]["field"]
                target = self.person_fields if f["objectMetadataId"] == "obj-person" else self.conv_fields
                assert f["objectMetadataId"] in ("obj-person", "obj-conv") and f["name"] not in target
                if f.get("options") is not None and (err := twenty_options_error(f["options"])):
                    return err
                opts = [{"id": f"opt-{f['name']}-{o['value']}", **o} for o in f.get("options") or []] or None
                node = {"id": f"fid-{f['name']}", "name": f["name"], "type": f["type"], "options": opts, "_spec": f}
                target[f["name"]] = node
                if f["type"] == "RELATION":
                    rp = f["relationCreationPayload"]
                    assert rp["targetObjectMetadataId"] == "obj-person" and rp["type"] == "MANY_TO_ONE"
                    self.person_fields["conversoesDoSite"] = {"id": "pf-inv", "name": "conversoesDoSite", "type": "RELATION", "options": None}
                return 200, {"data": {"createOneField": {k: v for k, v in node.items() if k != "_spec"}}}
            if "updateOneField" in q:
                i = v["input"]
                for src in (self.person_fields, self.conv_fields):
                    for node in src.values():
                        if node["id"] == i["id"]:
                            old = {o["id"] for o in node["options"] or []}
                            sent = i["update"]["options"]
                            assert old <= {o.get("id") for o in sent}, "opção antiga sumiu"
                            if err := twenty_options_error(sent):
                                return err
                            node["options"] = [o if o.get("id") else {"id": f"opt-{node['name']}-{o['value']}", **o} for o in sent]
                            return 200, {"data": {"updateOneField": {"id": node["id"], "options": node["options"]}}}
                return 200, {"errors": [{"message": "campo não encontrado"}]}

            def obj(oid, ns, np, fields):
                return {"node": {"id": oid, "nameSingular": ns, "namePlural": np,
                                 "fields": {"edges": [{"node": {k: v for k, v in f.items() if k != "_spec"}} for f in fields.values()]}}}
            edges = [obj("obj-company", "company", "companies", {}), obj("obj-person", "person", "people", self.person_fields)]
            if self.conv_obj:
                edges.append(obj("obj-conv", self.conv_obj["nameSingular"], self.conv_obj["namePlural"], self.conv_fields))
            return 200, {"data": {"objects": {"edges": edges}}}
        q = dict(urllib.parse.parse_qsl(u.query))
        if u.path in ("/rest/people", "/rest/companies", "/rest/siteConversions") and method == "GET":
            if u.path == "/rest/siteConversions":
                assert self.conv_obj, "objeto inexistente"
                if self.listing:
                    return self.listing(q)
            if u.path == "/rest/people":
                store, key = self.people, "people"
            elif u.path == "/rest/companies":
                store, key = self.companies, "companies"
            else:
                store, key = self.convs, "siteConversions"
            items = sorted(store.values(), key=lambda p: p["id"])
            # Como o Twenty 2.32 (sonda ao vivo): sem filtro, a lixeira some da listagem; o filtro WITH_TRASH traz tudo.
            if q.get("filter") is None:
                items = [p for p in items if not p.get("deletedAt")]
            elif q["filter"] != S.WITH_TRASH:
                return 400, {"messages": ["filtro inesperado"]}
            if "starting_after" in q:
                items = [p for p in items if p["id"] > q["starting_after"]]
            n = int(q["limit"])
            page = items[:n]
            return 200, {"data": {key: page}, "pageInfo": {"hasNextPage": len(items) > n, "endCursor": page[-1]["id"] if page else None}}
        if u.path.startswith("/rest/people/") and method == "GET":
            pid = urllib.parse.unquote(u.path.rsplit("/", 1)[1])
            if pid not in self.people:
                return 404, {"statusCode": 404, "error": "NotFoundException", "messages": ["Record not found"]}
            return 200, {"data": {"person": self.people[pid]}}
        if u.path.startswith("/rest/companies/") and method == "GET":
            cid = urllib.parse.unquote(u.path.rsplit("/", 1)[1])
            if cid not in self.companies:
                return 404, {"statusCode": 404, "error": "NotFoundException", "messages": ["Record not found"]}
            return 200, {"data": {"company": self.companies[cid]}}
        if u.path == "/rest/people" and method == "POST":
            # emails é campo único no Twenty, inclusive contra a lixeira
            if any((p.get("emails") or {}).get("primaryEmail") == data["emails"]["primaryEmail"] for p in self.people.values()):
                return 400, {"statusCode": 400, "error": "BadRequestException", "messages": ["A duplicate entry was detected"]}
            self.n += 1
            pid = f"new-{self.n:04d}"
            for k in data:
                assert k == "emails" or k in self.person_fields, f"campo inexistente {k}"
            self.people[pid] = {"id": pid, "createdAt": f"2026-11-24T12:00:{self.n:02d}.000Z", **data}
            return 201, {"data": {"createPerson": {"id": pid}}}
        if u.path == "/rest/people/merge" and method == "PATCH":
            return self._merge_people(data)
        if u.path.startswith("/rest/people/") and method == "PATCH":
            pid = urllib.parse.unquote(u.path.rsplit("/", 1)[1])
            for k in data:
                assert k in self.person_fields or k in ("jobTitle", "companyId"), f"campo inexistente {k}"
            if "name" in data:
                assert isinstance(data["name"], dict) and set(data["name"]) == {"firstName", "lastName"}, f"shape de name inválido: {data['name']}"
                assert isinstance(data["name"]["firstName"], str) and isinstance(data["name"]["lastName"], str)
            self.people[pid].update(data)
            return 200, {"data": {}}
        if u.path == "/rest/companies" and method == "POST":
            assert isinstance(data.get("name"), str) and data["name"].strip(), "nome de empresa obrigatório"
            dn = data.get("domainName")
            assert isinstance(dn, dict) and set(dn) == {"primaryLinkUrl", "primaryLinkLabel", "secondaryLinks"}, f"shape de domainName inválido: {dn}"
            assert isinstance(dn["primaryLinkUrl"], str) and isinstance(dn["primaryLinkLabel"], str) and isinstance(dn["secondaryLinks"], list)
            # Como o Twenty 2.32: domainName.primaryLinkUrl é único inclusive contra registros na lixeira.
            new_dom = S.normalize_domain(dn["primaryLinkUrl"]) if dn["primaryLinkUrl"] else None
            if new_dom and any(S._company_domain(comp) == new_dom for comp in self.companies.values()):
                return 400, {"statusCode": 400, "error": "BadRequestException", "messages": ["A duplicate entry was detected"]}
            self.n += 1
            cid = f"comp-{self.n:04d}"
            self.companies[cid] = {"id": cid, "createdAt": f"2026-12-10T12:00:{self.n:02d}.000Z", **data}
            return 201, {"data": {"createCompany": {"id": cid}}}
        if u.path.startswith("/rest/companies/") and method == "PATCH":
            cid = urllib.parse.unquote(u.path.rsplit("/", 1)[1])
            assert cid in self.companies, f"empresa inexistente {cid}"
            if "domainName" in data:
                dn = data["domainName"]
                assert isinstance(dn, dict) and set(dn) == {"primaryLinkUrl", "primaryLinkLabel", "secondaryLinks"}, f"shape de domainName inválido: {dn}"
                assert isinstance(dn["primaryLinkUrl"], str) and isinstance(dn["primaryLinkLabel"], str) and isinstance(dn["secondaryLinks"], list)
                new_dom = S.normalize_domain(dn["primaryLinkUrl"]) if dn["primaryLinkUrl"] else None
                if new_dom and any(oid != cid and S._company_domain(comp) == new_dom for oid, comp in self.companies.items()):
                    return 400, {"statusCode": 400, "error": "BadRequestException", "messages": ["A duplicate entry was detected"]}
            self.companies[cid].update(data)
            return 200, {"data": {}}
        if u.path == "/rest/siteConversions" and method == "POST":
            assert self.conv_obj
            for k in data:
                assert k in self.conv_fields or (k == "pessoaId" and "pessoa" in self.conv_fields), f"campo inexistente {k}"
            if any(c["eventoId"] == data["eventoId"] for c in self.convs.values()):
                return 400, {"statusCode": 400, "error": "BadRequestException", "messages": ["A duplicate entry was detected"]}
            self.n += 1
            cid = f"conv-{self.n:04d}"
            self.convs[cid] = {"id": cid, **data}
            return 201, {"data": {"createSiteConversion": {"id": cid}}}
        if u.path.startswith("/rest/siteConversions/") and method == "DELETE":
            cid = urllib.parse.unquote(u.path.rsplit("/", 1)[1])
            del self.convs[cid]
            return 200, {"data": {"deleteSiteConversion": {"id": cid}}}
        return 500, {"errors": [{"message": "rota inesperada"}]}

    def _merge_people(self, data):
        """Merge do Twenty 2.32 (common-merge-many-query-runner.service.js, lido na build em 25/12, issue #363): move as
        relações, apaga de vez quem sai, soma emails e multisseleções e, no resto, a Pessoa prioritária vence. `false` conta
        como preenchido."""
        def filled(v):
            if v is None or v == [] or (isinstance(v, str) and not v.strip()):
                return False
            return any(filled(x) for x in v.values()) if isinstance(v, dict) else True

        assert set(data) == {"ids", "conflictPriorityIndex"}, data
        ids = data["ids"]
        if not 2 <= len(ids) <= 9 or not 0 <= data["conflictPriorityIndex"] < len(ids):
            return 400, {"statusCode": 400, "error": "BadRequestException", "messages": ["invalid"]}
        if any(i not in self.people or self.people[i].get("deletedAt") for i in ids):
            return 404, {"statusCode": 404, "error": "NotFoundException", "messages": ["One or more records not found"]}
        keep = ids[data["conflictPriorityIndex"]]
        recs = [self.people[i] for i in ids]
        out = {}
        for k in {k for r in recs for k in r} - {"id", "createdAt", "deletedAt"}:
            vals = [r[k] for r in recs if filled(r.get(k))]
            if not vals:
                continue
            if k == "emails":
                prim = self.people[keep]["emails"]["primaryEmail"] or next(v["primaryEmail"] for v in vals if v["primaryEmail"])
                todos = [e for v in vals for e in [v["primaryEmail"], *(v["additionalEmails"] or [])] if e]
                out[k] = {"primaryEmail": prim, "additionalEmails": [e for e in dict.fromkeys(todos) if e != prim] or None}
            elif k in ("phones", "linkedinLink"):  # PHONES e LINKS: principal da prioritária, os outros nos adicionais
                campo, extras, chave = (("primaryPhoneNumber", "additionalPhones", "number") if k == "phones"
                                        else ("primaryLinkUrl", "secondaryLinks", "url"))
                dono = self.people[keep][k] if filled((self.people[keep].get(k) or {}).get(campo)) else vals[0]
                itens = [x for v in vals for x in [{chave: v[campo]}, *(v.get(extras) or [])] if x[chave]]
                out[k] = {**dono, extras: list({x[chave]: x for x in itens if x[chave] != dono[campo]}.values()) or None}
            elif isinstance(vals[0], list):
                out[k] = list(dict.fromkeys(x for v in vals for x in v))
            else:
                out[k] = self.people[keep][k] if filled(self.people[keep].get(k)) else vals[0]
        for cv in self.convs.values():
            if cv.get("pessoaId") in ids:
                cv["pessoaId"] = keep
        for i in ids:
            if i != keep:
                del self.people[i]
        self.people[keep].update(out)
        return 200, {"data": {"mergePerson": self.people[keep]}}

    def twenty_writes(self):
        return [(m, p) for m, p, d, _ in self.calls
                if "cloudflare" not in p and not p.endswith("/query") and m != "GET"
                and not (p == "/metadata" and not any(x in d["query"] for x in ("createOne", "updateOne")))]

    def d1_writes(self):
        return [d["sql"] for m, p, d, _ in self.calls if p.endswith("/query") and not d["sql"].lstrip().upper().startswith("SELECT")]


def person(pid, email, extra=(), created="2026-01-01T00:00:00.000Z", **fields):
    return {"id": pid, "createdAt": created, "name": {"firstName": "Nome", "lastName": "X"}, "jobTitle": "CTO",
            "emails": {"primaryEmail": email, "additionalEmails": list(extra)}, **fields}


def bare_person(pid, email, extra=(), created="2026-01-01T00:00:00.000Z", **fields):
    return {"id": pid, "createdAt": created, "name": {"firstName": "", "lastName": ""}, "jobTitle": "",
            "companyId": None, "emails": {"primaryEmail": email, "additionalEmails": list(extra)}, **fields}


def company(cid, name, domain_url="", *, label="", secondary=(), created="2026-01-01T00:00:00.000Z", **fields):
    return {
        "id": cid,
        "createdAt": created,
        "name": name,
        "domainName": {"primaryLinkUrl": domain_url, "primaryLinkLabel": label, "secondaryLinks": list(secondary)},
        **fields,
    }


def run(fake, apply=False):
    out = io.StringIO()
    counts = S.run(TS.Clients(ENV, fake, sleep=lambda s: None), apply=apply, out=out)
    return counts, out.getvalue()


def forget(fake, email, apply=False, forget_key=None, now_dt=None):
    out = io.StringIO()
    key = FORGET_KEY if forget_key is None else forget_key
    counts = S.forget(TS.Clients(ENV, fake, sleep=lambda s: None), email, apply=apply, out=out, forget_key=key, now_dt=now_dt)
    return counts, out.getvalue()


def conv_by_event(fake):
    return {c["eventoId"]: c for c in fake.convs.values()}


class SyncTest(unittest.TestCase):
    def test_d1_falso_tem_os_limites_medidos_no_d1_de_producao(self):
        # 28/11 (épico #197): 5 termos num SELECT composto e 50 caracteres de padrão de GLOB/LIKE, como o D1 de produção.
        f = Fake()
        cinco = " UNION ALL ".join(["SELECT 1"] * 5)
        self.assertEqual(len(f.db.execute(cinco).fetchall()), 5)
        with self.assertRaisesRegex(sqlite3.OperationalError, "too many terms in compound SELECT"):
            f.db.execute(cinco + " UNION ALL SELECT 1").fetchall()
        self.assertEqual(f.db.execute("SELECT 'a' GLOB ?", ("?" * 50,)).fetchone()[0], 0)
        with self.assertRaisesRegex(sqlite3.OperationalError, "LIKE or GLOB pattern too complex"):
            f.db.execute("SELECT 'a' GLOB ?", ("?" * 51,)).fetchone()

    def test_dry_run_writes_nothing(self):
        f = Fake(people=[person("p1", "a@x.com")])
        f.add(1, "a@x.com")
        f.add(2, "b@x.com")
        counts, out = run(f)
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))
        self.assertEqual((counts["objeto_a_criar"], counts["pessoas_a_criar"], counts["pessoas_a_atualizar"], counts["conversoes_a_criar"]),
                         (1, 1, 1, 2))
        self.assertEqual(counts["campos_a_criar"], 4 + 15 + 1)
        self.assertEqual(counts["opcoes_a_criar"], 2)  # CUSTO_IA nas duas multi-seleções
        self.assertEqual(len(f.pending()), 2)
        self.assertIn("simulação", out)

    def test_fresh_crm_gets_schema_new_person_and_linked_conversion(self):
        f = Fake()
        f.add(1, "nova@x.com", ga="123.456", request_id=hexid(99), file="planilha-custos-ia")
        counts, _ = run(f, apply=True)
        self.assertEqual(f.conv_obj["nameSingular"], "siteConversion")
        self.assertEqual(f.conv_obj["namePlural"], "siteConversions")
        self.assertEqual({k: v["type"] for k, v in f.conv_fields.items()},
                         {"name": "TEXT", "acao": "SELECT", "comprovado": "BOOLEAN", "material": "TEXT", "arquivo": "TEXT",
                          "interesses": "MULTI_SELECT", "ocorreuEm": "DATE_TIME", "eventoId": "TEXT", "pedidoId": "TEXT",
                          "gaClientId": "TEXT", "origemCanal": "SELECT", "origemFonte": "SELECT", "utmSource": "TEXT",
                          "utmMedium": "TEXT", "utmCampaign": "TEXT", "paginaEntrada": "TEXT", "pessoa": "RELATION"})
        self.assertTrue(f.conv_fields["eventoId"]["_spec"]["isUnique"])
        self.assertEqual([o["value"] for o in f.conv_fields["acao"]["options"]],
                         ["MATERIAL_REQUEST", "MATERIAL_DOWNLOAD", "NEWSLETTER_CONFIRM", "SITE_LOGIN"])
        for name, t in (("siteInteresses", "MULTI_SELECT"), ("siteUltimaConversao", "DATE_TIME"), ("siteEmailComprovado", "BOOLEAN"),
                        ("siteGaClientId", "TEXT")):
            self.assertEqual(f.person_fields[name]["type"], t)
        self.assertEqual([(o["value"], o["label"]) for o in f.person_fields["siteInteresses"]["options"]], [("CUSTO_IA", "Custo de IA")])
        self.assertEqual([(o["value"], o["label"]) for o in f.conv_fields["interesses"]["options"]], [("CUSTO_IA", "Custo de IA")])
        (p,) = f.people.values()
        self.assertEqual(p["emails"], {"primaryEmail": "nova@x.com", "additionalEmails": []})
        self.assertNotIn("name", p)  # sem nome inventado
        self.assertEqual((p["siteInteresses"], p["siteUltimaConversao"], p["siteEmailComprovado"], p["siteGaClientId"]),
                         (["CUSTO_IA"], "2026-11-24T10:00:00.000Z", True, "123.456"))
        (c,) = f.convs.values()
        self.assertEqual(c, {"id": c["id"], "name": "Download de material: planilha-custos-ia", "acao": "MATERIAL_DOWNLOAD",
                             "comprovado": True, "material": "planilha-custos-ia", "arquivo": "planilha-custos-ia",
                             "interesses": ["CUSTO_IA"], "ocorreuEm": "2026-11-24T10:00:00.000Z", "eventoId": hexid(1),
                             "pedidoId": hexid(99), "gaClientId": "123.456", "origemCanal": None, "origemFonte": None,
                             "utmSource": None, "utmMedium": None, "utmCampaign": None, "paginaEntrada": None, "pessoaId": p["id"]})
        self.assertEqual(f.pending(), [])
        self.assertRegex(f.row(1)["synced_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertEqual((counts["pessoas_a_criar"], counts["conversoes_a_criar"], counts["linhas_marcadas"]), (1, 1, 1))

    def test_second_run_is_a_no_op_and_two_requests_make_two_conversions(self):
        f = Fake()
        f.add(1, "a@x.com", when="2026-11-24T10:00:00.000Z")
        f.add(2, "a@x.com", when="2026-11-25T10:00:00.000Z")  # outro pedido do mesmo material, outro dia: outro id
        run(f, apply=True)
        self.assertEqual(len(f.convs), 2)
        self.assertEqual(len(f.people), 1)
        n = len(f.twenty_writes())
        counts, out = run(f, apply=True)
        self.assertEqual(len(f.twenty_writes()), n)
        self.assertIn("nada pendente", out)
        self.assertEqual(counts["pendentes_lidas"], 0)

    def test_crash_after_conversion_before_mark_does_not_duplicate(self):
        state = {"armed": True}

        def fail(method, path, data):
            if state["armed"] and path.endswith("/query") and data["sql"].startswith("UPDATE"):
                state["armed"] = False
                return 500, {"success": False}
            return None
        f = Fake(fail=fail)
        f.add(1, "a@x.com")
        with self.assertRaisesRegex(S.SyncError, "D1 respondeu 500"):
            run(f, apply=True)
        self.assertEqual((len(f.convs), f.pending()), (1, [hexid(1)]))
        counts, _ = run(f, apply=True)
        self.assertEqual((len(f.convs), len(f.people), f.pending()), (1, 1, []))
        self.assertEqual((counts["conversoes_a_criar"], counts["conversoes_ja_no_crm"], counts["pessoas_a_atualizar"]), (0, 1, 0))

    def test_existing_person_only_gets_site_fields(self):
        f = Fake(people=[person("p1", "outro@y.com", extra=["A@x.com"], iaAplicadaStatus="INSCRITO")])
        f.add(1, "a@x.com")
        run(f, apply=True)
        p = f.people["p1"]
        self.assertEqual((p["name"], p["jobTitle"], p["emails"]["primaryEmail"], p["iaAplicadaStatus"]),
                         ({"firstName": "Nome", "lastName": "X"}, "CTO", "outro@y.com", "INSCRITO"))
        patches = [d for m, path, d, _ in f.calls if m == "PATCH"]
        self.assertEqual([sorted(d) for d in patches], [["siteEmailComprovado", "siteInteresses", "siteUltimaConversao"]])
        self.assertEqual(len(f.people), 1)
        self.assertEqual(list(f.convs.values())[0]["pessoaId"], "p1")

    def test_request_without_person_stays_pending_and_never_creates_a_person(self):
        f = Fake()
        f.add(1, "a@x.com", action="material_request", ga="111.222")
        counts, _ = run(f, apply=True)
        self.assertEqual((f.people, f.convs, f.pending()), ({}, {}, [hexid(1)]))
        self.assertEqual(counts["pedido_sem_pessoa"], 1)
        self.assertEqual(f.twenty_writes(), [])  # nem o esquema é criado sem nada a gravar
        # o download chega depois: a Pessoa nasce dele, e o pedido vai junto
        f.add(2, "a@x.com", request_id=hexid(1), when="2026-11-24T11:00:00.000Z")
        counts, _ = run(f, apply=True)
        (p,) = f.people.values()
        ev = conv_by_event(f)
        self.assertEqual((ev[hexid(1)]["acao"], ev[hexid(1)]["comprovado"], ev[hexid(1)]["gaClientId"]), ("MATERIAL_REQUEST", False, "111.222"))
        self.assertEqual((ev[hexid(2)]["acao"], ev[hexid(2)]["pedidoId"]), ("MATERIAL_DOWNLOAD", hexid(1)))
        self.assertEqual((p["siteEmailComprovado"], p["siteGaClientId"], p["siteUltimaConversao"]), (True, "111.222", "2026-11-24T11:00:00.000Z"))
        self.assertEqual(f.pending(), [])

    def test_request_with_existing_person_becomes_unproven_conversion(self):
        f = Fake(people=[person("p1", "a@x.com")])
        f.add(1, "a@x.com", action="material_request", interests=(ARQ, CUSTO), material="mapa-decisao-ia")
        run(f, apply=True)
        (c,) = f.convs.values()
        self.assertEqual((c["acao"], c["comprovado"], c["arquivo"], c["interesses"], c["name"]),
                         ("MATERIAL_REQUEST", False, None, ["ARQUITETURA_IA", "CUSTO_IA"], "Pedido de material: mapa-decisao-ia"))
        p = f.people["p1"]
        self.assertEqual((bool(p.get("siteEmailComprovado")), p["siteInteresses"]), (False, ["ARQUITETURA_IA", "CUSTO_IA"]))
        # comprovado nunca volta a falso
        f.people["p1"]["siteEmailComprovado"] = True
        f.add(2, "a@x.com", action="material_request", when="2026-11-26T10:00:00.000Z")
        run(f, apply=True)
        self.assertIs(f.people["p1"]["siteEmailComprovado"], True)

    def test_interests_only_grow_and_new_catalog_interest_becomes_option(self):
        f = Fake(people=[person("p1", "a@x.com")], schema=True)
        f.add(1, "a@x.com")
        run(f, apply=True)
        f.people["p1"]["siteInteresses"] = []  # tirada à mão
        f.add(2, "a@x.com", interests=(ARQ,), material="mapa-decisao-ia", when="2026-11-25T10:00:00.000Z")
        counts, _ = run(f, apply=True)
        self.assertEqual(counts["opcoes_a_criar"], 2)
        self.assertEqual(f.people["p1"]["siteInteresses"], ["ARQUITETURA_IA"])  # só volta com conversão do tema
        for field in (f.person_fields["siteInteresses"], f.conv_fields["interesses"]):
            self.assertEqual([(o["value"], o["label"]) for o in field["options"]],
                             [("CUSTO_IA", "Custo de IA"), ("ARQUITETURA_IA", ARQ_TWENTY)])
            self.assertEqual(field["options"][0]["id"], f"opt-{field['name']}-CUSTO_IA")  # a antiga ficou com o mesmo id
        f.add(3, "a@x.com", when="2026-11-26T10:00:00.000Z")
        run(f, apply=True)
        self.assertEqual(f.people["p1"]["siteInteresses"], ["ARQUITETURA_IA", "CUSTO_IA"])

    def test_new_interest_label_is_adapted_to_twenty_rules(self):
        # Issue #233: o Twenty recusa vírgula e mais de 63 caracteres no rótulo; o D1 aceita até MAX_LABEL (120).
        longo = {"id": "TEMA_LONGO", "rotulo": "Tema, " + "x" * (S.MAX_LABEL - 6)}
        f = Fake(people=[person("p1", "a@x.com")], schema=True)
        f.add(1, "a@x.com", interests=(ARQ, longo), material="mapa-decisao-ia")
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["opcoes_a_criar"], len(f.convs), f.pending()), (4, 1, []))
        want = [("CUSTO_IA", "Custo de IA"), ("ARQUITETURA_IA", ARQ_TWENTY), ("TEMA_LONGO", "Tema / " + "x" * 56)]
        for field in (f.person_fields["siteInteresses"], f.conv_fields["interesses"]):
            self.assertEqual(sorted((o["value"], o["label"]) for o in field["options"]), sorted(want))

    def test_new_field_options_are_adapted_to_twenty_rules(self):
        # Campo MULTI_SELECT criado já com as opções novas (esquema ausente): mesma regra de rótulo.
        f = Fake(people=[person("p1", "a@x.com")])
        f.add(1, "a@x.com", interests=(ARQ,), material="mapa-decisao-ia")
        run(f, apply=True)
        for field in (f.person_fields["siteInteresses"], f.conv_fields["interesses"]):
            self.assertEqual([(o["value"], o["label"]) for o in field["options"]], [("ARQUITETURA_IA", ARQ_TWENTY)])

    def test_fake_refuses_what_the_twenty_refuses(self):
        ok = lambda lbl, **kw: twenty_options_error([{"value": "A", "label": lbl, "position": 0, **kw}])  # noqa: E731
        for lbl in ("a,b", "", "   ", None, 5, "a" * 64, "a" * 63 + " ", " " + "a" * 63, "\t" + "a" * 63,
                    "a" * 62 + "\U0001F600"):
            with self.subTest(lbl=lbl):
                self.assertIsNotNone(ok(lbl))
        for lbl in ("a", "a" * 63, "a" * 61 + "\U0001F600", "Arquitetura de IA (RAG / SQL / contexto longo)"):
            with self.subTest(lbl=lbl):
                self.assertIsNone(ok(lbl))
        dup = [{"value": "A", "label": "x", "position": 0}, {"value": "A", "label": "y", "position": 1}]
        self.assertIsNotNone(twenty_options_error(dup))
        dup = [{"value": "A", "label": "x", "position": 0}, {"value": "B", "label": "y", "position": 0}]
        self.assertIsNotNone(twenty_options_error(dup))
        self.assertIsNone(twenty_options_error([{"value": "A", "label": "x", "position": 0},
                                                {"value": "B", "label": "x", "position": 1}]))  # rótulo repetido passa

    def test_static_select_options_pass_twenty_rules(self):
        for name, spec in list(S.CONV_FIELDS.items()) + list(S.PERSON_FIELDS.items()) + list(TS.FIELDS.items()):
            if spec.get("options"):
                with self.subTest(name=name):
                    self.assertIsNone(twenty_options_error(spec["options"]))

    def test_twenty_refusal_stops_before_any_conversion_and_shows_the_code(self):
        f = Fake(people=[person("p1", "a@x.com")], schema=True)
        f.add(1, "a@x.com", interests=(ARQ,), material="mapa-decisao-ia")
        f.fail = lambda m, p, d: twenty_options_error([{"label": "a,b"}]) if p == "/metadata" and "updateOneField" in d["query"] else None
        with self.assertRaises(TS.SyncError) as cm:
            run(f, apply=True)
        self.assertEqual(str(cm.exception), "Twenty respondeu 200 em POST (criar opção): METADATA_VALIDATION_FAILED/INVALID_FIELD_INPUT")
        self.assertEqual((len(f.convs), len(f.pending())), (0, 1))

    def test_two_emails_of_one_person_make_one_write_with_the_union(self):
        f = Fake(people=[person("p1", "a@x.com", extra=["b@x.com"])])
        f.add(1, "a@x.com", interests=(CUSTO,))
        f.add(2, "b@x.com", interests=(ARQ,), material="mapa-decisao-ia", when="2026-11-25T10:00:00.000Z")
        run(f, apply=True)
        self.assertEqual([m for m, p, d, _ in f.calls if m == "PATCH"], ["PATCH"])
        self.assertEqual(sorted(f.people["p1"]["siteInteresses"]), ["ARQUITETURA_IA", "CUSTO_IA"])
        self.assertEqual({c["pessoaId"] for c in f.convs.values()}, {"p1"})

    def test_email_in_two_people_goes_to_the_oldest(self):
        f = Fake(people=[person("p2", "z@x.com", extra=["a@x.com"], created="2025-01-01T00:00:00.000Z"),
                         person("p1", "a@x.com", created="2026-01-01T00:00:00.000Z")])
        f.add(1, "a@x.com")
        counts, _ = run(f, apply=True)
        self.assertEqual(list(f.convs.values())[0]["pessoaId"], "p2")
        self.assertNotIn("siteInteresses", f.people["p1"])
        self.assertEqual(counts["email_em_mais_de_uma_pessoa"], 1)

    def test_malformed_rows_are_counted_not_written_nor_marked(self):
        f = Fake(schema=True)
        bad = {
            "ação desconhecida": dict(action="material_view"),
            "pedido comprovado": dict(action="material_request", verified=1),
            "download não comprovado": dict(verified=0),
            "email com maiúscula": dict(email="A@x.com"),
            "email sem domínio": dict(email="a@x"),
            "material ausente no download": dict(material=None, file="x"),
            "material na confirmação": dict(action="newsletter_confirm"),
            "material no login": dict(action="site_login"),
            "login não comprovado": dict(action="site_login", material=None, verified=0),
            "arquivo no login": dict(action="site_login", material=None, file="planilha-custos-ia"),
            "client_id do GA4 no login": dict(action="site_login", material=None, interests=(), ga="123.456"),
            "interesses no login": dict(action="site_login", material=None),
            "interesses não JSON": dict(raw_interests="nada"),
            "interesses objeto": dict(raw_interests="{}"),
            "interesse id minúsculo": dict(interests=({"id": "custo", "rotulo": "C"},)),
            "interesse sem rótulo": dict(interests=({"id": "CUSTO_IA", "rotulo": " "},)),
            "data inválida": dict(when="ontem"),
            "ga_client_id fora do formato": dict(ga="abc"),
            "request_id fora do formato": dict(request_id="xyz"),
            "arquivo no pedido": dict(action="material_request", file="planilha-custos-ia"),
            # r1 (Astra P1, Kimi P2): o email segue o normalizeEmail do Worker e os dígitos do client_id são só ASCII.
            "email com NUL": dict(email="a\x00b@x.com"),
            "email com letra Unicode": dict(email="ä@x.com"),
            "domínio com hífen na ponta": dict(email="a@-x.com"),
            "domínio com rótulo vazio": dict(email="a@x..com"),
            "parte local com 65": dict(email="a" * 65 + "@x.com"),
            "email com mais de 254": dict(email="a@" + ".".join(["b" * 60] * 5) + ".com"),  # 310
            "ga_client_id com dígitos Unicode": dict(action="material_request", ga="\u0661.\u0662"),
            # r1 (Astra P2): id fora do formato.
            "id não hex": dict(n="z" * 64),
            "id hex em maiúsculas": dict(n="A" * 64),
            "id curto": dict(n="a" * 63),
        }
        for i, (why, kw) in enumerate(bad.items(), start=10):
            kw = {"email": "a@x.com", **kw}
            email = kw.pop("email")
            if why == "material ausente no download":
                f.add(i, email, material=None, file="x")
                continue
            if why == "material na confirmação":
                f.add(i, email, action="newsletter_confirm", material="planilha-custos-ia", interests=(EXPERT,))
                continue
            if why == "arquivo no pedido":
                f.add(i, email, action="material_request", file="planilha-custos-ia")
                continue
            f.add(kw.pop("n", i), email, **kw)
        f.add(1, "ok@x.com", action="newsletter_confirm", material=None, interests=(EXPERT,))
        f.add(2, "a" * 64 + "@" + "b" * 63 + ".com", action="newsletter_confirm", material=None, interests=(EXPERT,))  # no limite: vale
        counts, _ = run(f, apply=True)
        self.assertEqual(counts["linha_invalida"], len(bad))
        self.assertEqual(sorted(conv_by_event(f)), [hexid(1), hexid(2)])
        self.assertEqual(len(f.pending()), len(bad))
        self.assertEqual(sorted(p["emails"]["primaryEmail"][:2] for p in f.people.values()), ["aa", "ok"])
        c = conv_by_event(f)[hexid(1)]
        self.assertEqual((c["acao"], c["material"], c["name"]), ("NEWSLETTER_CONFIRM", None, "Inscrição confirmada"))

    def test_only_invalid_rows_reads_nothing_from_twenty(self):
        f = Fake()
        f.add(1, "a@x.com", ga="abc")
        counts, out = run(f, apply=True)
        self.assertEqual(counts["linha_invalida"], 1)
        self.assertEqual([p for m, p, d, _ in f.calls if "cloudflare" not in p and not p.endswith("/query")], [])
        self.assertIn("só linhas inválidas", out)

    def test_ga_client_id_from_the_newest_conversion(self):
        f = Fake(people=[person("p1", "a@x.com", siteGaClientId="9.9", siteUltimaConversao="2026-11-30T00:00:00.000Z")])
        f.add(1, "a@x.com", action="material_request", ga="1.1", when="2026-11-24T10:00:00.000Z")
        run(f, apply=True)
        self.assertEqual(f.people["p1"]["siteGaClientId"], "9.9")  # conversão mais antiga não troca o client_id
        self.assertEqual(f.people["p1"]["siteUltimaConversao"], "2026-11-30T00:00:00.000Z")
        f.add(2, "a@x.com", action="material_request", ga="2.2", when="2026-12-01T10:00:00.000Z")
        f.add(3, "a@x.com", action="material_request", ga="3.3", when="2026-12-02T10:00:00.000Z")
        f.add(4, "a@x.com", action="material_request", when="2026-12-03T10:00:00.000Z")  # sem client_id: não apaga
        run(f, apply=True)
        self.assertEqual((f.people["p1"]["siteGaClientId"], f.people["p1"]["siteUltimaConversao"]), ("3.3", "2026-12-03T10:00:00.000Z"))
        g = Fake(people=[person("p1", "a@x.com", siteUltimaConversao="2026-11-30T00:00:00.000Z")])
        g.add(1, "a@x.com", action="material_request", ga="1.1", when="2026-11-24T10:00:00.000Z")
        run(g, apply=True)
        self.assertEqual(g.people["p1"]["siteGaClientId"], "1.1")  # sem client_id gravado, qualquer um serve

    def test_field_with_wrong_type_is_refused_before_any_write(self):
        f = Fake(people=[person("p1", "a@x.com")])
        f.person_fields["siteInteresses"] = {"id": "x", "name": "siteInteresses", "type": "TEXT", "options": None}
        f.add(1, "a@x.com")
        with self.assertRaisesRegex(S.SyncError, "siteInteresses existe com outro tipo"):
            run(f, apply=True)
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))

    def test_invalid_or_endless_conversion_listing_writes_nothing(self):
        cases = {  # o motivo esperado de cada recusa: um mutante que troca uma guarda pela outra também cai
            "sem lista": (lambda q: (200, {"data": {}, "pageInfo": {"hasNextPage": False}}), "listagem de siteConversions inválida"),
            "sem pageInfo": (lambda q: (200, {"data": {"siteConversions": []}}), "listagem de siteConversions inválida"),
            "cursor repetido": (lambda q: (200, {"data": {"siteConversions": []}, "pageInfo": {"hasNextPage": True, "endCursor": "c"}}),
                                "sem progresso"),
            "sem fim": (lambda q: (200, {"data": {"siteConversions": []},
                                         "pageInfo": {"hasNextPage": True, "endCursor": q.get("starting_after", "") + "x"}}),
                        "paginação sem fim"),
        }
        for why, (listing, reason) in cases.items():
            f = Fake(people=[person("p1", "a@x.com")], schema=True, listing=listing)
            f.add(1, "a@x.com")
            with self.assertRaisesRegex(S.SyncError, reason, msg=why):
                run(f, apply=True)
            self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []), why)

    def test_conversion_listing_is_paginated(self):
        f = Fake(people=[person("p1", "a@x.com")], schema=True)
        for i in range(450):
            f.convs[f"c{i:04d}"] = {"id": f"c{i:04d}", "eventoId": hexid(1000 + i), "pessoaId": "p1"}
        f.add(1000 + 449, "a@x.com")  # já no CRM, na terceira página
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["conversoes_a_criar"], counts["conversoes_ja_no_crm"]), (0, 1))
        lists = [q for m, p, d, q in f.calls if m == "GET" and p == "/rest/siteConversions"]
        self.assertEqual(len(lists), 3)
        self.assertEqual(f.pending(), [])

    def test_milliseconds_decide_oldest_person_and_newest_client_id(self):
        # r1 (Astra P1, Kimi P1): o Worker grava toISOString(); no mesmo segundo, quem decide é o milissegundo.
        f = Fake(people=[person("p-a", "a@x.com", created="2026-01-01T00:00:00.900Z"),
                         person("p-z", "z@x.com", extra=["a@x.com", "b@x.com"], created="2026-01-01T00:00:00.100Z")])
        f.add("f" * 64, "a@x.com", action="material_request", ga="111.111", when="2026-11-24T10:00:00.100Z")
        f.add("0" * 64, "b@x.com", action="material_request", ga="999.999", when="2026-11-24T10:00:00.900Z")
        run(f, apply=True)
        self.assertEqual({c["pessoaId"] for c in f.convs.values()}, {"p-z"})  # a mais antiga, por 800 ms
        p = f.people["p-z"]
        self.assertEqual((p["siteGaClientId"], p["siteUltimaConversao"]), ("999.999", "2026-11-24T10:00:00.900Z"))
        self.assertEqual(sorted(c["ocorreuEm"] for c in f.convs.values()), ["2026-11-24T10:00:00.100Z", "2026-11-24T10:00:00.900Z"])
        # entre rodadas: uma conversão 1 ms mais antiga que a última conhecida não troca o client_id
        f.add(3, "a@x.com", action="material_request", ga="555.555", when="2026-11-24T10:00:00.899Z")
        run(f, apply=True)
        self.assertEqual((f.people["p-z"]["siteGaClientId"], f.people["p-z"]["siteUltimaConversao"]),
                         ("999.999", "2026-11-24T10:00:00.900Z"))
        self.assertEqual(S.iso_ms("2026-11-11 10:00:00+00"), "2026-11-11T10:00:00.000Z")
        self.assertEqual(S.iso_ms("2026-11-11T07:00:00.250-03:00"), "2026-11-11T10:00:00.250Z")
        self.assertEqual((S.iso_ms(""), S.iso_ms("lixo")), ("", ""))

    def test_synced_at_keeps_milliseconds(self):
        # r2 (Kimi P1): a marca no D1 também tem milissegundos (invariante 10).
        from datetime import datetime, timezone
        f = Fake()
        f.add(1, "a@x.com")
        real = S._now
        S._now = lambda: datetime(2026, 11, 24, 12, 0, 0, 123456, tzinfo=timezone.utc)
        try:
            run(f, apply=True)
        finally:
            S._now = real
        self.assertEqual(f.row(1)["synced_at"], "2026-11-24T12:00:00.123Z")

    def test_date_overflow_is_an_invalid_row_not_a_crash(self):
        # r2 (Astra P2, Kimi P2): um fuso que leva a data para fora do ano 1..9999 é linha inválida; a válida segue.
        for bad in ("9999-12-31T23:59:59.999-01:00", "0001-01-01T00:00:00.000+01:00"):
            f = Fake()
            f.add(1, "a@x.com", when=bad)
            f.add(2, "b@x.com")
            counts, _ = run(f, apply=True)
            self.assertEqual((counts["linha_invalida"], f.pending(), list(conv_by_event(f))), (1, [hexid(1)], [hexid(2)]), bad)
            self.assertEqual(S.iso_ms(bad), "")

    def test_years_below_1000_keep_four_digits_and_order(self):
        # r3 (Astra P1, Kimi P2): ano com quatro algarismos, senão "2-..." > "10-..." > "2026-..." como texto.
        self.assertEqual(S.iso_ms("0001-01-01T00:00:00.001Z"), "0001-01-01T00:00:00.001Z")
        self.assertEqual(S.iso_ms("0999-12-31T23:59:59.999Z"), "0999-12-31T23:59:59.999Z")
        f = Fake(people=[person("p1", "a@x.com", siteGaClientId="9.9", siteUltimaConversao="2026-11-24T10:00:00.000Z")])
        f.add(1, "a@x.com", action="material_request", ga="2.2", when="0002-01-01T00:00:00.002Z")
        f.add(2, "a@x.com", action="material_request", ga="10.10", when="0010-01-01T00:00:00.010Z")
        run(f, apply=True)
        p = f.people["p1"]
        self.assertEqual((p["siteUltimaConversao"], p["siteGaClientId"]), ("2026-11-24T10:00:00.000Z", "9.9"))
        self.assertEqual(sorted(c["ocorreuEm"] for c in f.convs.values()), ["0002-01-01T00:00:00.002Z", "0010-01-01T00:00:00.010Z"])
        g = Fake(people=[person("p1", "a@x.com")])
        g.add(1, "a@x.com", action="material_request", ga="2.2", when="0002-01-01T00:00:00.002Z")
        g.add(2, "a@x.com", action="material_request", ga="10.10", when="0010-01-01T00:00:00.010Z")
        run(g, apply=True)
        self.assertEqual((g.people["p1"]["siteUltimaConversao"], g.people["p1"]["siteGaClientId"]), ("0010-01-01T00:00:00.010Z", "10.10"))

    def test_fresh_crm_with_failing_reads_gets_no_schema(self):
        # r1 (Astra P2): com o esquema por criar, uma falha em qualquer leitura do Twenty não deixa escrita nenhuma.
        def people_broken(method, path, data):
            return (200, {"data": {}}) if method == "GET" and path == "/rest/people" else None

        def meta_broken(method, path, data):
            return (500, {"errors": [{"message": "x"}]}) if path == "/metadata" else None
        for why, fail in (("pessoas", people_broken), ("metadados", meta_broken)):
            f = Fake(fail=fail)
            f.add(1, "a@x.com")
            with self.assertRaises(S.SyncError, msg=why):
                run(f, apply=True)
            self.assertEqual((f.twenty_writes(), f.d1_writes(), f.conv_obj, sorted(f.person_fields)),
                             ([], [], None, ["company", "emails", "name"]), why)
        # r2 (Astra P2): objeto existente com campos por criar e a listagem das Conversões falhando: nada é criado.
        f = Fake(people=[person("p1", "a@x.com")], schema=True,
                 listing=lambda q: (200, {"data": {}, "pageInfo": {"hasNextPage": False}}))
        del f.conv_fields["gaClientId"], f.person_fields["siteGaClientId"]
        f.add(1, "a@x.com", ga="1.2")
        with self.assertRaisesRegex(S.SyncError, "listagem de siteConversions inválida"):
            run(f, apply=True)
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))
        self.assertNotIn("gaClientId", f.conv_fields)

    def test_trashed_conversion_is_not_recreated_and_the_row_is_marked(self):
        # shadow review (P1 no d991fa2, 13c90f4 e 17008a6): a Conversão na lixeira some da listagem padrão, mas o eventoId
        # único continua valendo; recriar dá 400 e travaria o sync.
        f = Fake(people=[person("p1", "a@x.com")], schema=True)
        f.convs["c-lixo"] = {"id": "c-lixo", "eventoId": hexid(1), "pessoaId": "p1", "deletedAt": "2026-11-24T00:00:00.000Z"}
        f.add(1, "a@x.com")
        f.add(2, "a@x.com", when="2026-11-24T11:00:00.000Z")
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["conversoes_na_lixeira"], counts["conversoes_ja_no_crm"], counts["conversoes_a_criar"]), (1, 1, 1))
        self.assertEqual(f.pending(), [])
        self.assertEqual(sorted(c["eventoId"] for c in f.convs.values()), [hexid(1), hexid(2)])
        self.assertTrue(f.convs["c-lixo"]["deletedAt"])  # continua na lixeira: o sync não restaura

    def test_person_in_trash_holds_only_that_email(self):
        # Pessoa na lixeira: o email principal continua único, então criar outra daria 400 e travaria o lote inteiro.
        # A linha fica pendente e conta em pessoa_na_lixeira; o resto do lote segue.
        f = Fake(people=[person("p1", "a@x.com", deletedAt="2026-11-24T00:00:00.000Z")])
        f.add(1, "a@x.com")
        f.add(2, "b@x.com")
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["pessoa_na_lixeira"], f.pending()), (1, [hexid(1)]))
        self.assertEqual(sorted(p["emails"]["primaryEmail"] for p in f.people.values()), ["a@x.com", "b@x.com"])
        self.assertEqual([c["eventoId"] for c in f.convs.values()], [hexid(2)])
        self.assertNotIn("siteInteresses", f.people["p1"])
        # uma Pessoa ativa com o mesmo email ganha a conversão, mesmo havendo outra na lixeira
        g = Fake(people=[person("p1", "a@x.com", deletedAt="2026-11-24T00:00:00.000Z", created="2025-01-01T00:00:00.000Z"),
                         person("p2", "z@x.com", extra=["a@x.com"], created="2026-01-01T00:00:00.000Z")])
        g.add(1, "a@x.com")
        counts, _ = run(g, apply=True)
        self.assertEqual((counts["pessoa_na_lixeira"], [c["pessoaId"] for c in g.convs.values()]), (0, ["p2"]))

    def test_many_rows_are_marked_in_chunks(self):
        f = Fake(people=[person("p1", "a@x.com")])
        for i in range(120):
            f.add(i + 1, "a@x.com", when=f"2026-11-24T10:{i // 60:02d}:{i % 60:02d}.000Z")
        run(f, apply=True)
        self.assertEqual(f.pending(), [])
        self.assertEqual(len(f.d1_writes()), 3)  # 50 + 50 + 20


class ForgetTest(unittest.TestCase):
    def setup(self):
        f = Fake(people=[person("p1", "a@x.com", extra=["b@x.com"])])
        f.add(1, "a@x.com")
        f.add(2, "a@x.com", action="material_request", when="2026-11-23T10:00:00.000Z")
        f.add(3, "b@x.com", interests=(ARQ,), material="mapa-decisao-ia")
        f.add(4, "c@x.com")
        run(f, apply=True)
        self.assertEqual(len(f.convs), 4)
        return f

    def test_simulation_deletes_nothing(self):
        f = self.setup()
        n = len(f.calls)
        counts, out = forget(f, "A@x.com ")
        self.assertEqual((counts["d1_linhas"], counts["conversoes_no_crm"], counts["pessoas_mantidas"]), (2, 2, 1))
        self.assertEqual([c for c in f.calls[n:] if c[0] != "GET" and not (c[1].endswith("/query") and c[2]["sql"].startswith("SELECT"))
                          and c[1] != "/metadata"], [])
        self.assertEqual(len(f.convs), 4)
        self.assertIn("simulação", out)

    def test_forget_deletes_only_that_emails_conversions_and_keeps_the_person(self):
        f = self.setup()
        ts = "2026-12-16T18:00:00.000Z"
        f.db.execute(
            "INSERT INTO certificado (codigo, curso, email, nome, concluido_em, emitido_em, publico) VALUES (?, ?, ?, ?, ?, ?, 1)",
            ("CertPreservado12345678", "sutskever-30", "a@x.com", "Aluna Teste", ts, ts),
        )
        before = copy.deepcopy(f.people["p1"])
        counts, out = forget(f, "a@x.com", apply=True)
        self.assertEqual(f.db.execute("SELECT count(*) FROM certificado WHERE email = 'a@x.com'").fetchone()[0], 1,
                         "--forget do site não apaga certificados de curso (#305)")
        self.assertEqual(sorted(conv_by_event(f)), [hexid(3), hexid(4)])  # b@ (mesma Pessoa) e c@ ficam
        self.assertEqual(f.db.execute("SELECT count(*) FROM conversions WHERE email = 'a@x.com'").fetchone()[0], 0)
        # Issue #295: Pessoa é mantida com nome, cargo, emails e campos site* intactos, e recebe exclusaoSolicitadaEm.
        self.assertRegex(f.people["p1"].get("exclusaoSolicitadaEm", ""), r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertEqual({k: v for k, v in f.people["p1"].items() if k != "exclusaoSolicitadaEm"}, before)
        self.assertEqual((counts["pessoas_marcadas_exclusao"], counts["exclusao_sem_pessoa"]), (1, 0))
        self.assertNotIn("DELETE", [m for m, p, d, _ in f.calls if p.startswith("/rest/people")])
        # a ordem (r1): o Twenty pelos ids do D1, a releitura e só então o D1 (conversions, engagement_events, heating de site, user_profiles, lgpd_pedidos e saved_articles)
        seq = [("d1" if p.endswith("/query") else "tw") for m, p, d, _ in f.calls
               if (p.endswith("/query") and d["sql"].startswith("DELETE")) or m == "DELETE"]
        self.assertEqual(seq, ["tw", "tw", "d1", "d1", "d1", "d1", "d1", "d1"])
        self.assertIn(FORGET := S.FORGET_MARK, out)
        self.assertTrue(FORGET)
        counts, _ = run(f, apply=True)
        self.assertEqual(counts["conversoes_a_criar"], 0)  # o sync seguinte não recria

    def test_twenty_failure_keeps_d1_and_a_rerun_finishes_even_after_the_email_changed(self):
        # r1 (Astra P1): o D1 é o diário da remoção; uma queda no Twenty deixa o D1 intacto, e a nova tentativa acha as
        # Conversões pelos ids, mesmo com o email da Pessoa trocado no CRM.
        f = self.setup()
        f.people["p1"]["emails"] = {"primaryEmail": "novo@x.com", "additionalEmails": ["b@x.com"]}
        state = {"armed": True}

        def fail(method, path, data):
            if state["armed"] and method == "DELETE":
                state["armed"] = False
                return 500, {"errors": [{"message": "x"}]}
            return None
        f.fail = fail
        with self.assertRaises(S.SyncError):
            forget(f, "a@x.com", apply=True)
        self.assertEqual(f.db.execute("SELECT count(*) FROM conversions WHERE email = 'a@x.com'").fetchone()[0], 2)
        self.assertEqual([s for s in f.d1_writes() if s.startswith("DELETE")], [])  # nenhum DELETE no D1
        self.assertEqual(len([s for s in f.d1_writes() if s.startswith("INSERT INTO forgotten")]), 1)  # marcador já gravado (#134)
        counts, out = forget(f, "a@x.com", apply=True)
        self.assertEqual((counts["d1_linhas"], counts["conversoes_no_crm"], counts["pessoas_mantidas"]), (2, 2, 0))
        self.assertEqual(sorted(conv_by_event(f)), [hexid(3), hexid(4)])
        self.assertEqual(f.db.execute("SELECT count(*) FROM conversions WHERE email = 'a@x.com'").fetchone()[0], 0)
        self.assertIn(S.FORGET_MARK, out)

    def test_leftover_conversion_in_twenty_keeps_the_d1(self):
        # Um DELETE que responde 200 sem apagar: a releitura acha a sobra, o D1 fica e nada é dado como concluído.
        f = self.setup()
        real = f._twenty

        def no_op_delete(method, u, data):
            if method == "DELETE":
                return 200, {"data": {}}
            return real(method, u, data)
        f._twenty = no_op_delete
        with self.assertRaisesRegex(S.SyncError, "o D1 ficou intacto"):
            forget(f, "a@x.com", apply=True)
        self.assertEqual(f.db.execute("SELECT count(*) FROM conversions WHERE email = 'a@x.com'").fetchone()[0], 2)

    def test_forget_removes_conversions_in_the_trash_for_good(self):
        # shadow review: a Conversão que alguém mandou para a lixeira também sai, de vez, antes do D1.
        f = self.setup()
        trashed = next(c for c in f.convs.values() if c["eventoId"] == hexid(1))
        trashed["deletedAt"] = "2026-11-24T00:00:00.000Z"
        counts, _ = forget(f, "a@x.com", apply=True)
        self.assertEqual(counts["conversoes_no_crm"], 2)
        self.assertEqual(sorted(conv_by_event(f)), [hexid(3), hexid(4)])
        self.assertEqual(f.db.execute("SELECT count(*) FROM conversions WHERE email = 'a@x.com'").fetchone()[0], 0)

    def test_invalid_email_is_refused(self):
        f = self.setup()
        for bad in ("", "sem-arroba", "a@x"):
            with self.assertRaisesRegex(S.SyncError, "email inválido"):
                forget(f, bad, apply=True)
        self.assertEqual(len(f.convs), 4)


# ---------------------------------------------------------------- Origem da visita (issue #114)

ORIGEM = {"origin_channel": "assistente", "origin_source": "chatgpt", "utm_source": "chatgpt.com", "utm_medium": None,
          "utm_campaign": "lancamento", "landing_path": "/ferramentas/mapa-decisao-ia/"}
NEWSLETTER = os.path.join(HERE, "..", "..", "workers", "newsletter")
ORIGEM_TWENTY = ("origemCanal", "origemFonte", "utmSource", "utmMedium", "utmCampaign", "paginaEntrada")


def ponta_a_ponta() -> dict:
    """Roda o roteiro do Worker (workers/newsletter/tests/ponta-a-ponta.ts): track.js, formulário, Worker e D1 de verdade."""
    node = shutil.which("node")
    if not node:
        raise AssertionError("o teste ponta a ponta precisa do node (o mesmo dos testes do Worker)")
    r = subprocess.run([node, "--no-warnings", "tests/ponta-a-ponta.ts"], cwd=NEWSLETTER, capture_output=True, text=True, timeout=120)
    if r.returncode != 0:
        raise AssertionError(f"ponta-a-ponta.ts falhou: {r.stderr[-2000:]}")
    return json.loads(r.stdout)


class OrigemTest(unittest.TestCase):
    def test_origin_goes_to_the_conversion_and_never_to_the_person(self):
        f = Fake(people=[person("p1", "a@x.com")])
        f.add(1, "a@x.com", origem=ORIGEM)
        f.add(2, "nova@x.com", action="newsletter_confirm", material=None, interests=(EXPERT,),
              origem={"origin_channel": "direto"})
        run(f, apply=True)
        ev = conv_by_event(f)
        self.assertEqual({k: ev[hexid(1)][k] for k in ORIGEM_TWENTY},
                         {"origemCanal": "ASSISTENTE", "origemFonte": "CHATGPT", "utmSource": "chatgpt.com", "utmMedium": None,
                          "utmCampaign": "lancamento", "paginaEntrada": "/ferramentas/mapa-decisao-ia/"})
        self.assertEqual({k: ev[hexid(2)][k] for k in ORIGEM_TWENTY},
                         {"origemCanal": "DIRETO", "origemFonte": None, "utmSource": None, "utmMedium": None, "utmCampaign": None,
                          "paginaEntrada": None})
        # Na Pessoa, só os campos site* de antes: nenhuma origem (decisão do Gui na #114).
        for m, path, d, _ in f.calls:
            if path.startswith("/rest/people") and m in ("POST", "PATCH"):
                self.assertLessEqual(set(d) - {"emails"}, set(S.PERSON_FIELDS), path)
        self.assertNotIn("chatgpt", json.dumps(list(f.people.values())))
        opts = lambda n: [(o["value"], o["label"]) for o in f.conv_fields[n]["options"]]  # noqa: E731
        self.assertEqual([v for v, _ in opts("origemCanal")], [v for v, _ in S.CANAIS.values()])
        self.assertEqual(opts("origemFonte")[-1], ("OUTRO", "Outro"))

    def test_login_no_site_cria_a_pessoa_e_a_conversao_comprovada(self):
        # Épico #197 (decisão do Gui, 27/11): o login no site é conversão comprovada e cria a Pessoa, como um download.
        f = Fake()
        f.add(1, "novo@x.com", action="site_login", material=None, interests=(),
              origem={"origin_channel": "busca", "origin_source": "google", "landing_path": "/blog/"})
        counts, _ = run(f, apply=True)
        self.assertEqual(counts["linha_invalida"], 0)
        self.assertEqual(f.pending(), [])
        pessoas = [p for p in f.people.values() if p["emails"]["primaryEmail"] == "novo@x.com"]
        self.assertEqual(len(pessoas), 1, "Pessoa criada")
        ev = conv_by_event(f)[hexid(1)]
        self.assertEqual(ev["acao"], "SITE_LOGIN")
        self.assertEqual((ev["origemCanal"], ev["origemFonte"], ev["paginaEntrada"]), ("BUSCA", "GOOGLE", "/blog/"))
        opts = [(o["value"], o["label"]) for o in f.conv_fields["acao"]["options"]]
        self.assertIn(("SITE_LOGIN", "Login no site"), opts)

    def test_campo_acao_de_producao_com_tres_opcoes_ganha_site_login_sem_perder_as_antigas(self):
        # Claude P1 (rodada 1 do #206): o campo Ação de produção nasceu com 3 opções. A primeira rodada depois do deploy
        # cria SITE_LOGIN (mantendo as antigas com id) e sincroniza o download e o login; a simulação não falha.
        f = Fake(schema=True)
        antigas = [dict(o, id=f"opt-{i}") for i, o in enumerate(f.conv_fields["acao"]["options"]) if o["value"] != "SITE_LOGIN"]
        f.conv_fields["acao"]["options"] = antigas
        f.add(1, "dl@x.com")
        f.add(2, "login@x.com", action="site_login", material=None, interests=())
        dry, _ = run(f, apply=False)
        self.assertEqual(dry["opcoes_a_criar"], 1)
        self.assertEqual(f.pending(), sorted([hexid(1), hexid(2)]), "simulação não grava nada")
        counts, _ = run(f, apply=True)
        self.assertEqual(f.pending(), [])
        opts = f.conv_fields["acao"]["options"]
        self.assertEqual([o["value"] for o in opts], ["MATERIAL_REQUEST", "MATERIAL_DOWNLOAD", "NEWSLETTER_CONFIRM", "SITE_LOGIN"])
        self.assertEqual([o.get("id") for o in opts[:3]], ["opt-0", "opt-1", "opt-2"], "as antigas vão com o id")
        self.assertEqual(opts[3]["position"], 3)
        ev = conv_by_event(f)
        self.assertEqual((ev[hexid(1)]["acao"], ev[hexid(2)]["acao"]), ("MATERIAL_DOWNLOAD", "SITE_LOGIN"))
        # O --forget também roda com o campo Ação antigo (lê os metadados antes de apagar no D1 e no Twenty), sem nenhuma
        # rodada antes que complete o campo.
        # A Conversão já está no Twenty (rodada anterior) e o campo volta às 3 opções logo antes do --forget.
        h = Fake(schema=True)
        h.add(1, "esquece@x.com", action="site_login", material=None, interests=())
        run(h, apply=True)
        self.assertEqual(len([cv for cv in h.convs.values() if cv.get("eventoId") == hexid(1)]), 1)
        h.conv_fields["acao"]["options"] = [o for o in h.conv_fields["acao"]["options"] if o["value"] != "SITE_LOGIN"]
        forget(h, "esquece@x.com", apply=True)
        self.assertNotIn("SITE_LOGIN", [o["value"] for o in h.conv_fields["acao"]["options"]], "o --forget não mexe no esquema")
        self.assertEqual([cv for cv in h.convs.values() if cv.get("eventoId") == hexid(1)], [], "apagada no Twenty")
        self.assertEqual(h.db.execute("SELECT count(*) FROM conversions WHERE email = 'esquece@x.com'").fetchone()[0], 0)
        # Campo SELECT fora dos completáveis continua exigindo todas as opções (o canal da origem, por exemplo).
        g = Fake(schema=True)
        g.conv_fields["origemCanal"]["options"] = g.conv_fields["origemCanal"]["options"][:-1]
        g.add(1, "dl@x.com")
        with self.assertRaises(S.SyncError):
            run(g, apply=True)

    def test_lists_match_the_worker_and_the_migration(self):
        # As listas são as mesmas nos quatro lugares (origem.ts, track.js, migração 0006 e aqui): conferidas pelo texto.
        with open(os.path.join(NEWSLETTER, "src", "origem.ts"), encoding="utf-8") as fh:
            ts = fh.read()
        with open(os.path.join(MIGRATIONS, "0006_conversions_origem.sql"), encoding="utf-8") as fh:
            sql = fh.read()
        with open(os.path.join(HERE, "..", "..", "assets", "track.js"), encoding="utf-8") as fh:
            js = fh.read()
        lst = lambda keys: ", ".join(f"'{k}'" for k in keys)  # noqa: E731
        self.assertIn(f"CANAIS = [{lst(S.CANAIS)}]", " ".join(ts.split()))
        self.assertIn(f"FONTES = [{lst(S.FONTES)}]", " ".join(ts.replace("[\n", "[").split()).replace("[ ", "["))
        self.assertIn(f"IN ({lst(S.CANAIS)})", " ".join(sql.split()))
        self.assertIn(f"IN ({lst(S.FONTES)})", " ".join(sql.split()).replace("( ", "("))
        self.assertIn(f"var CANAIS = [{lst(S.CANAIS)}]", js)
        for fonte in S.FONTES:
            self.assertIn(f"{fonte}: ", js.split("var FONTE_CANAL")[1].split("};")[0])

    def test_row_before_114_syncs_with_empty_origin(self):
        f = Fake()
        f.add(1, "a@x.com")  # sem origem: linha gravada antes da migração 0006
        counts, _ = run(f, apply=True)
        self.assertEqual(counts["linha_invalida"], 0)
        (c,) = f.convs.values()
        self.assertTrue(all(c[k] is None for k in ORIGEM_TWENTY))

    def test_malformed_origin_is_an_invalid_row_not_written(self):
        # O CHECK da 0006 já barra lista e padrão no D1; estas combinações ele aceita, e o sync recusa.
        f = Fake()
        f.add(1, "a@x.com", origem={"origin_source": "google"})  # fonte sem canal
        f.add(2, "a@x.com", origem={"origin_channel": "direto", "origin_source": "google"})  # direto não tem fonte
        f.add(3, "a@x.com", origem={"utm_source": "google"})  # UTM sem canal
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["linha_invalida"], f.convs, len(f.pending())), (3, {}, 3))
        # E as que o CHECK barra, se algum dia chegarem por outro caminho:
        base = {k: None for k in S.ORIGEM_COLS}
        for bad in ({"origin_channel": "buscador"}, {"origin_channel": "busca", "origin_source": "altavista"},
                    {"origin_channel": "busca", "utm_campaign": "https://google.com/search?q=termo"},
                    {"origin_channel": "busca", "utm_source": "Google"}, {"origin_channel": "busca", "utm_medium": "x" * 65},
                    {"origin_channel": "busca", "landing_path": "/blog/?q=termo"},
                    {"origin_channel": "busca", "landing_path": "https://guifav.dev/"},
                    {"origin_channel": "busca", "landing_path": "//evil.example"},
                    {"origin_channel": "busca", "landing_path": "/" + "a" * 200}):
            self.assertIsNone(S.parse_origem({**base, **bad}), bad)
        self.assertEqual(S.parse_origem({**base, "origin_channel": "busca", "landing_path": "/" + "a" * 199})["landing_path"],
                         "/" + "a" * 199)

    def test_d1_check_refuses_full_url_and_search_term(self):
        f = Fake()
        for bad in ({"landing_path": "/blog/?q=termo"}, {"utm_campaign": "https://google.com/search?q=termo"},
                    {"origin_channel": "x"}, {"origin_source": "altavista"}, {"utm_source": "A B"}):
            with self.assertRaises(sqlite3.IntegrityError, msg=str(bad)):
                f.add(9, "a@x.com", origem={"origin_channel": "busca", **bad})

    def test_crm_from_before_114_gets_only_the_origin_fields(self):
        f = Fake(schema=True)
        for k in ORIGEM_TWENTY:
            del f.conv_fields[k]
        f.add(1, "a@x.com", origem=ORIGEM)
        counts, _ = run(f, apply=True)
        created = [d["variables"]["input"]["field"]["name"] for m, p, d, _ in f.calls
                   if p == "/metadata" and "createOneField" in d["query"]]
        self.assertEqual(created, list(ORIGEM_TWENTY))
        self.assertEqual(counts["campos_a_criar"], 6)
        self.assertEqual(conv_by_event(f)[hexid(1)]["origemFonte"], "CHATGPT")

    def test_select_without_an_option_is_refused_before_any_write(self):
        f = Fake(schema=True)
        f.conv_fields["origemCanal"]["options"] = [o for o in f.conv_fields["origemCanal"]["options"] if o["value"] != "PAGO"]
        f.add(1, "a@x.com", origem=ORIGEM)
        with self.assertRaisesRegex(S.SyncError, "origemCanal existe sem as opções PAGO"):
            run(f, apply=True)
        self.assertEqual((f.twenty_writes(), f.d1_writes(), f.convs), ([], [], {}))

    def test_forget_removes_the_origin_from_d1_and_twenty(self):
        f = Fake(people=[person("p1", "a@x.com")])
        f.add(1, "a@x.com", origem=ORIGEM)
        f.add(2, "a@x.com", action="material_request", origem=ORIGEM)
        f.add(3, "b@x.com", origem={"origin_channel": "busca", "origin_source": "google", "landing_path": "/blog/"})
        run(f, apply=True)
        self.assertEqual(len(f.convs), 3)
        forget(f, "a@x.com", apply=True)
        self.assertEqual(f.db.execute("SELECT count(*) FROM conversions WHERE email = 'a@x.com'").fetchone()[0], 0)
        state = json.dumps([list(f.convs.values()), list(f.people.values()),
                            [dict(r) for r in f.db.execute("SELECT * FROM conversions")]])
        for v in ("chatgpt", "CHATGPT", "lancamento", "/ferramentas/mapa-decisao-ia/", "ASSISTENTE"):
            self.assertNotIn(v, state, f"a origem do email apagado sobrou: {v}")
        self.assertEqual([c["origemFonte"] for c in f.convs.values()], ["GOOGLE"])  # a de outro email fica

    def test_end_to_end_signup_and_material_request_record_only_the_agreed_fields(self):
        e2e = ponta_a_ponta()
        linhas = e2e["linhas"]
        f = Fake(people=[person("p1", "leitora@exemplo.com")])
        cols = list(linhas[0])
        for ln in linhas:
            f.db.execute(f"INSERT INTO conversions ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})", [ln[k] for k in cols])
        counts, out = run(f, apply=True)
        self.assertEqual((counts["linha_invalida"], counts["conversoes_a_criar"], f.pending()), (0, 5, []))
        got = sorted((c["acao"], *(c[k] for k in ORIGEM_TWENTY)) for c in f.convs.values())
        self.assertEqual(got, sorted([
            ("NEWSLETTER_CONFIRM", "PAGO", "GOOGLE", None, None, None, "/blog/rag-em-producao/"),
            ("MATERIAL_REQUEST", "ASSISTENTE", "CHATGPT", "chatgpt.com", None, None, "/ferramentas/mapa-decisao-ia/"),
            ("MATERIAL_DOWNLOAD", "ASSISTENTE", "CHATGPT", "chatgpt.com", None, None, "/ferramentas/mapa-decisao-ia/"),
            ("MATERIAL_DOWNLOAD", "ASSISTENTE", "CHATGPT", "chatgpt.com", None, None, "/ferramentas/mapa-decisao-ia/"),
            ("NEWSLETTER_CONFIRM", "ASSISTENTE", "CHATGPT", "chatgpt.com", None, None, "/ferramentas/mapa-decisao-ia/"),
        ]))
        # Nada além dos campos combinados: as chaves de cada Conversão são as de antes mais as seis da origem.
        antes = {"name", "acao", "comprovado", "material", "arquivo", "interesses", "ocorreuEm", "eventoId", "pedidoId", "gaClientId",
                 "pessoaId"}
        for c in f.convs.values():
            self.assertEqual(set(c) - {"id"}, antes | set(ORIGEM_TWENTY))
        crm = json.dumps([list(f.convs.values()), list(f.people.values())])
        for p in ("termo", "secreto", "GCLIDSECRETO", "search", "http", "?", "#", "=", "203.0.113", "Mozilla"):
            self.assertNotIn(p, crm, f"o Twenty não guarda {p}")
        self.assertNotIn("@", out)
        # E o --forget de cada email apaga a origem nos dois lugares.
        for email in ("inscrita@exemplo.com", "leitora@exemplo.com"):
            forget(f, email, apply=True)
        self.assertEqual((f.convs, f.db.execute("SELECT count(*) FROM conversions").fetchone()[0]), ({}, 0))
        self.assertNotIn("CHATGPT", json.dumps(list(f.people.values())))


class CliTest(unittest.TestCase):
    def setUp(self):
        fd, self.lock = tempfile.mkstemp(prefix="conversoes-lock-")
        os.close(fd)
        self.addCleanup(os.unlink, self.lock)

    def cli(self, fake, *args, stdin=None):
        out, err = io.StringIO(), io.StringIO()
        old = {k: os.environ.get(k) for k in [*ENV, "CONVERSOES_SYNC_LOCK", "FORGET_HMAC_KEY"]}
        os.environ.update(ENV)
        os.environ["CONVERSOES_SYNC_LOCK"] = self.lock
        if "--forget" in args:
            os.environ["FORGET_HMAC_KEY"] = FORGET_KEY
        else:
            os.environ.pop("FORGET_HMAC_KEY", None)
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = S.main(list(args), transport=fake, sleep=lambda s: None, stdin=io.StringIO(stdin) if stdin is not None else None)
        finally:
            for k, v in old.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
        return rc, out.getvalue() + err.getvalue()

    def test_apply_through_main_and_output_never_has_emails(self):
        f = Fake()
        f.add(1, "segredo@x.com")
        rc, text = self.cli(f, "--apply")
        self.assertEqual(rc, 0)
        self.assertIn("conversoes_a_criar: 1", text)
        self.assertNotIn("segredo", text)
        self.assertEqual(f.pending(), [])

    def test_without_apply_main_writes_nothing(self):
        f = Fake()
        f.add(1, "a@x.com")
        rc, _ = self.cli(f)
        self.assertEqual((rc, f.twenty_writes(), f.d1_writes()), (0, [], []))

    def test_errors_do_not_echo_emails(self):
        f = Fake(fail=lambda m, p, d: (400, {"errors": [{"message": "erro com segredo@x.com"}]}) if m == "POST" and p == "/rest/people" else None)
        f.add(1, "segredo@x.com")
        rc, text = self.cli(f, "--apply")
        self.assertEqual(rc, 1)
        self.assertNotIn("segredo", text)

        def broken(*a):
            raise KeyError("segredo@x.com")
        rc, text = self.cli(broken)
        self.assertEqual((rc, "segredo" in text), (1, False))

    def test_forget_reads_exactly_one_email_from_stdin(self):
        f = Fake(people=[person("p1", "segredo@x.com")])
        f.add(1, "segredo@x.com")
        self.cli(f, "--apply")
        rc, text = self.cli(f, "--forget", stdin="segredo@x.com\nsegundo@x.com\n")
        self.assertEqual(rc, 1)
        self.assertIn("exatamente um email", text)
        rc, text = self.cli(f, "--forget", stdin="")
        self.assertEqual(rc, 1)
        rc, text = self.cli(f, "--forget", stdin="Segredo@x.com\n")
        self.assertEqual((rc, len(f.convs)), (0, 1))  # sem --apply
        self.assertIn("simulação", text)
        rc, text = self.cli(f, "--forget", "--apply", stdin="Segredo@x.com\n")
        self.assertEqual((rc, f.convs), (0, {}))
        self.assertIn(S.FORGET_MARK, text)
        self.assertNotIn("segredo", text.lower())
        self.assertEqual(f.pending(), [])
        self.assertEqual(f.db.execute("SELECT count(*) FROM conversions").fetchone()[0], 0)

    def test_sync_and_forget_never_run_together(self):
        # r1: o lock compartilhado impede o sync de criar uma Conversão entre a limpeza do Twenty e a do D1.
        f = Fake(people=[person("p1", "a@x.com")])
        f.add(1, "a@x.com")
        with open(self.lock, "a") as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            for args, stdin in ((("--apply",), None), (("--forget", "--apply"), "a@x.com\n")):
                rc, text = self.cli(f, *args, stdin=stdin)
                self.assertEqual(rc, 1)
                self.assertIn("em andamento", text)
            self.assertEqual(f.calls, [])
        rc, _ = self.cli(f, "--apply")  # lock solto: roda
        self.assertEqual((rc, f.pending()), (0, []))
        rc, _ = self.cli(f, "--apply")  # e solta o lock no fim de cada execução
        self.assertEqual(rc, 0)

    def test_lock_is_held_until_the_last_write(self):
        # r2 (Astra P2): o lock vale do começo ao fim, inclusive na última escrita de cada modo (a marca no D1 do sync e
        # o DELETE no D1 do --forget, a janela em que um sync concorrente deixaria Conversão órfã).
        seen = []

        def probe(method, path, data):
            if path.endswith("/query") and data["sql"].split()[0] in ("UPDATE", "DELETE"):
                with open(self.lock, "a") as other:
                    try:
                        fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        seen.append((data["sql"].split()[0], "livre"))
                    except BlockingIOError:
                        seen.append((data["sql"].split()[0], "preso"))
            return None
        f = Fake(people=[person("p1", "a@x.com")], fail=probe)
        f.add(1, "a@x.com")
        self.assertEqual(self.cli(f, "--apply")[0], 0)
        self.assertEqual(self.cli(f, "--forget", "--apply", stdin="a@x.com\n")[0], 0)
        self.assertEqual(
            seen,
            [
                ("UPDATE", "preso"),
                ("DELETE", "preso"),
                ("DELETE", "preso"),
                ("DELETE", "preso"),
                ("DELETE", "preso"),
                ("DELETE", "preso"),
                ("DELETE", "preso"),
            ],
        )

    def test_twenty_sync_d1_without_params_keeps_the_old_payload(self):
        seen = []

        def t(method, url, headers, body):
            seen.append(json.loads(body))
            return 200, {"success": True, "result": [{"results": []}]}
        c = TS.Clients(ENV, t)
        c.d1("SELECT 1")
        c.d1("SELECT ?", ["x"])
        self.assertEqual(seen, [{"sql": "SELECT 1"}, {"sql": "SELECT ?", "params": ["x"]}])


# ---------------------------------------------------------------- Marcador de remoção (issue #134)

FORGET_KEY = "chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789"
VETOR_EMAIL = "leitor@exemplo.com"
# Mesmo vetor fixo de workers/newsletter/tests/forget.test.ts: prova que TS e Python dão o mesmo hex.
VETOR_HMAC = "3d6844d8f0921e015a40170ae9c2fbafa051a7abe38dc79f9c29e498c4281b3e"


def ponta_a_ponta_cmd(cmd: str, db_path: str, now_ms: int, payload=None) -> dict:
    node = shutil.which("node")
    if not node:
        raise AssertionError("o teste ponta a ponta precisa do node")
    r = subprocess.run(
        [node, "--no-warnings", "tests/ponta-a-ponta.ts", cmd, db_path, str(now_ms)],
        cwd=NEWSLETTER,
        input=json.dumps(payload) if payload is not None else None,
        capture_output=True,
        text=True,
        timeout=120,
    )
    if r.returncode != 0:
        raise AssertionError(f"ponta-a-ponta.ts {cmd} falhou: {r.stderr[-2000:]}")
    return json.loads(r.stdout)


class ForgetMarcadorTest(unittest.TestCase):
    def setUp(self):
        fd, self.lock = tempfile.mkstemp(prefix="conversoes-lock-forget-")
        os.close(fd)
        self.addCleanup(os.unlink, self.lock)

    def _run_cli(self, fake, *args, stdin=None, forget_key=...):
        out, err = io.StringIO(), io.StringIO()
        keys = [*ENV, "CONVERSOES_SYNC_LOCK", "FORGET_HMAC_KEY"]
        old = {k: os.environ.get(k) for k in keys}
        os.environ.update(ENV)
        os.environ["CONVERSOES_SYNC_LOCK"] = self.lock
        if forget_key is None:
            os.environ.pop("FORGET_HMAC_KEY", None)
        elif forget_key is not ...:
            os.environ["FORGET_HMAC_KEY"] = forget_key
        else:
            os.environ.pop("FORGET_HMAC_KEY", None)
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = S.main(list(args), transport=fake, sleep=lambda s: None, stdin=io.StringIO(stdin) if stdin is not None else None)
        finally:
            for k, v in old.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
        return rc, out.getvalue() + err.getvalue()

    def test_forget_hmac_matches_fixed_vector_and_validates_inputs(self):
        self.assertEqual(S.forget_hmac(VETOR_EMAIL, FORGET_KEY), VETOR_HMAC)
        self.assertEqual(S.forget_hmac("  Leitor@Exemplo.COM ", FORGET_KEY), VETOR_HMAC)
        with self.assertRaises(S.SyncError):
            S.forget_hmac(VETOR_EMAIL, "")
        with self.assertRaises(S.SyncError):
            S.forget_hmac(VETOR_EMAIL, "x" * 31)
        with self.assertRaises(S.SyncError):
            S.forget_hmac("sem-arroba", FORGET_KEY)

    def test_forget_retention_covers_longest_link_ttl_plus_one_day(self):
        # Issue #134: FORGET_TTL_DAYS precisa cobrir o maior TTL de workers/newsletter/src/token.ts mais 1 dia de folga.
        with open(os.path.join(NEWSLETTER, "src", "token.ts"), encoding="utf-8") as fh:
            ts = fh.read()

        def eval_ms(name: str) -> float:
            m = re.search(rf"\bexport\s+const\s+{name}\s*=\s*([^;]+);", ts)
            self.assertIsNotNone(m, f"{name} não encontrada em token.ts")
            node = ast.parse(m.group(1).strip(), mode="eval").body

            def walk(n):
                if isinstance(n, ast.Constant) and isinstance(n.value, (int, float)) and not isinstance(n.value, bool):
                    return float(n.value)
                if isinstance(n, ast.BinOp) and isinstance(n.op, (ast.Mult, ast.Add, ast.Sub, ast.Div, ast.FloorDiv)):
                    a, b = walk(n.left), walk(n.right)
                    return {ast.Mult: a * b, ast.Add: a + b, ast.Sub: a - b, ast.Div: a / b, ast.FloorDiv: a // b}[type(n.op)]
                raise AssertionError(f"expressão inesperada em {name}: {m.group(1)!r}")

            val = walk(node)
            self.assertGreater(val, 0, name)
            return val

        ttl_ms = eval_ms("TTL_MS")
        material_ttl_ms = eval_ms("MATERIAL_TTL_MS")
        day_ms = 24 * 3600 * 1000
        retention_ms = S.FORGET_TTL_DAYS * day_ms
        self.assertGreaterEqual(
            retention_ms,
            max(ttl_ms, material_ttl_ms) + day_ms,
            f"FORGET_TTL_DAYS ({S.FORGET_TTL_DAYS}d) precisa cobrir max(TTL_MS, MATERIAL_TTL_MS) + 1 dia",
        )

    def test_forget_apply_writes_marker_before_any_read_with_d1_clock_and_upserts_latest(self):
        from datetime import datetime, timezone
        iso_re = r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$"
        f = Fake(people=[person("p1", VETOR_EMAIL)])
        f.add(1, VETOR_EMAIL)
        f.add(2, VETOR_EMAIL, action="material_request", when="2026-11-23T10:00:00.000Z")
        run(f, apply=True)
        start_calls = len(f.calls)
        # Relógio da KVM propositalmente deslocado: forgotten_at precisa vir do relógio do D1 (#134).
        real_now = S._now
        S._now = lambda: datetime(2000, 1, 1, 0, 0, 0, 0, tzinfo=timezone.utc)
        try:
            rc, out = self._run_cli(f, "--forget", "--apply", stdin=f"{VETOR_EMAIL}\n", forget_key=FORGET_KEY)
        finally:
            S._now = real_now
        self.assertEqual(rc, 0, out)
        self.assertNotIn(VETOR_EMAIL, out.lower())
        new_calls = f.calls[start_calls:]
        # Prova da ordem (#134): o INSERT INTO forgotten é a primeira chamada, antes de qualquer leitura do D1 ou do Twenty.
        first_m, first_p, first_d, _ = new_calls[0]
        self.assertTrue(first_p.endswith("/query"), new_calls[0])
        self.assertTrue(first_d["sql"].lstrip().upper().startswith("INSERT INTO FORGOTTEN"), first_d["sql"])
        self.assertNotIn(VETOR_EMAIL, json.dumps(first_d).lower())
        self.assertEqual(first_d["params"], [VETOR_HMAC])
        self.assertIn("strftime('%Y-%m-%dT%H:%M:%fZ','now')", first_d["sql"])
        ops = []
        for m, p, d, _ in new_calls:
            if p.endswith("/query"):
                sql = d["sql"].lstrip().upper()
                if sql.startswith("INSERT INTO FORGOTTEN"):
                    ops.append("mark")
                elif sql.startswith("DELETE FROM CONVERSIONS"):
                    ops.append("del_d1")
            elif m == "DELETE":
                ops.append("del_tw")
        self.assertEqual(ops, ["mark", "del_tw", "del_tw", "del_d1"])
        marks = [dict(r) for r in f.db.execute("SELECT * FROM forgotten")]
        self.assertEqual(len(marks), 1)
        self.assertEqual(marks[0]["email_hmac"], VETOR_HMAC)
        self.assertRegex(marks[0]["forgotten_at"], iso_re)
        self.assertFalse(marks[0]["forgotten_at"].startswith("2000-"), marks[0]["forgotten_at"])
        # Upsert mantém a data mais recente: marcador futuro não retrocede; marcador antigo sobe para o relógio do D1.
        f.db.execute("UPDATE forgotten SET forgotten_at = ? WHERE email_hmac = ?", ("2099-01-01T00:00:00.000Z", VETOR_HMAC))
        f.db.commit()
        self.assertEqual(self._run_cli(f, "--forget", "--apply", stdin=f"{VETOR_EMAIL}\n", forget_key=FORGET_KEY)[0], 0)
        self.assertEqual(f.db.execute("SELECT forgotten_at FROM forgotten WHERE email_hmac = ?", (VETOR_HMAC,)).fetchone()[0],
                         "2099-01-01T00:00:00.000Z")
        f.db.execute("UPDATE forgotten SET forgotten_at = ? WHERE email_hmac = ?", ("2020-01-01T00:00:00.000Z", VETOR_HMAC))
        f.db.commit()
        self.assertEqual(self._run_cli(f, "--forget", "--apply", stdin=f"{VETOR_EMAIL}\n", forget_key=FORGET_KEY)[0], 0)
        atualizado = f.db.execute("SELECT forgotten_at FROM forgotten WHERE email_hmac = ?", (VETOR_HMAC,)).fetchone()[0]
        self.assertRegex(atualizado, iso_re)
        self.assertGreater(atualizado, "2020-01-01T00:00:00.000Z")

    def test_forget_apply_keeps_marker_when_twenty_read_fails(self):
        # Issue #134: se a leitura do Twenty falhar, o marcador já está gravado e `conversions` fica intacta.
        f = Fake(people=[person("p1", VETOR_EMAIL)])
        f.add(1, VETOR_EMAIL)
        run(f, apply=True)
        start_calls = len(f.calls)
        f.fail = lambda m, p, d: (500, {"errors": [{"message": "twenty indisponível"}]}) if p == "/metadata" else None
        with self.assertRaises(S.SyncError):
            forget(f, VETOR_EMAIL, apply=True)
        new_calls = f.calls[start_calls:]
        self.assertTrue(new_calls[0][1].endswith("/query"))
        self.assertTrue(new_calls[0][2]["sql"].lstrip().upper().startswith("INSERT INTO FORGOTTEN"))
        marks = [dict(r) for r in f.db.execute("SELECT * FROM forgotten")]
        self.assertEqual(len(marks), 1)
        self.assertEqual(marks[0]["email_hmac"], VETOR_HMAC)
        self.assertRegex(marks[0]["forgotten_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertEqual(f.db.execute("SELECT count(*) FROM conversions WHERE email = ?", (VETOR_EMAIL,)).fetchone()[0], 1)
        self.assertEqual(len(f.convs), 1)

    def test_forget_apply_records_permanent_heating_optout_before_reads_and_deletes(self):
        # Decisão do Gui (2026-11-27): --forget grava também a oposição permanente ao heating (`heating_optout`,
        # HMAC `heating-optout-v1\n` + email com FORGET_HMAC_KEY, mesmo upsert do Worker) antes de ler ou apagar o resto.
        import hashlib
        import hmac
        from datetime import datetime, timezone

        iso_re = r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$"
        expected_optout_hmac = hmac.new(
            FORGET_KEY.encode("utf-8"),
            f"heating-optout-v1\n{VETOR_EMAIL}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        self.assertEqual(S.heating_optout_hmac(VETOR_EMAIL, FORGET_KEY), expected_optout_hmac)
        self.assertEqual(S.heating_optout_hmac("  Leitor@Exemplo.COM ", FORGET_KEY), expected_optout_hmac)
        self.assertNotEqual(expected_optout_hmac, VETOR_HMAC)
        with self.assertRaises(S.SyncError):
            S.heating_optout_hmac(VETOR_EMAIL, "x" * 31)
        with self.assertRaises(S.SyncError):
            S.heating_optout_hmac("invalido", FORGET_KEY)

        f = Fake(people=[person("p1", VETOR_EMAIL)])
        f.add(1, VETOR_EMAIL)
        run(f, apply=True)

        # 1) Simulação (--forget sem --apply) não grava heating_optout.
        rc_dry, out_dry = self._run_cli(f, "--forget", stdin=f"{VETOR_EMAIL}\n", forget_key=FORGET_KEY)
        self.assertEqual(rc_dry, 0, out_dry)
        self.assertEqual(f.db.execute("SELECT count(*) FROM heating_optout").fetchone()[0], 0)

        # 2) --forget --apply grava forgotten e heating_optout antes de qualquer leitura ou DELETE, usando o relógio do D1.
        start_calls = len(f.calls)
        real_now = S._now
        S._now = lambda: datetime(2000, 1, 1, 0, 0, 0, 0, tzinfo=timezone.utc)
        try:
            rc, out = self._run_cli(f, "--forget", "--apply", stdin=f"  {VETOR_EMAIL.upper()} \n", forget_key=FORGET_KEY)
        finally:
            S._now = real_now
        self.assertEqual(rc, 0, out)
        self.assertNotIn(VETOR_EMAIL, out.lower())

        new_calls = f.calls[start_calls:]
        self.assertTrue(new_calls[0][1].endswith("/query"))
        self.assertTrue(new_calls[0][2]["sql"].lstrip().upper().startswith("INSERT INTO FORGOTTEN"))
        self.assertTrue(new_calls[1][1].endswith("/query"))
        opt_sql = new_calls[1][2]["sql"]
        self.assertTrue(opt_sql.lstrip().upper().startswith("INSERT INTO HEATING_OPTOUT"), opt_sql)
        self.assertIn("ON CONFLICT(email_hmac) DO UPDATE SET opted_out_at = excluded.opted_out_at", opt_sql)
        self.assertIn("strftime('%Y-%m-%dT%H:%M:%fZ','now')", opt_sql)
        self.assertEqual(new_calls[1][2]["params"], [expected_optout_hmac])
        self.assertNotIn(VETOR_EMAIL, json.dumps(new_calls[1][2]).lower())

        # Confirma ordem: os dois INSERTs antes de qualquer SELECT, leitura do Twenty ou DELETE.
        ops = []
        for m, p, d, _ in new_calls:
            if p.endswith("/query"):
                sql_u = d["sql"].lstrip().upper()
                if sql_u.startswith("INSERT INTO FORGOTTEN"):
                    ops.append("ins_forgotten")
                elif sql_u.startswith("INSERT INTO HEATING_OPTOUT"):
                    ops.append("ins_optout")
                elif sql_u.startswith("SELECT") and "select" not in ops:
                    ops.append("select")
                elif sql_u.startswith("DELETE FROM CONVERSIONS"):
                    ops.append("del_d1")
            elif m == "DELETE":
                ops.append("del_tw")
        self.assertEqual(ops, ["ins_forgotten", "ins_optout", "select", "del_tw", "del_d1"])

        opt_rows = [dict(r) for r in f.db.execute("SELECT email_hmac, opted_out_at FROM heating_optout")]
        self.assertEqual(len(opt_rows), 1)
        self.assertEqual(opt_rows[0]["email_hmac"], expected_optout_hmac)
        self.assertRegex(opt_rows[0]["opted_out_at"], iso_re)
        self.assertFalse(opt_rows[0]["opted_out_at"].startswith("2000-"), opt_rows[0]["opted_out_at"])

        # 3) Upsert idempotente: repetir --forget --apply atualiza opted_out_at mantendo 1 linha.
        f.db.execute("UPDATE heating_optout SET opted_out_at = ? WHERE email_hmac = ?", ("2020-01-01T00:00:00.000Z", expected_optout_hmac))
        f.db.commit()
        rc2, out2 = self._run_cli(f, "--forget", "--apply", stdin=f"{VETOR_EMAIL}\n", forget_key=FORGET_KEY)
        self.assertEqual(rc2, 0, out2)
        opt_rows2 = [dict(r) for r in f.db.execute("SELECT email_hmac, opted_out_at FROM heating_optout")]
        self.assertEqual(len(opt_rows2), 1)
        self.assertRegex(opt_rows2[0]["opted_out_at"], iso_re)
        self.assertGreater(opt_rows2[0]["opted_out_at"], "2020-01-01T00:00:00.000Z")

        # 4) A marca em heating_optout é permanente: a poda de marcadores vencidos em forgotten (> 8d) não a apaga.
        f.db.execute(
            "UPDATE forgotten SET forgotten_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','-9 days') WHERE email_hmac = ?",
            (VETOR_HMAC,),
        )
        f.db.commit()
        run(f, apply=True)
        self.assertEqual(f.db.execute("SELECT count(*) FROM forgotten").fetchone()[0], 0)
        self.assertEqual(
            [r[0] for r in f.db.execute("SELECT email_hmac FROM heating_optout")],
            [expected_optout_hmac],
        )

        # 5) Se o Twenty falhar na leitura, heating_optout já fica gravado e conversions permanece intacta.
        g = Fake(people=[person("p1", VETOR_EMAIL)])
        g.add(1, VETOR_EMAIL)
        run(g, apply=True)
        g.fail = lambda m, p, d: (500, {"errors": [{"message": "twenty fora"}]}) if p == "/metadata" else None
        with self.assertRaises(S.SyncError):
            forget(g, VETOR_EMAIL, apply=True)
        self.assertEqual(
            [r[0] for r in g.db.execute("SELECT email_hmac FROM heating_optout")],
            [expected_optout_hmac],
        )
        self.assertEqual(g.db.execute("SELECT count(*) FROM conversions WHERE email = ?", (VETOR_EMAIL,)).fetchone()[0], 1)

    def test_expired_markers_over_8_days_are_deleted_on_apply_and_only_counted_without_apply(self):
        from datetime import datetime, timezone
        # Relógio da KVM deslocado para provar que o corte de 8 dias vem do relógio do D1 (#134).
        real_now = S._now
        S._now = lambda: datetime(2000, 1, 1, 0, 0, 0, 0, tzinfo=timezone.utc)
        try:
            # 1) Sync normal (sem conversões pendentes): sem --apply só conta; com --apply apaga só os > 8 dias.
            f = Fake()
            for n, mod in ((1, "'-8 days','-1 minute'"), (2, "'-9 days'"),
                           (3, "'-8 days','+1 minute'"), (4, "'-1 day'")):
                f.db.execute(f"INSERT INTO forgotten (email_hmac, forgotten_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now',{mod}))", (hexid(n),))
            f.db.commit()
            counts, out = run(f, apply=False)
            self.assertEqual(counts["marcadores_vencidos"], 2)
            self.assertIn("marcadores_vencidos: 2", out)
            self.assertEqual(f.db.execute("SELECT count(*) FROM forgotten").fetchone()[0], 4)
            counts, out = run(f, apply=True)
            self.assertEqual(counts["marcadores_vencidos"], 2)
            self.assertIn("marcadores_vencidos: 2", out)
            self.assertEqual(sorted(r[0] for r in f.db.execute("SELECT email_hmac FROM forgotten")), [hexid(3), hexid(4)])

            # 2) --forget: sem --apply só conta e não grava nem apaga; com --apply grava o novo e apaga os vencidos.
            g = Fake()
            for n, mod in ((1, "'-8 days','-1 minute'"), (2, "'-8 days','+1 minute'")):
                g.db.execute(f"INSERT INTO forgotten (email_hmac, forgotten_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now',{mod}))", (hexid(n),))
            g.db.commit()
            rc, out = self._run_cli(g, "--forget", stdin=f"{VETOR_EMAIL}\n", forget_key=FORGET_KEY)
            self.assertEqual(rc, 0, out)
            self.assertIn("marcadores_vencidos: 1", out)
            self.assertEqual(sorted(r[0] for r in g.db.execute("SELECT email_hmac FROM forgotten")), [hexid(1), hexid(2)])
            rc, out = self._run_cli(g, "--forget", "--apply", stdin=f"{VETOR_EMAIL}\n", forget_key=FORGET_KEY)
            self.assertEqual(rc, 0, out)
            self.assertIn("marcadores_vencidos: 1", out)
            self.assertEqual(sorted(r[0] for r in g.db.execute("SELECT email_hmac FROM forgotten")), sorted([hexid(2), VETOR_HMAC]))
        finally:
            S._now = real_now

    def test_sync_prunes_expired_markers_even_when_twenty_is_down(self):
        # Issue #134: em run() com --apply, a limpeza dos vencidos acontece antes de ler o Twenty.
        f = Fake(fail=lambda m, p, d: (500, {"errors": [{"message": "twenty fora do ar"}]}) if p == "/metadata" else None)
        f.add(1, "a@x.com")  # pendente, força run() a ir até o Twenty
        f.db.execute("INSERT INTO forgotten (email_hmac, forgotten_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now','-8 days','-1 minute'))", (hexid(1),))
        f.db.execute("INSERT INTO forgotten (email_hmac, forgotten_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day'))", (hexid(2),))
        f.db.commit()
        with self.assertRaises(S.SyncError):
            run(f, apply=False)
        self.assertEqual(sorted(r[0] for r in f.db.execute("SELECT email_hmac FROM forgotten")), [hexid(1), hexid(2)])
        with self.assertRaises(S.SyncError):
            run(f, apply=True)
        self.assertEqual(sorted(r[0] for r in f.db.execute("SELECT email_hmac FROM forgotten")), [hexid(2)])
        self.assertEqual(f.pending(), [hexid(1)])
        self.assertEqual(f.twenty_writes(), [])

    def test_forget_without_or_short_key_fails_without_writing_while_sync_works_without_key(self):
        f = Fake(people=[person("p1", VETOR_EMAIL)])
        f.add(1, VETOR_EMAIL)
        # Sync normal funciona sem FORGET_HMAC_KEY.
        rc, out = self._run_cli(f, "--apply", forget_key=None)
        self.assertEqual(rc, 0, out)
        self.assertEqual(len(f.convs), 1)
        # --forget sem chave ou com chave curta falha antes de qualquer leitura ou escrita.
        for bad_key in (None, "", "segredo-curto-com-31-caracteres"):
            n_calls = len(f.calls)
            rc, out = self._run_cli(f, "--forget", "--apply", stdin=f"{VETOR_EMAIL}\n", forget_key=bad_key)
            self.assertNotEqual(rc, 0, f"deveria falhar com chave={bad_key!r}")
            self.assertEqual(len(f.calls), n_calls, "não pode ler nem escrever sem FORGET_HMAC_KEY válida")
            if bad_key:
                self.assertNotIn(bad_key, out)
        self.assertEqual(len(f.convs), 1)

    def test_end_to_end_24_11_scenario_forget_blocks_old_download_and_confirm_links(self):
        # Cenário real de 24/11 (issue #134): pedido com a caixa dos Expert Insights, --forget --apply (gravando
        # forgotten_at pelo relógio do próprio D1), e depois clique nos links antigos de download e de confirmação no
        # Worker real, sobre o mesmo SQLite com as migrações reais.
        fd, db_path = tempfile.mkstemp(prefix="conversoes-e2e-134-", suffix=".sqlite")
        os.close(fd)
        self.addCleanup(lambda: os.path.exists(db_path) and os.unlink(db_path))
        f = Fake(people=[person("p1", VETOR_EMAIL)], db_path=db_path)
        now_ms = int(time.time() * 1000) - 60_000  # pedido 1 minuto antes do relógio atual do D1

        # 1) Pedido real no Worker com a caixa dos Expert Insights.
        pedido = ponta_a_ponta_cmd("pedido", db_path, now_ms)
        dl_links = [u for u in pedido["links"] if "/material/download?" in u]
        conf_links = [u for u in pedido["links"] if "/confirm?" in u]
        self.assertEqual((len(dl_links), len(conf_links)), (2, 1))
        self.assertEqual(f.db.execute("SELECT count(*) FROM conversions WHERE email = ?", (VETOR_EMAIL,)).fetchone()[0], 1)

        # 2) Sync leva o pedido ao Twenty.
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["conversoes_a_criar"], len(f.convs)), (1, 1))

        # 3) --forget --apply 1 minuto depois do pedido: limpa Twenty e D1 e grava marcador pelo relógio do D1.
        rc, out = self._run_cli(f, "--forget", "--apply", stdin=f"{VETOR_EMAIL}\n", forget_key=FORGET_KEY)
        self.assertEqual(rc, 0, out)
        self.assertEqual((len(f.convs), f.db.execute("SELECT count(*) FROM conversions").fetchone()[0]), (0, 0))
        forgotten_at = f.db.execute("SELECT forgotten_at FROM forgotten WHERE email_hmac = ?", (VETOR_HMAC,)).fetchone()[0]
        self.assertRegex(forgotten_at, r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")

        # 4) Cliques nos links antigos (downloads e confirmação) 2 minutos depois do pedido, no Worker real.
        cliques = ponta_a_ponta_cmd("clicar", db_path, now_ms + 120_000, {"links": pedido["links"]})
        for r in cliques["respostas"]:
            self.assertEqual(r["status"], 303, r)
            if "/material/download?" in r["url"]:
                self.assertEqual(r["location"], "https://guifav.dev/ferramentas/mapa-decisao-ia/#link-expirado", r)
            else:
                self.assertEqual(r["location"], "https://guifav.dev/blog/inscricao-invalida/", r)
        self.assertEqual(cliques["resendContacts"], [])
        self.assertEqual(cliques["ga4"], [])
        self.assertEqual(f.db.execute("SELECT count(*) FROM conversions").fetchone()[0], 0)

        # 5) Sync seguinte não encontra nem leva nada ao Twenty.
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["pendentes_lidas"], len(f.convs)), (0, 0))


# ---------------------------------------------------------------- Id da Pessoa no D1 (issue #193)


class TwentyPersonIdTest(unittest.TestCase):
    def test_sync_records_twenty_person_id_for_new_existing_multi_email_and_duplicate_person(self):
        f = Fake(people=[person("p1", "existente@x.com", extra=["extra@x.com"])])
        f.add(1, "existente@x.com")
        f.add(2, "extra@x.com", when="2026-11-25T10:00:00.000Z")
        f.add(3, "nova@x.com")
        counts, _ = run(f, apply=True)
        nova = next(p for p in f.people.values() if p["emails"]["primaryEmail"] == "nova@x.com")
        self.assertEqual(f.row(1)["twenty_person_id"], "p1")
        self.assertEqual(f.row(2)["twenty_person_id"], "p1")
        self.assertEqual(f.row(3)["twenty_person_id"], nova["id"])
        self.assertEqual(counts["pessoa_id_invalido"], 0)
        # Email em duas Pessoas: grava o id da mais antiga, a mesma que recebeu as Conversões.
        g = Fake(people=[person("p2", "z@x.com", extra=["a@x.com"], created="2025-01-01T00:00:00.000Z"),
                         person("p1", "a@x.com", created="2026-01-01T00:00:00.000Z")])
        g.add(1, "a@x.com")
        run(g, apply=True)
        self.assertEqual(g.row(1)["twenty_person_id"], "p2")
        self.assertEqual(list(g.convs.values())[0]["pessoaId"], "p2")

    def test_pending_request_without_person_and_trashed_person_keep_null_id(self):
        f = Fake(people=[person("p-lixo", "lixo@x.com", deletedAt="2026-11-24T00:00:00.000Z")])
        f.add(1, "pedido@x.com", action="material_request")
        f.add(2, "lixo@x.com")
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["pedido_sem_pessoa"], counts["pessoa_na_lixeira"]), (1, 1))
        self.assertIsNone(f.row(1)["synced_at"])
        self.assertIsNone(f.row(1)["twenty_person_id"])
        self.assertIsNone(f.row(2)["synced_at"])
        self.assertIsNone(f.row(2)["twenty_person_id"])

    def test_dry_run_writes_no_twenty_person_id_and_prints_new_counters(self):
        f = Fake(people=[person("p1", "a@x.com")], schema=True)
        f.add(1, "a@x.com")  # pendente
        f.add(2, "b@x.com", synced="2026-11-20T10:00:00.000Z")  # antiga com Conversão
        f.add(3, "c@x.com", synced="2026-11-20T11:00:00.000Z")  # antiga sem Conversão
        f.convs["c2"] = {"id": "c2", "eventoId": hexid(2), "pessoaId": "p1"}
        counts, out = run(f, apply=False)
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))
        self.assertIsNone(f.row(1)["twenty_person_id"])
        self.assertIsNone(f.row(2)["twenty_person_id"])
        self.assertIsNone(f.row(3)["twenty_person_id"])
        self.assertEqual((counts["ids_a_preencher"], counts["sem_conversao_no_crm"], counts["pessoa_id_invalido"]), (1, 1, 0))
        for line in ("ids_a_preencher: 1", "sem_conversao_no_crm: 1", "pessoa_id_invalido: 0"):
            self.assertIn(line, out)
        # No retorno cedo (nada pendente nem a preencher), os três contadores também aparecem.
        g = Fake()
        counts, out = run(g, apply=False)
        for line in ("ids_a_preencher: 0", "sem_conversao_no_crm: 0", "pessoa_id_invalido: 0", "nada pendente"):
            self.assertIn(line, out)

    def test_backfill_fills_old_rows_without_pending_or_twenty_writes(self):
        f = Fake(people=[person("p1", "a@x.com")], schema=True)
        synced = "2026-11-20T10:00:00.000Z"
        f.add(1, "a@x.com", synced=synced)  # ativa no CRM
        f.add(2, "a@x.com", synced=synced)  # na lixeira no CRM
        f.add(3, "b@x.com", synced=synced)  # sem Conversão no CRM
        f.add(4, "c@x.com", synced=synced)  # Conversão sem pessoaId
        f.add(5, "d@x.com", synced=synced)  # Conversão com pessoaId com espaço
        f.add(6, "e@x.com", synced=synced)  # Conversão com pessoaId de 65 caracteres
        f.add(7, "f@x.com", synced=synced, twenty_person_id="p-ja-tem")  # já preenchida: não é tocada
        f.convs["c1"] = {"id": "c1", "eventoId": hexid(1), "pessoaId": "550e8400-e29b-41d4-a716-446655440000"}
        f.convs["c2"] = {"id": "c2", "eventoId": hexid(2), "pessoaId": "p-lixeira", "deletedAt": "2026-11-21T00:00:00.000Z"}
        f.convs["c4"] = {"id": "c4", "eventoId": hexid(4), "pessoaId": None}
        f.convs["c5"] = {"id": "c5", "eventoId": hexid(5), "pessoaId": "x y"}
        f.convs["c6"] = {"id": "c6", "eventoId": hexid(6), "pessoaId": "a" * 65}
        f.convs["c7"] = {"id": "c7", "eventoId": hexid(7), "pessoaId": "outro-id"}
        counts, out = run(f, apply=True)
        self.assertEqual(f.twenty_writes(), [])
        self.assertEqual((counts["pendentes_lidas"], counts["ids_a_preencher"], counts["sem_conversao_no_crm"]), (0, 2, 4))
        self.assertEqual(f.row(1)["twenty_person_id"], "550e8400-e29b-41d4-a716-446655440000")
        self.assertEqual(f.row(2)["twenty_person_id"], "p-lixeira")
        for n in (3, 4, 5, 6):
            self.assertIsNone(f.row(n)["twenty_person_id"], n)
        self.assertEqual(f.row(7)["twenty_person_id"], "p-ja-tem")
        self.assertEqual(f.row(1)["synced_at"], synced)
        self.assertIn("gravado", out)

    def test_backfill_only_skips_people_listing(self):
        f = Fake(people=[person("p1", "a@x.com")], schema=True)
        f.add(1, "a@x.com", synced="2026-11-20T10:00:00.000Z")
        f.convs["c1"] = {"id": "c1", "eventoId": hexid(1), "pessoaId": "p1"}
        counts, _ = run(f, apply=True)
        self.assertEqual([c for c in f.calls if c[1] == "/rest/people"], [])
        self.assertEqual((counts["pendentes_lidas"], counts["ids_a_preencher"]), (0, 1))
        self.assertEqual(f.row(1)["twenty_person_id"], "p1")
        self.assertEqual(f.twenty_writes(), [])

    def test_backfill_when_site_conversion_object_does_not_exist_yet(self):
        f = Fake(schema=False)
        f.add(1, "a@x.com", synced="2026-11-20T10:00:00.000Z")
        f.add(2, "b@x.com", synced="2026-11-20T11:00:00.000Z")
        counts, _ = run(f, apply=True)
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))
        self.assertEqual((counts["ids_a_preencher"], counts["sem_conversao_no_crm"]), (0, 2))
        self.assertIsNone(f.row(1)["twenty_person_id"])
        self.assertIsNone(f.row(2)["twenty_person_id"])

    def test_backfill_chunks_and_runs_after_normal_sync_writes(self):
        f = Fake(people=[person("p1", "a@x.com")], schema=True)
        synced = "2026-11-20T10:00:00.000Z"
        for i in range(1, 56):
            f.add(i, "a@x.com", synced=synced)
            f.convs[f"c{i:03d}"] = {"id": f"c{i:03d}", "eventoId": hexid(i), "pessoaId": "p1"}
        f.add(100, "a@x.com", when="2026-11-25T10:00:00.000Z")  # pendente na mesma rodada
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["linhas_marcadas"], counts["ids_a_preencher"]), (1, 55))
        self.assertEqual(f.row(100)["twenty_person_id"], "p1")
        self.assertEqual(f.row(1)["twenty_person_id"], "p1")
        self.assertEqual(f.row(55)["twenty_person_id"], "p1")
        writes = f.d1_writes()
        self.assertEqual(len(writes), 3)  # 1 do sync normal + 2 lotes (50 + 5) do preenchimento
        self.assertIn("synced_at = ?", writes[0])
        self.assertNotIn("synced_at = ?", writes[1])
        self.assertNotIn("synced_at = ?", writes[2])

    def test_invalid_person_id_from_twenty_marks_null_and_counts(self):
        # Pessoa nova cuja criação no Twenty devolve id fora do padrão do CHECK.
        def bad_create(method, path, data):
            if method == "POST" and path == "/rest/people":
                return 201, {"data": {"createPerson": {"id": "id inválido"}}}
            return None
        f = Fake(fail=bad_create)
        f.add(1, "nova@x.com")
        counts, out = run(f, apply=True)
        self.assertEqual(len(f.convs), 1)
        self.assertEqual(list(f.convs.values())[0]["pessoaId"], "id inválido")
        self.assertEqual(f.pending(), [])
        self.assertIsNone(f.row(1)["twenty_person_id"])
        self.assertEqual(counts["pessoa_id_invalido"], 1)
        self.assertIn("pessoa_id_invalido: 1", out)
        # Pessoa existente cujo id está fora do padrão: conta na simulação e no --apply.
        g = Fake(people=[person("id invalido", "a@x.com")])
        g.add(1, "a@x.com")
        counts_dry, out_dry = run(g, apply=False)
        self.assertEqual(counts_dry["pessoa_id_invalido"], 1)
        self.assertIn("pessoa_id_invalido: 1", out_dry)
        counts_apply, _ = run(g, apply=True)
        self.assertEqual(counts_apply["pessoa_id_invalido"], 1)
        self.assertEqual(g.pending(), [])
        self.assertIsNone(g.row(1)["twenty_person_id"])

    def test_d1_check_refuses_invalid_twenty_person_id_and_accepts_uuid(self):
        f = Fake()
        for i, bad in enumerate(("a b", "a/b", "", "a" * 65, "id_com_underscore", "ação"), start=1):
            with self.assertRaises(sqlite3.IntegrityError, msg=repr(bad)):
                f.add(i, "a@x.com", twenty_person_id=bad)
        f.add(10, "a@x.com", twenty_person_id="550e8400-e29b-41d4-a716-446655440000")
        f.add(11, "a@x.com", twenty_person_id="A" * 64)
        f.add(12, "a@x.com", twenty_person_id=None)
        self.assertEqual(f.row(10)["twenty_person_id"], "550e8400-e29b-41d4-a716-446655440000")
        self.assertEqual(f.row(11)["twenty_person_id"], "A" * 64)
        self.assertIsNone(f.row(12)["twenty_person_id"])

    def test_forget_deletes_twenty_person_id_only_for_that_email(self):
        f = Fake(people=[person("p1", "a@x.com", extra=["b@x.com"])])
        f.add(1, "a@x.com")
        f.add(2, "a@x.com", action="material_request", when="2026-11-23T10:00:00.000Z")
        f.add(3, "b@x.com", when="2026-11-25T10:00:00.000Z")
        run(f, apply=True)
        self.assertEqual((f.row(1)["twenty_person_id"], f.row(2)["twenty_person_id"], f.row(3)["twenty_person_id"]),
                         ("p1", "p1", "p1"))
        forget(f, "a@x.com", apply=True)
        self.assertEqual(f.db.execute("SELECT count(*) FROM conversions WHERE email = ?", ("a@x.com",)).fetchone()[0], 0)
        self.assertEqual(
            f.db.execute("SELECT count(*) FROM conversions WHERE twenty_person_id = ? AND email = ?", ("p1", "a@x.com")).fetchone()[0],
            0,
        )
        self.assertEqual(f.row(3)["twenty_person_id"], "p1")

    def test_missing_migration_0008_fails_before_any_write(self):
        def no_0008(method, path, data):
            if path.endswith("/query") and "twenty_person_id" in data["sql"]:
                return 400, {"success": False, "errors": [{"message": "no such column: twenty_person_id"}]}
            return None
        f = Fake(people=[person("p1", "a@x.com")], fail=no_0008)
        f.add(1, "a@x.com")
        f.db.execute("INSERT INTO forgotten (email_hmac, forgotten_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ','now','-9 days'))", (hexid(1),))
        f.db.commit()
        with self.assertRaises(S.SyncError):
            run(f, apply=True)
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))
        self.assertEqual(f.db.execute("SELECT count(*) FROM forgotten").fetchone()[0], 1)

    def test_pending_with_existing_conversion_uses_its_pessoa_id_not_current_email_person(self):
        # Conversão já existe ligada a 'p-old', mas hoje o email resolve para 'p-new': grava 'p-old' sem recriar.
        f = Fake(people=[person("p-new", "a@x.com")], schema=True)
        f.convs["c1"] = {"id": "c1", "eventoId": hexid(1), "pessoaId": "p-old"}
        f.add(1, "a@x.com")
        counts_dry, _ = run(f, apply=False)
        self.assertEqual(counts_dry["pessoa_id_invalido"], 0)
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["conversoes_a_criar"], counts["conversoes_ja_no_crm"], counts["pessoa_id_invalido"]), (0, 1, 0))
        self.assertEqual(len(f.convs), 1)
        self.assertEqual(f.pending(), [])
        self.assertIsNotNone(f.row(1)["synced_at"])
        self.assertEqual(f.row(1)["twenty_person_id"], "p-old")

    def test_pending_with_existing_conversion_without_pessoa_id_marks_null_and_counts_invalid(self):
        # Mesma situação com pessoaId ausente na Conversão existente: marca nulo e conta 1 na simulação e no --apply.
        f = Fake(people=[person("p-new", "a@x.com")], schema=True)
        f.convs["c1"] = {"id": "c1", "eventoId": hexid(1)}
        f.add(1, "a@x.com")
        counts_dry, _ = run(f, apply=False)
        self.assertEqual(counts_dry["pessoa_id_invalido"], 1)
        counts, out = run(f, apply=True)
        self.assertEqual((counts["conversoes_a_criar"], counts["conversoes_ja_no_crm"], counts["pessoa_id_invalido"]), (0, 1, 1))
        self.assertIn("pessoa_id_invalido: 1", out)
        self.assertEqual(f.pending(), [])
        self.assertIsNotNone(f.row(1)["synced_at"])
        self.assertIsNone(f.row(1)["twenty_person_id"])

    def test_mixed_group_uses_existing_conversion_id_and_current_person_id_for_new(self):
        # Grupo misto: existente ligada a 'p-old' fica com 'p-old'; nova recebe o pid da Pessoa atual ('p-new').
        f = Fake(people=[person("p-new", "a@x.com")], schema=True)
        f.convs["c1"] = {"id": "c1", "eventoId": hexid(1), "pessoaId": "p-old"}
        f.add(1, "a@x.com", when="2026-11-24T10:00:00.000Z")
        f.add(2, "a@x.com", when="2026-11-25T10:00:00.000Z")
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["conversoes_a_criar"], counts["conversoes_ja_no_crm"], counts["pessoa_id_invalido"]), (1, 1, 0))
        self.assertEqual(f.pending(), [])
        self.assertEqual(f.row(1)["twenty_person_id"], "p-old")
        self.assertEqual(f.row(2)["twenty_person_id"], "p-new")
        self.assertEqual(conv_by_event(f)[hexid(2)]["pessoaId"], "p-new")
        # Pessoa existente com id fora do padrão + grupo misto: conta só a linha nova, igual na simulação e no --apply.
        g = Fake(people=[person("id invalido", "a@x.com")], schema=True)
        g.convs["c1"] = {"id": "c1", "eventoId": hexid(1), "pessoaId": "p-old"}
        g.add(1, "a@x.com", when="2026-11-24T10:00:00.000Z")
        g.add(2, "a@x.com", when="2026-11-25T10:00:00.000Z")
        counts_dry, _ = run(g, apply=False)
        self.assertEqual(counts_dry["pessoa_id_invalido"], 1)
        counts_apply, _ = run(g, apply=True)
        self.assertEqual(counts_apply["pessoa_id_invalido"], 1)
        self.assertEqual(g.pending(), [])
        self.assertEqual(g.row(1)["twenty_person_id"], "p-old")
        self.assertIsNone(g.row(2)["twenty_person_id"])

    def test_pending_with_trashed_existing_conversion_uses_its_pessoa_id(self):
        # Conversão já existe na lixeira ligada a 'p-old', com email hoje na Pessoa ativa 'p-new': grava 'p-old' sem recriar.
        f = Fake(people=[person("p-new", "a@x.com")], schema=True)
        f.convs["c1"] = {"id": "c1", "eventoId": hexid(1), "pessoaId": "p-old", "deletedAt": "2026-11-21T00:00:00.000Z"}
        f.add(1, "a@x.com")
        counts, _ = run(f, apply=True)
        self.assertEqual(
            (counts["conversoes_a_criar"], counts["conversoes_ja_no_crm"], counts["conversoes_na_lixeira"], counts["pessoa_id_invalido"]),
            (0, 1, 1, 0),
        )
        self.assertEqual(len(f.convs), 1)
        self.assertEqual(f.pending(), [])
        self.assertEqual(f.row(1)["twenty_person_id"], "p-old")

    def test_pending_with_existing_conversion_and_new_person_keeps_existing_pessoa_id(self):
        # Conversão já existe ligada a 'p-old', email sem Pessoa (target None): cria Pessoa nova, mas mantém 'p-old' na linha.
        f = Fake(schema=True)
        f.convs["c1"] = {"id": "c1", "eventoId": hexid(1), "pessoaId": "p-old"}
        f.add(1, "a@x.com")
        counts, _ = run(f, apply=True)
        (nova,) = f.people.values()
        self.assertEqual(
            (counts["pessoas_a_criar"], counts["conversoes_a_criar"], counts["conversoes_ja_no_crm"], counts["pessoa_id_invalido"]),
            (1, 0, 1, 0),
        )
        self.assertEqual(len(f.convs), 1)
        self.assertEqual(f.pending(), [])
        self.assertEqual(f.row(1)["twenty_person_id"], "p-old")
        self.assertNotEqual(f.row(1)["twenty_person_id"], nova["id"])

    def test_forget_clears_site_heating_and_keeps_course_context_intact(self):
        # Épico #197: --forget apaga engagement_events e heating do contexto `site` e limpa os 4 campos heating* da
        # Pessoa, mantendo os campos site* e deixando intactos os contextos de curso (`curso:<slug>`).
        f = Fake(people=[person(
            "p1", "a@x.com",
            heatingNota=42, heatingFaixa="QUENTE", heatingSinais="Download de material (12,0)",
            heatingCalculadoEm="2026-11-27T10:00:00.000Z",
        )])
        for k, t in (("heatingNota", "NUMBER"), ("heatingFaixa", "SELECT"), ("heatingSinais", "TEXT"), ("heatingCalculadoEm", "DATE_TIME")):
            f.person_fields[k] = {"id": f"pf-{k}", "name": k, "type": t, "options": None}
        f.add(1, "a@x.com")
        run(f, apply=True)
        # Eventos e notas nos dois contextos (site e curso) + outro email no site.
        f.db.execute(
            "INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at) VALUES "
            "('ev-site-a', 'site', 'a@x.com', 'material_baixado', 'conversoes', 'planilha-custos-ia', '2026-11-26T10:00:00.000Z', '2026-11-27T10:00:00.000Z'),"
            "('ev-curso-a', 'curso:chatgpt-no-dia-a-dia', 'a@x.com', 'curso_cadastro', 'curso', NULL, '2026-11-26T10:00:00.000Z', '2026-11-27T10:00:00.000Z'),"
            "('ev-site-b', 'site', 'b@x.com', 'material_baixado', 'conversoes', 'planilha-custos-ia', '2026-11-26T10:00:00.000Z', '2026-11-27T10:00:00.000Z')"
        )
        f.db.execute(
            "INSERT INTO heating (context, email, score, band, signals, computed_at, twenty_person_id) VALUES "
            "('site', 'a@x.com', 42, 'quente', '[]', '2026-11-27T10:00:00.000Z', 'p1'),"
            "('curso:chatgpt-no-dia-a-dia', 'a@x.com', 15, 'morno', '[]', '2026-11-27T10:00:00.000Z', 'p1'),"
            "('site', 'b@x.com', 12, 'frio', '[]', '2026-11-27T10:00:00.000Z', NULL)"
        )
        f.db.commit()

        # Simulação não apaga nada nem limpa a Pessoa.
        counts_dry, out_dry = forget(f, "a@x.com", apply=False)
        self.assertEqual((counts_dry["eventos_site"], counts_dry["heating_site"], counts_dry["pessoas_heating_limpas"]), (1, 1, 1))
        self.assertEqual(f.people["p1"]["heatingNota"], 42)
        self.assertIn("simulação", out_dry)

        # Com --apply, limpa apenas o contexto site e os 4 campos heating* da Pessoa.
        counts, _ = forget(f, "a@x.com", apply=True)
        self.assertEqual((counts["eventos_site"], counts["heating_site"], counts["pessoas_heating_limpas"]), (1, 1, 1))
        self.assertEqual([r[0] for r in f.db.execute("SELECT id FROM engagement_events ORDER BY id")], ["ev-curso-a", "ev-site-b"])
        self.assertEqual(
            [(r[0], r[1]) for r in f.db.execute("SELECT context, email FROM heating ORDER BY context, email")],
            [("curso:chatgpt-no-dia-a-dia", "a@x.com"), ("site", "b@x.com")],
        )
        p1 = f.people["p1"]
        for k in S.HEATING_PERSON_FIELDS:
            self.assertIsNone(p1[k], k)
        # Campos site* da Pessoa continuam preservados (decisão de 23/11).
        self.assertEqual(p1["siteInteresses"], ["CUSTO_IA"])
        self.assertIs(p1["siteEmailComprovado"], True)

    def test_forget_clears_heating_by_twenty_person_id_when_email_changed_and_treats_empty_string_as_empty(self):
        # Codex P2 + agy P2: --forget limpa heating* nas Pessoas ativas referenciadas por twenty_person_id em
        # conversions e heating (site), mesmo quando o email da Pessoa mudou no Twenty; trata '' como vazio e 0 como preenchido.
        f = Fake(people=[
            person(
                "p1", "novo1@x.com",
                heatingNota=30, heatingFaixa="MORNO", heatingSinais="Download de material",
                heatingCalculadoEm="2026-11-27T10:00:00.000Z",
            ),
            person(
                "p2", "novo2@x.com",
                heatingNota=0, heatingFaixa="FRIO", heatingSinais="Reclamou de spam: não abordar",
                heatingCalculadoEm="2026-11-27T10:00:00.000Z",
            ),
            person(
                "p-lixo", "novo3@x.com", deletedAt="2026-11-20T00:00:00.000Z",
                heatingNota=10, heatingFaixa="FRIO", heatingSinais="x",
                heatingCalculadoEm="2026-11-27T10:00:00.000Z",
            ),
            person(
                "p-vazio", "vazio@x.com",
                heatingNota=None, heatingFaixa="", heatingSinais="", heatingCalculadoEm=None,
            ),
        ], schema=True)
        for k, t in (("heatingNota", "NUMBER"), ("heatingFaixa", "SELECT"), ("heatingSinais", "TEXT"), ("heatingCalculadoEm", "DATE_TIME")):
            f.person_fields[k] = {"id": f"pf-{k}", "name": k, "type": t, "options": None}
        # conversions referencia p1 e p-lixo; heating (site) referencia p2.
        f.add(1, "a@x.com", synced="2026-11-26T10:00:00.000Z", twenty_person_id="p1")
        f.add(2, "a@x.com", synced="2026-11-26T11:00:00.000Z", twenty_person_id="p-lixo")
        f.db.execute(
            "INSERT INTO heating (context, email, score, band, signals, computed_at, twenty_person_id) VALUES "
            "('site', 'a@x.com', 0, 'frio', '[]', '2026-11-27T10:00:00.000Z', 'p2'),"
            "('curso:chatgpt-no-dia-a-dia', 'a@x.com', 20, 'morno', '[]', '2026-11-27T10:00:00.000Z', 'p-curso')"
        )
        f.db.commit()

        # Simulação conta as 2 Pessoas ativas (p1 e p2), sem contar p-lixo.
        counts_dry, _ = forget(f, "a@x.com", apply=False)
        self.assertEqual(counts_dry["pessoas_heating_limpas"], 2)
        self.assertEqual(f.people["p1"]["heatingNota"], 30)
        self.assertEqual(f.people["p2"]["heatingNota"], 0)

        # --apply limpa p1 e p2 (inclusive nota 0) e não toca em p-lixo.
        counts, _ = forget(f, "a@x.com", apply=True)
        self.assertEqual(counts["pessoas_heating_limpas"], 2)
        for pid in ("p1", "p2"):
            for k in S.HEATING_PERSON_FIELDS:
                self.assertIsNone(f.people[pid][k], (pid, k))
        self.assertEqual(f.people["p-lixo"]["heatingNota"], 10)
        self.assertEqual([c for c in f.twenty_writes() if c[1] == "/rest/people/p-lixo"], [])

        # Pessoa com campos heating '' e None não limpa heating em --forget (só marca exclusaoSolicitadaEm na 1a vez).
        n_calls_before = len(f.calls)
        counts_v, _ = forget(f, "vazio@x.com", apply=True)
        self.assertEqual(counts_v["pessoas_heating_limpas"], 0)
        self.assertEqual(counts_v["pessoas_marcadas_exclusao"], 1)
        patches_v = [d for m, p, d, _ in f.calls[n_calls_before:] if m == "PATCH" and p == "/rest/people/p-vazio"]
        self.assertEqual(len(patches_v), 1)
        self.assertEqual(set(patches_v[0]), {S.EXCLUSAO_FIELD_NAME})
        # Pedido repetido: com exclusaoSolicitadaEm já preenchido e heating vazio, não gera nenhum write no Twenty.
        n_before_repeat = len(f.twenty_writes())
        counts_v2, _ = forget(f, "vazio@x.com", apply=True)
        self.assertEqual((counts_v2["pessoas_heating_limpas"], counts_v2["pessoas_marcadas_exclusao"]), (0, 0))
        self.assertEqual(len(f.twenty_writes()), n_before_repeat)


class ForgetGooglePurgeTest(unittest.TestCase):
    def setUp(self):
        fd, self.lock = tempfile.mkstemp(prefix="conversoes-lock-ga4-")
        os.close(fd)
        self.addCleanup(os.unlink, self.lock)

    def _run_cli(self, fake, *args, stdin=None, ga4_delete=None, bq_delete=None, now_dt=None, sa_file=None):
        out, err = io.StringIO(), io.StringIO()
        keys = [*ENV, "CONVERSOES_SYNC_LOCK", "FORGET_HMAC_KEY", "HEATING_GCP_SA_FILE"]
        old = {k: os.environ.get(k) for k in keys}
        os.environ.update(ENV)
        os.environ["CONVERSOES_SYNC_LOCK"] = self.lock
        os.environ["FORGET_HMAC_KEY"] = FORGET_KEY
        if sa_file is None:
            os.environ.pop("HEATING_GCP_SA_FILE", None)
        else:
            os.environ["HEATING_GCP_SA_FILE"] = sa_file
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = S.main(
                    list(args),
                    transport=fake,
                    sleep=lambda s: None,
                    stdin=io.StringIO(stdin) if stdin is not None else None,
                    ga4_delete=ga4_delete,
                    bq_delete=bq_delete,
                    now_dt=now_dt,
                )
        finally:
            for k, v in old.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
        return rc, out.getvalue() + err.getvalue()

    def test_forget_site_chama_ga4_e_bq_agenda_fila_e_apaga_site_identities(self):
        from datetime import datetime, timedelta, timezone
        now = datetime(2026, 11, 27, 12, 0, 0, tzinfo=timezone.utc)
        f = Fake(people=[person("p1", "segredo@x.com")])
        f.add(1, "segredo@x.com")
        run(f, apply=True)
        f.add_identity("UidSiteAlpha1", "segredo@x.com")
        f.add_identity("UidSiteBeta2", "segredo@x.com")
        f.add_identity("UidOutroEmail3", "outro@x.com")

        ga4_calls: list[str] = []
        bq_calls: list[tuple[str, list]] = []

        # Simulação: conta identidades_site, não chama Google, não apaga site_identities nem dispara trigger.
        rc_dry, out_dry = self._run_cli(
            f, "--forget", stdin="segredo@x.com\n",
            ga4_delete=lambda u: ga4_calls.append(u) or True,
            bq_delete=lambda u, s: bq_calls.append((u, list(s))) or {"tabelas_limpas": 1, "adiadas": 0, "sessoes": []},
            now_dt=now,
        )
        self.assertEqual((rc_dry, ga4_calls, bq_calls), (0, [], []))
        self.assertIn("identidades_site: 2", out_dry)
        self.assertEqual(f.db.execute("SELECT count(*) FROM site_identities").fetchone()[0], 3)
        self.assertEqual(f.db.execute("SELECT count(*) FROM ga4_purge_queue").fetchone()[0], 0)

        # --apply: apaga site_identities (trigger enfileira), processa GA4 e BigQuery na hora, salva sessoes e agenda D+1.
        rc, out = self._run_cli(
            f, "--forget", "--apply", stdin="segredo@x.com\n",
            ga4_delete=lambda u: ga4_calls.append(u) or True,
            bq_delete=lambda u, s: bq_calls.append((u, list(s))) or {
                "tabelas_limpas": 2, "adiadas": 1, "sessoes": [("ps-" + u, 1001)],
            },
            now_dt=now,
        )
        self.assertEqual(rc, 0, out)
        self.assertEqual(ga4_calls, ["UidSiteAlpha1", "UidSiteBeta2"])
        self.assertEqual(bq_calls, [("UidSiteAlpha1", []), ("UidSiteBeta2", [])])
        self.assertIn("ga4_removidos: 2", out)
        self.assertIn("bq_tabelas_limpas: 4", out)
        self.assertIn("bq_remocao_adiada: 2", out)
        self.assertNotIn(S.GA4_PURGE_PENDENTE_MSG, out)
        self.assertNotIn(S.GA4_FILA_SEM_CRED_MSG, out)
        for secret in ("segredo@x.com", "UidSiteAlpha1", "UidSiteBeta2"):
            self.assertNotIn(secret.lower(), out.lower())
        self.assertEqual([r[0] for r in f.db.execute("SELECT uid FROM site_identities")], ["UidOutroEmail3"])
        queue = [
            dict(r)
            for r in f.db.execute(
                "SELECT uid, ga4_pendente, sessoes, bq_tentativas, proxima_em FROM ga4_purge_queue ORDER BY uid"
            )
        ]
        self.assertEqual(
            queue,
            [
                {
                    "uid": "UidSiteAlpha1",
                    "ga4_pendente": 0,
                    "sessoes": '[["ps-UidSiteAlpha1",1001]]',
                    "bq_tentativas": 1,
                    "proxima_em": S.stamp(now + timedelta(days=1)),
                },
                {
                    "uid": "UidSiteBeta2",
                    "ga4_pendente": 0,
                    "sessoes": '[["ps-UidSiteBeta2",1001]]',
                    "bq_tentativas": 1,
                    "proxima_em": S.stamp(now + timedelta(days=1)),
                },
            ],
        )

    def test_forget_com_sessoes_excedidas_avisa_e_sai_com_codigo_2(self):
        # Kimi P2 (rodada 3 do #204): mesmo com o GA4 feito, BigQuery barrado por excesso de sessões sai com código 2.
        f = Fake(people=[person("p1", "muitas@x.com")])
        f.add(1, "muitas@x.com")
        run(f, apply=True)
        f.add_identity("UidMuitasF1", "muitas@x.com")

        def bq_muitas(uid, saved, persistir):
            persistir([(f"ps{i:07d}", i) for i in range(60000)])
            return {"tabelas_limpas": 1, "adiadas": 0, "sessoes": []}

        rc, out = self._run_cli(f, "--forget", "--apply", stdin="muitas@x.com\n",
                                ga4_delete=lambda _u: True, bq_delete=bq_muitas)
        self.assertEqual(rc, 2, out)
        self.assertIn("bq_sessoes_excedidas: 1", out)
        self.assertIn(S.BQ_PURGE_PENDENTE_MSG, out)
        self.assertNotIn(S.BQ_FILA_COM_ERRO_MSG, out, "a falha desta rodada já tem a própria mensagem")
        self.assertNotIn("UidMuitasF1", out)
        # Repetir o --forget com o vínculo já apagado continua avisando e saindo com 2 (Kimi P2, rodada 4).
        rc2, out2 = self._run_cli(f, "--forget", "--apply", stdin="muitas@x.com\n",
                                  ga4_delete=lambda _u: True, bq_delete=bq_muitas)
        self.assertEqual(rc2, 2, out2)
        self.assertIn("bq_fila_com_erro_total: 1", out2)
        self.assertIn(S.BQ_FILA_COM_ERRO_MSG, out2)

        # Falha operacional do BigQuery com GA4 feito: o mesmo aviso na repetição.
        g = Fake(people=[person("p2", "falha@x.com")])
        g.add(2, "falha@x.com")
        run(g, apply=True)
        g.add_identity("UidFalhaF2", "falha@x.com")

        def bq_fora(uid, saved):
            raise S.GoogleIndisponivel("BigQuery fora")

        rc_g1, _ = self._run_cli(g, "--forget", "--apply", stdin="falha@x.com\n", ga4_delete=lambda _u: True, bq_delete=bq_fora)
        rc_g2, out_g2 = self._run_cli(g, "--forget", "--apply", stdin="falha@x.com\n", ga4_delete=lambda _u: True, bq_delete=bq_fora)
        self.assertEqual((rc_g1, rc_g2), (2, 2), out_g2)
        self.assertIn("bq_fila_com_erro_total: 1", out_g2)
        self.assertEqual(g.db.execute("SELECT bq_erro FROM ga4_purge_queue").fetchone()[0], "falhou")

        # Repetição normal (D+1 pendente, sem erro) não é erro: GA4 feito, BigQuery rodou, código 0.
        h = Fake(people=[person("p3", "normal@x.com")])
        h.add(3, "normal@x.com")
        run(h, apply=True)
        h.add_identity("UidNormalF3", "normal@x.com")
        ok_bq = lambda _u, _s: {"tabelas_limpas": 1, "adiadas": 0, "sessoes": []}
        rc_h1, out_h1 = self._run_cli(h, "--forget", "--apply", stdin="normal@x.com\n", ga4_delete=lambda _u: True, bq_delete=ok_bq)
        rc_h2, out_h2 = self._run_cli(h, "--forget", "--apply", stdin="normal@x.com\n", ga4_delete=lambda _u: True, bq_delete=ok_bq)
        self.assertEqual((rc_h1, rc_h2), (0, 0), out_h1 + out_h2)
        self.assertIn("bq_fila_com_erro_total: 0", out_h2)

    def test_forget_ga4_403_bq_falha_e_sem_sa_file(self):
        from datetime import datetime, timedelta, timezone
        now = datetime(2026, 11, 27, 12, 0, 0, tzinfo=timezone.utc)

        # 1) 403 no GA4: código 2 + mensagem fixa; BigQuery roda e salva sessões; item fica na fila com ga4_pendente=1
        #    para o job diário retomar (e conclui quando o GA4 passar a responder 200).
        f = Fake(people=[person("p1", "erro403@x.com")])
        f.add(1, "erro403@x.com")
        run(f, apply=True)
        f.add_identity("UidErro403", "erro403@x.com")
        bq_calls: list[tuple[str, list]] = []
        rc_403, out_403 = self._run_cli(
            f, "--forget", "--apply", stdin="erro403@x.com\n",
            ga4_delete=lambda _u: False,
            bq_delete=lambda u, s: bq_calls.append((u, list(s))) or {
                "tabelas_limpas": 1, "adiadas": 0, "sessoes": [("ps403", 55)],
            },
            now_dt=now,
        )
        self.assertEqual(rc_403, 2, out_403)
        self.assertIn("ga4_remocao_pendente: 1", out_403)
        self.assertIn(S.GA4_PURGE_PENDENTE_MSG, out_403)
        self.assertEqual(bq_calls, [("UidErro403", [])])
        self.assertEqual((f.convs, f.db.execute("SELECT count(*) FROM conversions").fetchone()[0]), ({}, 0))
        self.assertEqual(f.db.execute("SELECT count(*) FROM site_identities").fetchone()[0], 0)
        q403 = dict(f.db.execute(
            "SELECT uid, ga4_pendente, sessoes, bq_tentativas, proxima_em FROM ga4_purge_queue WHERE uid = 'UidErro403'"
        ).fetchone())
        self.assertEqual(
            q403,
            {
                "uid": "UidErro403",
                "ga4_pendente": 1,
                "sessoes": '[["ps403",55]]',
                "bq_tentativas": 1,
                "proxima_em": S.stamp(now + timedelta(days=1)),
            },
        )
        for secret in ("erro403@x.com", "UidErro403"):
            self.assertNotIn(secret.lower(), out_403.lower())
        # Ao corrigir o papel de Editor e processar a fila em D+1, GA4 zera ga4_pendente e BQ recebe as sessões salvas.
        retried_ga4: list[str] = []
        retried_bq: list[tuple[str, list]] = []
        r_d1 = S.processar_fila_ga4(
            TS.Clients(ENV, f, sleep=lambda s: None),
            only_due=True,
            ga4_delete=lambda u: retried_ga4.append(u) or True,
            bq_delete=lambda u, s: retried_bq.append((u, list(s))) or {"tabelas_limpas": 1, "adiadas": 0, "sessoes": []},
            now_dt=now + timedelta(days=1),
        )
        self.assertEqual((retried_ga4, retried_bq), (["UidErro403"], [("UidErro403", [("ps403", 55)])]))
        self.assertEqual((r_d1["ga4_removidos"], r_d1["ga4_remocao_pendente"]), (1, 0))
        q403_d1 = dict(f.db.execute(
            "SELECT ga4_pendente, bq_tentativas, proxima_em FROM ga4_purge_queue WHERE uid = 'UidErro403'"
        ).fetchone())
        self.assertEqual(q403_d1, {"ga4_pendente": 0, "bq_tentativas": 2, "proxima_em": S.stamp(now + timedelta(days=3))})

        # 2) GA4 200 mas BigQuery falha: código 2 + BQ_PURGE_PENDENTE_MSG; ga4_pendente=0, bq_tentativas=0 e
        #    proxima_em=agora (tentativa imediata na próxima rodada). Mata mutações M15/M16.
        h = Fake(people=[person("p1", "bqfalha@x.com")])
        h.add(1, "bqfalha@x.com")
        run(h, apply=True)
        h.add_identity("UidBqFalha1", "bqfalha@x.com")

        def fail_bq(_u, _s):
            raise S.GoogleIndisponivel("BQ indisponível")

        rc_bq, out_bq = self._run_cli(
            h, "--forget", "--apply", stdin="bqfalha@x.com\n",
            ga4_delete=lambda _u: True,
            bq_delete=fail_bq,
            now_dt=now,
        )
        self.assertEqual(rc_bq, 2, out_bq)
        self.assertIn("bq_remocao_falhou: 1", out_bq)
        self.assertIn(S.BQ_PURGE_PENDENTE_MSG, out_bq)
        self.assertNotIn(S.GA4_PURGE_PENDENTE_MSG, out_bq)
        qbq = dict(h.db.execute(
            "SELECT uid, ga4_pendente, bq_tentativas, proxima_em FROM ga4_purge_queue WHERE uid = 'UidBqFalha1'"
        ).fetchone())
        self.assertEqual(
            qbq,
            {"uid": "UidBqFalha1", "ga4_pendente": 0, "bq_tentativas": 0, "proxima_em": S.stamp(now)},
        )
        for secret in ("bqfalha@x.com", "UidBqFalha1"):
            self.assertNotIn(secret.lower(), out_bq.lower())

        # 3) Sem HEATING_GCP_SA_FILE (ex.: no Mac): apaga site_identities (trigger enfileira), informa que ficou
        #    enfileirado para o job diário e sai com código 2 enquanto o GA4 está pendente na fila (sem chamar Google).
        g = Fake(people=[person("p1", "mac@x.com")])
        g.add(1, "mac@x.com")
        run(g, apply=True)
        g.add_identity("UidSemSa1", "mac@x.com")
        rc_mac, out_mac = self._run_cli(g, "--forget", "--apply", stdin="mac@x.com\n", now_dt=now, sa_file=None)
        self.assertEqual(rc_mac, 2, out_mac)
        self.assertIn("ga4_fila_pendente_total: 1", out_mac)
        self.assertIn("ga4_fila_enfileirados: 1", out_mac)
        self.assertIn(S.GA4_FILA_SEM_CRED_MSG, out_mac)
        self.assertNotIn(S.GA4_PURGE_PENDENTE_MSG, out_mac)
        self.assertEqual((g.convs, g.db.execute("SELECT count(*) FROM site_identities").fetchone()[0]), ({}, 0))
        qmac = dict(g.db.execute(
            "SELECT uid, ga4_pendente, sessoes, bq_tentativas FROM ga4_purge_queue WHERE uid = 'UidSemSa1'"
        ).fetchone())
        self.assertEqual(qmac, {"uid": "UidSemSa1", "ga4_pendente": 1, "sessoes": "[]", "bq_tentativas": 0})
        for secret in ("mac@x.com", "UidSemSa1"):
            self.assertNotIn(secret.lower(), out_mac.lower())

    def test_ga4_submit_user_deletion_e_bq_apagar_uid_producao(self):
        import types

        def norm_sql(sql: str) -> str:
            return re.sub(r"\s+", " ", sql).strip()

        ga4_posts: list[tuple] = []
        sa_scopes: list = []
        bq_queries: list[tuple] = []

        class BadRequest(Exception):
            __module__ = "google.api_core.exceptions"
            code = 400

        class NotFound(Exception):
            __module__ = "google.api_core.exceptions"
            code = 404

        class _ScalarParam:
            def __init__(self, name, typ, value):
                self.name, self.type_, self.value = name, typ, value

        class _StructParam:
            def __init__(self, name, *sub):
                self.name, self.sub = name, list(sub)

        class _ArrayParam:
            def __init__(self, name, array_type, values):
                self.name, self.array_type, self.values = name, array_type, list(values)

        class _JobCfg:
            def __init__(self, query_parameters=()):
                self.query_parameters = list(query_parameters)
                self.maximum_bytes_billed = None

        class _QueryJob:
            def __init__(self, rows=()):
                self._rows = list(rows)

            def result(self):
                return self._rows

        ga4_status = {"code": 200}
        bq_mode = {"mode": "full"}

        class _AuthSession:
            def __init__(self, creds):
                self.creds = creds

            def post(self, url, json=None, timeout=None):
                ga4_posts.append((url, json, timeout))
                return types.SimpleNamespace(status_code=ga4_status["code"])

        class _Creds:
            @staticmethod
            def from_service_account_file(path, scopes=None):
                sa_scopes.append((path, scopes))
                return object()

        class _BqClient:
            def __init__(self, project=None, credentials=None):
                self.project = project

            def query(self, sql, job_config=None, location=None):
                bq_queries.append((sql, job_config, location))
                if bq_mode["mode"] == "first_delete_fails" and sql.lstrip().startswith("DELETE FROM"):
                    raise RuntimeError("falha de rede no primeiro DELETE")
                if bq_mode["mode"] == "dataset_not_found":
                    raise NotFound("Not found: Dataset mindapps:analytics_341040810")
                if "INFORMATION_SCHEMA.TABLES" in sql:
                    if bq_mode["mode"] == "no_users_tables":
                        return _QueryJob([{"table_name": "pseudonymous_users_20261125"}])
                    return _QueryJob([
                        {"table_name": "users_20261125"},
                        {"table_name": "users_20261126"},
                        {"table_name": "pseudonymous_users_20261125"},
                        {"table_name": "pseudonymous_users_20261126"},
                        {"table_name": "users_invalido"},
                    ])
                if sql.lstrip().startswith("WITH eventos"):
                    if bq_mode["mode"] == "events_not_found":
                        raise NotFound("Not found: Table events_*")
                    return _QueryJob([
                        {"table_suffix": "20261125", "user_pseudo_id": "ps_exclusivo", "ga_session_id": 1001},
                        {"table_suffix": "20261126", "user_pseudo_id": "ps_compartilhado", "ga_session_id": 1002},
                        {"table_suffix": "intraday_20261127", "user_pseudo_id": "ps_exclusivo", "ga_session_id": 1003},
                        {"table_suffix": "20261125; DROP TABLE x", "user_pseudo_id": "ps_evil", "ga_session_id": 9999},
                    ])
                if "AND user_id != @uid" in sql:
                    # `ps_compartilhado` já apareceu com outro user_id -> NÃO pode ser apagado de pseudonymous_users_*
                    return _QueryJob([{"user_pseudo_id": "ps_compartilhado"}])
                if "FROM `mindapps.analytics_341040810.users_*`" in sql:
                    return _QueryJob([
                        {"table_suffix": "20261125"},
                        {"table_suffix": "20261199"},  # fora das tabelas existentes -> ignorado
                    ])
                if "FROM `mindapps.analytics_341040810.pseudonymous_users_*`" in sql:
                    return _QueryJob([{"table_suffix": "20261125"}])
                if "events_intraday_20261127" in sql:
                    raise BadRequest("UPDATE or DELETE statement over table would affect rows in the streaming buffer")
                return _QueryJob()

        fake_google = types.ModuleType("google")
        fake_auth = types.ModuleType("google.auth")
        fake_auth_tr = types.ModuleType("google.auth.transport")
        fake_auth_req = types.ModuleType("google.auth.transport.requests")
        fake_oauth = types.ModuleType("google.oauth2")
        fake_sa = types.ModuleType("google.oauth2.service_account")
        fake_cloud = types.ModuleType("google.cloud")
        fake_bq = types.ModuleType("google.cloud.bigquery")

        fake_auth_req.AuthorizedSession = _AuthSession
        fake_sa.Credentials = _Creds
        fake_bq.Client = _BqClient
        fake_bq.QueryJobConfig = _JobCfg
        fake_bq.ScalarQueryParameter = _ScalarParam
        fake_bq.ArrayQueryParameter = _ArrayParam
        fake_bq.StructQueryParameter = _StructParam

        mod_map = {
            "google": fake_google,
            "google.auth": fake_auth,
            "google.auth.transport": fake_auth_tr,
            "google.auth.transport.requests": fake_auth_req,
            "google.oauth2": fake_oauth,
            "google.oauth2.service_account": fake_sa,
            "google.cloud": fake_cloud,
            "google.cloud.bigquery": fake_bq,
        }
        saved = {k: sys.modules.get(k) for k in mod_map}
        sys.modules.update(mod_map)
        try:
            # 1) GA4 200 -> True; 403 -> False; confere URL, escopo e payload.
            self.assertTrue(S._ga4_submit_user_deletion("UidProd99", "/tmp/sa.json"))
            self.assertEqual(
                ga4_posts[-1],
                ("https://analyticsadmin.googleapis.com/v1alpha/properties/341040810:submitUserDeletion", {"userId": "UidProd99"}, 30),
            )
            self.assertEqual(sa_scopes[-1], ("/tmp/sa.json", ["https://www.googleapis.com/auth/analytics.edit"]))
            ga4_status["code"] = 403
            self.assertFalse(S._ga4_submit_user_deletion("UidProd99", "/tmp/sa.json"))

            # 2) BigQuery completo: events_* + users_YYYYMMDD + pseudonymous_users_YYYYMMDD (só exclusivos) + sessoes_conhecidas.
            #    `persistir` registra na mesma lista das consultas, para provar que vem antes do primeiro DELETE.
            persistidas: list[list] = []

            def persistir(sessoes):
                persistidas.append(list(sessoes))
                bq_queries.append(("PERSISTIR", None, None))

            res = S._bq_apagar_uid("UidProd99", "/tmp/sa.json", sessoes_conhecidas=[("ps_antigo", 500)], persistir=persistir)
            self.assertEqual(
                res,
                {
                    "tabelas_limpas": 4,  # events_20261125, events_20261126, users_20261125, pseudonymous_users_20261125
                    "adiadas": 1,         # events_intraday_20261127
                    "sessoes": [
                        ("ps_antigo", 500),
                        ("ps_compartilhado", 1002),
                        ("ps_exclusivo", 1001),
                        ("ps_exclusivo", 1003),
                    ],
                },
            )
            # Sessões gravadas uma vez, com a união completa, antes do primeiro DELETE (Claude P1, rodada 3).
            self.assertEqual(
                persistidas,
                [[("ps_antigo", 500), ("ps_compartilhado", 1002), ("ps_exclusivo", 1001), ("ps_exclusivo", 1003)]],
            )
            i_persist = [q[0] for q in bq_queries].index("PERSISTIR")
            i_delete = next(i for i, q in enumerate(bq_queries) if q[0].lstrip().startswith("DELETE FROM"))
            self.assertLess(i_persist, i_delete)
            # Toda consulta leva o teto de bytes cobrados (Claude P4, rodada 3).
            for sql_q, cfg_q, _loc in bq_queries:
                if sql_q != "PERSISTIR":
                    self.assertEqual(cfg_q.maximum_bytes_billed, S.BQ_MAX_BYTES, sql_q[:60])
            # Verifica estrutura exata da SQL de descoberta (mata M8a, M8b e P0 de sessão mista).
            disc_sql = norm_sql(bq_queries[1][0])
            self.assertIn(
                "FROM eventos WHERE user_id = @uid AND user_pseudo_id IS NOT NULL AND ga_session_id IS NOT NULL",
                disc_sql,
            )
            self.assertIn("UNION DISTINCT SELECT s.user_pseudo_id, s.ga_session_id FROM UNNEST(@sessoes_conhecidas) AS s", disc_sql)
            self.assertIn("LEFT JOIN sessoes AS s ON e.user_pseudo_id = s.user_pseudo_id AND e.ga_session_id = s.ga_session_id", disc_sql)
            self.assertIn("WHERE e.user_id = @uid OR ((e.user_id IS NULL OR e.user_id = '') AND s.user_pseudo_id IS NOT NULL)", disc_sql)

            # Verifica DELETEs de events_*: nunca wildcard, nunca sufixo malicioso (mata M8c), só anônimos pelo par de sessão (P0).
            ev_dels = [q for q in bq_queries if q[0].startswith("DELETE FROM `mindapps.analytics_341040810.events_")]
            self.assertEqual(len(ev_dels), 3)
            for dsql, _cfg, _loc in ev_dels:
                nsql = norm_sql(dsql)
                self.assertNotIn("events_*", nsql)
                self.assertNotIn("DROP TABLE", nsql)
                self.assertIn("WHERE user_id = @uid OR ( (user_id IS NULL OR user_id = '') AND STRUCT(", nsql)

            # Verifica DELETE de users_YYYYMMDD (somente tabela existente com linhas).
            u_dels = [q for q in bq_queries if q[0].startswith("DELETE FROM `mindapps.analytics_341040810.users_")]
            self.assertEqual(len(u_dels), 1)
            self.assertEqual(
                norm_sql(u_dels[0][0]),
                "DELETE FROM `mindapps.analytics_341040810.users_20261125` WHERE user_id = @uid",
            )

            # Verifica DELETE de pseudonymous_users_YYYYMMDD: usa pseudo_user_id e exclui ps_compartilhado!
            p_dels = [q for q in bq_queries if q[0].startswith("DELETE FROM `mindapps.analytics_341040810.pseudonymous_users_")]
            self.assertEqual(len(p_dels), 1)
            self.assertEqual(
                norm_sql(p_dels[0][0]),
                "DELETE FROM `mindapps.analytics_341040810.pseudonymous_users_20261125` WHERE pseudo_user_id IN UNNEST(@pseudo_ids)",
            )
            p_param = [p for p in p_dels[0][1].query_parameters if p.name == "pseudo_ids"][0]
            self.assertEqual(p_param.values, ["ps_antigo", "ps_exclusivo"])
            self.assertNotIn("ps_compartilhado", p_param.values)

            # 2b) O primeiro DELETE falha: a exceção sobe, mas as sessões já estavam gravadas.
            bq_queries.clear()
            persistidas.clear()
            bq_mode["mode"] = "first_delete_fails"
            with self.assertRaises(Exception):
                S._bq_apagar_uid("UidProd99", "/tmp/sa.json", persistir=persistir)
            self.assertEqual(len(persistidas), 1)
            self.assertIn(("ps_exclusivo", 1001), persistidas[0])
            bq_mode["mode"] = "full"

            # 3) Quando não existem tabelas `users_YYYYMMDD` ainda, não falha nem consulta `users_*`.
            bq_queries.clear()
            bq_mode["mode"] = "no_users_tables"
            res_no_u = S._bq_apagar_uid("UidProd99", "/tmp/sa.json")
            self.assertEqual(res_no_u["tabelas_limpas"], 3)
            for sql_q, cfg_q, _loc in bq_queries:
                self.assertEqual(cfg_q.maximum_bytes_billed, S.BQ_MAX_BYTES, sql_q[:60])
            self.assertFalse(any(".users_*" in q[0] for q in bq_queries))

            # 4) Dataset ou tabela `events_*` não encontrados na descoberta -> erro (GoogleIndisponivel), NÃO sucesso!
            bq_mode["mode"] = "dataset_not_found"
            with self.assertRaises(S.GoogleIndisponivel):
                S._bq_apagar_uid("UidProd99", "/tmp/sa.json")
            bq_mode["mode"] = "events_not_found"
            with self.assertRaises(S.GoogleIndisponivel):
                S._bq_apagar_uid("UidProd99", "/tmp/sa.json")
        finally:
            for k, v in saved.items():
                sys.modules.pop(k, None) if v is None else sys.modules.__setitem__(k, v)

    def test_bq_sessao_mista_nao_apaga_outro_uid_nem_outra_sessao(self):
        """Executa a lógica real de `_bq_discover_events_sql`, `_bq_delete_events_sql` e `_bq_shared_pseudo_ids_sql`
        em SQLite sobre dados sintéticos, provando que:
        - em sessão mista (UidA + UidB + anônimos na mesma sessão), apagar UidA remove UidA e anônimos, mas mantém UidB;
        - anônimos de outra sessão do mesmo user_pseudo_id permanecem intactos;
        - em D+1 (após UidA já ter sido apagado), eventos anônimos atrasados da sessão salva ainda são descobertos e
          apagados usando `sessoes_conhecidas`, sem tocar em UidB;
        - em `pseudonymous_users`, `user_pseudo_id` compartilhado com UidB é preservado e o exclusivo de UidA sai."""
        db = sqlite3.connect(":memory:")
        db.row_factory = sqlite3.Row
        db.executescript(
            """
            CREATE TABLE events (
              id TEXT PRIMARY KEY,
              table_suffix TEXT NOT NULL,
              user_id TEXT,
              user_pseudo_id TEXT,
              ga_session_id INTEGER
            );
            CREATE TABLE pseudo_users (
              day TEXT NOT NULL,
              pseudo_user_id TEXT NOT NULL
            );
            """
        )
        # Sessão mista (ps_mix, 1001): anônimo NULL, anônimo '', UidA e UidB na mesma sessão!
        # Outra sessão (ps_mix, 2002): anônimo que NÃO pertence à sessão de UidA.
        # Sessão exclusiva de UidA: (ps_solo, 3001) com anônimo + UidA.
        # Outra pessoa UidC em (ps_c, 4001) + linha de UidA sem ga_session_id.
        seed = [
            ("e1", "20261125", None, "ps_mix", 1001),
            ("e2", "20261125", "", "ps_mix", 1001),
            ("e3", "20261125", "UidA", "ps_mix", 1001),
            ("e4", "20261125", "UidB", "ps_mix", 1001),
            ("e5", "20261125", None, "ps_mix", 2002),
            ("e6", "20261125", None, "ps_solo", 3001),
            ("e7", "20261125", "UidA", "ps_solo", 3001),
            ("e8", "20261125", "UidC", "ps_c", 4001),
            ("e9", "20261126", "UidA", "ps_solo", None),
        ]
        db.executemany("INSERT INTO events VALUES (?, ?, ?, ?, ?)", seed)
        db.executemany(
            "INSERT INTO pseudo_users VALUES (?, ?)",
            [("20261125", "ps_mix"), ("20261125", "ps_solo"), ("20261125", "ps_c")],
        )

        def run_discover(uid: str, known: list[tuple[str, int]]):
            # Traduz apenas os marcadores de BigQuery da SQL real produzida pelo código para SQLite.
            sql = S._bq_discover_events_sql(bool(known))
            self.assertIn("WHERE user_id = @uid", sql)
            self.assertIn("AND e.ga_session_id = s.ga_session_id", sql)
            self.assertIn("(e.user_id IS NULL OR e.user_id = '')", sql)
            db.execute("DROP TABLE IF EXISTS _known")
            db.execute("CREATE TEMP TABLE _known (user_pseudo_id TEXT, ga_session_id INTEGER)")
            if known:
                db.executemany("INSERT INTO _known VALUES (?, ?)", known)
            q = (
                sql.replace("`mindapps.analytics_341040810.events_*`", "events")
                .replace("_TABLE_SUFFIX AS table_suffix", "table_suffix")
                .replace("(SELECT value.int_value FROM UNNEST(event_params) WHERE key = 'ga_session_id') AS ga_session_id", "ga_session_id")
                .replace("UNION DISTINCT", "UNION")
                .replace("UNNEST(@sessoes_conhecidas)", "_known")
                .replace("@uid", ":uid")
            )
            return [dict(r) for r in db.execute(q, {"uid": uid})]

        def run_delete(suffix: str, uid: str, sessoes: list[tuple[str, int]]):
            sql = S._bq_delete_events_sql(f"`mindapps.analytics_341040810.events_{suffix}`", bool(sessoes))
            if sessoes:
                self.assertIn("(user_id IS NULL OR user_id = '')", sql)
            db.execute("DROP TABLE IF EXISTS _sess")
            db.execute("CREATE TEMP TABLE _sess (user_pseudo_id TEXT, ga_session_id INTEGER)")
            if sessoes:
                db.executemany("INSERT INTO _sess VALUES (?, ?)", sessoes)
            q = (
                sql.replace(f"DELETE FROM `mindapps.analytics_341040810.events_{suffix}`", "DELETE FROM events")
                .replace(
                    "STRUCT(\n       user_pseudo_id,\n       (SELECT value.int_value FROM UNNEST(event_params) WHERE key = 'ga_session_id')\n     ) IN (\n       SELECT AS STRUCT s.user_pseudo_id, s.ga_session_id\n       FROM UNNEST(@sessoes) AS s\n     )",
                    "EXISTS (SELECT 1 FROM _sess AS s WHERE s.user_pseudo_id = events.user_pseudo_id AND s.ga_session_id = events.ga_session_id)",
                )
                .replace("@uid", ":uid")
            )
            q = f"{q} AND table_suffix = :suf" if "OR" not in q else q.replace("WHERE ", "WHERE table_suffix = :suf AND (", 1) + ")"
            db.execute(q, {"uid": uid, "suf": suffix})

        # Passada D0: descobre sessões, checa pseudo_ids compartilhados e apaga events + pseudo_users exclusivos.
        disc0 = run_discover("UidA", [])
        discovered_sessoes = sorted({(r["user_pseudo_id"], r["ga_session_id"]) for r in disc0 if r["ga_session_id"] is not None})
        self.assertEqual(discovered_sessoes, [("ps_mix", 1001), ("ps_solo", 3001)])
        cand_pseudos = sorted({r["user_pseudo_id"] for r in disc0 if r["user_pseudo_id"]})
        shared_sql = (
            S._bq_shared_pseudo_ids_sql()
            .replace("`mindapps.analytics_341040810.events_*`", "events")
            .replace("IN UNNEST(@pseudo_ids)", f"IN ({','.join('?' * len(cand_pseudos))})")
            .replace("@uid", "?")
        )
        shared = {r["user_pseudo_id"] for r in db.execute(shared_sql, [*cand_pseudos, "UidA"])}
        self.assertEqual(shared, {"ps_mix"})
        excl = sorted(set(cand_pseudos) - shared)
        self.assertEqual(excl, ["ps_solo"])

        by_suf: dict[str, set[tuple[str, int]]] = {}
        for r in disc0:
            s = by_suf.setdefault(r["table_suffix"], set())
            if r["ga_session_id"] is not None:
                s.add((r["user_pseudo_id"], r["ga_session_id"]))
        for suf, ss in sorted(by_suf.items()):
            run_delete(suf, "UidA", sorted(ss))
        db.execute(f"DELETE FROM pseudo_users WHERE pseudo_user_id IN ({','.join('?' * len(excl))})", excl)

        remaining_ids = [r["id"] for r in db.execute("SELECT id FROM events ORDER BY id")]
        # e4 (UidB na sessão mista!), e5 (anônimo de outra sessão 2002!) e e8 (UidC) DEVEM permanecer!
        self.assertEqual(remaining_ids, ["e4", "e5", "e8"])
        # ps_mix (compartilhado com UidB) e ps_c permanecem; ps_solo foi apagado!
        self.assertEqual([r[0] for r in db.execute("SELECT pseudo_user_id FROM pseudo_users ORDER BY pseudo_user_id")], ["ps_c", "ps_mix"])

        # Passada D+1: chega um evento anônimo atrasado na sessão (ps_mix, 1001) quando UidA já não existe em events!
        db.execute("INSERT INTO events VALUES ('e10', '20261126', NULL, 'ps_mix', 1001)")
        disc1 = run_discover("UidA", discovered_sessoes)
        self.assertEqual([(r["table_suffix"], r["user_pseudo_id"], r["ga_session_id"]) for r in disc1], [("20261126", "ps_mix", 1001)])
        run_delete("20261126", "UidA", [("ps_mix", 1001)])
        self.assertEqual([r["id"] for r in db.execute("SELECT id FROM events ORDER BY id")], ["e4", "e5", "e8"])
        db.close()


class ContaForgetTest(unittest.TestCase):
    """Área logada /conta/ (issue #284, cortes 1 e 3): --forget apaga user_profiles, lgpd_pedidos e saved_articles."""

    def test_lgpd_pedido_hmac_matches_worker_vector_and_validates_inputs(self):
        # Mesmo vetor testado em workers/newsletter/tests/conta.test.ts com FORGET_KEY.
        key = "chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789"
        self.assertEqual(
            S.lgpd_pedido_hmac("  Leitor@Exemplo.com ", key),
            "37d7b9fda2b039c8b44bdddef5ff37e5ca97159bcda7d669bebb944f393a0b1c",
        )
        # Chave é usada literalmente (sem strip): espaços nas pontas mudam o HMAC.
        self.assertNotEqual(
            S.lgpd_pedido_hmac("leitor@exemplo.com", " " + key),
            S.lgpd_pedido_hmac("leitor@exemplo.com", key),
        )
        with self.assertRaisesRegex(S.SyncError, "FORGET_HMAC_KEY"):
            S.lgpd_pedido_hmac("leitor@exemplo.com", "curta")
        with self.assertRaisesRegex(S.SyncError, "email inválido"):
            S.lgpd_pedido_hmac("invalido", key)

    def test_forget_simulation_counts_without_deleting_and_apply_deletes_only_target_email(self):
        f = Fake(people=[person("p1", "a@x.com"), person("p2", "b@x.com")])
        key = "chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789"
        now_iso = "2026-12-10T03:00:00.000Z"
        f.db.execute(
            "INSERT INTO user_profiles (email, name, role, company, company_website, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            ("a@x.com", "Ana", "CTO", "Horizonte", "horizonte.com.br", now_iso),
        )
        f.db.execute(
            "INSERT INTO user_profiles (email, name, role, company, company_website, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            ("b@x.com", "Bruno", "VP", "Outra", "outra.com.br", now_iso),
        )
        h_a = S.lgpd_pedido_hmac("a@x.com", key)
        h_b = S.lgpd_pedido_hmac("b@x.com", key)
        f.db.execute("INSERT INTO lgpd_pedidos (email_hmac, pedido_em) VALUES (?, ?)", (h_a, now_iso))
        f.db.execute("INSERT INTO lgpd_pedidos (email_hmac, pedido_em) VALUES (?, ?)", (h_b, now_iso))
        f.db.execute(
            "INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            ("a@x.com", "artigo-1", 0, now_iso, now_iso),
        )
        f.db.execute(
            "INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            ("a@x.com", "artigo-2", 1, now_iso, now_iso),
        )
        f.db.execute(
            "INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            ("b@x.com", "artigo-1", 0, now_iso, now_iso),
        )
        f.db.commit()

        # Simulação: conta mas não apaga nada.
        counts_sim, out_sim = forget(f, "A@x.com ", apply=False, forget_key=key)
        self.assertEqual(counts_sim["perfis_conta"], 1)
        self.assertEqual(counts_sim["pedidos_lgpd"], 1)
        self.assertEqual(counts_sim["artigos_salvos"], 2)
        self.assertIn("simulação", out_sim)
        self.assertEqual(f.db.execute("SELECT count(*) FROM user_profiles").fetchone()[0], 2)
        self.assertEqual(f.db.execute("SELECT count(*) FROM lgpd_pedidos").fetchone()[0], 2)
        self.assertEqual(f.db.execute("SELECT count(*) FROM saved_articles").fetchone()[0], 3)

        # --apply: apaga apenas a@x.com em user_profiles, lgpd_pedidos e saved_articles; b@x.com permanece intacto.
        counts_app, _ = forget(f, "a@x.com", apply=True, forget_key=key)
        self.assertEqual(counts_app["perfis_conta"], 1)
        self.assertEqual(counts_app["pedidos_lgpd"], 1)
        self.assertEqual(counts_app["artigos_salvos"], 2)
        self.assertEqual([r[0] for r in f.db.execute("SELECT email FROM user_profiles")], ["b@x.com"])
        self.assertEqual([r[0] for r in f.db.execute("SELECT email_hmac FROM lgpd_pedidos")], [h_b])
        self.assertEqual(
            [(r[0], r[1]) for r in f.db.execute("SELECT email, slug FROM saved_articles")],
            [("b@x.com", "artigo-1")],
        )


class PerfilSyncTest(unittest.TestCase):
    """Área logada /conta/ (issue #284, corte 2): sincronização de user_profiles com o Twenty."""

    def test_normalize_domain_webmail_social_and_helpers(self):
        # Domínios públicos válidos normalizados (sem esquema, www., porta, caminho, query, fragmento, barra final).
        valid_cases = {
            "https://www.Horizonte.com.br/sobre?a=1#topo": "horizonte.com.br",
            "http://EMPRESA.COM.BR/": "empresa.com.br",
            "www.empresa.com.br": "empresa.com.br",
            "empresa.com.br:8443/contato": "empresa.com.br",
            "https://empresa.com.br:443": "empresa.com.br",
            "https://sub.empresa.com.br/a:b": "sub.empresa.com.br",
            "www.com": "www.com",
            "café.com.br": "xn--caf-dma.com.br",
        }
        for raw, expected in valid_cases.items():
            with self.subTest(valid=raw):
                self.assertEqual(S.normalize_domain(raw), expected)

        # Entradas rejeitadas: vazias, espaços, controle, credenciais, esquemas não http(s), IPs, localhost/internos.
        invalid_cases = (
            None, "", "   ", "empresa .com.br", "empresa.com.br\n", "user:pass@empresa.com.br",
            "https://user@empresa.com.br", "ftp://empresa.com.br", "javascript:alert(1)", "mailto:a@b.com",
            "//empresa.com.br", "127.0.0.1", "http://192.168.0.1/admin", "http://[::1]/",
            "localhost", "app.localhost", "intranet.local", "db.internal", "rede.corp",
            "empresa.com.br.", "empresa.com.br:abc", "empresa.com.br:99999", "https://empresa.com.br:/",
            "apenasumrotulo", "empresa.com\\path",
        )
        for raw in invalid_cases:
            with self.subTest(invalid=raw):
                self.assertIsNone(S.normalize_domain(raw))

        # Webmails gratuitos (exatos, famílias wildcard e subdomínios).
        for wm in (
            "gmail.com", "mail.gmail.com", "googlemail.com", "outlook.com", "outlook.com.br",
            "hotmail.com", "hotmail.com.br", "live.com", "msn.com", "yahoo.com", "yahoo.com.br",
            "yahoo.co.uk", "mail.yahoo.com.br", "ymail.com", "icloud.com", "me.com", "mac.com",
            "proton.me", "protonmail.com", "pm.me", "uol.com.br", "bol.com.br", "terra.com.br",
            "ig.com.br", "globo.com", "globomail.com", "r7.com", "zipmail.com.br", "aol.com",
            "zoho.com", "gmx.de", "gmx.com", "fastmail.fm", "tutanota.de", "tuta.io",
        ):
            with self.subTest(webmail=wm):
                self.assertTrue(S.is_free_webmail_domain(wm))
        for corp in ("horizonte.com.br", "live.horizonte.com.br", "me.horizonte.com", "notgmail.com", "acme.io"):
            with self.subTest(not_webmail=corp):
                self.assertFalse(S.is_free_webmail_domain(corp))

        # Domínios genéricos de rede social ou perfil (incluindo subdomínios).
        for soc in (
            "linkedin.com", "br.linkedin.com", "instagram.com", "facebook.com", "m.facebook.com",
            "github.com", "gist.github.com", "x.com", "twitter.com", "youtube.com", "tiktok.com",
            "threads.net", "linktr.ee", "medium.com", "autor.substack.com", "notion.so", "time.notion.site",
        ):
            with self.subTest(social=soc):
                self.assertTrue(S.is_social_profile_domain(soc))
        for corp in ("horizonte.com.br", "mylinkedin.com", "xcorp.com"):
            with self.subTest(not_social=corp):
                self.assertFalse(S.is_social_profile_domain(corp))

        # Nome completo -> {firstName, lastName} e normalização de nome de empresa.
        self.assertEqual(S.split_full_name("Ana"), {"firstName": "Ana", "lastName": ""})
        self.assertEqual(S.split_full_name("Ana Silva"), {"firstName": "Ana", "lastName": "Silva"})
        self.assertEqual(S.split_full_name("  Ana   Maria   da Silva  "), {"firstName": "Ana", "lastName": "Maria da Silva"})
        self.assertEqual(S.normalize_company_name("  Café  São   Paulo  "), "cafe sao paulo")
        self.assertEqual(S.normalize_company_name("CAFÉ SÃO PAULO"), "cafe sao paulo")

    def test_dry_run_vs_apply_idempotency_and_repopulate_cleared_crm_field(self):
        f = Fake(people=[bare_person("p1", "ana@horizonte.com.br")])
        f.add_profile("ana@horizonte.com.br", name="Ana Maria Silva", role="Diretora de Dados", company="Horizonte")

        # 1) Simulação (padrão): conta sem escrever nada no Twenty nem no D1.
        dry, out_dry = run(f, apply=False)
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))
        self.assertEqual((dry["perfis_lidos"], dry["perfis_a_atualizar"], dry["empresas_a_criar"]), (1, 1, 1))
        self.assertIn("simulação", out_dry)
        prof_dry = f.profile_row("ana@horizonte.com.br")
        self.assertIsNone(prof_dry["crm_name"])
        self.assertIsNone(prof_dry["crm_role"])
        self.assertIsNone(prof_dry["crm_company_id"])
        self.assertIsNone(prof_dry["crm_synced_at"])
        self.assertEqual(f.companies, {})

        # 2) --apply: cria Company, atualiza Person e grava snapshots no D1.
        counts, out = run(f, apply=True)
        self.assertEqual((counts["perfis_a_atualizar"], counts["empresas_a_criar"]), (1, 1))
        self.assertIn("gravado", out)
        (comp,) = f.companies.values()
        self.assertEqual(comp["name"], "Horizonte")
        self.assertEqual(comp["domainName"], {
            "primaryLinkUrl": "https://horizonte.com.br",
            "primaryLinkLabel": "",
            "secondaryLinks": [],
        })
        p = f.people["p1"]
        self.assertEqual(p["name"], {"firstName": "Ana", "lastName": "Maria Silva"})
        self.assertEqual(p["jobTitle"], "Diretora de Dados")
        self.assertEqual(p["companyId"], comp["id"])
        prof = f.profile_row("ana@horizonte.com.br")
        self.assertEqual(prof["crm_name"], "Ana Maria Silva")
        self.assertEqual(prof["crm_role"], "Diretora de Dados")
        self.assertEqual(prof["crm_company_id"], comp["id"])
        self.assertRegex(prof["crm_synced_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")

        # 3) Segunda rodada sem mudanças: totalmente idempotente (zero escritas no Twenty e no D1).
        tw_before, d1_before = len(f.twenty_writes()), len(f.d1_writes())
        counts2, _ = run(f, apply=True)
        self.assertEqual(counts2["perfis_a_atualizar"], 0)
        self.assertEqual(counts2["perfis_sem_mudanca"], 1)
        self.assertEqual(len(f.twenty_writes()), tw_before)
        self.assertEqual(len(f.d1_writes()), d1_before)

        # 4) Se um campo no Twenty ficar vazio depois, a rodada seguinte volta a preenchê-lo.
        f.people["p1"]["jobTitle"] = ""
        counts3, _ = run(f, apply=True)
        self.assertEqual(counts3["perfis_a_atualizar"], 1)
        self.assertEqual(f.people["p1"]["jobTitle"], "Diretora de Dados")

    def test_target_person_zero_trashed_ambiguous_primary_and_additional_email(self):
        f = Fake(people=[
            # 0 ativas para ausente@acme.com.br (ex.: conta com heating_optout)
            # só na lixeira para lixeira@acme.com.br
            bare_person("p-lixo", "lixeira@acme.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
            # 2 ativas para ambigua@acme.com.br (uma principal, uma adicional)
            bare_person("p-amb-1", "ambigua@acme.com.br"),
            bare_person("p-amb-2", "outra@acme.com.br", extra=["AMBIGUA@acme.com.br"]),
            # 1 ativa por email principal + 1 na lixeira com mesmo email -> 1 ativa vence
            bare_person("p-ok-pri", "pri@gmail.com"),
            bare_person("p-ok-pri-lixo", "pri@gmail.com", deletedAt="2026-12-01T00:00:00.000Z"),
            # 1 ativa apenas por additionalEmails
            bare_person("p-ok-add", "principal@outro.com.br", extra=["Adicional@gmail.com"]),
        ])
        f.add_profile("ausente@acme.com.br", name="Sem Pessoa", company="Acme")
        f.add_profile("lixeira@acme.com.br", name="Na Lixeira", company="Acme")
        f.add_profile("ambigua@acme.com.br", name="Duas Pessoas", company="Acme")
        f.add_profile("pri@gmail.com", name="Carla", role="PM")
        f.add_profile("adicional@gmail.com", name="Daniel", role="Engenheiro")

        counts, _ = run(f, apply=True)
        self.assertEqual(counts["pessoa_ausente"], 2)
        self.assertEqual(counts["pessoa_ambigua"], 1)
        self.assertEqual(counts["perfis_a_atualizar"], 2)
        # Nenhuma Pessoa nova foi criada pelo sync de perfil.
        self.assertEqual(set(f.people), {"p-lixo", "p-amb-1", "p-amb-2", "p-ok-pri", "p-ok-pri-lixo", "p-ok-add"})
        # Lixeira e ambíguas intocadas; snapshots não gravados.
        self.assertEqual(f.people["p-lixo"]["name"], {"firstName": "", "lastName": ""})
        self.assertEqual(f.people["p-amb-1"]["name"], {"firstName": "", "lastName": ""})
        self.assertEqual(f.people["p-amb-2"]["name"], {"firstName": "", "lastName": ""})
        self.assertIsNone(f.profile_row("ausente@acme.com.br")["crm_synced_at"])
        self.assertIsNone(f.profile_row("ambigua@acme.com.br")["crm_synced_at"])
        # Nenhuma empresa criada para quem teve pessoa ausente/ambígua.
        self.assertEqual(f.companies, {})
        # Pessoas elegíveis atualizadas (principal e adicional).
        self.assertEqual(f.people["p-ok-pri"]["name"], {"firstName": "Carla", "lastName": ""})
        self.assertEqual(f.people["p-ok-pri"]["jobTitle"], "PM")
        self.assertEqual(f.people["p-ok-add"]["name"], {"firstName": "Daniel", "lastName": ""})
        self.assertEqual(f.people["p-ok-add"]["jobTitle"], "Engenheiro")

    def test_precedence_crm_vs_conta_edit_conflict_clear_and_no_orphan_company(self):
        c_manual = company("c-manual", "Manual CRM", "https://manual.com.br")
        f = Fake(
            people=[bare_person("p1", "ana@gmail.com")],
            companies=[c_manual],
        )
        # 1) Campos vazios no CRM são preenchidos.
        f.add_profile(
            "ana@gmail.com",
            name="Ana Silva",
            role="Gerente",
            company="Horizonte",
            company_website="horizonte.com.br",
            updated_at="2026-12-10T10:00:00.000Z",
        )
        counts1, _ = run(f, apply=True)
        self.assertEqual((counts1["perfis_a_atualizar"], counts1["conflito_perfil_crm"], counts1["empresas_a_criar"]), (1, 0, 1))
        c_horizonte = next(c for c in f.companies.values() if c["name"] == "Horizonte")
        self.assertEqual(f.people["p1"]["name"], {"firstName": "Ana", "lastName": "Silva"})
        self.assertEqual(f.people["p1"]["jobTitle"], "Gerente")
        self.assertEqual(f.people["p1"]["companyId"], c_horizonte["id"])

        # 2) Usuário edita em /conta/ (inclusive trocando de empresa) enquanto CRM continua igual ao snapshot -> atualiza.
        f.add_profile(
            "ana@gmail.com",
            name="Ana Paula Silva",
            role="Diretora",
            company="Nova Horizonte",
            company_website="novahorizonte.com.br",
            updated_at="2026-12-10T11:00:00.000Z",
        )
        counts2, _ = run(f, apply=True)
        self.assertEqual((counts2["perfis_a_atualizar"], counts2["conflito_perfil_crm"], counts2["empresas_a_criar"]), (1, 0, 1))
        c_nova_horizonte = next(c for c in f.companies.values() if c["name"] == "Nova Horizonte")
        self.assertEqual(f.people["p1"]["name"], {"firstName": "Ana", "lastName": "Paula Silva"})
        self.assertEqual(f.people["p1"]["jobTitle"], "Diretora")
        self.assertEqual(f.people["p1"]["companyId"], c_nova_horizonte["id"])
        self.assertEqual(f.profile_row("ana@gmail.com")["crm_name"], "Ana Paula Silva")
        self.assertEqual(f.profile_row("ana@gmail.com")["crm_role"], "Diretora")
        self.assertEqual(f.profile_row("ana@gmail.com")["crm_company_id"], c_nova_horizonte["id"])

        # 3) Edição manual no CRM em jobTitle e companyId; usuário edita todos em /conta/.
        #    CRM vence em jobTitle e companyId (sem criar Company órfã!), mas name sem conflito ainda atualiza!
        f.people["p1"]["jobTitle"] = "VP (editado CRM)"
        f.people["p1"]["companyId"] = "c-manual"
        f.add_profile(
            "ana@gmail.com",
            name="Ana Costa",
            role="CTO",
            company="Empresa Nova Orfa",
            company_website="orfa.com.br",
            updated_at="2026-12-10T12:00:00.000Z",
        )
        counts3, _ = run(f, apply=True)
        self.assertEqual(counts3["perfis_a_atualizar"], 1)
        self.assertEqual(counts3["conflito_perfil_crm"], 2)  # jobTitle e companyId
        self.assertEqual(counts3["empresas_a_criar"], 0)  # não cria Company órfã!
        self.assertEqual(f.people["p1"]["name"], {"firstName": "Ana", "lastName": "Costa"})
        self.assertEqual(f.people["p1"]["jobTitle"], "VP (editado CRM)")
        self.assertEqual(f.people["p1"]["companyId"], "c-manual")
        self.assertNotIn("Empresa Nova Orfa", [c["name"] for c in f.companies.values()])
        # Snapshot atualizado só em name; crm_role e crm_company_id mantêm o snapshot anterior.
        prof3 = f.profile_row("ana@gmail.com")
        self.assertEqual(prof3["crm_name"], "Ana Costa")
        self.assertEqual(prof3["crm_role"], "Diretora")
        self.assertEqual(prof3["crm_company_id"], c_nova_horizonte["id"])

        # 4) Usuário apaga todos os campos em /conta/ -> limpa só D1, NUNCA apaga no Twenty e preserva snapshots!
        f.add_profile(
            "ana@gmail.com",
            name=None,
            role=None,
            company=None,
            company_website=None,
            updated_at="2026-12-10T13:00:00.000Z",
        )
        tw_before = len(f.twenty_writes())
        counts4, _ = run(f, apply=True)
        self.assertEqual(len(f.twenty_writes()), tw_before)
        self.assertEqual(f.people["p1"]["name"], {"firstName": "Ana", "lastName": "Costa"})
        self.assertEqual(f.people["p1"]["jobTitle"], "VP (editado CRM)")
        self.assertEqual(f.people["p1"]["companyId"], "c-manual")
        prof4 = f.profile_row("ana@gmail.com")
        self.assertEqual(prof4["crm_name"], "Ana Costa")
        self.assertEqual(prof4["crm_role"], "Diretora")
        self.assertEqual(prof4["crm_company_id"], c_nova_horizonte["id"])

        # 5) Como crm_name foi preservado mesmo após apagar em /conta/, preencher novo nome volta a atualizar!
        f.add_profile("ana@gmail.com", name="Ana Beatriz", updated_at="2026-12-10T14:00:00.000Z")
        counts5, _ = run(f, apply=True)
        self.assertEqual(counts5["perfis_a_atualizar"], 1)
        self.assertEqual(f.people["p1"]["name"], {"firstName": "Ana", "lastName": "Beatriz"})
        self.assertEqual(f.profile_row("ana@gmail.com")["crm_name"], "Ana Beatriz")

    def test_already_matching_crm_value_skips_patch_and_backfills_snapshot(self):
        c1 = company("c1", "Horizonte", "https://horizonte.com.br")
        f = Fake(
            people=[bare_person("p1", "ana@horizonte.com.br", name={"firstName": "Ana", "lastName": "Silva"}, jobTitle="CTO", companyId="c1")],
            companies=[c1],
        )
        f.add_profile("ana@horizonte.com.br", name="Ana Silva", role="CTO", company="Horizonte")
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["perfis_a_atualizar"], counts["perfis_sem_mudanca"], counts["conflito_perfil_crm"]), (0, 1, 0))
        self.assertEqual(f.twenty_writes(), [])
        prof = f.profile_row("ana@horizonte.com.br")
        self.assertEqual((prof["crm_name"], prof["crm_role"], prof["crm_company_id"]), ("Ana Silva", "CTO", "c1"))
        self.assertIsNotNone(prof["crm_synced_at"])

    def test_company_website_vs_email_social_webmail_sem_dominio_and_sem_nome(self):
        c_exist = company("c-exist", "Existente SA", "https://existente.com.br")
        f = Fake(
            people=[
                bare_person("p-site", "p1@gmail.com"),
                bare_person("p-soc", "p2@alpha.com.br"),
                bare_person("p-sem-dom", "p3@uol.com.br"),
                bare_person("p-soc-gmail", "p4@gmail.com"),
                bare_person("p-sem-nome", "p5@beta.com.br"),
                bare_person("p-sem-nome-match", "p6@existente.com.br"),
            ],
            companies=[c_exist],
        )
        # 1) Email pessoal + company_website válido -> cria e vincula.
        f.add_profile("p1@gmail.com", company="Gamma Ltda", company_website="https://www.Gamma.com.br/sobre")
        # 2) company_website de rede social -> ignora e cai no domínio do email (alpha.com.br).
        f.add_profile("p2@alpha.com.br", company="Alpha Tech", company_website="https://br.linkedin.com/company/alpha")
        # 3) Email pessoal + site vazio + empresa preenchida -> empresa_sem_dominio, não cria.
        f.add_profile("p3@uol.com.br", company="Sem Site Ltda")
        # 4) Email pessoal + site de rede social + empresa preenchida -> empresa_sem_dominio, não cria.
        f.add_profile("p4@gmail.com", company="So Instagram", company_website="https://instagram.com/soinsta")
        # 5) Domínio corporativo + empresa vazia + sem Company no Twenty -> empresa_sem_nome, não cria.
        f.add_profile("p5@beta.com.br", name="Bruno")
        # 6) Domínio corporativo + empresa vazia + Company com domínio já existe -> vincula!
        f.add_profile("p6@existente.com.br", name="Clara")

        counts, _ = run(f, apply=True)
        self.assertEqual(counts["empresas_a_criar"], 2)
        self.assertEqual(counts["empresa_sem_dominio"], 2)
        self.assertEqual(counts["empresa_sem_nome"], 1)

        by_name = {c["name"]: c for c in f.companies.values()}
        self.assertEqual(set(by_name), {"Existente SA", "Gamma Ltda", "Alpha Tech"})
        self.assertEqual(by_name["Gamma Ltda"]["domainName"]["primaryLinkUrl"], "https://gamma.com.br")
        self.assertEqual(by_name["Alpha Tech"]["domainName"]["primaryLinkUrl"], "https://alpha.com.br")
        self.assertEqual(f.people["p-site"]["companyId"], by_name["Gamma Ltda"]["id"])
        self.assertEqual(f.people["p-soc"]["companyId"], by_name["Alpha Tech"]["id"])
        self.assertIsNone(f.people["p-sem-dom"]["companyId"])
        self.assertIsNone(f.people["p-soc-gmail"]["companyId"])
        self.assertIsNone(f.people["p-sem-nome"]["companyId"])
        self.assertEqual(f.people["p-sem-nome-match"]["companyId"], "c-exist")

    def test_company_match_by_domain_normalization_tie_breaker_and_pagination(self):
        # Match normalizado e empate pré-existente: vence a mais antiga por createdAt (com ms), depois id.
        companies = [
            company("c-new", "Horizonte Nova", "https://www.Horizonte.com.br/sobre", created="2026-01-01T00:00:00.900Z"),
            company("c-old-b", "Horizonte Antiga B", "http://horizonte.com.br/", created="2026-01-01T00:00:00.100Z"),
            company("c-old-a", "Horizonte Antiga A", "horizonte.com.br:443/contato", created="2026-01-01T00:00:00.100Z"),
        ]
        # Mais 210 empresas extras para forçar paginação de /rest/companies (PAGE = 200).
        for i in range(210):
            companies.append(company(f"c-pad-{i:04d}", f"Extra {i}", f"https://extra{i}.com.br"))
        f = Fake(people=[bare_person("p1", "sigilo@gmail.com")], companies=companies)
        f.add_profile("sigilo@gmail.com", name="Pessoa Secreta", company="Qualquer", company_website="horizonte.com.br")

        counts, out = run(f, apply=True)
        self.assertEqual(counts["empresas_a_criar"], 0)
        self.assertEqual(counts["empresa_empate_dominio"], 1)
        self.assertEqual(f.people["p1"]["companyId"], "c-old-a")  # mesma createdAt mais antiga -> menor id
        self.assertIn(S.EMPATE_DOMINIO_AVISO, out)
        # Privacidade: nenhum email, nome de pessoa ou empresa/domínio aparece no log.
        for secret in ("sigilo", "Pessoa Secreta", "Horizonte", "horizonte.com.br"):
            self.assertNotIn(secret, out)
        comp_gets = [q for m, p, _, q in f.calls if m == "GET" and p == "/rest/companies"]
        self.assertEqual(len(comp_gets), 2)  # 213 empresas -> 2 páginas

    def test_company_match_by_name_fills_domain_preserving_secondary_links_and_handles_conflict(self):
        sec = [{"url": "https://blog.cafe.com.br", "label": "Blog"}]
        f = Fake(
            people=[
                bare_person("p-fill", "ana@cafe.com.br"),
                bare_person("p-conf", "bruno@outramarca.com.br"),
                bare_person("p-tie", "carla@dupla.com.br"),
            ],
            companies=[
                # Sem domínio, mas com primaryLinkLabel e secondaryLinks que devem ser preservados!
                company("c-cafe", "Café São Paulo", "", label="Site oficial", secondary=sec, created="2026-01-02T00:00:00.000Z"),
                # Já tem OUTRO domínio preenchido -> conflito de domínio, não pode duplicar nome!
                company("c-conf", "Alfa Soluções", "https://alfasolucoes.com.br", created="2026-01-01T00:00:00.000Z"),
                # Empate pré-existente por nome sem domínio -> vence mais antiga.
                company("c-dup-new", "Dupla Tech", "", created="2026-02-01T00:00:00.000Z"),
                company("c-dup-old", "dupla tech", "", created="2026-01-01T00:00:00.000Z"),
            ],
        )
        f.add_profile("ana@cafe.com.br", company="  CAFE   sao paulo ")
        f.add_profile("bruno@outramarca.com.br", company="alfa solucoes")
        f.add_profile("carla@dupla.com.br", company="Dupla Tech")

        counts, out = run(f, apply=True)
        self.assertEqual(counts["empresas_a_criar"], 0)
        self.assertEqual(counts["empresas_a_atualizar"], 2)
        self.assertEqual(counts["empresa_conflito_dominio"], 1)
        self.assertEqual(counts["empresa_empate_nome"], 1)
        self.assertIn(S.EMPATE_NOME_AVISO, out)

        # Café São Paulo recebeu domainName preservando primaryLinkLabel e secondaryLinks.
        self.assertEqual(f.people["p-fill"]["companyId"], "c-cafe")
        self.assertEqual(f.companies["c-cafe"]["domainName"], {
            "primaryLinkUrl": "https://cafe.com.br",
            "primaryLinkLabel": "Site oficial",
            "secondaryLinks": sec,
        })
        # Alfa Soluções NÃO foi duplicada nem alterada; Bruno não foi vinculado.
        self.assertEqual([c["id"] for c in f.companies.values() if S.normalize_company_name(c["name"]) == "alfa solucoes"], ["c-conf"])
        self.assertEqual(f.companies["c-conf"]["domainName"]["primaryLinkUrl"], "https://alfasolucoes.com.br")
        self.assertIsNone(f.people["p-conf"]["companyId"])
        # Empate por nome vinculou a mais antiga e preencheu o domínio dela.
        self.assertEqual(f.people["p-tie"]["companyId"], "c-dup-old")
        self.assertEqual(f.companies["c-dup-old"]["domainName"]["primaryLinkUrl"], "https://dupla.com.br")
        self.assertEqual(f.companies["c-dup-new"]["domainName"]["primaryLinkUrl"], "")

    def test_company_in_trash_by_domain_or_name_never_recreates_but_active_wins(self):
        f = Fake(
            people=[
                bare_person("p-lixo-dom", "a@lixo-dom.com.br"),
                bare_person("p-lixo-nome", "b@novo-dom.com.br"),
                bare_person("p-ativa-vence", "c@ativa-e-lixo.com.br"),
            ],
            companies=[
                company("c-trash-dom", "Qualquer", "https://lixo-dom.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-trash-name", "Empresa Apagada", "https://antigo.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-trash-dup", "Ativa e Lixo", "https://ativa-e-lixo.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-active-dup", "Ativa e Lixo", "https://ativa-e-lixo.com.br"),
            ],
        )
        f.add_profile("a@lixo-dom.com.br", company="Lixo Dom")
        f.add_profile("b@novo-dom.com.br", company="empresa apagada")
        f.add_profile("c@ativa-e-lixo.com.br", company="Ativa e Lixo")

        counts, _ = run(f, apply=True)
        self.assertEqual(counts["empresas_a_criar"], 0)
        self.assertEqual(counts["empresa_na_lixeira"], 2)
        self.assertIsNone(f.people["p-lixo-dom"]["companyId"])
        self.assertIsNone(f.people["p-lixo-nome"]["companyId"])
        self.assertEqual(f.people["p-ativa-vence"]["companyId"], "c-active-dup")

    def test_trashed_domain_falls_through_to_active_company_name_match_without_setting_domain(self):
        # Épico #296 (item 8): domínio só na lixeira não bloqueia o match por nome de Company ativa, nunca grava
        # o domínio da lixeira na Company ativa (evita 400 de unicidade) e nunca cria Company nova.
        f = Fake(
            people=[
                bare_person("p-match-1", "ana@acme.com.br"),
                bare_person("p-match-2", "bruno@acme.com.br"),
                bare_person("p-sem-ativa", "carla@sem-ativa.com.br"),
                bare_person("p-conflito", "diego@lixo-conf.com.br"),
                bare_person("p-empate", "elena@dupla-lixo.com.br"),
                bare_person("p-manual", "fabio@manual-lixo.com.br", companyId="c-manual"),
                bare_person("p-sem-nome", "gabi@so-dom-lixo.com.br"),
            ],
            companies=[
                # 1) Domínio na lixeira + Company ativa com mesmo nome e sem domínio -> vincula sem gravar domainName.
                company("c-trash-acme", "Acme Antiga", "https://acme.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-active-acme", "Acme Brasil", ""),
                # 2) Domínio na lixeira + sem Company ativa com o mesmo nome -> empresa_na_lixeira, não cria.
                company("c-trash-sem", "Outra", "https://sem-ativa.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                # 3) Domínio na lixeira + Company ativa com mesmo nome e outro domínio -> empresa_conflito_dominio.
                company("c-trash-conf", "Qualquer", "https://lixo-conf.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-active-conf", "Beta Tech", "https://beta-oficial.com.br"),
                # 4) Domínio na lixeira + empate por nome em 2 Companies ativas sem domínio -> vincula mais antiga.
                company("c-trash-tie", "Dupla Antiga", "https://dupla-lixo.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-tie-new", "Dupla Lixo", "", created="2026-02-01T00:00:00.000Z"),
                company("c-tie-old", "dupla lixo", "", created="2026-01-01T00:00:00.000Z"),
                # 5) Domínio na lixeira + Company ativa sem domínio, mas Person tem companyId manual no CRM.
                company("c-manual", "Manual CRM", "https://manual.com.br"),
                company("c-trash-man", "Manual Lixo", "https://manual-lixo.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-active-man", "Manual Alvo", ""),
                # 6) Domínio na lixeira + perfil sem nome da empresa -> empresa_na_lixeira (não empresa_sem_nome).
                company("c-trash-so-dom", "So Dom", "https://so-dom-lixo.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
            ],
        )
        f.add_profile("ana@acme.com.br", company="  acme   brasil ", updated_at="2026-12-10T10:00:00.000Z")
        f.add_profile("bruno@acme.com.br", company="ACME BRASIL", updated_at="2026-12-10T10:01:00.000Z")
        f.add_profile("carla@sem-ativa.com.br", company="Nova Sem Ativa", updated_at="2026-12-10T10:02:00.000Z")
        f.add_profile("diego@lixo-conf.com.br", company="beta tech", updated_at="2026-12-10T10:03:00.000Z")
        f.add_profile("elena@dupla-lixo.com.br", company="Dupla Lixo", updated_at="2026-12-10T10:04:00.000Z")
        f.add_profile("fabio@manual-lixo.com.br", company="Manual Alvo", updated_at="2026-12-10T10:05:00.000Z")
        f.add_profile("gabi@so-dom-lixo.com.br", name="Gabi Silva", updated_at="2026-12-10T10:06:00.000Z")

        # Dry-run: zero writes e paridade exata com --apply.
        dry, _ = run(f, apply=False)
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))
        self.assertEqual(
            (dry["empresas_a_criar"], dry["empresas_a_atualizar"], dry["empresa_na_lixeira"],
             dry["empresa_conflito_dominio"], dry["empresa_empate_nome"], dry["empresa_sem_nome"],
             dry["conflito_perfil_crm"], dry["perfis_a_atualizar"]),
            (0, 0, 2, 1, 1, 0, 1, 4),
        )

        # Apply: vincula Companies ativas sem dar POST nem PATCH em nenhuma Company.
        counts, out = run(f, apply=True)
        for k in (
            "empresas_a_criar", "empresas_a_atualizar", "empresa_na_lixeira",
            "empresa_conflito_dominio", "empresa_empate_nome", "empresa_sem_nome",
            "conflito_perfil_crm", "perfis_a_atualizar",
        ):
            self.assertEqual(counts[k], dry[k], f"divergência dry-run vs --apply em {k}")
        self.assertIn(S.EMPATE_NOME_AVISO, out)
        self.assertEqual([c for c in f.twenty_writes() if c[1].startswith("/rest/companies")], [])

        # Caso 1: ana e bruno vinculados a c-active-acme, sem preencher o domínio da lixeira!
        self.assertEqual(f.people["p-match-1"]["companyId"], "c-active-acme")
        self.assertEqual(f.people["p-match-2"]["companyId"], "c-active-acme")
        self.assertEqual(f.companies["c-active-acme"]["domainName"]["primaryLinkUrl"], "")
        self.assertEqual(f.profile_row("ana@acme.com.br")["crm_company_id"], "c-active-acme")
        self.assertIsNotNone(f.profile_row("ana@acme.com.br")["crm_synced_at"])
        self.assertEqual(f.profile_row("bruno@acme.com.br")["crm_company_id"], "c-active-acme")
        self.assertIsNotNone(f.profile_row("bruno@acme.com.br")["crm_synced_at"])
        # Caso 2: sem Company ativa com o mesmo nome -> não vincula nem cria.
        self.assertIsNone(f.people["p-sem-ativa"]["companyId"])
        self.assertIsNone(f.profile_row("carla@sem-ativa.com.br")["crm_synced_at"])
        # Caso 3: Company ativa com mesmo nome e outro domínio -> não vincula nem cria.
        self.assertIsNone(f.people["p-conflito"]["companyId"])
        self.assertEqual(f.companies["c-active-conf"]["domainName"]["primaryLinkUrl"], "https://beta-oficial.com.br")
        self.assertIsNone(f.profile_row("diego@lixo-conf.com.br")["crm_synced_at"])
        # Caso 4: empate por nome -> vincula a mais antiga sem gravar domínio da lixeira.
        self.assertEqual(f.people["p-empate"]["companyId"], "c-tie-old")
        self.assertEqual(f.companies["c-tie-old"]["domainName"]["primaryLinkUrl"], "")
        # Caso 5: companyId manual no CRM preservado.
        self.assertEqual(f.people["p-manual"]["companyId"], "c-manual")
        # Caso 6: sem nome -> atualizou name mas não criou nem vinculou empresa.
        self.assertEqual(f.people["p-sem-nome"]["name"], {"firstName": "Gabi", "lastName": "Silva"})
        self.assertIsNone(f.people["p-sem-nome"]["companyId"])

        # Segunda rodada: ana e bruno já vinculados à c-active-acme -> zero escritas no Twenty!
        n_writes = len(f.twenty_writes())
        f.db.execute("UPDATE user_profiles SET updated_at = ? WHERE email = ?", ("2026-12-10T11:00:00.000Z", "ana@acme.com.br"))
        f.db.commit()
        counts2, _ = run(f, apply=True)
        self.assertEqual(counts2["empresas_a_atualizar"], 0)
        self.assertEqual(len(f.twenty_writes()), n_writes)

    def test_trashed_domain_name_match_fresh_reread_aborts_on_concurrent_changes_and_malformed_200(self):
        # Na releitura fresca de Company casada por nome quando o domínio está na lixeira, mudanças concorrentes
        # (lixeira, 404, outro domínio ou renomeação) abortam o vínculo; 200 malformado falha fechado.
        f = Fake(
            people=[
                bare_person("p-trash", "a@dom-a.com.br"),
                bare_person("p-404", "b@dom-b.com.br"),
                bare_person("p-conf", "c@dom-c.com.br"),
                bare_person("p-rename", "d@dom-d.com.br"),
            ],
            companies=[
                company("c-t-a", "A Lixo", "https://dom-a.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-a", "Empresa A", ""),
                company("c-t-b", "B Lixo", "https://dom-b.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-b", "Empresa B", ""),
                company("c-t-c", "C Lixo", "https://dom-c.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-c", "Empresa C", ""),
                company("c-t-d", "D Lixo", "https://dom-d.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-d", "Empresa D", ""),
            ],
        )
        f.add_profile("a@dom-a.com.br", company="Empresa A", updated_at="2026-12-10T10:00:00.000Z")
        f.add_profile("b@dom-b.com.br", company="Empresa B", updated_at="2026-12-10T10:01:00.000Z")
        f.add_profile("c@dom-c.com.br", company="Empresa C", updated_at="2026-12-10T10:02:00.000Z")
        f.add_profile("d@dom-d.com.br", company="Empresa D", updated_at="2026-12-10T10:03:00.000Z")

        state = {"people_gets": 0, "mutated": False}

        def mutate_companies(method, path, data):
            if method == "GET" and path == "/rest/people":
                state["people_gets"] += 1
                if not state["mutated"] and state["people_gets"] == 2:
                    state["mutated"] = True
                    f.companies["c-a"]["deletedAt"] = "2026-12-10T10:05:00.000Z"
                    del f.companies["c-b"]
                    f.companies["c-c"]["domainName"]["primaryLinkUrl"] = "https://outro-c.com.br"
                    f.companies["c-d"]["name"] = "Outro Nome D"
            return None

        f.fail = mutate_companies
        counts, _ = run(f, apply=True)
        self.assertEqual(counts["empresa_na_lixeira"], 1)
        self.assertEqual(counts["empresa_ausente"], 1)
        self.assertEqual(counts["empresa_conflito_dominio"], 2)
        self.assertEqual(counts["perfis_a_atualizar"], 0)
        self.assertEqual(f.twenty_writes(), [])
        for pid in ("p-trash", "p-404", "p-conf", "p-rename"):
            self.assertIsNone(f.people[pid]["companyId"], pid)

        # 200 malformado na releitura da Company falha fechado sem escrever nada.
        g = Fake(
            people=[bare_person("p1", "ana@acme.com.br")],
            companies=[
                company("c-trash", "Acme Velha", "https://acme.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-active", "Acme", ""),
            ],
            fail=lambda m, p, d: (200, {"data": {"company": None}}) if m == "GET" and p == "/rest/companies/c-active" else None,
        )
        g.add_profile("ana@acme.com.br", company="Acme")
        with self.assertRaisesRegex(S.SyncError, "leitura de company inválida"):
            run(g, apply=True)
        self.assertEqual((g.twenty_writes(), g.d1_writes()), ([], []))

    def test_trashed_domain_name_tie_falls_back_to_next_active_candidate_on_concurrent_invalidation(self):
        # Achado P2 (Kimi): com domínio na lixeira e 2 Companies ativas com mesmo nome e sem domínio,
        # se a mais antiga for invalidada antes da releitura fresca (lixeira, 404, renomeada ou outro domínio),
        # reavalia e relê a próxima ativa elegível antes de vincular; só conta empresa_na_lixeira se nenhuma restar.
        for mode in ("trash", "404", "rename", "other_domain"):
            with self.subTest(invalidation=mode):
                f = Fake(
                    people=[bare_person("p1", "ana@dupla.com.br")],
                    companies=[
                        company("c-trash-dom", "Dupla Antiga", "https://dupla.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                        company("c-old", "Dupla Tech", "", created="2026-01-01T00:00:00.000Z"),
                        company("c-new", "dupla tech", "", created="2026-02-01T00:00:00.000Z"),
                    ],
                )
                f.add_profile("ana@dupla.com.br", company="Dupla Tech", updated_at="2026-12-10T10:00:00.000Z")
                st = {"people_gets": 0, "mutated": False}

                def mutate_first(method, path, data, m=mode, s=st, fake=f):
                    if method == "GET" and path == "/rest/people":
                        s["people_gets"] += 1
                        if not s["mutated"] and s["people_gets"] == 2:
                            s["mutated"] = True
                            if m == "trash":
                                fake.companies["c-old"]["deletedAt"] = "2026-12-10T10:05:00.000Z"
                            elif m == "404":
                                del fake.companies["c-old"]
                            elif m == "rename":
                                fake.companies["c-old"]["name"] = "Outro Nome"
                            elif m == "other_domain":
                                fake.companies["c-old"]["domainName"]["primaryLinkUrl"] = "https://outra-dupla.com.br"
                    return None

                f.fail = mutate_first
                counts, _ = run(f, apply=True)
                self.assertEqual(counts["empresa_na_lixeira"], 0)
                self.assertEqual(counts["empresa_ausente"], 0)
                self.assertEqual(counts["empresa_conflito_dominio"], 0)
                self.assertEqual(counts["empresas_a_criar"], 0)
                self.assertEqual(counts["empresas_a_atualizar"], 0)
                self.assertEqual(counts["perfis_a_atualizar"], 1)
                self.assertEqual(f.people["p1"]["companyId"], "c-new")
                self.assertEqual(f.companies["c-new"]["domainName"]["primaryLinkUrl"], "")
                self.assertEqual(f.profile_row("ana@dupla.com.br")["crm_company_id"], "c-new")
                self.assertIsNotNone(f.profile_row("ana@dupla.com.br")["crm_synced_at"])
                # Ambas foram relidas frescas em ordem antes do PATCH na Person, sem nenhum POST/PATCH em Company.
                comp_reads = [p for m_c, p, _, _ in f.calls if m_c == "GET" and p.startswith("/rest/companies/")]
                self.assertEqual(comp_reads, ["/rest/companies/c-old", "/rest/companies/c-new"])
                self.assertEqual([w for w in f.twenty_writes() if w[1].startswith("/rest/companies")], [])

        # Caso onde AMBAS as candidatas ativas vão para a lixeira antes da releitura -> empresa_na_lixeira == 1,
        # companyId == None, zero Companies criadas e zero PATCH na Person.
        g = Fake(
            people=[bare_person("p1", "ana@dupla.com.br")],
            companies=[
                company("c-trash-dom", "Dupla Antiga", "https://dupla.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-old", "Dupla Tech", "", created="2026-01-01T00:00:00.000Z"),
                company("c-new", "dupla tech", "", created="2026-02-01T00:00:00.000Z"),
            ],
        )
        g.add_profile("ana@dupla.com.br", company="Dupla Tech", updated_at="2026-12-10T10:00:00.000Z")
        st_both = {"people_gets": 0, "mutated": False}

        def trash_both(method, path, data):
            if method == "GET" and path == "/rest/people":
                st_both["people_gets"] += 1
                if not st_both["mutated"] and st_both["people_gets"] == 2:
                    st_both["mutated"] = True
                    g.companies["c-old"]["deletedAt"] = "2026-12-10T10:05:00.000Z"
                    g.companies["c-new"]["deletedAt"] = "2026-12-10T10:05:01.000Z"
            return None

        g.fail = trash_both
        counts_both, _ = run(g, apply=True)
        self.assertEqual(counts_both["empresa_na_lixeira"], 1)
        self.assertEqual(counts_both["empresa_empate_nome"], 0)
        self.assertEqual(counts_both["empresas_a_criar"], 0)
        self.assertEqual(counts_both["perfis_a_atualizar"], 0)
        self.assertIsNone(g.people["p1"]["companyId"])
        self.assertEqual(g.twenty_writes(), [])
        self.assertIsNone(g.profile_row("ana@dupla.com.br")["crm_synced_at"])

        # Releitura da segunda candidata com HTTP 200 malformado falha fechado sem vincular nem gravar nada.
        h = Fake(
            people=[bare_person("p1", "ana@dupla.com.br")],
            companies=[
                company("c-trash-dom", "Dupla Antiga", "https://dupla.com.br", deletedAt="2026-12-01T00:00:00.000Z"),
                company("c-old", "Dupla Tech", "", created="2026-01-01T00:00:00.000Z"),
                company("c-new", "dupla tech", "", created="2026-02-01T00:00:00.000Z"),
            ],
        )
        h.add_profile("ana@dupla.com.br", company="Dupla Tech", updated_at="2026-12-10T10:00:00.000Z")
        st_bad = {"people_gets": 0, "mutated": False}

        def trash_first_malform_second(method, path, data):
            if method == "GET" and path == "/rest/people":
                st_bad["people_gets"] += 1
                if not st_bad["mutated"] and st_bad["people_gets"] == 2:
                    st_bad["mutated"] = True
                    h.companies["c-old"]["deletedAt"] = "2026-12-10T10:05:00.000Z"
            if method == "GET" and path == "/rest/companies/c-new":
                return 200, {"data": {"company": None}}
            return None

        h.fail = trash_first_malform_second
        with self.assertRaisesRegex(S.SyncError, "leitura de company inválida"):
            run(h, apply=True)
        self.assertIsNone(h.people["p1"]["companyId"])
        self.assertEqual((h.twenty_writes(), h.d1_writes()), ([], []))

    def test_two_users_same_company_in_same_run_reuse_company_without_duplicates(self):
        f = Fake(
            people=[
                bare_person("p1", "ana@novaco.com.br"),
                bare_person("p2", "bruno@novaco.com.br"),
                bare_person("p3", "carla@outrodom.com.br"),
                bare_person("p4", "diego@existente.com.br"),
                bare_person("p5", "elena@existente.com.br"),
            ],
            companies=[
                company("c-sem-dom", "Existente Co", ""),
            ],
        )
        f.add_profile("ana@novaco.com.br", company="NovaCo", updated_at="2026-12-10T10:00:00.000Z")
        f.add_profile("bruno@novaco.com.br", company="NovaCo", updated_at="2026-12-10T10:01:00.000Z")
        # Carla tem o mesmo nome "NovaCo", mas outro domínio -> não deve duplicar!
        f.add_profile("carla@outrodom.com.br", company="novaco", updated_at="2026-12-10T10:02:00.000Z")
        # Diego e Elena casam com "Existente Co" sem domínio -> apenas 1 PATCH de domainName!
        f.add_profile("diego@existente.com.br", company="Existente Co", updated_at="2026-12-10T10:03:00.000Z")
        f.add_profile("elena@existente.com.br", company="Existente Co", updated_at="2026-12-10T10:04:00.000Z")

        # Dry-run já dedupa na simulação: 1 empresa a criar e 1 a atualizar!
        dry, _ = run(f, apply=False)
        self.assertEqual((dry["empresas_a_criar"], dry["empresas_a_atualizar"], dry["empresa_conflito_dominio"]), (1, 1, 1))
        self.assertEqual(f.twenty_writes(), [])

        # --apply: cria 1 vez, atualiza domainName 1 vez e vincula todos os elegíveis.
        counts, _ = run(f, apply=True)
        self.assertEqual((counts["empresas_a_criar"], counts["empresas_a_atualizar"], counts["empresa_conflito_dominio"]), (1, 1, 1))
        post_comps = [c for c in f.calls if c[0] == "POST" and c[1] == "/rest/companies"]
        patch_comps = [c for c in f.calls if c[0] == "PATCH" and c[1].startswith("/rest/companies/")]
        self.assertEqual(len(post_comps), 1)
        self.assertEqual(len(patch_comps), 1)
        novaco = next(c for c in f.companies.values() if c["name"] == "NovaCo")
        self.assertEqual(f.people["p1"]["companyId"], novaco["id"])
        self.assertEqual(f.people["p2"]["companyId"], novaco["id"])
        self.assertIsNone(f.people["p3"]["companyId"])
        self.assertEqual(f.people["p4"]["companyId"], "c-sem-dom")
        self.assertEqual(f.people["p5"]["companyId"], "c-sem-dom")

    def test_site_login_and_profile_in_same_apply_run_sync_together(self):
        # Paridade dry-run vs --apply quando conversões criam Pessoas e perfis chegam juntos:
        # 1) site_login + perfil com empresa nova;
        # 2) site_login + perfil sem empresa (email pessoal);
        # 3) site_login + perfil sem empresa (email corporativo -> empresa_sem_nome);
        # 4) material_request não comprovado + perfil (não cria Pessoa -> pessoa_ausente).
        f = Fake(schema=True)
        f.add(1, "nova@horizonte.com.br", action="site_login", material=None, interests=())
        f.add(2, "pessoal@gmail.com", action="site_login", material=None, interests=())
        f.add(3, "corp@semnome.com.br", action="site_login", material=None, interests=())
        f.add(4, "pedido@pendente.com.br", action="material_request", material="planilha-custos-ia")
        f.add_profile("nova@horizonte.com.br", name="Fernanda Lima", role="Head de IA", company="Horizonte", updated_at="2026-12-10T10:00:00.000Z")
        f.add_profile("pessoal@gmail.com", name="Gabriel Costa", role="PM", updated_at="2026-12-10T10:01:00.000Z")
        f.add_profile("corp@semnome.com.br", name="Helena Reis", updated_at="2026-12-10T10:02:00.000Z")
        f.add_profile("pedido@pendente.com.br", name="Igor Dias", company="Pendente", updated_at="2026-12-10T10:03:00.000Z")

        # Dry-run: simula Pessoas planejadas pela etapa de conversões sem nenhuma escrita nem GET com id virtual.
        dry, _ = run(f, apply=False)
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))
        self.assertEqual([p for _, p, _, _ in f.calls if "__dry_" in p], [])
        self.assertEqual(
            (dry["pessoas_a_criar"], dry["conversoes_a_criar"], dry["pessoa_ausente"], dry["pessoa_ambigua"],
             dry["perfis_a_atualizar"], dry["perfis_sem_mudanca"], dry["empresas_a_criar"], dry["empresa_sem_nome"]),
            (3, 3, 1, 0, 3, 0, 1, 1),
        )

        # --apply: produz exatamente as mesmas contagens que o dry-run e grava tudo no Twenty e no D1.
        counts, _ = run(f, apply=True)
        for k in (
            "pessoas_a_criar", "conversoes_a_criar", "pessoa_ausente", "pessoa_ambigua",
            "perfis_a_atualizar", "perfis_sem_mudanca", "empresas_a_criar", "empresa_sem_nome",
        ):
            self.assertEqual(counts[k], dry[k], f"divergência dry-run vs --apply em {k}")
        by_email = {p["emails"]["primaryEmail"]: p for p in f.people.values()}
        (comp,) = f.companies.values()
        self.assertEqual(by_email["nova@horizonte.com.br"]["name"], {"firstName": "Fernanda", "lastName": "Lima"})
        self.assertEqual(by_email["nova@horizonte.com.br"]["jobTitle"], "Head de IA")
        self.assertEqual(by_email["nova@horizonte.com.br"]["companyId"], comp["id"])
        self.assertEqual(by_email["pessoal@gmail.com"]["name"], {"firstName": "Gabriel", "lastName": "Costa"})
        self.assertEqual(by_email["pessoal@gmail.com"]["jobTitle"], "PM")
        self.assertIsNone(by_email["pessoal@gmail.com"].get("companyId"))
        self.assertEqual(by_email["corp@semnome.com.br"]["name"], {"firstName": "Helena", "lastName": "Reis"})
        self.assertNotIn("pedido@pendente.com.br", by_email)
        self.assertEqual(f.profile_row("nova@horizonte.com.br")["crm_company_id"], comp["id"])
        self.assertIsNone(f.profile_row("pedido@pendente.com.br")["crm_synced_at"])

    def test_companies_read_failure_writes_nothing_and_output_never_leaks_pii(self):
        f = Fake(
            people=[bare_person("p1", "confidencial@horizonte.com.br")],
            fail=lambda m, p, d: (500, {"errors": [{"message": "erro com confidencial@horizonte.com.br"}]})
            if m == "GET" and p == "/rest/companies" else None,
        )
        f.add_profile("confidencial@horizonte.com.br", name="Maria Confidencial", role="CEO", company="Horizonte")
        with self.assertRaises(S.SyncError) as cm:
            run(f, apply=True)
        self.assertNotIn("confidencial", str(cm.exception).lower())
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))
        self.assertIsNone(f.profile_row("confidencial@horizonte.com.br")["crm_synced_at"])

    def test_concurrent_profile_edit_preserves_pending_sync_timestamp(self):
        # Se o usuário editar /conta/ entre o SELECT inicial e o UPDATE final do snapshot, os snapshots gravam o que foi
        # enviado ao Twenty, mas crm_synced_at não avança sobre o novo updated_at para reprocessar na próxima rodada.
        state = {"bumped": False}
        f = Fake(people=[bare_person("p1", "ana@gmail.com")])
        f.add_profile("ana@gmail.com", name="Ana Um", role="PM", updated_at="2026-12-10T10:00:00.000Z")

        def bump_on_patch(method, path, data):
            if not state["bumped"] and method == "PATCH" and path == "/rest/people/p1":
                state["bumped"] = True
                f.db.execute(
                    "UPDATE user_profiles SET name = ?, updated_at = ? WHERE email = ?",
                    ("Ana Dois", "2026-12-10T10:05:00.000Z", "ana@gmail.com"),
                )
                f.db.commit()
            return None

        f.fail = bump_on_patch
        run(f, apply=True)
        prof = f.profile_row("ana@gmail.com")
        self.assertEqual(prof["crm_name"], "Ana Um")
        self.assertIsNone(prof["crm_synced_at"])  # não avançou sobre o novo updated_at!

        # Próxima rodada pega "Ana Dois" e atualiza (sem falso conflito, pois crm_name == "Ana Um"!).
        counts2, _ = run(f, apply=True)
        self.assertEqual((counts2["perfis_a_atualizar"], counts2["conflito_perfil_crm"]), (1, 0))
        self.assertEqual(f.people["p1"]["name"], {"firstName": "Ana", "lastName": "Dois"})
        prof2 = f.profile_row("ana@gmail.com")
        self.assertEqual(prof2["crm_name"], "Ana Dois")
        self.assertIsNotNone(prof2["crm_synced_at"])

    def test_malformed_profile_row_from_d1_is_counted_and_skipped(self):
        # Validação defensiva contra linha adulterada vinda do D1.
        self.assertIsNone(S.parse_profile_row({"email": "invalido", "updated_at": "2026-12-10T10:00:00.000Z"}))
        self.assertIsNone(S.parse_profile_row({"email": "a@b.com", "updated_at": "ontem"}))
        self.assertIsNone(S.parse_profile_row({"email": "a@b.com", "updated_at": "2026-12-10T10:00:00.000Z", "name": "x" * 201}))
        self.assertIsNone(S.parse_profile_row({"email": "a@b.com", "updated_at": "2026-12-10T10:00:00.000Z", "company_website": "x" * 256}))
        self.assertIsNone(S.parse_profile_row({"email": "a@b.com", "updated_at": "2026-12-10T10:00:00.000Z", "company_website": "horizonte.com.br\n"}))
        ok = S.parse_profile_row({
            "email": "ana@horizonte.com.br",
            "name": "  Ana\tSilva  ",
            "role": "CTO\x00",
            "company": " Horizonte ",
            "company_website": " https://horizonte.com.br ",
            "updated_at": "2026-12-10T10:00:00.000Z",
            "crm_name": None,
            "crm_role": None,
            "crm_company_id": "id invalido",
            "crm_synced_at": None,
        })
        self.assertEqual(ok["name"], "Ana Silva")
        self.assertEqual(ok["role"], "CTO")
        self.assertEqual(ok["company"], "Horizonte")
        self.assertEqual(ok["company_website"], "https://horizonte.com.br")
        self.assertIsNone(ok["crm_company_id"])

    def test_main_cli_syncs_profiles_under_lock_without_pii_in_stdout_or_stderr(self):
        fd, lock_path = tempfile.mkstemp(prefix="conversoes-lock-perfil-")
        os.close(fd)
        self.addCleanup(os.unlink, lock_path)
        f = Fake(
            people=[
                bare_person("p1", "sigilo.pessoa@horizonte.com.br"),
                bare_person("p2", "conflito.pessoa@gmail.com", jobTitle="Manual"),
            ],
            companies=[
                company("c1", "Horizonte", "https://horizonte.com.br", created="2026-01-01T00:00:00.000Z"),
                company("c2", "Horizonte Dup", "https://www.horizonte.com.br", created="2026-02-01T00:00:00.000Z"),
            ],
        )
        f.add_profile("sigilo.pessoa@horizonte.com.br", name="Fulano Sigiloso", role="CTO", company="Horizonte")
        f.add_profile("conflito.pessoa@gmail.com", name="Beltrano Secreto", role="VP", company="Sem Dominio")

        out, err = io.StringIO(), io.StringIO()
        old = {k: os.environ.get(k) for k in [*ENV, "CONVERSOES_SYNC_LOCK"]}
        os.environ.update(ENV)
        os.environ["CONVERSOES_SYNC_LOCK"] = lock_path
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = S.main(["--apply"], transport=f, sleep=lambda s: None)
        finally:
            for k, v in old.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)

        combined = out.getvalue() + err.getvalue()
        self.assertEqual(rc, 0, combined)
        self.assertIn("perfis_a_atualizar: 2", combined)
        self.assertIn("conflito_perfil_crm: 1", combined)
        self.assertIn("empresa_sem_dominio: 1", combined)
        self.assertIn("empresa_empate_dominio: 1", combined)
        self.assertIn(S.EMPATE_DOMINIO_AVISO, combined)
        for pii in (
            "@", "sigilo", "conflito.pessoa", "Fulano", "Sigiloso",
            "Beltrano", "Secreto", "Horizonte", "horizonte.com.br", "Sem Dominio",
        ):
            self.assertNotIn(pii, combined)

    def test_fresh_reread_detects_concurrent_person_edits_and_blocks_orphan_company(self):
        # Rodada 1 do Kimi (P1): edição manual em Person entre a listagem inicial e o PATCH deve ser detectada pela
        # releitura fresca (GET /rest/people/{id}) ANTES de criar Company ou enviar PATCH.
        c_manual = company("c-manual", "Manual CRM", "https://manual.com.br")
        f = Fake(
            people=[
                bare_person("p1", "ana@gmail.com"),
                bare_person("p2", "bruno@gmail.com"),
            ],
            companies=[c_manual],
        )
        f.add_profile(
            "ana@gmail.com",
            name="Ana Silva",
            role="CTO",
            company="Startup Orfa",
            company_website="startuporfa.com.br",
            updated_at="2026-12-10T10:00:00.000Z",
        )
        f.add_profile(
            "bruno@gmail.com",
            name="Bruno Costa",
            role="Diretor",
            updated_at="2026-12-10T10:01:00.000Z",
        )

        # Simula edições manuais no Twenty logo após a listagem inicial de companies (antes de qualquer escrita).
        state = {"mutated": False}

        def mutate_after_listing(method, path, data):
            if not state["mutated"] and method == "GET" and path == "/rest/companies":
                state["mutated"] = True
                # p1: humano edita jobTitle e companyId no CRM (deixando name vazio).
                f.people["p1"]["jobTitle"] = "VP Manual"
                f.people["p1"]["companyId"] = "c-manual"
                # p2: humano edita todos os campos no CRM (name e jobTitle).
                f.people["p2"]["name"] = {"firstName": "Bruno", "lastName": "Editado"}
                f.people["p2"]["jobTitle"] = "CEO Manual"
            return None

        f.fail = mutate_after_listing
        counts, _ = run(f, apply=True)

        # p1: só name atualizou; jobTitle e companyId preservados; nenhuma Company órfã criada!
        self.assertEqual(f.people["p1"]["name"], {"firstName": "Ana", "lastName": "Silva"})
        self.assertEqual(f.people["p1"]["jobTitle"], "VP Manual")
        self.assertEqual(f.people["p1"]["companyId"], "c-manual")
        self.assertEqual([c["id"] for c in f.companies.values()], ["c-manual"])
        prof1 = f.profile_row("ana@gmail.com")
        self.assertEqual(prof1["crm_name"], "Ana Silva")
        self.assertIsNone(prof1["crm_role"])
        self.assertIsNone(prof1["crm_company_id"])

        # p2: todos os campos viraram conflito -> zero PATCH em p2 e zero snapshot gravado!
        self.assertEqual(f.people["p2"]["name"], {"firstName": "Bruno", "lastName": "Editado"})
        self.assertEqual(f.people["p2"]["jobTitle"], "CEO Manual")
        prof2 = f.profile_row("bruno@gmail.com")
        self.assertIsNone(prof2["crm_name"])
        self.assertIsNone(prof2["crm_role"])
        self.assertIsNone(prof2["crm_synced_at"])
        self.assertNotIn(("PATCH", "/rest/people/p2"), f.twenty_writes())
        self.assertNotIn(("POST", "/rest/companies"), f.twenty_writes())

        # Contagens exatas (sem dupla contagem após reavaliação fresca).
        self.assertEqual(counts["conflito_perfil_crm"], 4)  # 2 em p1 + 2 em p2
        self.assertEqual(counts["perfis_a_atualizar"], 1)  # só p1
        self.assertEqual(counts["perfis_sem_mudanca"], 1)  # p2
        self.assertEqual(counts["empresas_a_criar"], 0)
        # Releitura fresca de /rest/people ocorreu depois da listagem inicial e antes de PATCH /rest/people/p1.
        people_gets = [i for i, c in enumerate(f.calls) if c[0] == "GET" and c[1] == "/rest/people"]
        patch_p1_idx = next(i for i, c in enumerate(f.calls) if c[0] == "PATCH" and c[1] == "/rest/people/p1")
        self.assertGreaterEqual(len(people_gets), 2)
        self.assertLess(people_gets[1], patch_p1_idx)

    def test_fresh_reread_company_preserves_new_secondary_links_and_handles_concurrent_changes(self):
        # Rodada 1 do Kimi (P1): antes de PATCH /rest/companies/{id} (match por nome), relê a Company fresca.
        f = Fake(
            people=[
                bare_person("p-sec", "a@cafe.com.br"),
                bare_person("p-conf", "b@alfa.com.br"),
                bare_person("p-same", "c@mesmo.com.br"),
                bare_person("p-trash", "d@lixo.com.br"),
                bare_person("p-404", "e@sumiu.com.br"),
            ],
            companies=[
                company("c-cafe", "Cafe Central", ""),
                company("c-alfa", "Alfa Co", ""),
                company("c-mesmo", "Mesmo Co", ""),
                company("c-lixo", "Lixo Co", ""),
                company("c-sumiu", "Sumiu Co", ""),
            ],
        )
        f.add_profile("a@cafe.com.br", company="Cafe Central", updated_at="2026-12-10T10:00:00.000Z")
        f.add_profile("b@alfa.com.br", company="Alfa Co", updated_at="2026-12-10T10:01:00.000Z")
        f.add_profile("c@mesmo.com.br", company="Mesmo Co", updated_at="2026-12-10T10:02:00.000Z")
        f.add_profile("d@lixo.com.br", company="Lixo Co", updated_at="2026-12-10T10:03:00.000Z")
        f.add_profile("e@sumiu.com.br", company="Sumiu Co", updated_at="2026-12-10T10:04:00.000Z")

        fresh_links = [{"url": "https://blog.cafe.com.br", "label": "Blog novo"}]
        state = {"people_gets": 0, "mutated": False}

        def mutate_companies_after_listing(method, path, data):
            if method == "GET" and path == "/rest/people":
                state["people_gets"] += 1
                if not state["mutated"] and state["people_gets"] == 2:
                    state["mutated"] = True
                    # 1) c-cafe ganhou secondaryLinks e primaryLinkLabel manualmente no CRM -> devem ser preservados!
                    f.companies["c-cafe"]["domainName"]["primaryLinkLabel"] = "Site oficial"
                    f.companies["c-cafe"]["domainName"]["secondaryLinks"] = copy.deepcopy(fresh_links)
                    # 2) c-alfa ganhou OUTRO domínio -> vira empresa_conflito_dominio sem PATCH nem vínculo!
                    f.companies["c-alfa"]["domainName"]["primaryLinkUrl"] = "https://outra-alfa.com.br"
                    # 3) c-mesmo já ganhou o MESMO domínio -> vincula sem PATCH redundante na Company!
                    f.companies["c-mesmo"]["domainName"]["primaryLinkUrl"] = "https://www.mesmo.com.br/"
                    # 4) c-lixo foi enviada para a lixeira -> empresa_na_lixeira sem PATCH nem vínculo!
                    f.companies["c-lixo"]["deletedAt"] = "2026-12-10T10:05:00.000Z"
                    # 5) c-sumiu foi apagada definitivamente (404) -> empresa_ausente sem PATCH nem vínculo!
                    del f.companies["c-sumiu"]
            return None

        f.fail = mutate_companies_after_listing
        counts, _ = run(f, apply=True)

        # 1) c-cafe recebeu PATCH preservando primaryLinkLabel e secondaryLinks frescos!
        self.assertEqual(f.companies["c-cafe"]["domainName"], {
            "primaryLinkUrl": "https://cafe.com.br",
            "primaryLinkLabel": "Site oficial",
            "secondaryLinks": fresh_links,
        })
        self.assertEqual(f.people["p-sec"]["companyId"], "c-cafe")

        # 2) c-alfa não foi sobrescrita e p-conf não foi vinculada.
        self.assertEqual(f.companies["c-alfa"]["domainName"]["primaryLinkUrl"], "https://outra-alfa.com.br")
        self.assertIsNone(f.people["p-conf"]["companyId"])
        self.assertNotIn(("PATCH", "/rest/companies/c-alfa"), f.twenty_writes())

        # 3) c-mesmo não recebeu PATCH redundante, mas p-same foi vinculada!
        self.assertNotIn(("PATCH", "/rest/companies/c-mesmo"), f.twenty_writes())
        self.assertEqual(f.people["p-same"]["companyId"], "c-mesmo")

        # 4) c-lixo e c-sumiu não receberam PATCH nem vínculo.
        self.assertIsNone(f.people["p-trash"]["companyId"])
        self.assertIsNone(f.people["p-404"]["companyId"])
        self.assertNotIn(("PATCH", "/rest/companies/c-lixo"), f.twenty_writes())
        self.assertNotIn(("PATCH", "/rest/companies/c-sumiu"), f.twenty_writes())

        self.assertEqual(counts["empresas_a_atualizar"], 1)  # só c-cafe
        self.assertEqual(counts["empresa_conflito_dominio"], 1)  # c-alfa
        self.assertEqual(counts["empresa_na_lixeira"], 1)  # c-lixo
        self.assertEqual(counts["empresa_ausente"], 1)  # c-sumiu
        self.assertEqual(counts["perfis_a_atualizar"], 2)  # p-sec e p-same

    def test_fresh_reread_detects_soft_deleted_missing_or_reassigned_person_before_write(self):
        f = Fake(
            people=[
                bare_person("p-trash", "a@alfa.com.br"),
                bare_person("p-404", "b@beta.com.br"),
                bare_person("p-email", "c@gama.com.br"),
            ],
        )
        f.add_profile("a@alfa.com.br", name="Ana", company="Alfa", updated_at="2026-12-10T10:00:00.000Z")
        f.add_profile("b@beta.com.br", name="Bruno", company="Beta", updated_at="2026-12-10T10:01:00.000Z")
        f.add_profile("c@gama.com.br", name="Carla", company="Gama", updated_at="2026-12-10T10:02:00.000Z")

        state = {"mutated": False}

        def mutate_people(method, path, data):
            if not state["mutated"] and method == "GET" and path == "/rest/companies":
                state["mutated"] = True
                f.people["p-trash"]["deletedAt"] = "2026-12-10T10:05:00.000Z"
                del f.people["p-404"]
                f.people["p-email"]["emails"] = {"primaryEmail": "outro@gama.com.br", "additionalEmails": []}
            return None

        f.fail = mutate_people
        counts, _ = run(f, apply=True)

        self.assertEqual(counts["pessoa_ausente"], 3)
        self.assertEqual(counts["perfis_a_atualizar"], 0)
        self.assertEqual(counts["empresas_a_criar"], 0)
        self.assertEqual(f.twenty_writes(), [])
        self.assertEqual(f.d1_writes(), [])
        self.assertEqual(f.companies, {})
        for em in ("a@alfa.com.br", "b@beta.com.br", "c@gama.com.br"):
            self.assertIsNone(f.profile_row(em)["crm_synced_at"])

        # Erro 500 na releitura fresca propaga SyncError (fail-closed, nunca conta como pessoa_ausente).
        err_state = {"people_gets": 0}

        def fail_second_people_get(method, path, data):
            if method == "GET" and path == "/rest/people":
                err_state["people_gets"] += 1
                if err_state["people_gets"] == 2:
                    return 500, {"errors": [{"message": "erro temporário"}]}
            return None

        g = Fake(
            people=[bare_person("p-err", "a@alfa.com.br")],
            fail=fail_second_people_get,
        )
        g.add_profile("a@alfa.com.br", name="Ana", company="Alfa")
        with self.assertRaisesRegex(S.SyncError, "Twenty respondeu 500"):
            run(g, apply=True)
        self.assertEqual((g.twenty_writes(), g.d1_writes()), ([], []))

    def test_fresh_reread_company_on_domain_match_handles_domain_change_trash_and_404(self):
        # Rodada 2 do Kimi (P1): match por domínio também faz GET /rest/companies/{cid} fresco antes de gravar
        # Person.companyId, abortando vínculo se o domínio mudou, a empresa foi para a lixeira ou sumiu (404).
        f = Fake(
            people=[
                bare_person("p-dom", "a@alfa.com.br"),
                bare_person("p-trash", "b@beta.com.br"),
                bare_person("p-404", "c@gama.com.br"),
                bare_person("p-partial", "d@delta.com.br"),
            ],
            companies=[
                company("c-dom", "Alfa", "https://alfa.com.br"),
                company("c-trash", "Beta", "https://beta.com.br"),
                company("c-404", "Gama", "https://gama.com.br"),
                company("c-partial", "Delta", "https://delta.com.br"),
            ],
        )
        f.add_profile("a@alfa.com.br", company="Alfa", updated_at="2026-12-10T10:00:00.000Z")
        f.add_profile("b@beta.com.br", company="Beta", updated_at="2026-12-10T10:01:00.000Z")
        f.add_profile("c@gama.com.br", company="Gama", updated_at="2026-12-10T10:02:00.000Z")
        f.add_profile("d@delta.com.br", name="Paula Dias", company="Delta", updated_at="2026-12-10T10:03:00.000Z")

        state = {"people_gets": 0, "mutated": False}

        def mutate_companies(method, path, data):
            if method == "GET" and path == "/rest/people":
                state["people_gets"] += 1
                if not state["mutated"] and state["people_gets"] == 2:
                    state["mutated"] = True
                    f.companies["c-dom"]["domainName"]["primaryLinkUrl"] = "https://outro-alfa.com.br"
                    f.companies["c-trash"]["deletedAt"] = "2026-12-10T10:05:00.000Z"
                    del f.companies["c-404"]
                    f.companies["c-partial"]["domainName"]["primaryLinkUrl"] = "https://outro-delta.com.br"
            return None

        f.fail = mutate_companies
        counts, _ = run(f, apply=True)

        # p-dom, p-trash e p-404 tinham apenas companyId no patch -> nenhum PATCH enviado nem snapshot gravado.
        for pid, em in (("p-dom", "a@alfa.com.br"), ("p-trash", "b@beta.com.br"), ("p-404", "c@gama.com.br")):
            self.assertIsNone(f.people[pid]["companyId"], pid)
            self.assertNotIn(("PATCH", f"/rest/people/{pid}"), f.twenty_writes())
            self.assertIsNone(f.profile_row(em)["crm_company_id"], em)
            self.assertIsNone(f.profile_row(em)["crm_synced_at"], em)

        # p-partial: companyId abortado, mas name atualizou normalmente!
        self.assertEqual(f.people["p-partial"]["name"], {"firstName": "Paula", "lastName": "Dias"})
        self.assertIsNone(f.people["p-partial"]["companyId"])
        prof_partial = f.profile_row("d@delta.com.br")
        self.assertEqual(prof_partial["crm_name"], "Paula Dias")
        self.assertIsNone(prof_partial["crm_company_id"])

        self.assertEqual(counts["empresa_conflito_dominio"], 2)  # c-dom e c-partial
        self.assertEqual(counts["empresa_na_lixeira"], 1)  # c-trash
        self.assertEqual(counts["empresa_ausente"], 1)  # c-404
        self.assertEqual(counts["perfis_a_atualizar"], 1)  # só p-partial
        self.assertEqual(counts["perfis_sem_mudanca"], 3)  # p-dom, p-trash, p-404

    def test_fresh_reread_is_fail_closed_on_malformed_200_responses(self):
        # Resposta 200 malformada na releitura de People (list_records) ou Company (_read_record_by_id) levanta
        # SyncError (fail-closed) sem gravar nada.
        malformed_people_list = (
            ("data vazio", {"data": {}, "pageInfo": {"hasNextPage": False}}),
            ("people null", {"data": {"people": None}, "pageInfo": {"hasNextPage": False}}),
            ("data null", {"data": None, "pageInfo": {"hasNextPage": False}}),
        )
        for label, body in malformed_people_list:
            with self.subTest(people_list=label):
                st = {"n": 0}

                def bad_reread(method, path, data, b=body, s=st):
                    if method == "GET" and path == "/rest/people":
                        s["n"] += 1
                        if s["n"] == 2:
                            return 200, b
                    return None

                f = Fake(people=[bare_person("p1", "ana@gmail.com")], fail=bad_reread)
                f.add_profile("ana@gmail.com", name="Ana")
                with self.assertRaisesRegex(S.SyncError, "listagem de people inválida"):
                    run(f, apply=True)
                self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))

        malformed_company = (
            ("data vazio", {"data": {}}),
            ("company null", {"data": {"company": None}}),
            ("data null", {"data": None}),
            ("id divergente", {"data": {"company": {"id": "outra"}}}),
        )
        for mode, comp_domain in (("match por nome", ""), ("match por dominio", "https://alfa.com.br")):
            for label, body in malformed_company:
                with self.subTest(mode=mode, company=label):
                    f = Fake(
                        people=[bare_person("p1", "ana@alfa.com.br")],
                        companies=[company("c1", "Alfa", comp_domain)],
                        fail=lambda m, p, d, b=body: (200, b) if m == "GET" and p == "/rest/companies/c1" else None,
                    )
                    f.add_profile("ana@alfa.com.br", company="Alfa")
                    with self.assertRaisesRegex(S.SyncError, "leitura de company inválida"):
                        run(f, apply=True)
                    self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))

    def test_fresh_reread_detects_concurrent_duplicate_person_primary_and_additional_email(self):
        # Achado P1 (PR #288): se uma segunda Person ativa com o mesmo email (principal ou additionalEmails, sem
        # diferença de caixa) for criada após a listagem inicial e antes da escrita, a revalidação detecta a
        # ambiguidade, conta em pessoa_ambigua e não faz PATCH nem cria/atualiza Company.
        f = Fake(
            people=[
                bare_person("p1", "ana@alfa.com.br"),
                bare_person("p2", "bruno@beta.com.br"),
                bare_person("p3", "carla@gama.com.br"),
            ],
            companies=[
                company("c-beta", "Beta", ""),
            ],
        )
        f.add_profile("ana@alfa.com.br", name="Ana Silva", company="Alfa", updated_at="2026-12-10T10:00:00.000Z")
        f.add_profile("bruno@beta.com.br", name="Bruno Costa", company="Beta", updated_at="2026-12-10T10:01:00.000Z")
        f.add_profile("carla@gama.com.br", name="Carla Dias", role="CTO", updated_at="2026-12-10T10:02:00.000Z")

        state = {"mutated": False}

        def inject_duplicates_after_initial_people_list(method, path, data):
            if not state["mutated"] and method == "GET" and path == "/rest/companies":
                state["mutated"] = True
                # Segunda Person ativa com mesmo primaryEmail (em maiúsculas).
                f.people["p1-dup"] = bare_person("p1-dup", "ANA@alfa.com.br", created="2026-12-10T10:05:00.000Z")
                # Segunda Person ativa com email em additionalEmails (caixa mista).
                f.people["p2-dup"] = bare_person(
                    "p2-dup",
                    "outro@beta.com.br",
                    extra=["Bruno@BETA.com.br"],
                    created="2026-12-10T10:05:01.000Z",
                )
                # Segunda Person na LIXEIRA para carla -> não bloqueia, só conta ativas.
                f.people["p3-lixo"] = bare_person(
                    "p3-lixo",
                    "carla@gama.com.br",
                    deletedAt="2026-12-10T10:05:02.000Z",
                )
            return None

        f.fail = inject_duplicates_after_initial_people_list
        counts, _ = run(f, apply=True)

        self.assertEqual(counts["pessoa_ambigua"], 2)
        self.assertEqual(counts["perfis_a_atualizar"], 1)  # só p3
        self.assertEqual(counts["empresas_a_criar"], 0)
        self.assertEqual(counts["empresas_a_atualizar"], 0)
        # p1 e p2 não foram alteradas; nenhuma Company foi criada ou atualizada; snapshots de ana/bruno ficaram nulos.
        self.assertNotIn(("PATCH", "/rest/people/p1"), f.twenty_writes())
        self.assertNotIn(("PATCH", "/rest/people/p2"), f.twenty_writes())
        self.assertNotIn(("POST", "/rest/companies"), f.twenty_writes())
        self.assertNotIn(("PATCH", "/rest/companies/c-beta"), f.twenty_writes())
        self.assertEqual(f.people["p1"]["name"], {"firstName": "", "lastName": ""})
        self.assertEqual(f.people["p2"]["name"], {"firstName": "", "lastName": ""})
        self.assertEqual(f.companies["c-beta"]["domainName"]["primaryLinkUrl"], "")
        self.assertIsNone(f.profile_row("ana@alfa.com.br")["crm_synced_at"])
        self.assertIsNone(f.profile_row("bruno@beta.com.br")["crm_synced_at"])
        # p3 (com segunda entrada apenas na lixeira) atualizou normalmente.
        self.assertEqual(f.people["p3"]["name"], {"firstName": "Carla", "lastName": "Dias"})
        self.assertEqual(f.people["p3"]["jobTitle"], "CTO")

    def test_main_cli_exits_nonzero_and_alerts_stderr_on_perfil_invalido_without_pii(self):
        # Achado P1 (PR #288): perfil_invalido > 0 não pode encerrar silenciosamente com código 0; main() emite aviso
        # curto sem PII em stderr e retorna código não zero (2), tanto em dry-run quanto em --apply.
        fd, lock_path = tempfile.mkstemp(prefix="conversoes-lock-invalido-")
        os.close(fd)
        self.addCleanup(os.unlink, lock_path)

        bad_row = {
            "email": "sigilo.invalido@horizonte.com.br",
            "name": "Fulano Invalido " + ("x" * 200),
            "role": "CTO",
            "company": "Horizonte",
            "company_website": None,
            "updated_at": "2026-12-10T10:00:00.000Z",
            "crm_name": None,
            "crm_role": None,
            "crm_company_id": None,
            "crm_synced_at": None,
        }
        good_row = {
            "email": "valido@gmail.com",
            "name": "Maria Valida",
            "role": "PM",
            "company": None,
            "company_website": None,
            "updated_at": "2026-12-10T10:01:00.000Z",
            "crm_name": None,
            "crm_role": None,
            "crm_company_id": None,
            "crm_synced_at": None,
        }

        def inject_bad_profile_query(method, path, data):
            if path.endswith("/query") and "FROM user_profiles" in data["sql"]:
                return 200, {"success": True, "result": [{"results": [bad_row, good_row]}]}
            return None

        f = Fake(people=[bare_person("p-ok", "valido@gmail.com")], fail=inject_bad_profile_query)
        f.add_profile("valido@gmail.com", name="Maria Valida", role="PM", updated_at="2026-12-10T10:01:00.000Z")

        old = {k: os.environ.get(k) for k in [*ENV, "CONVERSOES_SYNC_LOCK"]}
        os.environ.update(ENV)
        os.environ["CONVERSOES_SYNC_LOCK"] = lock_path
        try:
            for args in ([], ["--apply"]):
                out, err = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    rc = S.main(args, transport=f, sleep=lambda s: None)
                stdout_txt, stderr_txt = out.getvalue(), err.getvalue()
                with self.subTest(args=args):
                    self.assertEqual(rc, 2, stderr_txt)
                    self.assertIn("perfil_invalido: 1", stdout_txt)
                    self.assertIn("perfil_invalido=1", stderr_txt)
                    for pii in ("@", "sigilo", "Fulano", "Maria", "Valida", "Horizonte"):
                        self.assertNotIn(pii, stdout_txt + stderr_txt)
        finally:
            for k, v in old.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)

        # Mesmo com perfil_invalido alertando, a linha válida foi sincronizada no --apply.
        self.assertEqual(f.people["p-ok"]["name"], {"firstName": "Maria", "lastName": "Valida"})
        self.assertEqual(f.people["p-ok"]["jobTitle"], "PM")

        # Também no retorno cedo (somente linha inválida em user_profiles, sem ler o Twenty): rc == 2 e alerta sem PII.
        g = Fake(
            fail=lambda m, p, d: (200, {"success": True, "result": [{"results": [bad_row]}]})
            if p.endswith("/query") and "FROM user_profiles" in d["sql"] else None,
        )
        old = {k: os.environ.get(k) for k in [*ENV, "CONVERSOES_SYNC_LOCK"]}
        os.environ.update(ENV)
        os.environ["CONVERSOES_SYNC_LOCK"] = lock_path
        try:
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc_only_bad = S.main(["--apply"], transport=g, sleep=lambda s: None)
        finally:
            for k, v in old.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
        self.assertEqual(rc_only_bad, 2, err.getvalue())
        self.assertIn("perfil_invalido=1", err.getvalue())
        self.assertIn("só linhas inválidas", out.getvalue())
        self.assertEqual([p for _, p, _, _ in g.calls if not p.endswith("/query")], [])
        for pii in ("@", "sigilo", "Fulano", "Horizonte"):
            self.assertNotIn(pii, out.getvalue() + err.getvalue())


class ForgetExclusaoTest(unittest.TestCase):
    """Issue #295: --forget marca `exclusaoSolicitadaEm` na Pessoa ativa do Twenty e confirma por releitura antes do D1."""

    def _seed_d1(self, f: Fake, email: str, *, key: str = FORGET_KEY, twenty_person_id: str | None = None):
        now_iso = "2026-12-10T03:00:00.000Z"
        f.add(1, email, synced=now_iso, twenty_person_id=twenty_person_id)
        f.add_profile(email, name="Ana Silva", role="CTO", company="Horizonte", company_website="horizonte.com.br", updated_at=now_iso)
        h = S.lgpd_pedido_hmac(email, key)
        f.db.execute("INSERT INTO lgpd_pedidos (email_hmac, pedido_em) VALUES (?, ?)", (h, now_iso))
        f.db.execute(
            "INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            (email, "artigo-1", 0, now_iso, now_iso),
        )
        f.db.commit()
        return h

    def _d1_counts(self, f: Fake, email: str, lgpd_hmac: str) -> tuple[int, int, int, int]:
        return (
            f.db.execute("SELECT count(*) FROM conversions WHERE email = ?", (email,)).fetchone()[0],
            f.db.execute("SELECT count(*) FROM user_profiles WHERE email = ?", (email,)).fetchone()[0],
            f.db.execute("SELECT count(*) FROM saved_articles WHERE email = ?", (email,)).fetchone()[0],
            f.db.execute("SELECT count(*) FROM lgpd_pedidos WHERE email_hmac = ?", (lgpd_hmac,)).fetchone()[0],
        )

    def test_forget_creates_exclusao_field_marks_active_person_confirms_reread_and_keeps_profile_fields(self):
        from datetime import datetime, timedelta, timezone
        c_horizonte = company("c-hor", "Horizonte", "https://horizonte.com.br")
        f = Fake(
            people=[
                person(
                    "p1", "sigilo@horizonte.com.br", extra=["alias@horizonte.com.br"],
                    name={"firstName": "Ana", "lastName": "Silva"},
                    jobTitle="CTO",
                    companyId="c-hor",
                    siteInteresses=["CUSTO_IA"],
                    siteEmailComprovado=True,
                ),
            ],
            companies=[c_horizonte],
        )
        lgpd_h = self._seed_d1(f, "sigilo@horizonte.com.br", twenty_person_id="p1")
        self.assertNotIn(S.EXCLUSAO_FIELD_NAME, f.person_fields)

        # Dry-run: nada gravado no Twenty nem no D1; relata novos contadores sem PII.
        dry, out_dry = forget(f, "SIGILO@horizonte.com.br", apply=False)
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))
        self.assertEqual(
            (dry["pessoas_marcadas_exclusao"], dry["exclusao_sem_pessoa"], dry["campos_a_criar"]),
            (1, 0, 1),
        )
        self.assertIn("pessoas_marcadas_exclusao: 1", out_dry)
        self.assertIn("exclusao_sem_pessoa: 0", out_dry)
        self.assertIn("campos_a_criar: 1", out_dry)
        self.assertNotIn(S.EXCLUSAO_FIELD_NAME, f.person_fields)
        self.assertEqual(self._d1_counts(f, "sigilo@horizonte.com.br", lgpd_h), (1, 1, 1, 1))
        for pii in ("@", "sigilo", "horizonte", "Ana", "Silva"):
            self.assertNotIn(pii.lower(), out_dry.lower())

        # Apply com fuso não-UTC (-03:00): converte para ISO UTC com milissegundos.
        tz_sp = timezone(timedelta(hours=-3))
        dt = datetime(2026, 12, 14, 14, 35, 22, 456789, tzinfo=tz_sp)
        expected_iso = "2026-12-14T17:35:22.456Z"
        start = len(f.calls)
        counts, out_apply = forget(f, "sigilo@horizonte.com.br", apply=True, now_dt=dt)
        self.assertEqual(
            (counts["pessoas_marcadas_exclusao"], counts["exclusao_sem_pessoa"], counts["campos_a_criar"]),
            (1, 0, 1),
        )
        # Campo criado via createOneField em person com tipo DATE_TIME e rótulo exato.
        self.assertIn(S.EXCLUSAO_FIELD_NAME, f.person_fields)
        spec = f.person_fields[S.EXCLUSAO_FIELD_NAME]["_spec"]
        self.assertEqual(spec["objectMetadataId"], "obj-person")
        self.assertEqual(spec["name"], "exclusaoSolicitadaEm")
        self.assertEqual(spec["type"], "DATE_TIME")
        self.assertEqual(spec["label"], "Exclusão solicitada em")
        self.assertTrue(spec["isNullable"])

        # Pessoa mantida com nome, cargo, empresa e campos site* intactos, e com exclusaoSolicitadaEm gravado.
        p1 = f.people["p1"]
        self.assertEqual(p1["exclusaoSolicitadaEm"], expected_iso)
        self.assertEqual(p1["name"], {"firstName": "Ana", "lastName": "Silva"})
        self.assertEqual(p1["jobTitle"], "CTO")
        self.assertEqual(p1["companyId"], "c-hor")
        self.assertEqual(p1["siteInteresses"], ["CUSTO_IA"])
        self.assertIs(p1["siteEmailComprovado"], True)

        # Ordem estrita: GET pré-PATCH -> createOneField -> PATCH -> GET pós-PATCH (confirmação) -> DELETEs no D1.
        new_calls = f.calls[start:]
        create_idx = next(i for i, (m, p, d, _) in enumerate(new_calls) if p == "/metadata" and "createOneField" in d["query"])
        patch_idx = next(i for i, (m, p, d, _) in enumerate(new_calls) if m == "PATCH" and p == "/rest/people/p1")
        reread_idxs = [i for i, (m, p, d, _) in enumerate(new_calls) if m == "GET" and p == "/rest/people/p1"]
        self.assertEqual(len(reread_idxs), 2)
        reread_before_idx, reread_after_idx = reread_idxs
        first_d1_del_idx = next(
            i for i, (m, p, d, _) in enumerate(new_calls)
            if p.endswith("/query") and d["sql"].lstrip().upper().startswith("DELETE FROM CONVERSIONS")
        )
        self.assertLess(reread_before_idx, create_idx)
        self.assertLess(create_idx, patch_idx)
        self.assertLess(patch_idx, reread_after_idx)
        self.assertLess(reread_after_idx, first_d1_del_idx)
        # D1 apagado depois da confirmação.
        self.assertEqual(self._d1_counts(f, "sigilo@horizonte.com.br", lgpd_h), (0, 0, 0, 0))
        for pii in ("@", "sigilo", "horizonte", "Ana", "Silva"):
            self.assertNotIn(pii.lower(), out_apply.lower())

    def test_forget_keeps_first_exclusao_date_without_patch_on_repeat(self):
        from datetime import datetime, timezone
        first_date = "2026-10-15T08:30:00.123Z"
        f = Fake(people=[
            person("p1", "a@x.com", exclusaoSolicitadaEm=first_date),
            person("p2", "b@x.com", exclusaoSolicitadaEm="2026-10-16T09:00:00Z"),
        ])
        f.person_fields[S.EXCLUSAO_FIELD_NAME] = {
            "id": "pf-excl", "name": S.EXCLUSAO_FIELD_NAME, "type": "DATE_TIME", "options": None,
        }
        later = datetime(2026, 12, 14, 18, 0, 0, tzinfo=timezone.utc)

        for email, pid, orig in (("a@x.com", "p1", first_date), ("b@x.com", "p2", "2026-10-16T09:00:00Z")):
            with self.subTest(email=email):
                dry, _ = forget(f, email, apply=False, now_dt=later)
                self.assertEqual(
                    (dry["pessoas_marcadas_exclusao"], dry["exclusao_sem_pessoa"], dry["campos_a_criar"]),
                    (0, 0, 0),
                )
                n_calls = len(f.calls)
                counts, _ = forget(f, email, apply=True, now_dt=later)
                self.assertEqual(
                    (counts["pessoas_marcadas_exclusao"], counts["exclusao_sem_pessoa"], counts["campos_a_criar"]),
                    (0, 0, 0),
                )
                self.assertEqual(f.people[pid][S.EXCLUSAO_FIELD_NAME], orig)
                twenty_writes = [
                    (m, p) for m, p, d, _ in f.calls[n_calls:]
                    if not p.endswith("/query") and (
                        (m in ("PATCH", "POST", "DELETE") and p != "/metadata")
                        or (p == "/metadata" and any(x in d["query"] for x in ("createOne", "updateOne")))
                    )
                ]
                self.assertEqual(twenty_writes, [])

    def test_forget_marks_multiple_active_people_by_email_additional_and_twenty_person_id_ignoring_trash(self):
        from datetime import datetime, timezone
        dt = datetime(2026, 12, 14, 18, 10, 0, 500000, tzinfo=timezone.utc)
        expected_iso = "2026-12-14T18:10:00.500Z"
        f = Fake(people=[
            person("p-add", "outro@x.com", extra=["Alvo@X.com"]),
            person("p-ref", "trocou@x.com"),
            person("p-lixo", "alvo@x.com", deletedAt="2026-12-01T00:00:00.000Z"),
        ])
        f.add(1, "alvo@x.com", synced="2026-12-10T10:00:00.000Z", twenty_person_id="p-ref")
        f.add(2, "alvo@x.com", synced="2026-12-10T10:01:00.000Z", twenty_person_id="p-lixo")

        dry, _ = forget(f, "alvo@x.com", apply=False, now_dt=dt)
        self.assertEqual((dry["pessoas_marcadas_exclusao"], dry["exclusao_sem_pessoa"]), (2, 0))
        self.assertEqual(f.twenty_writes(), [])

        counts, _ = forget(f, "alvo@x.com", apply=True, now_dt=dt)
        self.assertEqual((counts["pessoas_marcadas_exclusao"], counts["exclusao_sem_pessoa"]), (2, 0))
        self.assertEqual(f.people["p-add"][S.EXCLUSAO_FIELD_NAME], expected_iso)
        self.assertEqual(f.people["p-ref"][S.EXCLUSAO_FIELD_NAME], expected_iso)
        self.assertNotIn(S.EXCLUSAO_FIELD_NAME, f.people["p-lixo"])
        self.assertEqual([c for c in f.twenty_writes() if c[1] == "/rest/people/p-lixo"], [])

        # Caso misto: 2 Pessoas ativas (uma já marcada, outra sem data) -> só a sem data é marcada.
        g = Fake(people=[
            person("p-ja", "misto@x.com", exclusaoSolicitadaEm="2026-11-01T00:00:00.000Z"),
            person("p-nova", "outro@x.com", extra=["misto@x.com"]),
        ])
        g.person_fields[S.EXCLUSAO_FIELD_NAME] = {
            "id": "pf-excl", "name": S.EXCLUSAO_FIELD_NAME, "type": "DATE_TIME", "options": None,
        }
        counts_m, _ = forget(g, "misto@x.com", apply=True, now_dt=dt)
        self.assertEqual((counts_m["pessoas_marcadas_exclusao"], counts_m["exclusao_sem_pessoa"]), (1, 0))
        self.assertEqual(g.people["p-ja"][S.EXCLUSAO_FIELD_NAME], "2026-11-01T00:00:00.000Z")
        self.assertEqual(g.people["p-nova"][S.EXCLUSAO_FIELD_NAME], expected_iso)
        self.assertEqual([c for c in g.twenty_writes() if c[1] == "/rest/people/p-ja"], [])

    def test_forget_without_active_person_or_only_trashed_person_does_not_create_person_and_counts_sem_pessoa(self):
        # 1) Nenhuma Pessoa no Twenty.
        f = Fake()
        lgpd_h = self._seed_d1(f, "ninguem@x.com")
        dry, out_dry = forget(f, "ninguem@x.com", apply=False)
        self.assertEqual((dry["pessoas_marcadas_exclusao"], dry["exclusao_sem_pessoa"], dry["campos_a_criar"]), (0, 1, 0))
        self.assertIn("exclusao_sem_pessoa: 1", out_dry)
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))

        counts, _ = forget(f, "ninguem@x.com", apply=True)
        self.assertEqual((counts["pessoas_marcadas_exclusao"], counts["exclusao_sem_pessoa"], counts["campos_a_criar"]), (0, 1, 0))
        self.assertEqual(f.people, {})
        self.assertEqual(f.twenty_writes(), [])
        self.assertNotIn(S.EXCLUSAO_FIELD_NAME, f.person_fields)
        self.assertEqual(self._d1_counts(f, "ninguem@x.com", lgpd_h), (0, 0, 0, 0))

        # 2) Pessoa existe apenas na lixeira (tanto pelo email quanto por twenty_person_id).
        g = Fake(people=[person("p-lixo", "lixeira@x.com", deletedAt="2026-12-01T00:00:00.000Z")])
        lgpd_h2 = self._seed_d1(g, "lixeira@x.com", twenty_person_id="p-lixo")
        before_trash = copy.deepcopy(g.people["p-lixo"])

        dry2, _ = forget(g, "lixeira@x.com", apply=False)
        self.assertEqual((dry2["pessoas_marcadas_exclusao"], dry2["exclusao_sem_pessoa"], dry2["campos_a_criar"]), (0, 1, 0))

        counts2, _ = forget(g, "lixeira@x.com", apply=True)
        self.assertEqual((counts2["pessoas_marcadas_exclusao"], counts2["exclusao_sem_pessoa"], counts2["campos_a_criar"]), (0, 1, 0))
        self.assertEqual(list(g.people), ["p-lixo"])
        self.assertEqual(g.people["p-lixo"], before_trash)
        self.assertEqual(g.twenty_writes(), [])
        self.assertEqual(self._d1_counts(g, "lixeira@x.com", lgpd_h2), (0, 0, 0, 0))

    def test_forget_aborts_keeping_d1_intact_on_field_create_patch_or_reread_failure_and_recovers_on_rerun(self):
        from datetime import datetime, timezone
        dt = datetime(2026, 12, 14, 18, 20, 0, tzinfo=timezone.utc)
        expected_iso = "2026-12-14T18:20:00.000Z"

        def on_post_patch_get(resp):
            def factory():
                st = {"gets": 0}

                def fn(m, p, d):
                    if m == "GET" and p == "/rest/people/p1":
                        st["gets"] += 1
                        if st["gets"] == 2:
                            return resp
                    return None

                return fn

            return factory

        scenarios = (
            ("createOneField 500", lambda: lambda m, p, d: (500, {"errors": [{"message": "erro"}]})
             if p == "/metadata" and "createOneField" in d["query"] else None),
            ("createOneField 200 malformado", lambda: lambda m, p, d: (200, {"data": {"createOneField": None}})
             if p == "/metadata" and "createOneField" in d["query"] else None),
            ("PATCH 500", lambda: lambda m, p, d: (500, {"errors": [{"message": "falha patch"}]})
             if m == "PATCH" and p == "/rest/people/p1" else None),
            ("PATCH no-op sem gravar campo", lambda: lambda m, p, d: (200, {"data": {}})
             if m == "PATCH" and p == "/rest/people/p1" else None),
            ("releitura pos-PATCH 500", on_post_patch_get((500, {"errors": [{"message": "falha get"}]}))),
            ("releitura pos-PATCH 404", on_post_patch_get((404, {"statusCode": 404, "error": "NotFoundException", "messages": ["Record not found"]}))),
            ("releitura pos-PATCH data divergente", on_post_patch_get((200, {"data": {"person": {"id": "p1", S.EXCLUSAO_FIELD_NAME: "2026-01-01T00:00:00.000Z"}}}))),
            ("releitura pos-PATCH na lixeira", on_post_patch_get((200, {"data": {"person": {"id": "p1", "deletedAt": "2026-12-14T18:20:01.000Z", S.EXCLUSAO_FIELD_NAME: expected_iso}}}))),
            ("releitura pos-PATCH 200 data vazio", on_post_patch_get((200, {"data": {}}))),
            ("releitura pos-PATCH 200 person null", on_post_patch_get((200, {"data": {"person": None}}))),
            ("releitura pos-PATCH 200 id divergente", on_post_patch_get((200, {"data": {"person": {"id": "p-outro", S.EXCLUSAO_FIELD_NAME: expected_iso}}}))),
            ("releitura pos-PATCH 200 campo nao string", on_post_patch_get((200, {"data": {"person": {"id": "p1", S.EXCLUSAO_FIELD_NAME: 12345}}}))),
        )

        for label, fail_factory in scenarios:
            with self.subTest(scenario=label):
                f = Fake(people=[person("p1", "falha@horizonte.com.br")], fail=fail_factory())
                lgpd_h = self._seed_d1(f, "falha@horizonte.com.br", twenty_person_id="p1")
                with self.assertRaises(S.SyncError) as cm:
                    forget(f, "falha@horizonte.com.br", apply=True, now_dt=dt)
                self.assertNotIn("falha@horizonte", str(cm.exception).lower())
                # Marcadores forgotten e heating_optout já gravados (contrato #134/#197), mas dados do D1 100% intactos!
                self.assertEqual(f.db.execute("SELECT count(*) FROM forgotten").fetchone()[0], 1)
                self.assertEqual(f.db.execute("SELECT count(*) FROM heating_optout").fetchone()[0], 1)
                self.assertEqual(self._d1_counts(f, "falha@horizonte.com.br", lgpd_h), (1, 1, 1, 1))
                self.assertEqual([s for s in f.d1_writes() if s.lstrip().upper().startswith("DELETE")], [])

                # Recuperação: sem a falha, repetir --forget --apply conclui e limpa o D1!
                f.fail = None
                counts, _ = forget(f, "falha@horizonte.com.br", apply=True, now_dt=dt)
                self.assertEqual(f.people["p1"][S.EXCLUSAO_FIELD_NAME], expected_iso)
                self.assertEqual(self._d1_counts(f, "falha@horizonte.com.br", lgpd_h), (0, 0, 0, 0))
                self.assertEqual(counts["exclusao_sem_pessoa"], 0)

    def test_forget_accepts_reread_iso_variants_and_refuses_wrong_field_type(self):
        from datetime import datetime, timezone
        dt = datetime(2026, 12, 14, 18, 0, 0, tzinfo=timezone.utc)
        for variant in ("2026-12-14T18:00:00Z", "2026-12-14T18:00:00.000+00:00"):
            with self.subTest(variant=variant):
                st = {"gets": 0}

                def return_variant_on_confirm(m, p, d, v=variant, s=st):
                    if m == "GET" and p == "/rest/people/p1":
                        s["gets"] += 1
                        if s["gets"] == 2:
                            return 200, {"data": {"person": {"id": "p1", S.EXCLUSAO_FIELD_NAME: v}}}
                    return None

                f = Fake(people=[person("p1", "iso@x.com")], fail=return_variant_on_confirm)
                lgpd_h = self._seed_d1(f, "iso@x.com", twenty_person_id="p1")
                counts, _ = forget(f, "iso@x.com", apply=True, now_dt=dt)
                self.assertEqual(counts["pessoas_marcadas_exclusao"], 1)
                self.assertEqual(self._d1_counts(f, "iso@x.com", lgpd_h), (0, 0, 0, 0))

        # Campo exclusaoSolicitadaEm existente com tipo errado falha fechado antes de qualquer PATCH ou DELETE no D1.
        g = Fake(people=[person("p1", "tipo@x.com")])
        g.person_fields[S.EXCLUSAO_FIELD_NAME] = {"id": "pf-bad", "name": S.EXCLUSAO_FIELD_NAME, "type": "TEXT", "options": None}
        lgpd_h2 = self._seed_d1(g, "tipo@x.com", twenty_person_id="p1")
        with self.assertRaisesRegex(S.SyncError, "exclusaoSolicitadaEm existe com outro tipo"):
            forget(g, "tipo@x.com", apply=True, now_dt=dt)
        self.assertEqual(g.twenty_writes(), [])
        self.assertEqual(self._d1_counts(g, "tipo@x.com", lgpd_h2), (1, 1, 1, 1))

    def test_forget_cli_reports_exclusao_counters_without_pii(self):
        from datetime import datetime, timezone
        fd, lock_path = tempfile.mkstemp(prefix="conversoes-lock-295-")
        os.close(fd)
        self.addCleanup(os.unlink, lock_path)
        dt = datetime(2026, 12, 14, 19, 0, 0, tzinfo=timezone.utc)
        f = Fake(people=[person("p1", "privado.295@horizonte.com.br", name={"firstName": "Fulano", "lastName": "Secreto"})])
        self._seed_d1(f, "privado.295@horizonte.com.br", twenty_person_id="p1")

        keys = [*ENV, "CONVERSOES_SYNC_LOCK", "FORGET_HMAC_KEY"]
        old = {k: os.environ.get(k) for k in keys}
        os.environ.update(ENV)
        os.environ["CONVERSOES_SYNC_LOCK"] = lock_path
        os.environ["FORGET_HMAC_KEY"] = FORGET_KEY
        try:
            for args in (["--forget"], ["--forget", "--apply"]):
                out, err = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    rc = S.main(args, transport=f, sleep=lambda s: None, stdin=io.StringIO("privado.295@horizonte.com.br\n"), now_dt=dt)
                combined = out.getvalue() + err.getvalue()
                with self.subTest(args=args):
                    self.assertEqual(rc, 0, combined)
                    self.assertIn("pessoas_marcadas_exclusao: 1", combined)
                    self.assertIn("exclusao_sem_pessoa: 0", combined)
                    self.assertIn("campos_a_criar: 1", combined)
                    for pii in ("@", "privado", "horizonte", "Fulano", "Secreto"):
                        self.assertNotIn(pii.lower(), combined.lower())
        finally:
            for k, v in old.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
        self.assertEqual(f.people["p1"][S.EXCLUSAO_FIELD_NAME], "2026-12-14T19:00:00.000Z")

    def test_forget_preread_preserves_concurrent_exclusao_date_and_still_clears_heating(self):
        # Achado P2 (Codex): se outra operação preencher exclusaoSolicitadaEm após a listagem inicial de people
        # (ex.: durante a listagem/remoção de Conversões), a releitura pré-PATCH preserva a primeira data sem
        # sobrescrevê-la, limpa heating* se preenchido e conclui a remoção no D1.
        from datetime import datetime, timezone
        first_date = "2026-10-01T12:00:00.000Z"
        dt = datetime(2026, 12, 14, 19, 30, 0, tzinfo=timezone.utc)

        # Subcaso 1: com Conversão e campos heating* preenchidos -> preserva primeira data, limpa heating* e apaga D1.
        f = Fake(
            people=[person(
                "p1", "corrida@x.com",
                heatingNota=42, heatingFaixa="QUENTE", heatingSinais="Download",
                heatingCalculadoEm="2026-12-10T10:00:00.000Z",
            )],
            schema=True,
        )
        for k, t in (("heatingNota", "NUMBER"), ("heatingFaixa", "SELECT"), ("heatingSinais", "TEXT"), ("heatingCalculadoEm", "DATE_TIME")):
            f.person_fields[k] = {"id": f"pf-{k}", "name": k, "type": t, "options": None}
        f.person_fields[S.EXCLUSAO_FIELD_NAME] = {
            "id": "pf-excl", "name": S.EXCLUSAO_FIELD_NAME, "type": "DATE_TIME", "options": None,
        }
        f.add(1, "corrida@x.com")
        run(f, apply=True)
        lgpd_h = S.lgpd_pedido_hmac("corrida@x.com", FORGET_KEY)
        f.add_profile("corrida@x.com", name="Ana", role="CTO")
        f.db.execute("INSERT INTO lgpd_pedidos (email_hmac, pedido_em) VALUES (?, ?)", (lgpd_h, "2026-12-10T03:00:00.000Z"))
        f.db.execute(
            "INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            ("corrida@x.com", "artigo-1", 0, "2026-12-10T03:00:00.000Z", "2026-12-10T03:00:00.000Z"),
        )
        f.db.commit()

        st = {"mutated": False}

        def fill_exclusao_during_conv_delete(m, p, d):
            if not st["mutated"] and m == "DELETE" and p.startswith("/rest/siteConversions/"):
                st["mutated"] = True
                f.people["p1"][S.EXCLUSAO_FIELD_NAME] = first_date
            return None

        f.fail = fill_exclusao_during_conv_delete
        start = len(f.calls)
        counts, _ = forget(f, "corrida@x.com", apply=True, now_dt=dt)
        self.assertEqual(f.people["p1"][S.EXCLUSAO_FIELD_NAME], first_date)
        for k in S.HEATING_PERSON_FIELDS:
            self.assertIsNone(f.people["p1"][k], k)
        patches = [d for m, p, d, _ in f.calls[start:] if m == "PATCH" and p == "/rest/people/p1"]
        self.assertEqual(len(patches), 1)
        self.assertNotIn(S.EXCLUSAO_FIELD_NAME, patches[0])
        self.assertEqual(set(patches[0]), set(S.HEATING_PERSON_FIELDS))
        self.assertEqual(
            (counts["pessoas_heating_limpas"], counts["pessoas_marcadas_exclusao"],
             counts["exclusao_sem_pessoa"], counts["campos_a_criar"]),
            (1, 0, 0, 0),
        )
        self.assertEqual(self._d1_counts(f, "corrida@x.com", lgpd_h), (0, 0, 0, 0))

        # Subcaso 2: sem heating* e sem campo nos metadados iniciais -> outro cliente cria e preenche antes do PATCH ->
        # não chama createOneField nem envia PATCH, preserva primeira data e limpa o D1.
        g = Fake(people=[person("p1", "corrida2@x.com")], schema=True)
        g.add(1, "corrida2@x.com")
        run(g, apply=True)
        lgpd_h2 = S.lgpd_pedido_hmac("corrida2@x.com", FORGET_KEY)
        g.add_profile("corrida2@x.com", name="Bruno")
        g.db.execute("INSERT INTO lgpd_pedidos (email_hmac, pedido_em) VALUES (?, ?)", (lgpd_h2, "2026-12-10T03:00:00.000Z"))
        g.db.execute(
            "INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            ("corrida2@x.com", "artigo-2", 0, "2026-12-10T03:00:00.000Z", "2026-12-10T03:00:00.000Z"),
        )
        g.db.commit()
        st2 = {"mutated": False}

        def fill_exclusao_during_conv_list(m, p, d):
            if not st2["mutated"] and m == "GET" and p == "/rest/siteConversions":
                st2["mutated"] = True
                g.person_fields[S.EXCLUSAO_FIELD_NAME] = {
                    "id": "pf-excl", "name": S.EXCLUSAO_FIELD_NAME, "type": "DATE_TIME", "options": None,
                }
                g.people["p1"][S.EXCLUSAO_FIELD_NAME] = first_date
            return None

        g.fail = fill_exclusao_during_conv_list
        start2 = len(g.calls)
        counts2, _ = forget(g, "corrida2@x.com", apply=True, now_dt=dt)
        self.assertEqual(g.people["p1"][S.EXCLUSAO_FIELD_NAME], first_date)
        self.assertEqual([c for c in g.calls[start2:] if c[0] == "PATCH" and c[1] == "/rest/people/p1"], [])
        self.assertEqual([c for c in g.calls[start2:] if c[1] == "/metadata" and "createOneField" in c[2]["query"]], [])
        self.assertEqual(
            (counts2["pessoas_marcadas_exclusao"], counts2["exclusao_sem_pessoa"], counts2["campos_a_criar"]),
            (0, 0, 0),
        )
        self.assertEqual(self._d1_counts(g, "corrida2@x.com", lgpd_h2), (0, 0, 0, 0))

        # Subcaso 3: exclusaoSolicitadaEm estava preenchido no snapshot inicial, mas foi limpo antes da releitura
        # pré-PATCH -> grava a data agora e confirma pós-PATCH.
        h = Fake(people=[person("p1", "limpo@x.com", exclusaoSolicitadaEm=first_date)], schema=True)
        h.person_fields[S.EXCLUSAO_FIELD_NAME] = {
            "id": "pf-excl", "name": S.EXCLUSAO_FIELD_NAME, "type": "DATE_TIME", "options": None,
        }
        lgpd_h3 = self._seed_d1(h, "limpo@x.com", twenty_person_id="p1")
        st3 = {"mutated": False}

        def clear_exclusao_after_people_list(m, p, d):
            if not st3["mutated"] and m == "GET" and p == "/rest/siteConversions":
                st3["mutated"] = True
                h.people["p1"][S.EXCLUSAO_FIELD_NAME] = None
            return None

        h.fail = clear_exclusao_after_people_list
        counts3, _ = forget(h, "limpo@x.com", apply=True, now_dt=dt)
        self.assertEqual(h.people["p1"][S.EXCLUSAO_FIELD_NAME], "2026-12-14T19:30:00.000Z")
        self.assertEqual((counts3["pessoas_marcadas_exclusao"], counts3["exclusao_sem_pessoa"]), (1, 0))
        self.assertEqual(self._d1_counts(h, "limpo@x.com", lgpd_h3), (0, 0, 0, 0))

    def test_forget_preread_ignores_person_trashed_or_deleted_after_initial_listing(self):
        # Achado P2 (Codex): se a Pessoa for para a lixeira (deletedAt) ou for apagada (404) após a listagem inicial,
        # --forget --apply não envia PATCH nem cria campo, registra exclusao_sem_pessoa == 1 e conclui a remoção no D1.
        from datetime import datetime, timezone
        dt = datetime(2026, 12, 14, 19, 40, 0, tzinfo=timezone.utc)

        for mode in ("trash", "404"):
            with self.subTest(mode=mode):
                f = Fake(people=[person("p1", "sumiu@x.com")], schema=True)
                f.add(1, "sumiu@x.com")
                run(f, apply=True)
                lgpd_h = S.lgpd_pedido_hmac("sumiu@x.com", FORGET_KEY)
                f.add_profile("sumiu@x.com", name="Carla")
                f.db.execute("INSERT INTO lgpd_pedidos (email_hmac, pedido_em) VALUES (?, ?)", (lgpd_h, "2026-12-10T03:00:00.000Z"))
                f.db.execute(
                    "INSERT INTO saved_articles (email, slug, read, saved_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                    ("sumiu@x.com", "artigo-1", 0, "2026-12-10T03:00:00.000Z", "2026-12-10T03:00:00.000Z"),
                )
                f.db.commit()
                st = {"mutated": False}

                def remove_person_after_list(m, p, d, md=mode, s=st, fake=f):
                    if not s["mutated"] and m == "DELETE" and p.startswith("/rest/siteConversions/"):
                        s["mutated"] = True
                        if md == "trash":
                            fake.people["p1"]["deletedAt"] = "2026-12-14T19:39:00.000Z"
                        else:
                            del fake.people["p1"]
                    return None

                f.fail = remove_person_after_list
                start = len(f.calls)
                counts, _ = forget(f, "sumiu@x.com", apply=True, now_dt=dt)
                self.assertEqual([c for c in f.calls[start:] if c[0] == "PATCH" and c[1] == "/rest/people/p1"], [])
                self.assertEqual([c for c in f.calls[start:] if c[1] == "/metadata" and "createOneField" in c[2]["query"]], [])
                self.assertNotIn(S.EXCLUSAO_FIELD_NAME, f.person_fields)
                if mode == "trash":
                    self.assertNotIn(S.EXCLUSAO_FIELD_NAME, f.people["p1"])
                self.assertEqual(
                    (counts["pessoas_marcadas_exclusao"], counts["exclusao_sem_pessoa"],
                     counts["pessoas_mantidas"], counts["campos_a_criar"]),
                    (0, 1, 0, 0),
                )
                self.assertEqual(self._d1_counts(f, "sumiu@x.com", lgpd_h), (0, 0, 0, 0))

    def test_forget_preread_api_error_fails_closed_keeping_d1_intact(self):
        # Erro da API (não-404) ou 200 malformado na releitura pré-PATCH falha fechado (SyncError) e preserva o D1.
        from datetime import datetime, timezone
        dt = datetime(2026, 12, 14, 19, 50, 0, tzinfo=timezone.utc)
        expected_iso = "2026-12-14T19:50:00.000Z"
        errors = (
            ("HTTP 500", (500, {"errors": [{"message": "erro temporário"}]})),
            ("200 data vazio", (200, {"data": {}})),
            ("200 person null", (200, {"data": {"person": None}})),
            ("200 id divergente", (200, {"data": {"person": {"id": "p-outro"}}})),
        )
        for label, resp in errors:
            with self.subTest(error=label):
                f = Fake(
                    people=[person("p1", "erro.pre@horizonte.com.br")],
                    fail=lambda m, p, d, r=resp: r if m == "GET" and p == "/rest/people/p1" else None,
                )
                lgpd_h = self._seed_d1(f, "erro.pre@horizonte.com.br", twenty_person_id="p1")
                with self.assertRaises(S.SyncError) as cm:
                    forget(f, "erro.pre@horizonte.com.br", apply=True, now_dt=dt)
                self.assertNotIn("erro.pre", str(cm.exception).lower())
                self.assertEqual(f.twenty_writes(), [])
                self.assertEqual(self._d1_counts(f, "erro.pre@horizonte.com.br", lgpd_h), (1, 1, 1, 1))
                self.assertEqual([s for s in f.d1_writes() if s.lstrip().upper().startswith("DELETE")], [])

                # Recuperação após o Twenty voltar ao normal.
                f.fail = None
                counts, _ = forget(f, "erro.pre@horizonte.com.br", apply=True, now_dt=dt)
                self.assertEqual(f.people["p1"][S.EXCLUSAO_FIELD_NAME], expected_iso)
                self.assertEqual((counts["pessoas_marcadas_exclusao"], counts["exclusao_sem_pessoa"]), (1, 0))
                self.assertEqual(self._d1_counts(f, "erro.pre@horizonte.com.br", lgpd_h), (0, 0, 0, 0))


class UniaoContasTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.lock = os.path.join(self.tmp.name, "sync.lock")

    def tearDown(self):
        self.tmp.cleanup()

    def _cli(self, fake, *args, stdin=None, ga4_delete=None):
        out, err = io.StringIO(), io.StringIO()
        old = {k: os.environ.get(k) for k in [*ENV, "CONVERSOES_SYNC_LOCK", "FORGET_HMAC_KEY"]}
        os.environ.update(ENV)
        os.environ["CONVERSOES_SYNC_LOCK"] = self.lock
        os.environ["FORGET_HMAC_KEY"] = FORGET_KEY
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                rc = S.main(
                    list(args),
                    transport=fake,
                    sleep=lambda s: None,
                    stdin=io.StringIO(stdin) if stdin is not None else None,
                    ga4_delete=ga4_delete,
                )
        finally:
            for k, v in old.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
        return rc, out.getvalue(), err.getvalue()

    def _link(self, fake, email, principal, ts="2026-12-10T10:00:00.000Z"):
        fake.db.execute(
            "INSERT INTO conta_email (email, principal, confirmado_em) VALUES (?, ?, ?)",
            (email, principal, ts),
        )
        fake.db.commit()

    def test_cen9_emails_da_conta_e_forget_por_adicional_com_falha_e_codigo_2(self):
        P, A = "princ@uniao.com", "add@uniao.com"
        f = Fake(people=[person("p1", P, extra=[A])])
        self._link(f, A, P)
        f.add(1, P)
        f.add(2, A)
        run(f, apply=True)
        c_cli = S.TS.Clients(ENV, f, sleep=lambda s: None)
        self.assertEqual(S.emails_da_conta(c_cli, A), [P, A])
        self.assertEqual(S.emails_da_conta(c_cli, P), [P, A])
        self.assertEqual(S.emails_da_conta(c_cli, "solo@uniao.com"), ["solo@uniao.com"])

        # Simulação pelo adicional alcança os 2 emails e imprime emails_da_conta: 2 sem endereço.
        rc_dry, out_dry, _ = self._cli(f, "--forget", stdin=f"{A}\n")
        self.assertEqual(rc_dry, 0)
        self.assertIn("emails_da_conta: 2", out_dry)
        self.assertNotIn("princ", out_dry.lower())
        self.assertNotIn("add@", out_dry.lower())
        self.assertEqual(f.db.execute("SELECT count(*) FROM conta_email").fetchone()[0], 1)

        # Se --forget falhar no meio (SyncError), vínculos permanecem e saída é 1.
        f.fail = lambda m, p, d: (500, {"errors": [{"message": "falha twenty"}]}) if p == "/metadata" else None
        rc_err, _, err_txt = self._cli(f, "--forget", "--apply", stdin=f"{A}\n")
        self.assertEqual(rc_err, 1)
        self.assertIn("ERRO:", err_txt)
        self.assertEqual(f.db.execute("SELECT count(*) FROM conta_email").fetchone()[0], 1)

        # Código 2 por fila do GA4 (sem credencial GCP) NÃO impede apagar conta_email e conta_email_pedido no fim!
        f.fail = None
        f.db.execute(
            "INSERT INTO site_identities (uid, email, linked_at) VALUES (?, ?, ?)",
            ("UidPrinc1", P, "2026-12-10T10:00:00.000Z"),
        )
        f.db.execute(
            "INSERT INTO conta_email_pedido (token_hash, principal, email, criado_em, expira_em) VALUES (?, ?, ?, ?, ?)",
            ("a" * 64, P, "outro@uniao.com", "2026-12-10T10:00:00.000Z", "2026-12-10T11:00:00.000Z"),
        )
        f.db.commit()

        # Regressão Codex #5: falha no DELETE de conta_email_pedido preserva conta_email para permitir retomada pelo adicional.
        orig_d1 = S.TS.Clients.d1

        def fail_ped_delete(client, sql, params=()):
            if sql.lstrip().upper().startswith("DELETE FROM CONTA_EMAIL_PEDIDO"):
                raise S.SyncError("falha simulada ao apagar conta_email_pedido")
            return orig_d1(client, sql, params)

        with mock.patch.object(S.TS.Clients, "d1", fail_ped_delete):
            rc_ped_fail, _, err_ped = self._cli(f, "--forget", "--apply", stdin=f"{A}\n")
        self.assertEqual(rc_ped_fail, 1)
        self.assertIn("conta_email_pedido", err_ped)
        self.assertEqual(f.db.execute("SELECT count(*) FROM conta_email").fetchone()[0], 1)
        self.assertEqual(f.db.execute("SELECT count(*) FROM conta_email_pedido").fetchone()[0], 1)

        rc_2, out_2, _ = self._cli(f, "--forget", "--apply", stdin=f"{A}\n")
        self.assertEqual(rc_2, 2, out_2)
        self.assertIn("emails_da_conta: 2", out_2)
        self.assertEqual(f.db.execute("SELECT count(*) FROM conversions").fetchone()[0], 0)
        self.assertEqual(f.db.execute("SELECT count(*) FROM conta_email").fetchone()[0], 0)
        self.assertEqual(f.db.execute("SELECT count(*) FROM conta_email_pedido").fetchone()[0], 0)

    def test_cen12_reconciliacao_1_pessoa_2_pessoas_0_pessoas_lixeira_e_limpeza_pedidos(self):
        # 1a) 1 Pessoa com parte dos emails, SEM conversão pendente -> acrescenta adicional e preserva os existentes!
        f1 = Fake(people=[person("p1", "p@x.com", extra=["antigo@x.com"])])
        self._link(f1, "novo@x.com", "p@x.com")
        c_dry, _ = run(f1, apply=False)
        self.assertEqual(c_dry["pessoas_a_atualizar"], 1)
        self.assertEqual(f1.people["p1"]["emails"]["additionalEmails"], ["antigo@x.com"])
        c_app, out_app = run(f1, apply=True)
        self.assertEqual(c_app["pessoas_a_atualizar"], 1)
        self.assertEqual(f1.people["p1"]["emails"]["primaryEmail"], "p@x.com")
        self.assertEqual(f1.people["p1"]["emails"]["additionalEmails"], ["antigo@x.com", "novo@x.com"])
        self.assertIn("gravado", out_app)

        # 1b) 1 Pessoa já com todos os emails -> nada
        c_noop, _ = run(f1, apply=True)
        self.assertEqual(c_noop["pessoas_a_atualizar"], 0)
        self.assertEqual(c_noop["pessoas_a_juntar"], 0)

        # 2) 2 ou mais Pessoas ativas: UniaoPessoasTwentyTest (issue #363).

        # 3) 0 Pessoas no Twenty + conversão pendente nos dois emails -> grupo único, principal em primaryEmail e adicional em additionalEmails
        f0 = Fake()
        self._link(f0, "a@z.com", "p@z.com")
        f0.add(1, "p@z.com", action="site_login", material=None, interests=(), verified=1)
        f0.add(2, "a@z.com", action="material_download", material="planilha-custos-ia", verified=1)
        c0, _ = run(f0, apply=True)
        self.assertEqual(c0["pessoas_a_criar"], 1)
        self.assertEqual(len(f0.people), 1)
        p_new = next(iter(f0.people.values()))
        self.assertEqual(p_new["emails"], {"primaryEmail": "p@z.com", "additionalEmails": ["a@z.com"]})
        self.assertEqual(len(f0.convs), 2)
        self.assertEqual({cv["pessoaId"] for cv in f0.convs.values()}, {p_new["id"]})

        # 3b) 0 Pessoas + apenas pedidos não comprovados -> ficam em pedido_sem_pessoa; se um comprovar, cria 1 Pessoa para os 2!
        f0u = Fake()
        self._link(f0u, "a@u.com", "p@u.com")
        f0u.add(1, "p@u.com", action="material_request", verified=0)
        f0u.add(2, "a@u.com", action="material_request", verified=0)
        c0u, _ = run(f0u, apply=True)
        self.assertEqual(c0u["pedido_sem_pessoa"], 2)
        self.assertEqual(c0u["pessoas_a_criar"], 0)
        self.assertEqual(len(f0u.people), 0)

        # 4) Algum dos emails só na lixeira sem Pessoa ativa -> nada (vale regra de hoje)
        ft = Fake(people=[person("p1", "p@t.com"), person("p2", "lixo@t.com", deletedAt="2026-12-01T00:00:00.000Z")])
        self._link(ft, "lixo@t.com", "p@t.com")
        ft.add(1, "lixo@t.com", verified=1)
        ct, _ = run(ft, apply=True)
        self.assertEqual(ct["pessoas_a_juntar"], 0)
        self.assertEqual(ct["pessoa_na_lixeira"], 1)
        self.assertEqual(ft.people["p1"]["emails"]["additionalEmails"], [])

        # 4b) Regressão Codex P2 #2: P só na lixeira impede A de criar outra Pessoa no plano de conversões!
        ft2 = Fake(people=[person("p1", "p@trash.com", deletedAt="2026-12-01T00:00:00.000Z")])
        self._link(ft2, "a@trash.com", "p@trash.com")
        ft2.add(1, "a@trash.com", verified=1)
        ct2, _ = run(ft2, apply=True)
        self.assertEqual(ct2["pessoas_a_criar"], 0)
        self.assertEqual(ct2["pessoa_na_lixeira"], 1)
        self.assertEqual(len(ft2.people), 1)
        self.assertEqual(len(ft2.convs), 0)

        # 5) Limpeza de conta_email_pedido vencido há > 24h junto de _prune_expired_marks
        fp = Fake()
        fp.db.execute(
            "INSERT INTO conta_email_pedido (token_hash, principal, email, criado_em, expira_em) VALUES (?, ?, ?, ?, ?)",
            ("1" * 64, "p@l.com", "a@l.com", "2020-01-01T00:00:00.000Z", "2020-01-01T01:00:00.000Z"),
        )
        fp.db.execute(
            "INSERT INTO conta_email_pedido (token_hash, principal, email, criado_em, expira_em) VALUES (?, ?, ?, ?, ?)",
            ("2" * 64, "p@l.com", "b@l.com", "2099-01-01T00:00:00.000Z", "2099-01-01T01:00:00.000Z"),
        )
        fp.db.commit()
        cp_dry, _ = run(fp, apply=False)
        self.assertEqual(cp_dry["pedidos_vinculo_vencidos"], 1)
        cp_app, _ = run(fp, apply=True)
        self.assertEqual(cp_app["pedidos_vinculo_vencidos"], 1)
        rem = [r[0] for r in fp.db.execute("SELECT token_hash FROM conta_email_pedido").fetchall()]
        self.assertEqual(rem, ["2" * 64])


class UniaoPessoasTwentyTest(unittest.TestCase):
    """Junção automática das Pessoas de uma conta unida (issue #363)."""
    setUp, tearDown = UniaoContasTest.setUp, UniaoContasTest.tearDown
    _cli, _link = UniaoContasTest._cli, UniaoContasTest._link

    P, A, B = "p@y.com", "a@y.com", "b@y.com"

    def _fake(self, *people, links=(A,), **kw):
        f = Fake(people=people, schema=True, **kw)
        for n, t in (("bloqueado", "BOOLEAN"), (S.EXCLUSAO_FIELD_NAME, "DATE_TIME")):
            f.person_fields[n] = {"id": f"pf-{n}", "name": n, "type": t, "options": None}
        if any("pessoasUnidas" in p for p in people):
            f.person_fields["pessoasUnidas"] = {"id": "pf-unidas", "name": "pessoasUnidas", "type": "TEXT", "options": None}
        for em in links:
            self._link(f, em, self.P)
        return f

    def _merges(self, f):
        return [d for m, p, d, _ in f.calls if p == "/rest/people/merge"]

    def _emails(self, f, pid):
        e = f.people[pid]["emails"]
        return e["primaryEmail"], sorted(e["additionalEmails"] or [])

    def _not_merged(self, f, n=2):
        f.calls.clear()
        c, _ = run(f, apply=True)
        self.assertEqual((c["pessoas_a_juntar"], c["pessoas_unidas"], c["uniao_de_pessoas_falhou"]), (1, 0, 0))
        self.assertEqual(len([p for p in f.people.values() if not p.get("deletedAt")]), n)
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))

    def test_duas_pessoas_viram_uma_com_conversoes_e_ids_do_d1(self):
        f = self._fake(person("p1", self.P, extra=["velho@y.com"]), person("p2", self.A), person("p9", "fora@y.com"))
        f.add(1, self.P)
        f.add(2, self.A)
        f.add(3, "fora@y.com")
        f.db.execute("DELETE FROM conta_email")
        run(f, apply=True)  # antes da união: cada conversão na própria Pessoa
        self.assertEqual([f.row(n)["twenty_person_id"] for n in (1, 2, 3)], ["p1", "p2", "p9"])
        for ctx, em, pid in (("site", self.P, "p1"), ("site", self.A, "p2"), ("site", "fora@y.com", "p9")):
            f.db.execute("INSERT INTO heating (context, email, score, band, signals, computed_at, twenty_person_id) "
                         "VALUES (?, ?, 5, 'frio', '[]', '2026-12-24T13:53:01.754Z', ?)", (ctx, em, pid))
        self._link(f, self.A, self.P)

        f.calls.clear()
        c, out = run(f, apply=True)
        self.assertEqual((c["pessoas_unidas"], c["pessoas_a_juntar"], c["uniao_de_pessoas_falhou"]), (1, 0, 0))
        self.assertEqual(c["ids_de_pessoa_trocados"], 2)
        self.assertEqual(self._merges(f), [{"ids": ["p1", "p2"], "conflictPriorityIndex": 0}])
        self.assertEqual(set(f.people), {"p1", "p9"})
        self.assertEqual(self._emails(f, "p1"), (self.P, [self.A, "velho@y.com"]))
        self.assertEqual({k[-1]: v["pessoaId"] for k, v in conv_by_event(f).items()}, {"1": "p1", "2": "p1", "3": "p9"})
        self.assertEqual([f.row(n)["twenty_person_id"] for n in (1, 2, 3)], ["p1", "p1", "p9"])
        self.assertEqual([r[0] for r in f.db.execute("SELECT twenty_person_id FROM heating ORDER BY email")], ["p1", "p9", "p1"])
        self.assertNotIn("@", out)

        f.calls.clear()
        c, _ = run(f, apply=True)  # idempotente
        self.assertEqual((c["pessoas_unidas"], c["pessoas_a_juntar"], c["pessoas_a_atualizar"]), (0, 0, 0))
        self.assertEqual((f.twenty_writes(), f.d1_writes()), ([], []))

    def test_conversoes_pendentes_dos_dois_emails_vao_para_a_que_ficou(self):
        f = self._fake(person("p1", self.P), person("p2", self.A))
        f.add(1, self.P)
        f.add(2, self.A)
        # A conversão 2 já está no Twenty, ligada à Pessoa que sai, mas o D1 ainda não foi marcado (queda anterior).
        f.convs["c2"] = {"id": "c2", "eventoId": hexid(2), "pessoaId": "p2"}
        c, _ = run(f, apply=True)
        self.assertEqual((c["pessoas_unidas"], c["conversoes_a_criar"], c["pessoas_a_criar"]), (1, 1, 0))
        self.assertEqual({cv["pessoaId"] for cv in f.convs.values()}, {"p1"})
        self.assertEqual([f.row(n)["twenty_person_id"] for n in (1, 2)], ["p1", "p1"])
        self.assertEqual(f.pending(), [])

    def test_ids_a_preencher_apontam_para_a_que_ficou(self):
        f = self._fake(person("p1", self.P), person("p2", self.A))
        f.add(2, self.A, synced="2026-12-01T00:00:00.000Z")
        f.convs["c2"] = {"id": "c2", "eventoId": hexid(2), "pessoaId": "p2"}
        c, _ = run(f, apply=True)
        self.assertEqual((c["pessoas_unidas"], c["ids_a_preencher"]), (1, 1))
        self.assertEqual(f.row(2)["twenty_person_id"], "p1")

    def test_tres_pessoas_e_terceiro_email_sem_pessoa(self):
        f = self._fake(person("p1", self.P), person("p2", self.A), person("p3", self.B), links=(self.A, self.B))
        c, _ = run(f, apply=True)
        self.assertEqual((c["pessoas_unidas"], set(f.people)), (2, {"p1"}))
        self.assertEqual(self._emails(f, "p1"), (self.P, [self.A, self.B]))

        f = self._fake(person("p1", self.P), person("p2", self.A), links=(self.A, self.B))
        f.add(1, self.B)
        c, _ = run(f, apply=True)
        self.assertEqual((c["pessoas_unidas"], c["pessoas_a_criar"], set(f.people)), (1, 0, {"p1"}))
        self.assertEqual(self._emails(f, "p1"), (self.P, [self.A, self.B]))
        self.assertEqual({cv["pessoaId"] for cv in f.convs.values()}, {"p1"})

    def test_quem_fica(self):
        novo, velho = "2026-05-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"
        casos = {
            "principal da conta em primaryEmail, mesmo mais nova": (
                [person("p1", self.A, created=velho), person("p2", self.P, created=novo)], "p2"),
            "principal entre os adicionais": (
                [person("p1", self.A, created=velho), person("p2", self.B, extra=[self.P], created=novo)], "p2"),
            "nenhuma com o principal: a mais antiga": (
                [person("p1", self.A, created=novo), person("p2", self.B, created=velho)], "p2"),
        }
        for nome, (people, fica) in casos.items():
            with self.subTest(nome):
                f = self._fake(*people, links=(self.A, self.B))
                run(f, apply=True)
                self.assertEqual(set(f.people), {fica})
                self.assertEqual(set(TS._emails(f.people[fica])), {self.P, self.A, self.B})

    def test_bloqueio_comprovacao_e_ultima_conversao_sobrevivem(self):
        velho, novo = "2026-12-01T00:00:00.000Z", "2026-12-20T00:00:00.000Z"
        f = self._fake(
            person("p1", self.P, bloqueado=False, siteEmailComprovado=False, siteUltimaConversao=velho, siteGaClientId="1.1"),
            person("p2", self.A, bloqueado=True, siteEmailComprovado=True, siteUltimaConversao=novo, siteGaClientId="2.2"))
        run(f, apply=True)
        p = f.people["p1"]
        self.assertEqual((p["bloqueado"], p["siteEmailComprovado"], p["siteUltimaConversao"], p["siteGaClientId"]),
                         (True, True, novo, "2.2"))
        # Gravado antes do merge: se ele falhar, o bloqueio já está nas duas.
        self.assertEqual([p for _, p in f.twenty_writes() if p != "/metadata"], ["/rest/people/p1", "/rest/people/merge"])

        # O contrário: a que fica já tem tudo, e antes só vai o id da que sai.
        f = self._fake(person("p1", self.P, bloqueado=True, siteEmailComprovado=True, siteUltimaConversao=novo, siteGaClientId="1.1"),
                       person("p2", self.A, bloqueado=False, siteEmailComprovado=False, siteUltimaConversao=velho, siteGaClientId="2.2"))
        run(f, apply=True)
        p = f.people["p1"]
        self.assertEqual((p["bloqueado"], p["siteUltimaConversao"], p["siteGaClientId"]), (True, novo, "1.1"))
        self.assertEqual([d for m, p, d, _ in f.calls if m == "PATCH" and p == "/rest/people/p1"], [{"pessoasUnidas": "p2"}])

    def test_nao_junta_quando_a_pessoa_pode_ser_de_outro(self):
        with self.subTest("email principal fora da conta"):
            f = self._fake(person("p1", self.P), person("p2", "colega@y.com", extra=[self.A]))
            self._not_merged(f)
        with self.subTest("email de outra conta unida"):
            f = self._fake(person("p1", self.P), person("p2", self.A, extra=["dono@w.com", "z@w.com"]))
            self._link(f, "z@w.com", "dono@w.com")
            self._not_merged(f)
        with self.subTest("remoção de dados pedida"):
            f = self._fake(person("p1", self.P), person("p2", self.A, **{S.EXCLUSAO_FIELD_NAME: "2026-12-20T00:00:00.000Z"}))
            self._not_merged(f)
        with self.subTest("sem email principal e com adicional fora da conta"):
            f = self._fake(person("p1", self.P), person("p2", "", extra=[self.A, "colega@y.com"]))
            self._not_merged(f)

    def test_nao_junta_e_nao_cria_terceira_pessoa(self):
        f = self._fake(person("p1", self.P), person("p2", "colega@y.com", extra=[self.A]), links=(self.A, self.B))
        f.add(1, self.B)
        c, _ = run(f, apply=True)
        self.assertEqual((c["pessoas_a_juntar"], c["pessoas_a_criar"], c["conversoes_a_criar"]), (1, 0, 0))
        self.assertEqual((len(f.people), len(f.convs)), (2, 0))

    def test_pessoa_mudou_entre_a_listagem_e_a_releitura(self):
        def muda(f, efeito):
            def fail(m, p, d):
                if m == "GET" and p == "/rest/people/p2":
                    f.fail = None
                    efeito(f.people)
            f.fail = fail
        for nome, efeito, restam in (
            ("trocou de email", lambda ps: ps["p2"].update(emails={"primaryEmail": self.A, "additionalEmails": ["x@y.com"]}), 2),
            ("trocou o principal pelo adicional", lambda ps: ps["p2"].update(
                emails={"primaryEmail": "b@y.com", "additionalEmails": [self.A]}), 2),
            ("foi para a lixeira", lambda ps: ps["p2"].update(deletedAt="2026-12-25T00:00:00.000Z"), 1),
            ("foi apagada", lambda ps: ps.pop("p2"), 1),
            ("pediu remoção", lambda ps: ps["p2"].update({S.EXCLUSAO_FIELD_NAME: "2026-12-25T00:00:00.000Z"}), 2),
        ):
            with self.subTest(nome):
                f = self._fake(person("p1", self.P), person("p2", self.A, extra=[self.B]), links=(self.A, self.B))
                muda(f, efeito)
                self._not_merged(f, restam)

    def test_conversao_nao_vai_para_quem_perdeu_o_email_durante_a_rodada(self):
        f = self._fake(person("p1", self.P), person("p2", self.A))
        f.add(1, self.A)

        def fail(m, p, d):
            if m == "GET" and p == "/rest/people/p2":
                f.fail = None
                f.people["p2"]["emails"] = {"primaryEmail": "colega@y.com", "additionalEmails": []}
        f.fail = fail
        c, _ = run(f, apply=True)
        self.assertEqual((c["pessoas_a_juntar"], c["pessoas_a_criar"], f.convs, len(f.pending())), (1, 0, {}, 1))
        run(f, apply=True)  # na rodada seguinte o email vai para a p1, e a conversão também
        self.assertEqual([cv["pessoaId"] for cv in f.convs.values()], ["p1"])
        self.assertEqual(f.row(1)["twenty_person_id"], "p1")

    def test_recusa_nao_faz_a_ultima_conversao_andar_para_tras(self):
        f = self._fake(person("p1", self.P, siteUltimaConversao="2026-12-01T00:00:00.000Z"),
                       person("p2", self.A, siteUltimaConversao="2026-12-20T00:00:00.000Z"))
        f.add(1, self.P, when="2026-12-10T00:00:00.000Z")
        f.fail = lambda m, p, d: (400, {}) if p == "/rest/people/merge" else None
        c, _ = run(f, apply=True)
        self.assertEqual(c["uniao_de_pessoas_falhou"], 1)
        self.assertEqual(f.people["p1"]["siteUltimaConversao"], "2026-12-20T00:00:00.000Z")

    def test_simulacao_preve_o_mesmo_que_a_gravacao(self):
        def fake():
            f = self._fake(
                bare_person("p1", self.P, bloqueado=False, siteInteresses=["CUSTO_IA"], phones={"primaryPhoneNumber": "1"},
                            linkedinLink={"primaryLinkUrl": "u1"}),
                person("p2", self.A, siteInteresses=["EXPERT_INSIGHTS"], bloqueado=True, phones={"primaryPhoneNumber": "2"},
                       linkedinLink={"primaryLinkUrl": "u2"}, siteUltimaConversao="2026-12-20T00:00:00.000Z",
                       siteEmailComprovado=True))
            f.add_profile(self.P, name="Ana Souza", role="Diretora")  # a p2 já tem outro nome e cargo: conflito
            f.add(1, self.A, interests=(EXPERT,))  # nada a mudar na Pessoa: a união já traz tudo
            return f
        sim, real = fake(), fake()
        c_sim, _ = run(sim)
        c_real, _ = run(real, apply=True)
        ignora = {"linhas_marcadas", "objeto_a_criar", "campos_a_criar", "opcoes_a_criar"}
        self.assertEqual({k: v for k, v in c_sim.items() if k not in ignora}, {k: v for k, v in c_real.items() if k not in ignora})
        self.assertEqual((c_sim["conflito_perfil_crm"], c_sim["perfis_a_atualizar"], c_sim["pessoas_a_atualizar"]), (2, 0, 0))
        p = real.people["p1"]
        self.assertEqual((p["phones"]["primaryPhoneNumber"], p["phones"]["additionalPhones"]), ("1", [{"number": "2"}]))
        self.assertEqual((p["linkedinLink"]["primaryLinkUrl"], p["linkedinLink"]["secondaryLinks"]), ("u1", [{"url": "u2"}]))

    def test_bloqueio_marcado_depois_da_listagem_vale(self):
        f = self._fake(person("p1", self.P, bloqueado=False), person("p2", self.A, bloqueado=False))

        def fail(m, p, d):
            if m == "GET" and p == "/rest/people/p2":
                f.people["p2"]["bloqueado"] = True
        f.fail = fail
        run(f, apply=True)
        self.assertIs(f.people["p1"]["bloqueado"], True)

    def test_recusa_do_twenty_nao_para_as_outras_contas_e_alerta(self):
        f = self._fake(person("p1", self.P), person("p2", self.A), person("q1", "p@k.com"), person("q2", "a@k.com"))
        self._link(f, "a@k.com", "p@k.com")
        f.add(1, "a@k.com", synced="2026-12-01T00:00:00.000Z", twenty_person_id="q2")
        f.fail = lambda m, p, d: ((400, {"error": "BadRequestException"})
                                  if p == "/rest/people/merge" and "q1" in d["ids"] else None)
        rc, out, err = self._cli(f, "--apply")
        self.assertEqual(rc, 2)
        self.assertIn("uniao_de_pessoas_falhou: 1", out)
        self.assertIn("pessoas_unidas: 1", out)
        self.assertIn("uniao_de_pessoas_falhou=1", err)
        self.assertNotIn("@", out + err)
        self.assertEqual(set(f.people), {"p1", "q1", "q2"})
        self.assertEqual(f.row(1)["twenty_person_id"], "q2")  # recusa não mexe no D1: a Conversão continua na q2
        f.fail = None
        rc, out, _ = self._cli(f, "--apply")  # a rodada seguinte conclui
        self.assertEqual((rc, set(f.people), f.row(1)["twenty_person_id"]), (0, {"p1", "q1"}, "q1"))

    def test_erro_na_resposta_com_a_juncao_feita_conta_como_feita(self):
        f = self._fake(person("p1", self.P), person("p2", self.A))

        def fail(m, p, d):
            if p == "/rest/people/merge":
                f._merge_people(d)
                return 502, {}
        f.fail = fail
        c, _ = run(f, apply=True)
        self.assertEqual((c["pessoas_unidas"], c["uniao_de_pessoas_falhou"], set(f.people)), (1, 0, {"p1"}))

    def test_queda_antes_do_merge_se_repete_na_rodada_seguinte(self):
        f = self._fake(person("p1", self.P, bloqueado=False), person("p2", self.A, bloqueado=True))
        f.add(2, self.A, synced="2026-12-01T00:00:00.000Z", twenty_person_id="p2")

        def queda(m, p, d):
            if p == "/rest/people/merge":
                raise OSError("rede")
        f.fail = queda
        with self.assertRaises(OSError):
            run(f, apply=True)
        self.assertEqual(set(f.people), {"p1", "p2"})
        self.assertIs(f.people["p1"]["bloqueado"], True)
        f.fail = None
        c, _ = run(f, apply=True)
        self.assertEqual((c["pessoas_unidas"], set(f.people), f.row(2)["twenty_person_id"]), (1, {"p1"}, "p1"))

    def test_queda_entre_o_merge_e_o_d1_se_corrige_na_rodada_seguinte(self):
        f = self._fake(person("p1", self.P), person("p2", self.A, extra=["velho@y.com"]), person("p9", "fora@y.com"))
        # Só o email antigo da p2, que não está no vínculo da conta, guarda o id dela.
        for n, em, pid in ((1, self.P, "p1"), (3, "velho@y.com", "p2"), (4, "fora@y.com", "sumiu")):
            f.add(n, em, synced="2026-12-01T00:00:00.000Z", twenty_person_id=pid)

        def queda(m, p, d):
            if p == "/rest/people/merge":
                f._merge_people(d)
                raise OSError("rede")
        f.fail = queda
        with self.assertRaises(OSError):
            run(f, apply=True)
        self.assertEqual((set(f.people), f.row(3)["twenty_person_id"]), ({"p1", "p9"}, "p2"))
        f.fail = None
        f.calls.clear()
        c, _ = run(f)
        self.assertEqual((c["ids_de_pessoa_trocados"], f.d1_writes()), (1, []))
        c, _ = run(f, apply=True)
        self.assertEqual((c["pessoas_unidas"], c["ids_de_pessoa_trocados"]), (0, 1))
        # O email que não é de conta unida fica como está.
        self.assertEqual([f.row(n)["twenty_person_id"] for n in (1, 3, 4)], ["p1", "p1", "sumiu"])

    def test_id_da_que_saiu_e_trocado_mesmo_com_email_fora_do_crm(self):
        f = self._fake(person("p1", self.P), person("p2", self.A))
        f.add(1, "retirado@y.com", synced="2026-12-01T00:00:00.000Z", twenty_person_id="p2")  # email que a p2 já não tem
        run(f, apply=True)
        self.assertEqual(f.row(1)["twenty_person_id"], "p1")

    def test_id_de_pessoa_na_lixeira_nao_e_trocado(self):
        f = self._fake(person("p1", self.P, extra=[self.A]), person("p5", "outro@y.com", deletedAt="2026-12-01T00:00:00.000Z"))
        f.add(1, self.A, synced="2026-12-01T00:00:00.000Z", twenty_person_id="p5")
        c, _ = run(f, apply=True)
        self.assertEqual((c["ids_de_pessoa_trocados"], f.row(1)["twenty_person_id"]), (0, "p5"))

    def _queda_depois_do_merge(self, f):
        def queda(m, p, d):
            if p == "/rest/people/merge":
                f._merge_people(d)
                raise OSError("rede")
        f.fail = queda
        with self.assertRaises(OSError):
            run(f, apply=True)
        f.fail = None
        self.assertEqual(set(f.people), {"p1"})

    def _so_heating(self):
        """Email que já saiu da p2 no CRM e só tem nota no D1: nada além do id da p2 o liga à conta."""
        f = self._fake(person("p1", self.P), person("p2", self.A))
        f.db.execute("INSERT INTO heating (context, email, score, band, signals, computed_at, twenty_person_id) "
                     "VALUES ('site', 'retirado@y.com', 5, 'frio', '[]', '2026-12-24T13:53:01.754Z', 'p2')")
        self._queda_depois_do_merge(f)
        return f

    def _pid_heating(self, f):
        return [r[0] for r in f.db.execute("SELECT twenty_person_id FROM heating")]

    def test_queda_com_email_fora_do_crm_se_corrige_na_rodada_seguinte(self):
        f = self._so_heating()
        self.assertEqual(self._pid_heating(f), ["p2"])
        c, _ = run(f, apply=True)
        self.assertEqual((c["ids_de_pessoa_trocados"], self._pid_heating(f)), (1, ["p1"]))

    def test_queda_e_vinculo_removido_se_corrige_na_proxima_atividade(self):
        # Limite aceito na #363: sem vínculo e sem nada pendente a rodada não lista as Pessoas, e o id antigo espera.
        f = self._so_heating()
        f.db.execute("DELETE FROM conta_email")
        run(f, apply=True)
        self.assertEqual(self._pid_heating(f), ["p2"])
        f.add(1, "novo@y.com")
        run(f, apply=True)
        self.assertEqual(self._pid_heating(f), ["p1"])

    def test_forget_depois_de_queda_acha_a_pessoa_que_ficou(self):
        f = self._so_heating()
        c, _ = forget(f, "retirado@y.com", apply=True)
        self.assertEqual((c["pessoas_marcadas_exclusao"], c["exclusao_sem_pessoa"]), (1, 0))
        self.assertTrue(f.people["p1"][S.EXCLUSAO_FIELD_NAME])

    def test_forget_que_falha_ao_marcar_acha_a_pessoa_na_segunda_tentativa(self):
        f = self._fake(person("p1", self.P), person("p2", self.A))
        f.add(1, "retirado@y.com", synced="2026-12-01T00:00:00.000Z", twenty_person_id="p2")
        f.convs["c1"] = {"id": "c1", "eventoId": hexid(1), "pessoaId": "p2"}
        self._queda_depois_do_merge(f)
        f.fail = lambda m, p, d: (500, {}) if m == "PATCH" and p == "/rest/people/p1" else None
        with self.assertRaises(S.SyncError):
            forget(f, "retirado@y.com", apply=True)
        self.assertEqual((f.convs, f.row(1)["twenty_person_id"]), ({}, "p2"))  # a Conversão já foi, o diário ficou
        f.fail = None
        c, _ = forget(f, "retirado@y.com", apply=True)
        self.assertEqual(c["pessoas_marcadas_exclusao"], 1)
        self.assertTrue(f.people["p1"][S.EXCLUSAO_FIELD_NAME])

    def test_client_id_e_data_ficam_como_se_tudo_fosse_da_mesma_pessoa(self):
        velho, novo = "2026-12-01T00:00:00.000Z", "2026-12-20T00:00:00.000Z"
        # Com o histórico no D1: a p1 tem 01/12 (1.1) e 20/12 (sem client_id); a p2, 10/12 (2.2).
        f = self._fake(person("p1", self.P, siteUltimaConversao=novo, siteGaClientId="1.1"),
                       person("p2", self.A, siteUltimaConversao="2026-12-10T00:00:00.000Z", siteGaClientId="2.2"))
        for n, em, quando, ga in ((1, self.P, velho, "1.1"), (2, self.A, "2026-12-10T00:00:00.000Z", "2.2"), (3, self.P, novo, None)):
            f.add(n, em, when=quando, synced=novo, ga=ga)  # sem o id da Pessoa: só o email liga a linha
        run(f, apply=True)
        self.assertEqual((f.people["p1"]["siteUltimaConversao"], f.people["p1"]["siteGaClientId"]), (novo, "2.2"))

        # Três Pessoas; a conversão com o último client_id é de um email que a p2 já não tem no CRM.
        f = self._fake(person("p1", self.P, siteUltimaConversao=velho, siteGaClientId="1.1"),
                       person("p2", self.A, siteUltimaConversao="2026-12-10T00:00:00.000Z", siteGaClientId="2.2"),
                       person("p3", self.B, siteUltimaConversao=novo), links=(self.A, self.B))
        for n, em, quando, ga, pid in ((1, self.P, velho, "1.1", "p1"), (2, "retirado@y.com", "2026-12-10T00:00:00.000Z", "2.2", "p2"),
                                       (3, self.B, novo, None, "p3"), (4, "fora@y.com", novo, "9.9", "p9")):
            f.add(n, em, when=quando, synced=novo, ga=ga, twenty_person_id=pid)
        run(f, apply=True)
        self.assertEqual((f.people["p1"]["siteUltimaConversao"], f.people["p1"]["siteGaClientId"]), (novo, "2.2"))

        # A conversão com o último client_id ainda aponta no D1 para a p0, que a p1 absorveu antes de uma queda.
        f = self._fake(person("p1", self.A, pessoasUnidas="p0", siteUltimaConversao="2026-12-10T00:00:00.000Z", siteGaClientId="2.2"),
                       person("p2", self.P, siteUltimaConversao=novo, siteGaClientId="1.1"))
        for n, em, quando, ga, pid in ((1, "retirado@y.com", "2026-12-10T00:00:00.000Z", "2.2", "p0"),
                                       (2, self.P, velho, "1.1", "p2"), (3, self.P, novo, None, "p2")):
            f.add(n, em, when=quando, synced=novo, ga=ga, twenty_person_id=pid)
        run(f, apply=True)
        self.assertEqual((f.people["p2"]["siteUltimaConversao"], f.people["p2"]["siteGaClientId"]), (novo, "2.2"))

        # Sem histórico no D1, pelos campos das Pessoas: três datas, e a mais recente sem client_id.
        f = self._fake(person("p1", self.P, siteUltimaConversao=velho, siteGaClientId="1.1"),
                       person("p2", self.A, siteUltimaConversao="2026-12-10T00:00:00.000Z", siteGaClientId="2.2"),
                       person("p3", self.B, siteUltimaConversao=novo), links=(self.A, self.B))
        run(f, apply=True)
        self.assertEqual((f.people["p1"]["siteUltimaConversao"], f.people["p1"]["siteGaClientId"]), (novo, "2.2"))
        for ga_velho, ga_novo in (("1.1", None), (None, "2.2"), ("1.1", "2.2"), (None, None)):
            linhas = [{"when": velho, "ga": ga_velho, "id": "a", "interests": {}, "verified": True},
                      {"when": novo, "ga": ga_novo, "id": "b", "interests": {}, "verified": True}]
            uma_so = S.person_patch(None, linhas[:1])
            uma_so.update(S.person_patch(uma_so, linhas[1:]))
            for da_que_fica, da_que_sai in (linhas, linhas[::-1]):
                with self.subTest(ga_velho=ga_velho, ga_novo=ga_novo, fica=da_que_fica["when"]):
                    f = self._fake(*(person(pid, em, siteUltimaConversao=r["when"], siteGaClientId=r["ga"])
                                     for pid, em, r in (("p1", self.P, da_que_fica), ("p2", self.A, da_que_sai))))
                    run(f, apply=True)
                    self.assertEqual((f.people["p1"]["siteUltimaConversao"], f.people["p1"].get("siteGaClientId")),
                                     (uma_so["siteUltimaConversao"], uma_so.get("siteGaClientId")))

    def test_id_disputado_por_duas_pessoas_para_o_comando(self):
        f = self._fake(person("p1", self.P, pessoasUnidas="p0"), person("p2", "fora@y.com", pessoasUnidas="p0"))
        f.add(1, "retirado@y.com", synced="2026-12-01T00:00:00.000Z", twenty_person_id="p0")
        for comando in (lambda: run(f, apply=True), lambda: forget(f, "retirado@y.com", apply=True)):
            with self.assertRaisesRegex(S.SyncError, "o mesmo id em pessoasUnidas"):
                comando()
        self.assertEqual(f.row(1)["twenty_person_id"], "p0")

    def test_ids_unidos_acumulam_e_sobrevivem_a_outra_juncao(self):
        f = self._fake(person("p0", self.P), person("p1", self.A, pessoasUnidas="p7 p8"), person("p2", self.B), links=(self.A, self.B))
        f.add(1, "velho@y.com", synced="2026-12-01T00:00:00.000Z", twenty_person_id="p7")
        run(f, apply=True)
        self.assertEqual((set(f.people), f.people["p0"]["pessoasUnidas"].split()), ({"p0"}, ["p1", "p7/p1", "p8/p1", "p2"]))
        self.assertEqual(f.row(1)["twenty_person_id"], "p0")

    def test_id_de_pessoa_que_ainda_existe_nao_e_trocado(self):
        # Junção recusada depois de gravar o id: a p2 continua sendo ela mesma no D1 e nas remoções.
        ps = [person("p1", self.P, pessoasUnidas="p2 p3"), person("p2", self.A),
              person("p3", self.B, deletedAt="2026-12-01T00:00:00.000Z")]
        self.assertEqual(S.absorbed_ids(ps), {})
        self.assertEqual({k: v["id"] for k, v in S.active_by_ref(ps).items()}, {"p1": "p1", "p2": "p2"})
        self.assertEqual({k: v["id"] for k, v in S.active_by_ref(ps[:1]).items()}, {"p1": "p1", "p2": "p1", "p3": "p1"})

    def _id_herdado(self):
        """A p1 absorveu a p0, mas o D1 ainda guarda a p0 (queda), num email que já saiu do CRM."""
        f = self._fake(person("p1", self.A, pessoasUnidas="p0"), person("p2", self.P))
        f.add(1, "retirado@y.com", synced="2026-12-01T00:00:00.000Z", twenty_person_id="p0")
        f.convs["c1"] = {"id": "c1", "eventoId": hexid(1), "pessoaId": "p1"}
        return f

    def test_juncao_recusada_nao_leva_os_ids_herdados(self):
        f = self._id_herdado()
        f.fail = lambda m, p, d: (400, {}) if p == "/rest/people/merge" else None
        c, _ = run(f, apply=True)
        self.assertEqual((c["uniao_de_pessoas_falhou"], f.row(1)["twenty_person_id"]), (1, "p1"))
        self.assertEqual((f.people["p1"]["pessoasUnidas"], f.people["p2"]["pessoasUnidas"]), ("p0", ""))
        f.fail = None
        run(f, apply=True)
        self.assertEqual((f.people["p2"]["pessoasUnidas"], f.row(1)["twenty_person_id"]), ("p1 p0/p1", "p2"))

    def test_forget_com_juncao_interrompida_marca_a_pessoa_certa(self):
        f = self._id_herdado()

        def queda(m, p, d):
            if p == "/rest/people/merge":
                raise OSError("rede")
        f.fail = queda
        with self.assertRaises(OSError):
            run(f, apply=True)
        self.assertEqual(f.people["p2"]["pessoasUnidas"], "p1 p0/p1")
        f.fail = None
        c, _ = forget(f, "retirado@y.com", apply=True)
        self.assertEqual(c["pessoas_marcadas_exclusao"], 1)
        self.assertTrue(f.people["p1"][S.EXCLUSAO_FIELD_NAME])
        self.assertFalse(f.people["p2"].get(S.EXCLUSAO_FIELD_NAME))

    def test_juncao_interrompida_nao_disputa_com_a_que_acontece_depois(self):
        # A p2 ficou com os ids de uma tentativa que caiu; depois o vínculo mudou de conta, e a p1 foi para a p3.
        def fake(**extra):
            f = self._fake(person("p1", self.A, pessoasUnidas="p0"), person("p2", self.P, pessoasUnidas="p9 p1 p0/p1", **extra),
                           person("p3", "novo@y.com"), links=())
            self._link(f, self.A, "novo@y.com")
            f.add(1, "retirado@y.com", synced="2026-12-01T00:00:00.000Z", twenty_person_id="p0")
            return f
        f = fake()
        c, _ = run(f)
        self.assertEqual((c["pessoas_unidas"], c["ids_de_pessoa_trocados"], f.twenty_writes()), (1, 1, []))
        run(f, apply=True)
        self.assertEqual((f.people["p2"]["pessoasUnidas"], f.people["p3"]["pessoasUnidas"]), ("p9", "p1 p0/p1"))
        self.assertEqual(S.absorbed_ids(list(f.people.values())), {"p9": "p2", "p1": "p3", "p0": "p3"})

        f = fake(deletedAt="2026-12-20T00:00:00.000Z")  # a da tentativa está na lixeira
        run(f)
        run(f, apply=True)
        self.assertEqual((f.row(1)["twenty_person_id"], S.absorbed_ids(list(f.people.values()))), ("p3", {"p1": "p3", "p0": "p3"}))
        c, _ = forget(f, "retirado@y.com", apply=True)
        self.assertTrue(f.people["p3"][S.EXCLUSAO_FIELD_NAME])

    def test_simulacao_ignora_tentativa_interrompida_mesmo_relendo_a_pessoa(self):
        # A p2 guarda a tentativa e é relida depois de a p1 ter ido para a p3 na mesma simulação.
        f = self._fake(person("p1", self.A, pessoasUnidas="p0"), person("p2", self.P, pessoasUnidas="p1 p0/p1"),
                       person("p3", "a1@k.com"), person("p4", "colega@y.com", extra=[self.B]), links=())
        self._link(f, self.A, "a1@k.com")
        self._link(f, self.B, self.P)
        c, _ = run(f)
        self.assertEqual((c["pessoas_unidas"], c["pessoas_a_juntar"], f.twenty_writes()), (1, 1, []))

    def test_campo_dos_ids_e_criado_uma_vez_e_a_simulacao_so_conta(self):
        for com_conversao in (False, True):
            with self.subTest(com_conversao=com_conversao):
                f = self._fake(person("p1", self.P), person("p2", self.A))
                if com_conversao:
                    f.add(1, self.P)
                c, _ = run(f)
                self.assertEqual((c["campos_a_criar"], "pessoasUnidas" in f.person_fields), (1, False))
                run(f, apply=True)
                self.assertEqual(f.person_fields["pessoasUnidas"]["type"], "TEXT")
                f.people["p2"] = person("p2", self.B)
                self._link(f, self.B, self.P)
                c, _ = run(f, apply=True)
                self.assertEqual((c["campos_a_criar"], c["pessoas_unidas"]), (0, 1))

    def test_pessoa_que_some_durante_a_rodada_nao_ganha_outra_no_lugar(self):
        for nome, efeito in (("lixeira", lambda ps: ps["p2"].update(deletedAt="2026-12-25T00:00:00.000Z")),
                             ("apagada", lambda ps: ps.pop("p2"))):
            with self.subTest(nome):
                f = self._fake(person("p1", self.P), person("p2", self.A, extra=["trabalho@k.com"]))
                f.add(1, "trabalho@k.com")

                def fail(m, p, d):
                    if m == "GET" and p == "/rest/people/p2":
                        f.fail = None
                        efeito(f.people)
                f.fail = fail
                c, _ = run(f, apply=True)
                self.assertEqual((c["pessoas_a_juntar"], c["pessoas_a_criar"], f.convs, len(f.pending())), (1, 0, {}, 1))
                self.assertEqual(c["pessoa_na_lixeira"], 1 if nome == "lixeira" else 0)  # a da lixeira já alerta agora

    def test_resultado_que_nao_confere_para_a_rodada(self):
        def sem_somar_emails(f, d):  # um Twenty que apagasse a outra Pessoa sem somar os emails
            del f.people["p2"]

        def sem_os_ids(f, d):
            f._merge_people(d)
            f.people["p1"]["pessoasUnidas"] = None
        for efeito in (sem_somar_emails, sem_os_ids):
            with self.subTest(efeito.__name__):
                f = self._fake(person("p1", self.P), person("p2", self.A))

                def fail(m, p, d):
                    if p == "/rest/people/merge":
                        efeito(f, d)
                        return 200, {"data": {"mergePerson": {}}}
                f.fail = fail
                with self.assertRaisesRegex(S.SyncError, "não confere depois da junção"):
                    run(f, apply=True)

    def test_simulacao_mostra_e_nao_grava(self):
        f = self._fake(person("p1", self.P, bloqueado=False), person("p2", self.A, bloqueado=True))
        f.add(1, self.P)
        f.add(2, self.A)
        antes = copy.deepcopy(f.people)
        c, _ = run(f)
        self.assertEqual((c["pessoas_unidas"], c["pessoas_a_juntar"], c["pessoas_a_criar"], c["conversoes_a_criar"]), (1, 0, 0, 2))
        self.assertEqual((f.twenty_writes(), f.d1_writes(), f.people), ([], [], antes))

    def test_quem_nao_uniu_nao_e_tocado(self):
        f = self._fake(person("p1", self.P), person("p2", self.A), links=())
        f.add(1, self.P)
        c, _ = run(f, apply=True)
        self.assertEqual((c["pessoas_unidas"], c["pessoas_a_juntar"], set(f.people), self._merges(f)), (0, 0, {"p1", "p2"}, []))

    def test_perfil_do_principal_vai_para_a_pessoa_que_ficou(self):
        f = self._fake(bare_person("p1", self.P), bare_person("p2", self.A))
        f.add_profile(self.P, name="Ana Souza", role="Diretora")
        c, _ = run(f, apply=True)
        self.assertEqual((c["pessoas_unidas"], c["pessoa_ambigua"], c["pessoa_ausente"]), (1, 0, 0))
        self.assertEqual((f.people["p1"]["name"], f.people["p1"]["jobTitle"]), ({"firstName": "Ana", "lastName": "Souza"}, "Diretora"))


if __name__ == "__main__":
    unittest.main()
