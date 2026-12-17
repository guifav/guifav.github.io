"""Importa o curso ChatGPT no dia a dia (#306). Simula por padrão.

Requer o ambiente D1 do heating, FORGET_HMAC_KEY e acesso de leitura ao
Firestore e aos dois conjuntos de contas do Identity Platform. Aplique com
--apply --checkpoint <arquivo privado fora do checkout>. Reutilize o mesmo
arquivo na segunda leitura. Ele guarda apenas a fase inicial ou o readTime do último lote concluído.
"""
from __future__ import annotations

import argparse
import fcntl
import json
from contextlib import nullcontext
import os
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

import conversoes_sync as CS
import heating_sync as HS
import twenty_sync as TS
from curso_firestore import Google, access_token

SLUG = "chatgpt-no-dia-a-dia"
CONTEXT = "curso:" + SLUG
PROGRAM = Path(__file__).resolve().parents[2] / "dados" / (SLUG + ".json")
COURSE_FIELDS = {"email", "displayName", "commitmentDateISO", "track", "updatedAt"}
STATES = {"active", "lead", "churned", "bounced", "completed", "unsubscribed"}
GUARD = "NOT EXISTS (SELECT 1 FROM curso_esquecido WHERE context=? AND email_hmac=?)"


def lessons():
    program = json.loads(PROGRAM.read_text(encoding="utf-8"))
    days = [day for week in program["weeks"] for day in week["days"]]
    mapping = {day["id"]: day["aula"] for day in days}
    if len(days) != 31 or list(mapping.values()) != list(range(1, 32)):
        raise ValueError("catálogo inválido")
    return mapping


