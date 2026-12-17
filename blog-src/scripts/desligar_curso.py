"""Inventário do legado (#306). Por padrão, só simula. Nunca imprime IDs nem campos pessoais."""
from __future__ import annotations

import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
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


def assinatura(excluir, preservar):
    # O manifesto fica fora do git e não contém caminhos, IDs ou dados de perfil.
    lotes = [sorted(d.items()) for d in (excluir, preservar)]
    return sha256(json.dumps(lotes, separators=(",", ":")).encode()).hexdigest()


def conferir(excluir, preservar, desde, at):
    marco = imp.instant(desde)
    if marco > imp.instant(at) or any(imp.instant(t) > marco for t in excluir.values()):
        raise ValueError("há mudanças após a segunda importação")
    if len(preservar) != 2 or set(preservar).intersection(excluir):
        raise ValueError("perfis compartilhados divergentes")


def aplicar(google, excluir, preservar, esperado):
    if assinatura(excluir, preservar) != esperado:
        raise ValueError("inventário mudou desde a simulação")
    # Deixe inscrições e progresso para o fim, no mesmo commit dos perfis.
    historico = sorted(p for p in excluir if p[0] not in {"users", "drip_subscribers"})
    curso = sorted(set(excluir).difference(historico), key=lambda p: (-len(p), p))
    if not curso or len(curso) > 400 or not any(p[0] == "drip_subscribers" for p in curso):
        raise ValueError("lote do curso divergente")
    lotes = [historico[i:i+400] for i in range(0, len(historico), 400)] + [curso]
    for lote in lotes:
        writes = [{"delete": cf.ROOT + "/".join(path),
                   "currentDocument": {"updateTime": excluir[path]}} for path in lote]
        result = google.post(DOCS + ":commit", {"writes": writes})
        if not result.get("commitTime") or len(result["writeResults"]) != len(lote):
            raise ValueError("resultado incerto, conferir nova simulação")
        print("Exclusões confirmadas no lote", len(lote), flush=True)
    at, docs = google.snapshot()
    totais, sobras, perfis = inventario(google, at, docs)
    if sobras or perfis != preservar:
        raise ValueError("inventário após a exclusão diverge")
    print("Conferência final", dict(totais))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--desde", help="readTime da segunda importação")
    parser.add_argument("--manifesto", type=Path, help="arquivo privado criado pela simulação")
    parser.add_argument("--apply", action="store_true", help="só após as conferências da entrega 6")
    args = parser.parse_args()
    path = args.manifesto
    if args.apply and not path or path and not args.desde:
        parser.error("a exclusão requer --manifesto e --desde")
    if path and (path.is_symlink() or path.resolve().is_relative_to(imp.PROGRAM.parents[1])):
        parser.error("use um arquivo privado fora do checkout")
    google = cf.Google(cf.access_token())
    at, docs = google.snapshot()
    _, dados = imp.plan(docs, google.accounts)
    if dados["pendencias"]:
        sys.exit(f"Pendências de identidade ou importação: {dados['pendencias']}")
    totais, excluir, preservar = inventario(google, at, docs)
    print("Inventário", dict(totais))
    if args.desde:
        conferir(excluir, preservar, args.desde, at)
    if args.apply:
        aplicar(google, excluir, preservar, path.read_text().strip())
    elif path:
        with path.open("x") as f:
            f.write(assinatura(excluir, preservar))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.exit(f"Operação interrompida ({type(exc).__name__}). Confira o inventário antes de prosseguir.")
