"""Inventário do legado (#306). Simulação. Nunca imprime IDs nem campos pessoais."""
from __future__ import annotations

from collections import Counter
import sys

import curso_firestore as cf
import importar_curso as imp

COLECOES = ("drip_subscribers", "drip_runs", "email_events", "analytics_events", "analytics_visitors")
DOCS = "https://firestore.googleapis.com/v1/" + cf.ROOT[:-1]
COMPARTILHADO = {"uid", "role", "status", "createdAt"}


def listar(google, nome, at):
    # Projeção no users esconderia campos de outros produtos.
    query = {"from": [{"collectionId": nome, "allDescendants": nome == "progress"}]}
    if nome in COLECOES:
        query["select"] = {"fields": [{"fieldPath": "__name__"}]}
    result = google.post(DOCS + ":runQuery", {"readTime": at, "structuredQuery": query})
    if not result or any("error" in r for r in result) or not result[-1].get("readTime"):
        raise ValueError("consulta incompleta")
    for row in result:
        if "document" in row:
            yield row["document"]


def caminho(doc):
    name = doc["name"]
    if not name.startswith(cf.ROOT) or not doc["updateTime"]:
        raise ValueError("documento fora da origem")
    path = tuple(name[len(cf.ROOT):].split("/"))
    if not all(path):
        raise ValueError("caminho inválido")
    return path


def inventario(google, at, docs):
    contagem = Counter(perfis_curso=0, perfis_preservados=0, aulas=0, pais_ausentes=0,
                       aulas_sem_pai=0, aulas_sob_perfil_compartilhado=0)
    excluir = {}
    preservar = {}
    ausentes = set()
    dias = set(imp.lessons())
    donos = {d.path[1] for d in docs["users"]}
    confirmados = {d.path for d in docs["progress"]}
    for row in listar(google, "users", at):
        path = caminho(row)
        if len(path) != 2 or path[0] != "users" or path[1] not in donos:
            raise ValueError("perfil inesperado")
        fields = set(row.get("fields", {}))
        if "email" in fields and fields <= imp.COURSE_FIELDS:
            excluir[path] = row["updateTime"]
            contagem["perfis_curso"] += 1
        elif COMPARTILHADO <= fields:
            preservar[path] = row["updateTime"]
            contagem["perfis_preservados"] += 1
        else:
            raise ValueError("formato de perfil desconhecido")
    if len(excluir) + len(preservar) != len(donos):
        raise ValueError("inventário incompleto")
    for row in listar(google, "progress", at):
        path = caminho(row)
        if len(path) != 4 or path[0::2] != ("users", "progress"):
            continue
        if path not in confirmados or path[3] not in dias or set(row.get("fields", {})) != {"completed", "updatedAt"}:
            raise ValueError("histórico não reconhecido")
        if path[:2] in preservar:
            # Autorização específica do Gui em #306 para o histórico do curso.
            contagem["aulas_sob_perfil_compartilhado"] += 1
        elif path[:2] not in excluir:
            ausentes.add(path[1])
            contagem["aulas_sem_pai"] += 1
        excluir[path] = row["updateTime"]
        contagem["aulas"] += 1
    contagem["pais_ausentes"] = len(ausentes)
    if contagem["aulas"] != len(confirmados):
        raise ValueError("aulas ausentes")
    for nome in COLECOES:
        contagem[nome] = 0
        for row in listar(google, nome, at):
            path = caminho(row)
            if len(path) != 2 or path[0] != nome:
                raise ValueError("coleção inesperada")
            excluir[path] = row["updateTime"]
            contagem[nome] += 1
    if contagem["drip_subscribers"] != len(docs["drip_subscribers"]):
        raise ValueError("inscrições divergentes")
    return contagem, excluir, preservar


def main():
    if len(sys.argv) != 1:
        sys.exit("Somente simulação")
    google = cf.Google(cf.access_token())
    at, docs = google.snapshot()
    _, dados = imp.plan(docs, google.accounts)
    if dados["pendencias"]:
        sys.exit(f"Pendências de identidade ou importação: {dados['pendencias']}")
    totais, _, _ = inventario(google, at, docs)
    print("Simulação", dict(totais))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("Inventário interrompido. Nenhum dado foi excluído.")