def instant(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def stamp(value):
    result = CS.iso_ms(value)
    if not result:
        raise ValueError("data inválida")
    return result


def origin(raw):
    fields = ("canal", "fonte", "utmSource", "utmMedium", "utmCampaign", "entrada")
    if raw is not None and not isinstance(raw, dict):
        raise ValueError("origem inválida")
    data = dict(zip(CS.ORIGEM_COLS, ((raw or {}).get(k) for k in fields)))
    if CS.parse_origem(data) is None:
        raise ValueError("origem inválida")
    return data


def normalize(value):
    return value.strip().lower() if isinstance(value, str) else ""


def plan(docs, lookup, since=None):
    """Une por email comprovado antes de filtrar o delta por updateTime do servidor."""
    mapping = lessons()
    counts = Counter(pendencias=0)
    subs, progress = docs["drip_subscribers"], docs["progress"]
    declared_emails = {d.path[1]: normalize(d.data.get("email")) for d in docs["users"]}
    users = {d.path[1]: d for d in docs["users"] if d.data and set(d.data) <= COURSE_FIELDS}
    uids = set(users) | {d.path[1] for d in progress} | {
        d.data["googleUid"] for d in subs if isinstance(d.data.get("googleUid"), str) and d.data["googleUid"]}
    identities = lookup(uids)
    by_email = defaultdict(set)
    pending = set()
    for uid in uids:
        email = normalize(identities.get(uid))
        declared = declared_emails.get(uid)
        if not re.fullmatch(r"[a-zA-Z0-9]{1,128}", uid) or not CS.valid_email(email) or (declared and declared != email):
            counts["pendencias"] += 1
            pending.add(email)
            continue
        by_email[email].add(uid)
    counts.update(uids=len(uids), perfis_curso=len(users), contas=len(by_email),
                  perfis_preservados=len(docs["users"]) - len(users))
    enrolled = {}
    for d in subs:
        email, uid = normalize(d.data.get("email")), d.data.get("googleUid")
        if uid is not None and not isinstance(uid, str):
            counts["pendencias"] += 1
            pending.add(email)
            continue
        if not CS.valid_email(email) or email in enrolled or (uid and uid not in by_email.get(email, ())):
            counts["pendencias"] += 1
            pending.update((email, normalize(identities.get(uid))))
            continue
        enrolled[email] = d
    grouped = defaultdict(list)
    for d in progress:
        uid, day = d.path[1], d.path[3]
        if day not in mapping or type(d.data.get("completed")) is not bool:
            counts["pendencias"] += 1
            pending.add(normalize(identities.get(uid)))
            continue
        grouped[normalize(identities.get(uid))].append(d)

    def changed(doc):
        return since is None or instant(doc.updated) > instant(since)

    rows = []
    for email in sorted((set(enrolled) | set(by_email)) - pending):
        doc = enrolled.get(email)
        data = doc.data if doc else {}
        owners = by_email[email]
        uid = data.get("googleUid")
        if not uid and len(owners) > 1:
            counts["pendencias"] += 1  # não escolher um uid histórico arbitrariamente
            continue
        uid = uid or next(iter(owners), None)
        # Valide o documento inteiro antes de incluí-lo nas contagens ou
        # escrever qualquer parte da conta. Erros de rede e D1 continuam fatais.
        try:
            if data.get("name") is not None and not isinstance(data["name"], str):
                raise ValueError("nome inválido")
            status = data.get("status") if doc else "lead"
            if status not in STATES or (doc and data.get("source") not in ("google_login", "web_email_form")):
                counts["pendencias"] += 1
                continue
            sent = data.get("sentDayIds", [])
            if not isinstance(sent, list) or any(day not in mapping for day in sent):
                counts["pendencias"] += 1
                continue
            records = grouped[email]
            profile_docs = [users[u] for u in owners if u in users]
            if doc:
                created = stamp(data.get("createdAt"))
            else:
                created = min(stamp(d.created) for d in profile_docs + records)
            done, touched = {}, set()
            for d in records:
                n = mapping[d.path[3]]
                if changed(d):
                    touched.add(n)
                if d.data["completed"]:
                    at = stamp(d.data.get("updatedAt"))
                    done[n] = min(done.get(n, at), at)
            proxima = None if uid else 1 + max((mapping[x] for x in sent), default=0)
            # O app podia continuar com status ativo mesmo depois do último
            # email para quem não tinha conta. Não reiniciar essa sequência.
            elegivel = status == "active" and (uid is not None or proxima <= len(mapping))
            sub = dict(curso=SLUG, email=email, status=status, emails=int(elegivel),
                       fonte=data.get("source", "google_login"), nome=data.get("name"), uid=uid,
                       uid_importado=int(bool(uid)), criada_em=created,
                       sem_praticar=0, proxima_aula=proxima,
                       ultimo_email_em=stamp(data["lastSentAt"]) if data.get("lastSentAt") else None,
                       **origin(data.get("origem")))
            counts[status] += 1
            counts["aulas"] += len(done)
            counts["com_progresso"] += bool(done)
            if not (touched or (doc and changed(doc)) or any(changed(d) for d in profile_docs)):
                continue
        except (TypeError, ValueError, AttributeError, OverflowError):
            counts["pendencias"] += 1
            continue
        rows.append((sub, {n: done.get(n) for n in sorted(touched)}, stamp(doc.updated) if doc and changed(doc) else None))
    counts["inscricoes"] = len(set(enrolled) | set(by_email))
    counts["no_lote"] = len(rows)
    return rows, counts


def write(c, sub, changes, refresh, guard):
    # Nenhum caminho de importação reativa alguém que saiu pelo site.
    columns = ", ".join(sub)
    params = ", ".join("?" for _ in sub)
    # A opção mais recente do site prevalece também na repetição do lote.
    # A comparação ocorre no próprio upsert para cobrir uma opção concorrente.
    args = [*sub.values(), *guard, refresh or ""]
    update = """uid=CASE WHEN curso_inscricao.uid_importado=1 THEN curso_inscricao.uid
        ELSE coalesce(excluded.uid,curso_inscricao.uid) END,
      uid_importado=max(curso_inscricao.uid_importado,excluded.uid_importado),
      criada_em=min(curso_inscricao.criada_em,excluded.criada_em),
      proxima_aula=CASE
        WHEN coalesce(curso_inscricao.uid,excluded.uid) IS NOT NULL THEN NULL
        WHEN curso_inscricao.opcao_em >= ? THEN curso_inscricao.proxima_aula
        ELSE max(coalesce(curso_inscricao.proxima_aula,1),coalesce(excluded.proxima_aula,1)) END"""
    if refresh:
        args.extend([refresh, refresh])
        update += """, status=CASE
            WHEN curso_inscricao.status='unsubscribed' OR excluded.status='unsubscribed' THEN 'unsubscribed'
            WHEN curso_inscricao.status='bounced' OR excluded.status='bounced' THEN 'bounced'
            WHEN curso_inscricao.opcao_em >= ? THEN curso_inscricao.status ELSE excluded.status END,
          emails=CASE WHEN curso_inscricao.status IN ('unsubscribed','bounced')
              OR excluded.status IN ('unsubscribed','bounced') THEN 0
            WHEN curso_inscricao.opcao_em >= ? THEN curso_inscricao.emails
            WHEN curso_inscricao.uid_importado=0 AND curso_inscricao.uid IS NOT NULL
              AND curso_inscricao.status='active' THEN excluded.emails
            ELSE min(curso_inscricao.emails,excluded.emails) END,
          fonte=excluded.fonte, nome=coalesce(excluded.nome,curso_inscricao.nome),
          ultimo_email_em=coalesce(max(curso_inscricao.ultimo_email_em,excluded.ultimo_email_em),
            curso_inscricao.ultimo_email_em,excluded.ultimo_email_em)"""
        update += "".join(f", {k}=excluded.{k}" for k in CS.ORIGEM_COLS)
    c.d1(f"""INSERT INTO curso_inscricao ({columns}) SELECT {params} WHERE {GUARD}
        ON CONFLICT(curso,email) DO UPDATE SET {update}""", args)
    key = [SLUG, sub["email"]]
    # Inclusive aulas locais: a decisão e a data ficam, só muda a chave
    # histórica. Repetir reconcilia também um lote interrompido no upsert.
    c.d1(f"""UPDATE curso_progresso AS p SET uid=i.uid FROM curso_inscricao AS i
        WHERE p.curso=? AND p.email=? AND i.curso=p.curso AND i.email=p.email
          AND i.uid IS NOT NULL AND p.uid<>i.uid AND {GUARD}""", [*key, *guard])
    for n, at in {0: sub["criada_em"], **changes}.items():
        if at is None:
            # Um lote interrompido pode ter gravado a aula depois do checkpoint.
            # O bit local, e não a data da aula, identifica escolhas feitas no site.
            c.d1(f"""DELETE FROM curso_progresso WHERE curso=? AND email=? AND aula=? AND {GUARD}
                AND EXISTS (SELECT 1 FROM curso_inscricao WHERE curso=? AND email=? AND (aulas_locais & ?) = 0)""",
                 [*key, n, *guard, *key, 1 << (n - 1)])
            continue
        c.d1(f"""INSERT INTO curso_progresso(curso,email,aula,uid,assistida_em)
            SELECT curso,email,?,uid,CASE WHEN ?=0 THEN criada_em ELSE ? END FROM curso_inscricao WHERE curso=? AND email=? AND uid IS NOT NULL AND {GUARD}
              AND (aulas_locais & ?) = 0
            ON CONFLICT(curso,email,aula) DO UPDATE SET
              assistida_em=min(curso_progresso.assistida_em,excluded.assistida_em)""", [n, n, at, *key, *guard, 1 << (n - 1) if n else 0])


def encerrar_sequencias(c, key, apply=False):
    """Corrige lotes importados antes de tratarmos o fim da sequência sem conta."""
    if len(key.strip()) < 32:
        raise ValueError("FORGET_HMAC_KEY ausente")
    filtro = """curso=? AND uid IS NULL AND status='active' AND emails=1
                AND proxima_aula=? AND opcao_em IS NULL"""
    args = [SLUG, len(lessons()) + 1]
    candidatos = c.d1(f"SELECT email FROM curso_inscricao WHERE {filtro}", args)
    if apply:
        for row in candidatos:
            digest = HS.curso_esquecido_hmac(CONTEXT, row["email"], key)
            c.d1(f"UPDATE curso_inscricao SET emails=0 WHERE {filtro} AND email=? AND {GUARD}",
                 [*args, row["email"], CONTEXT, digest])
    return len(candidatos)


def run(c, google, key, since=None, apply=False):
    if len(key.strip()) < 32:
        raise ValueError("FORGET_HMAC_KEY ausente")
    at, docs = google.snapshot(since)
    if since and instant(since) > instant(at):
        raise ValueError("checkpoint futuro")
    rows, counts = plan(docs, google.accounts, since)
    if not since and not counts["inscricoes"]:
        counts["pendencias"] = max(1, counts["pendencias"])
        return at, counts
    if not counts["pendencias"]:
        counts["sequencias_anteriores_esgotadas"] = encerrar_sequencias(c, key, apply)
    marks = {r["email_hmac"] for r in c.d1("SELECT email_hmac FROM curso_esquecido WHERE context=?", [CONTEXT])}
    for sub, changes, refresh in rows:
        digest = HS.curso_esquecido_hmac(CONTEXT, sub["email"], key)
        if digest in marks:
            counts["esquecidos"] += 1
            continue
        counts["inscricoes_previstas"] += 1
        counts["aulas_previstas"] += sum(x is not None for x in changes.values())
        if apply:
            write(c, sub, changes, refresh, [CONTEXT, digest])
    return at, counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--checkpoint", type=Path)
    args = parser.parse_args()
    if args.apply and not args.checkpoint:
        parser.error("--apply requer --checkpoint")
    db = TS.Clients(dict(os.environ))
    google = Google(access_token())
    key = os.environ.get("FORGET_HMAC_KEY", "")
    path = args.checkpoint
    if path and path.resolve().is_relative_to(PROGRAM.parents[1]):
        raise ValueError("checkpoint deve ficar fora do repositório")
    with (path.with_suffix(path.suffix + ".lock").open("a") if args.apply else nullcontext()) as lock:
        if lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        since = path.read_text().strip() if path and path.exists() else None
        if since == "inicial":
            since = None  # lote inicial interrompido antes da virada, repetir é idempotente
        elif since is not None:
            instant(since)
        elif args.apply:
            with path.open("x") as first:
                first.write("inicial")
        at, counts = run(db, google, key, since, args.apply)
        print(json.dumps(dict(counts), sort_keys=True))
        if counts["pendencias"]:
            return 1
        if args.apply:
            temp = path.with_suffix(path.suffix + ".tmp")
            temp.write_text(at + "\n")
            temp.replace(path)
        return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        # Nunca imprimir corpo de resposta, parâmetros, URLs ou dados pessoais.
        print("Importação interrompida:", type(exc).__name__, file=sys.stderr)
        sys.exit(1)
