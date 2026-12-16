"""Leitura consistente da origem do ChatGPT no dia a dia (#306).

Um readTime para as três consultas, inclusive a collection group progress
(documentos sem pai também contam). Não use users.email como identidade.
"""
from __future__ import annotations

import json
import os
import subprocess
import urllib.request
from dataclasses import dataclass
from datetime import datetime


PROJECT = "mindapps"
TENANT = "guifav-dev-g6dp4"
ROOT = f"projects/{PROJECT}/databases/(default)/documents/"
FIELDS = {
    "users": ("email", "displayName", "commitmentDateISO", "track", "updatedAt", "role", "status", "uid", "createdAt"),
    "progress": ("completed", "updatedAt"),
    "drip_subscribers": ("email", "status", "googleUid", "source", "name", "origem", "createdAt", "lastSentAt", "sentDayIds"),
}


def access_token():
    if os.environ.get("HEATING_GCP_SA_FILE"):
        from google.auth.transport.requests import Request
        from google.oauth2 import service_account

        cred = service_account.Credentials.from_service_account_file(
            os.environ["HEATING_GCP_SA_FILE"], scopes=["https://www.googleapis.com/auth/cloud-platform"])
        cred.refresh(Request())
        return cred.token
    return subprocess.run(["gcloud", "auth", "print-access-token"], check=True, timeout=30,
                          capture_output=True, text=True).stdout.strip()


def decode(v):
    if "nullValue" in v:
        return None
    if "mapValue" in v:
        return {k: decode(x) for k, x in v["mapValue"].get("fields", {}).items()}
    if "arrayValue" in v:
        return [decode(x) for x in v["arrayValue"].get("values", [])]
    for field in ("timestampValue", "stringValue", "booleanValue"):
        if field in v:
            return v[field]
    raise ValueError("tipo Firestore inesperado")


@dataclass(frozen=True)
class Doc:
    path: tuple[str, ...]
    data: dict
    updated: str
    created: str


class Google:
    def __init__(self, token):
        self.token = token

    def post(self, url, body):
        req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={
            "Content-Type": "application/json", "Authorization": "Bearer " + self.token,
            "X-Goog-User-Project": PROJECT,
        })
        with urllib.request.urlopen(req, timeout=60) as response:
            return json.load(response)

    def query(self, collection, at, fields):
        query = {"from": [{"collectionId": collection, "allDescendants": collection == "progress"}],
                 "select": {"fields": [{"fieldPath": f} for f in fields]}}
        body = {"structuredQuery": query}
        if at:
            body["readTime"] = at
        rows = self.post("https://firestore.googleapis.com/v1/" + ROOT[:-1] + ":runQuery", body)
        if not rows or not rows[-1].get("readTime") or any("error" in r for r in rows):
            raise ValueError("leitura incompleta")
        docs = []
        for row in rows:
            if "document" not in row:
                continue
            d = row["document"]
            path = tuple(d["name"].removeprefix(ROOT).split("/"))
            if collection == "progress" and (len(path) != 4 or path[0] != "users" or path[2] != "progress"):
                continue
            values = {k: decode(v) for k, v in d.get("fields", {}).items() if k in FIELDS[collection]}
            docs.append(Doc(path, values, d["updateTime"], d["createTime"]))
        return docs

    def fetch_docs(self, collection, paths, at):
        docs = []
        names = [ROOT + "/".join(p) for p in sorted(paths)]
        for i in range(0, len(names), 100):
            group = names[i:i + 100]
            rows = self.post("https://firestore.googleapis.com/v1/" + ROOT[:-1] + ":batchGet", {
                "documents": group, "readTime": at, "mask": {"fieldPaths": list(FIELDS[collection])}})
            if {r["found"]["name"] for r in rows} != set(group) or len(rows) != len(group):
                raise ValueError("delta incompleto")
            for row in rows:
                d = row["found"]
                path = tuple(d["name"].removeprefix(ROOT).split("/"))
                values = {k: decode(v) for k, v in d.get("fields", {}).items() if k in FIELDS[collection]}
                docs.append(Doc(path, values, d["updateTime"], d["createTime"]))
        return docs

    def snapshot(self, since=None):
        # Fixa o instante antes de começar. Um write concorrente pertence à próxima rodada.
        rows = self.post("https://firestore.googleapis.com/v1/" + ROOT[:-1] + ":runQuery", {
            "structuredQuery": {"from": [{"collectionId": "drip_subscribers"}],
                                "select": {"fields": [{"fieldPath": "__name__"}]}, "limit": 1}})
        at = rows[-1]["readTime"]
        datetime.fromisoformat(at.replace("Z", "+00:00"))
        if not since:
            return at, {name: self.query(name, at, fields) for name, fields in FIELDS.items()}

        # updateTime é metadado do Firestore. Não filtrar pelo updatedAt
        # controlado pelo navegador. Só buscar payload de documentos alterados
        # e das contrapartes necessárias para conferir a identidade e unir UIDs.
        before = datetime.fromisoformat(since.replace("Z", "+00:00"))
        index = {name: self.query(name, at, ("__name__",)) for name in FIELDS}
        delta = {name: {d.path for d in docs if datetime.fromisoformat(d.updated.replace("Z", "+00:00")) > before}
                 for name, docs in index.items()}
        if not any(delta.values()):
            return at, {name: [] for name in FIELDS}
        # O id da inscrição é opaco. Ler apenas o vínculo para localizar
        # a inscrição de um uid que praticou depois da primeira importação.
        links = self.query("drip_subscribers", at, ("email", "googleUid"))
        touched = {p[1] for p in delta["progress"] | delta["users"]}
        def email(d):
            value = d.data.get("email")
            return value.strip().lower() if isinstance(value, str) else ""

        changed_emails = {email(d) for d in links if d.path in delta["drip_subscribers"]}
        all_ids = {d.path[1] for d in index["progress"] + index["users"]}
        all_ids.update(d.data["googleUid"] for d in links if isinstance(d.data.get("googleUid"), str) and d.data["googleUid"])
        identities = self.accounts(all_ids)
        changed_emails.update(identities[u] for u in touched if u in identities)
        touched.update(u for u, email in identities.items() if email in changed_emails)
        for d in links:
            if ((isinstance(d.data.get("googleUid"), str) and d.data["googleUid"] in touched)
                    or email(d) in changed_emails):
                delta["drip_subscribers"].add(d.path)
        delta["users"].update(d.path for d in index["users"] if d.path[1] in touched)
        pairs = {(identities.get(p[1]), p[3]) for p in delta["progress"]}
        delta["progress"].update(d.path for d in index["progress"]
                                 if (identities.get(d.path[1]), d.path[3]) in pairs)
        return at, {name: self.fetch_docs(name, paths, at) for name, paths in delta.items()}

    def accounts(self, uids):
        accounts = {}
        ids = sorted(uids)
        for scope in ("", "/tenants/" + TENANT):
            url = f"https://identitytoolkit.googleapis.com/v1/projects/{PROJECT}{scope}/accounts:lookup"
            for i in range(0, len(ids), 100):
                group = ids[i:i + 100]
                data = self.post(url, {"localId": group})
                if "error" in data:
                    raise ValueError("consulta de identidade incompleta")
                for user in data.get("users", []):
                    uid = user["localId"]
                    if uid not in group or uid in accounts:
                        raise ValueError("uid ambíguo")
                    accounts[uid] = (user.get("email") or "").strip().lower()
        return accounts
