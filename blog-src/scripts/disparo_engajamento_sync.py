"""Engajamento por disparo e email inválido no Twenty (crm.guifav.dev), a partir do registro de engajamento do D1.
Issue #252 (corte C dos sinais do Resend, épico #197).

Simulação por padrão: lê o D1 e o Twenty e mostra só contagens. Grava apenas com --apply.

O que grava (só quando o valor muda):
- Destinatário do disparo (`destinatarioDisparo`): `engajamento` (SELECT: o sinal mais forte daquele envio para a
  Pessoa), `primeiraAbertura` (primeira abertura humana), `cliquesHumanos`, `linksClicados` (destinos distintos dos
  cliques humanos, sem consulta), `respondeu` (BOOLEAN, independente do status) e `emailsEnvio` (endereços da Pessoa
  com eventos daquele envio; só cresce, para a troca do email principal não apagar o histórico).
- Disparo (`disparo`): totais em pessoas, brutos e humanos (`engEntregues`, `engAbriramBruto`, `engAbriram`,
  `engClicaramBruto`, `engClicaram`, `engResponderam`, `engDevolvidos`, `engDescadastraram`, `engSpam`). Os brutos
  contam qualquer abertura ou clique registrado, como o painel do Resend; os humanos usam o mesmo filtro de robô e de
  abertura de máquina da régua do heating (`heating_sync._descartar_cliques_robo`).
- Pessoa: `emailInvalido` (BOOLEAN "Email inválido", decisão do Gui de 02/12/2026) quando o email principal teve
  devolução definitiva (`email_bounce`) sem entrega posterior de outra mensagem (`ref` diferente), com `emailInvalidoDetalhe` (data e endereço); trocar o
  email principal por um que não voltou desmarca na rodada seguinte. `emailUltimoEngajamento` (última abertura, clique
  ou resposta humana em qualquer email da Pessoa) e `disparosEngajados` ("X de Y": disparos enviados em que a Pessoa
  abriu, clicou ou respondeu, sobre os disparos enviados em que ela estava).

Respostas (`email_respondido`, origem `resposta`, gravadas pelo Email Worker do #253, que traz a migração 0021) entram
com a campanha do envio respondido; antes da 0021 a origem não existe no D1 e a leitura não as encontra.

Disparo `ENVIADO` sem id de broadcast válido interrompe a rodada sem escrever (sem ele não há como ligar eventos).

Ligação evento -> disparo: `engagement_events.campanha` (o `broadcast_id` do Resend, gravado pelo webhook desde o #250)
igual a `disparo.resendRascunhoId`. Eventos anteriores à coluna ficam sem campanha até o `--preencher-campanha`, que lê
cada email no Resend (`GET /emails/{id}`) e casa remetente, assunto e data com o broadcast (heurística só do
histórico). Descadastro não tem campanha (evento de contato): conta para o disparo quando acontece até 7 dias depois
da entrega daquele disparo à Pessoa.

A exclusão de quem tem email inválido nos envios já acontece pela lista de supressão do Resend (devolução definitiva
entra nela), que o `disparo.py` lê; este script não duplica a regra.

Lock: o mesmo do `conversoes_sync.py` e do `heating_sync.py` (`CONVERSOES_SYNC_LOCK`), porque os três escrevem em
Pessoas do Twenty.

Uso (credenciais pelo ambiente; wrapper `blog-disparo-engajamento-sync.sh` na KVM):
    python3 scripts/disparo_engajamento_sync.py [--apply]
    python3 scripts/disparo_engajamento_sync.py --preencher-campanha [--apply]   (exige RESEND_API_KEY)
    python3 scripts/disparo_engajamento_sync.py --preencher-devolucoes [--apply] (exige RESEND_API_KEY, FORGET_HMAC_KEY
        e HEATING_EMAIL_DESDE)

Ordem da carga histórica (uma vez, depois do merge): --preencher-devolucoes --apply, depois --preencher-campanha --apply
(que também liga as devoluções gravadas ao disparo) e por fim a rodada normal com --apply.
"""
from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
from collections import Counter
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import conversoes_sync as CS  # noqa: E402
import heating_sync as H  # noqa: E402
import bloqueados_sync as BS  # noqa: E402
import twenty_sync as TS  # noqa: E402
from twenty_sync import SyncError  # noqa: E402

DESCADASTRO_JANELA_DIAS = 7
UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
LINKS_MAX = 2000  # caracteres do campo de texto `linksClicados`
CONGELA_DIAS = H.RETENCAO_DIAS - 30  # disparo criado há mais que isso: valores ficam como estão (a retenção apaga os eventos)
FOLGA_ENVIO_MIN = 10  # minutos depois do `sent_at` do broadcast em que ainda há email dele sendo criado

ENGAJAMENTO = [  # do mais forte para o mais fraco; o primeiro que vale define o status
    ("SPAM", "Marcou como spam", "red"),
    ("DESCADASTROU", "Descadastrou", "gray"),
    ("DEVOLVIDO", "Email devolvido", "red"),
    ("RESPONDEU", "Respondeu", "green"),
    ("CLICOU", "Clicou", "turquoise"),
    ("ABRIU", "Abriu", "blue"),
    ("ENTREGUE", "Entregue", "sky"),
    ("SEM_REGISTRO", "Sem registro", "gray"),
]
ENGAJAMENTO_OPTIONS = [{"value": v, "label": lab, "color": cor, "position": i} for i, (v, lab, cor) in enumerate(ENGAJAMENTO)]

DEST_FIELDS = {
    "engajamento": {"type": "SELECT", "label": "Engajamento", "icon": "IconActivity", "options": ENGAJAMENTO_OPTIONS},
    "primeiraAbertura": {"type": "DATE_TIME", "label": "Primeira abertura", "icon": "IconMailOpened"},
    "cliquesHumanos": {"type": "NUMBER", "label": "Cliques", "icon": "IconClick"},
    "linksClicados": {"type": "TEXT", "label": "Links clicados", "icon": "IconLink"},
    "respondeu": {"type": "BOOLEAN", "label": "Respondeu", "icon": "IconMessageReply", "defaultValue": False},
    "emailsEnvio": {"type": "TEXT", "label": "Emails do envio", "icon": "IconMail",
                    "description": "Endereços da Pessoa com eventos deste envio; o sync só acrescenta, para o histórico "
                                   "não depender dos emails atuais da Pessoa."},
}
DISPARO_TOTAIS = [
    ("engEntregues", "Entregues"),
    ("engAbriramBruto", "Abriram (bruto, como no Resend)"),
    ("engAbriram", "Abriram (pessoas)"),
    ("engClicaramBruto", "Clicaram (bruto, como no Resend)"),
    ("engClicaram", "Clicaram (pessoas)"),
    ("engResponderam", "Responderam"),
    ("engDevolvidos", "Emails devolvidos"),
    ("engDescadastraram", "Descadastraram"),
    ("engSpam", "Marcaram como spam"),
]
DISPARO_FIELDS = {k: {"type": "NUMBER", "label": lab, "icon": "IconChartBar"} for k, lab in DISPARO_TOTAIS}
PERSON_FIELDS = {
    "emailInvalido": {"type": "BOOLEAN", "label": "Email inválido", "icon": "IconMailOff", "defaultValue": False,
                      "description": "Marcado pelo sync quando o email principal teve devolução definitiva no Resend "
                                     "sem entrega posterior de outra mensagem; desmarca sozinho quando o email principal muda."},
    "emailInvalidoDetalhe": {"type": "TEXT", "label": "Email inválido: detalhe", "icon": "IconInfoCircle"},
    "emailUltimoEngajamento": {"type": "DATE_TIME", "label": "Email: último engajamento", "icon": "IconClock"},
    "disparosEngajados": {"type": "TEXT", "label": "Disparos: engajou em", "icon": "IconSend"},
}
OBJETOS = (("person", PERSON_FIELDS), ("disparo", DISPARO_FIELDS), ("destinatarioDisparo", DEST_FIELDS))

RUN_COUNT_KEYS = (
    "disparos_enviados", "disparos_congelados", "destinatarios", "ligacoes_repetidas", "destinatarios_atualizados", "disparos_atualizados",
    "pessoas_atualizadas", "emails_invalidos", "eventos_lidos", "eventos_sem_campanha", "campos_criados",
)


# ------------------------------------------------------------------ Leituras

def _listar(c: TS.Clients, plural: str, query: str = "") -> list[dict]:
    """Listagem REST completa de um objeto; só `hasNextPage === false` termina, formato inesperado é erro."""
    out, cursor, vistos, cursores, total_ini = [], "", set(), set(), None
    for _ in range(TS.MAX_PAGES):
        q = f"?limit={TS.PAGE}" + (f"&{query}" if query else "") + (f"&starting_after={urllib.parse.quote(cursor)}" if cursor else "")
        data = c.twenty("GET", f"/rest/{plural}{q}", op=f"listar {plural}")
        corpo = data.get("data") if isinstance(data, dict) else None
        page = corpo.get(plural) if isinstance(corpo, dict) else None
        info = data.get("pageInfo") if isinstance(data, dict) else None
        if not isinstance(page, list) or not isinstance(info, dict) or not isinstance(info.get("hasNextPage"), bool):
            raise SyncError(f"listagem de {plural} inválida")
        for item in page:
            if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"] or item["id"] in vistos:
                raise SyncError(f"item inválido ou repetido em {plural}")
            vistos.add(item["id"])
        out += page
        total = data.get("totalCount")
        if not isinstance(total, int) or isinstance(total, bool) or (total_ini is not None and total != total_ini):
            raise SyncError(f"{plural}: total ausente ou mudou durante a leitura")
        total_ini = total
        if not info["hasNextPage"]:
            if total != len(out):
                raise SyncError(f"{plural}: total diferente do lido ({len(out)})")
            return out
        nxt = info.get("endCursor")
        if not isinstance(nxt, str) or not nxt or nxt in cursores:
            raise SyncError(f"paginação de {plural} sem progresso")
        cursores.add(nxt)
        cursor = nxt
    raise SyncError(f"paginação sem fim em {plural}")


def _emails_validos(p) -> list[str]:
    """Emails da Pessoa (principal e adicionais), exigindo o formato da REST: sem o campo, o resumo apagaria dados."""
    e = p.get("emails") if isinstance(p, dict) else None
    adic = e.get("additionalEmails") if isinstance(e, dict) else None
    if (not isinstance(e, dict) or not isinstance(e.get("primaryEmail"), str) or "additionalEmails" not in e
            or not (adic is None or (isinstance(adic, list) and all(isinstance(x, str) for x in adic)))):
        raise SyncError("pessoa sem o campo de emails no formato esperado")
    return TS._emails(p)


def ler_metadados(c: TS.Clients) -> dict:
    q = ("{ objects(paging:{first:200}){ edges{ node{ id nameSingular "
         "fields(paging:{first:500}){ edges{ node{ id name type options } } } } } } }")
    data = c.twenty("POST", "/metadata", {"query": q}, op="ler metadados")
    try:
        nodes = {e["node"]["nameSingular"]: e["node"] for e in data["data"]["objects"]["edges"]}
        meta = {}
        for nome, _spec in OBJETOS:
            o = nodes[nome]
            meta[nome] = {"id": o["id"], "fields": {f["node"]["name"]: f["node"] for f in o["fields"]["edges"]}}
    except (KeyError, TypeError) as e:
        raise SyncError("metadados do Twenty em formato inesperado") from e
    for nome, spec in OBJETOS:
        have = meta[nome]["fields"]
        for k, f in spec.items():
            if k in have and have[k]["type"] != f["type"]:
                raise SyncError(f"campo {k} existe com outro tipo")
            if k in have and f["type"] == "SELECT":
                falta = {o["value"] for o in f["options"]} - set(CS._option_values(have[k]))
                if falta:
                    raise SyncError(f"campo {k} existe sem as opções {', '.join(sorted(falta))}")
    return meta


def criar_campos(c: TS.Clients, meta: dict, counts: Counter) -> None:
    fm = "mutation($input: CreateOneFieldMetadataInput!){ createOneField(input:$input){ id name type options } }"
    for nome, spec in OBJETOS:
        for k, f in spec.items():
            if k in meta[nome]["fields"]:
                continue
            campo = {"objectMetadataId": meta[nome]["id"], "name": k, "isNullable": True, **f}
            data = c.twenty("POST", "/metadata", {"query": fm, "variables": {"input": {"field": campo}}}, op="criar campo")
            meta[nome]["fields"][k] = data["data"]["createOneField"]
            counts["campos_criados"] += 1


def ler_eventos(c: TS.Clients) -> list[dict]:
    rows = BS.d1(c,
        "SELECT id, context, email, signal, ref, occurred_at, recorded_at, link, campanha, ua_classe "
        "FROM engagement_events WHERE source IN ('resend', 'resposta')"
    )
    out = []
    for r in rows:
        if not isinstance(r, dict) or not all(isinstance(r.get(k), str) and r[k] for k in ("id", "email", "signal", "occurred_at")):
            raise SyncError("evento do registro fora do formato")
        dt = H.parse_iso_dt(r["occurred_at"])
        if dt is None:
            raise SyncError("evento do registro fora do formato")
        camp = r.get("campanha")
        if camp is not None and not (isinstance(camp, str) and UUID_RE.fullmatch(camp)):
            raise SyncError("campanha fora do formato no registro")
        out.append({**r, "email": r["email"].strip().lower(), "_dt": dt})
    return out


# ------------------------------------------------------------------ Cálculo

def _iso(dt: datetime | None) -> str | None:
    return CS.stamp(dt) if dt else None


def _mesmo_instante(a, b) -> bool:
    da = H.parse_iso_dt(a) if isinstance(a, str) and a else None
    db = H.parse_iso_dt(b) if isinstance(b, str) and b else None
    return da == db


def engajamento_do_envio(evs_envio: list[dict], evs_email: list[dict]) -> dict:
    """Status e números de UM disparo para UMA Pessoa.

    `evs_envio`: eventos com a campanha do disparo nos emails da Pessoa. `evs_email`: todos os eventos desses emails (o
    descadastro não tem campanha)."""
    robo, maquina = H._descartar_cliques_robo(evs_envio)
    entregas = [e["_dt"] for e in evs_envio if e["signal"] == "email_entregue"]
    aberturas = [e for e in evs_envio if e["signal"] == "email_aberto"]
    cliques = [e for e in evs_envio if e["signal"] == "email_clicado"]
    ab_hum = sorted(e["_dt"] for e in aberturas if e["id"] not in maquina)
    cl_hum = [e for e in cliques if e["id"] not in robo]
    entregue_em = min(entregas) if entregas else None
    descadastrou = False
    if entregue_em is not None:
        limite = entregue_em + timedelta(days=DESCADASTRO_JANELA_DIAS)
        descadastrou = any(e["signal"] == "email_descadastro" and entregue_em <= e["_dt"] <= limite for e in evs_email)
    tem = {s: any(e["signal"] == s for e in evs_envio) for s in ("email_spam", "email_bounce", "email_respondido")}
    status = (
        "SPAM" if tem["email_spam"] else
        "DESCADASTROU" if descadastrou else
        "DEVOLVIDO" if tem["email_bounce"] else
        "RESPONDEU" if tem["email_respondido"] else
        "CLICOU" if cl_hum else
        "ABRIU" if ab_hum else
        "ENTREGUE" if entregas else
        "SEM_REGISTRO"
    )
    destinos = sorted({e.get("link") or "(sem destino)" for e in cl_hum})
    links = ", ".join(destinos)
    if len(links) > LINKS_MAX:
        links = links[: LINKS_MAX - 1] + "…"
    # Primeira interação humana: abertura humana, ou o primeiro clique humano (clicar implica ter aberto).
    primeira = min([*ab_hum, *(e["_dt"] for e in cl_hum)], default=None)
    return {
        "status": status,
        "primeiraAbertura": primeira,
        "cliquesHumanos": len(cl_hum),
        "linksClicados": links,
        "abriu_bruto": bool(aberturas or cliques),
        "clicou_bruto": bool(cliques),
        "entregue": bool(entregas),
        "descadastrou": descadastrou,
    }


def email_invalido(primario: str, evs_por_email: dict[str, list[dict]]) -> datetime | None:
    """Data da devolução definitiva do email principal sem entrega posterior de OUTRA mensagem, ou None.

    A entrega da própria mensagem devolvida não conta (#259): o servidor de destino pode aceitar e devolver depois, e a
    carga histórica data a devolução na criação do email, antes da entrega."""
    evs = evs_por_email.get(primario) or []
    devolvidas = [e for e in evs if e["signal"] == "email_bounce"]
    if not devolvidas:
        return None
    ultimo = max(e["_dt"] for e in devolvidas)
    refs = {e.get("ref") for e in devolvidas}
    if any(e["signal"] == "email_entregue" and e["_dt"] > ultimo and e.get("ref") and e.get("ref") not in refs for e in evs):
        return None
    return ultimo


DETALHE_RE = re.compile(r"Devolução definitiva em (\d{4}-\d{2}-\d{2}) no email principal (\S+)")


def manter_invalido(detalhe, primario: str, evs_por_email: dict[str, list[dict]]) -> bool:
    """Marca já gravada sem devolução no registro (a retenção de 365 dias apagou o evento): fica, salvo prova de que o
    email voltou a valer: o principal mudou (o detalhe cita outro endereço) ou houve entrega ao principal depois da data
    do detalhe. Detalhe fora do formato: não mantém."""
    m = DETALHE_RE.fullmatch(detalhe) if isinstance(detalhe, str) else None
    evs = evs_por_email.get(primario) or []
    if not m or m.group(2) != primario or any(e["signal"] == "email_bounce" for e in evs):
        return False  # com a devolução ainda no registro, quem decide é o email_invalido()
    try:
        data = datetime.fromisoformat(m.group(1)).replace(tzinfo=timezone.utc) + timedelta(days=1)
    except (ValueError, OverflowError):
        return False
    return not any(e["signal"] == "email_entregue" and e["_dt"] >= data for e in evs)


def ultimo_engajamento(emails: list[str], evs_por_email: dict[str, list[dict]]) -> datetime | None:
    melhor = None
    for em in emails:
        evs = evs_por_email.get(em) or []
        robo, maquina = H._descartar_cliques_robo(evs)
        for e in evs:
            humano = (
                (e["signal"] == "email_aberto" and e["id"] not in maquina)
                or (e["signal"] == "email_clicado" and e["id"] not in robo)
                or e["signal"] == "email_respondido"
            )
            if humano and (melhor is None or e["_dt"] > melhor):
                melhor = e["_dt"]
    return melhor


def run(c: TS.Clients, *, apply: bool = False, out=None, agora: datetime | None = None) -> Counter:
    out = out or sys.stdout
    agora = agora or datetime.now(timezone.utc)
    counts: Counter = Counter({k: 0 for k in RUN_COUNT_KEYS})

    # 1) Todas as leituras antes de qualquer escrita.
    meta = ler_metadados(c)
    eventos = ler_eventos(c)
    disparos = _listar(c, "disparos")
    ligacoes = _listar(c, "destinatariosDisparo", "depth=1")
    pessoas = _listar(c, "people")
    counts["eventos_lidos"] = len(eventos)
    counts["eventos_sem_campanha"] = sum(1 for e in eventos if e["campanha"] is None and e["signal"] != "email_descadastro"
                                         and e["signal"] != "email_reinscricao")

    evs_por_email: dict[str, list[dict]] = {}
    for e in eventos:
        evs_por_email.setdefault(e["email"], []).append(e)

    enviados: dict[str, dict] = {}
    for d in disparos:
        if d.get("deletedAt"):
            continue
        if "estado" not in d:
            raise SyncError("disparo sem o campo estado")
        if d["estado"] != "ENVIADO":
            continue
        camp = (d.get("resendRascunhoId") or "").strip().lower()
        if not UUID_RE.fullmatch(camp):
            # Sem o id do broadcast não há como ligar eventos: seguir apagaria o resumo das Pessoas desse envio.
            raise SyncError("disparo enviado sem id de broadcast válido")
        criado = H.parse_iso_dt(d.get("createdAt") or "")
        if criado is None:
            raise SyncError("disparo sem data de criação")
        # A retenção do heating apaga eventos com mais de 365 dias: disparo antigo fica com os valores já gravados.
        congelado = (agora - criado).total_seconds() > CONGELA_DIAS * 86400
        counts["disparos_congelados"] += congelado
        enviados[d["id"]] = {**d, "_campanha": camp, "_congelado": congelado}
    counts["disparos_enviados"] = len(enviados)

    pessoas_por_id = {p["id"]: p for p in pessoas if not p.get("deletedAt")}
    patches_dest: list[tuple[str, dict]] = []
    totais: dict[str, Counter] = {did: Counter() for did in enviados}
    por_pessoa: dict[str, dict[str, bool]] = {}
    hist_pessoa: dict[str, set[str]] = {}  # emails do envio de todas as ligações da Pessoa (último engajamento)
    # 1ª passagem: valida cada ligação e reúne, por par Pessoa/disparo, todas as ligações ativas e os emails do envio
    # gravados em qualquer uma delas (o Twenty não garante unicidade do par; o histórico não pode ficar na repetida).
    validas: list[tuple[dict, dict, str, dict]] = []
    por_par: dict[tuple[str, str], list[dict]] = {}
    hist_par: dict[tuple[str, str], set[str]] = {}
    for lig in sorted(ligacoes, key=lambda x: x["id"]):  # ordem fixa: entre ligações repetidas, vale sempre a mesma
        if "pessoa" not in lig or "disparoId" not in lig:
            raise SyncError("destinatário sem pessoa ou disparo (depth=1 ignorado?)")
        d = enviados.get(lig.get("disparoId"))
        if lig.get("deletedAt") or d is None:
            continue
        if "pessoaId" not in lig:
            raise SyncError("destinatário sem pessoaId")
        pid, pessoa = lig["pessoaId"], lig.get("pessoa")
        if pid is not None and (not isinstance(pid, str) or not pid):
            raise SyncError("destinatário com pessoaId fora do formato")
        if pessoa is None and (pid is None or pid not in pessoas_por_id):
            continue  # Pessoa apagada (pessoaId nulo ou fora da listagem): a ligação não conta
        if not isinstance(pid, str) or not pid or not isinstance(pessoa, dict) or pessoa.get("id") != pid:
            raise SyncError("destinatário com pessoa expandida diferente do pessoaId")
        if pid not in pessoas_por_id:
            continue
        par = (pid, d["id"])
        if par not in por_par:
            validas.append((lig, d, pid, pessoa))
        por_par.setdefault(par, []).append(lig)
        hist_par.setdefault(par, set()).update(
            x.strip().lower() for x in (lig.get("emailsEnvio") or "").split(",") if CS.valid_email(x.strip().lower()))
    counts["ligacoes_repetidas"] = sum(len(v) - 1 for v in por_par.values())

    # 2ª passagem: uma ligação por par (a de menor id), com o histórico reunido do par.
    for lig, d, pid, pessoa in validas:
        counts["destinatarios"] += 1
        hist = hist_par[(pid, d["id"])]
        hist_pessoa.setdefault(pid, set()).update(hist)
        if d["_congelado"]:
            por_pessoa.setdefault(pid, {})[d["id"]] = any(
                bool(x.get("primeiraAbertura")) or x.get("respondeu") is True for x in por_par[(pid, d["id"])])
            continue
        # Histórico do envio: emails atuais da Pessoa mais os que já tiveram eventos deste envio (gravados na ligação),
        # para a troca do email principal não apagar o engajamento que houve.
        emails = sorted(set(_emails_validos(pessoa)) | hist)
        evs_email = [e for em in emails for e in evs_por_email.get(em, [])]
        evs_envio = [e for e in evs_email if e["campanha"] == d["_campanha"]]
        hist_novo = ", ".join(sorted(hist | {e["email"] for e in evs_envio}))
        hist_pessoa[pid].update(e["email"] for e in evs_envio)
        eng = engajamento_do_envio(evs_envio, evs_email)
        respondeu = any(e["signal"] == "email_respondido" for e in evs_envio)
        t = totais[d["id"]]
        t["engEntregues"] += eng["entregue"]
        t["engAbriramBruto"] += eng["abriu_bruto"]
        t["engAbriram"] += eng["primeiraAbertura"] is not None
        t["engClicaramBruto"] += eng["clicou_bruto"]
        t["engClicaram"] += eng["cliquesHumanos"] > 0
        t["engResponderam"] += respondeu
        t["engDevolvidos"] += any(e["signal"] == "email_bounce" for e in evs_envio)
        t["engDescadastraram"] += eng["descadastrou"]
        t["engSpam"] += any(e["signal"] == "email_spam" for e in evs_envio)
        por_pessoa.setdefault(pid, {})[d["id"]] = eng["primeiraAbertura"] is not None or respondeu
        want = {
            "engajamento": eng["status"],
            "primeiraAbertura": _iso(eng["primeiraAbertura"]),
            "cliquesHumanos": eng["cliquesHumanos"],
            "linksClicados": eng["linksClicados"],
            "respondeu": respondeu,
            "emailsEnvio": hist_novo,
        }
        # Todas as ligações ativas do par recebem os mesmos valores: se a de menor id for apagada, a outra já está certa.
        for alvo in por_par[(pid, d["id"])]:
            patch = {}
            for k, v in want.items():
                atual = alvo.get(k)
                if k == "emailsEnvio":
                    if (atual or "") != v:
                        patch[k] = v
                elif k == "respondeu":
                    if bool(atual) != v:
                        patch[k] = v
                elif k == "primeiraAbertura":
                    if not _mesmo_instante(atual, v):
                        patch[k] = v
                elif k == "linksClicados":
                    if (atual or "") != v:
                        patch[k] = v
                elif atual != v:
                    patch[k] = v
            if patch:
                patches_dest.append((alvo["id"], patch))

    patches_disp: list[tuple[str, dict]] = []
    for did, d in enviados.items():
        if d["_congelado"]:
            continue
        want = {k: int(totais[did][k]) for k, _ in DISPARO_TOTAIS}
        patch = {k: v for k, v in want.items() if d.get(k) != v}
        if patch:
            patches_disp.append((did, patch))

    patches_pes: list[tuple[str, dict]] = []
    for pid, p in pessoas_por_id.items():
        emails = _emails_validos(p)
        prim = p["emails"]["primaryEmail"].strip().lower()
        inval = email_invalido(prim, evs_por_email) if prim else None
        ult = ultimo_engajamento(sorted(set(emails) | hist_pessoa.get(pid, set())), evs_por_email)
        atual_ult = H.parse_iso_dt(p.get("emailUltimoEngajamento") or "")
        if atual_ult is not None and (ult is None or atual_ult > ult):
            ult = atual_ult  # só avança: a retenção apaga eventos antigos, não o engajamento que houve
        envs = por_pessoa.get(pid, {})
        if inval is not None:
            want_inv, detalhe = True, f"Devolução definitiva em {inval.strftime('%Y-%m-%d')} no email principal {prim}"
        elif p.get("emailInvalido") and manter_invalido(p.get("emailInvalidoDetalhe"), prim, evs_por_email):
            want_inv, detalhe = True, p.get("emailInvalidoDetalhe")
        else:
            want_inv, detalhe = False, ""
        want = {
            "emailInvalido": want_inv,
            "emailInvalidoDetalhe": detalhe,
            "emailUltimoEngajamento": _iso(ult),
            "disparosEngajados": f"{sum(envs.values())} de {len(envs)}" if envs else "",
        }
        counts["emails_invalidos"] += want_inv
        patch = {}
        if bool(p.get("emailInvalido")) != want["emailInvalido"]:
            patch["emailInvalido"] = want["emailInvalido"]
        for k in ("emailInvalidoDetalhe", "disparosEngajados"):
            if (p.get(k) or "") != want[k]:
                patch[k] = want[k]
        if not _mesmo_instante(p.get("emailUltimoEngajamento"), want["emailUltimoEngajamento"]):
            patch["emailUltimoEngajamento"] = want["emailUltimoEngajamento"]
        if patch:
            patches_pes.append((pid, patch))

    counts["destinatarios_atualizados"] = len(patches_dest)
    counts["disparos_atualizados"] = len(patches_disp)
    counts["pessoas_atualizadas"] = len(patches_pes)

    # 2) Escritas (só com --apply): campos que faltam, depois os registros.
    if apply and (patches_dest or patches_disp or patches_pes or any(
            k not in meta[n]["fields"] for n, spec in OBJETOS for k in spec)):
        criar_campos(c, meta, counts)
        for rid, patch in patches_dest:
            c.twenty("PATCH", f"/rest/destinatariosDisparo/{urllib.parse.quote(rid, safe='')}", patch, op="atualizar destinatário")
        for rid, patch in patches_disp:
            c.twenty("PATCH", f"/rest/disparos/{urllib.parse.quote(rid, safe='')}", patch, op="atualizar disparo")
        for rid, patch in patches_pes:
            c.twenty("PATCH", f"/rest/people/{urllib.parse.quote(rid, safe='')}", patch, op="atualizar pessoa")

    for k in sorted(counts):
        print(f"{k}: {counts[k]}", file=out)
    print("gravado" if apply else "simulação (use --apply para gravar)", file=out)
    return counts


# ------------------------------------------------------------------ Preenchimento da campanha (histórico)

class Resend:
    def __init__(self, key: str, transport=TS._transport, sleep=time.sleep, gap_s: float = 0.35):
        self.key, self.t, self.sleep, self.gap = key, transport, sleep, gap_s

    def get(self, path: str) -> dict:
        for _ in range(5):
            self.sleep(self.gap)  # 3 req/s: o limite de 10 req/s da conta é dividido com os Workers
            try:
                st, data = self.t("GET", "https://api.resend.com" + path,
                                  {"Authorization": f"Bearer {self.key}", "User-Agent": "guifav-disparo-engajamento"}, None)
            except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as err:
                raise SyncError(f"Resend sem resposta ({type(err).__name__})") from None
            if st == 429:
                self.sleep(2.0)
                continue
            if st != 200 or not isinstance(data, dict):
                raise SyncError(f"Resend respondeu {st}")
            return data
        raise SyncError("Resend 429 persistente")


def _endereco(raw) -> str:
    if not isinstance(raw, str):
        return ""
    m = re.search(r"<([^<>]+)>\s*$", raw)
    return (m.group(1) if m else raw).strip().lower()


def _data_resend(raw) -> datetime | None:
    if not isinstance(raw, str):
        return None
    s = raw.strip().replace(" ", "T", 1)
    s = re.sub(r"\+00$", "+00:00", s)
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def preencher_campanha(c: TS.Clients, resend: Resend, *, apply: bool = False, out=None) -> Counter:
    """Casa cada email antigo (sem `campanha`) com um broadcast pelo remetente, assunto e data, e grava a campanha.
    Candidatos: broadcasts enviados com o mesmo remetente e assunto em que o email foi criado entre a criação do
    broadcast e 10 min depois do envio (o Resend cria os emails antes de marcar o envio). Entre vários candidatos (um
    disparo de teste com o mesmo texto pouco antes do real), vence o criado por último antes do email; empate na criação
    é ambíguo e não grava."""
    out = out or sys.stdout
    counts: Counter = Counter({k: 0 for k in ("refs_sem_campanha", "casados", "sem_broadcast", "ambiguos", "gravados")})  # gravados = linhas
    refs = [r["ref"] for r in BS.d1(c,
        "SELECT DISTINCT ref FROM engagement_events WHERE source = 'resend' AND campanha IS NULL AND ref IS NOT NULL "
        "AND signal IN ('email_entregue', 'email_aberto', 'email_clicado', 'email_spam', 'email_bounce') ORDER BY ref")]
    counts["refs_sem_campanha"] = len(refs)
    lista = resend.get("/broadcasts")
    itens = lista.get("data")
    if not isinstance(itens, list) or lista.get("has_more") is not False:
        raise SyncError("listagem de broadcasts inválida ou paginada")
    broadcasts = []
    for b in itens:
        if not isinstance(b, dict) or not isinstance(b.get("id"), str) or not UUID_RE.fullmatch(b["id"].strip().lower()):
            raise SyncError("broadcast fora do formato")
        if b.get("status") != "sent":
            continue
        det = resend.get(f"/broadcasts/{urllib.parse.quote(b['id'], safe='')}")
        if det.get("id") != b["id"]:
            raise SyncError("detalhe de broadcast com outro id")
        ini, fim = _data_resend(det.get("created_at")), _data_resend(det.get("sent_at"))
        bid = b["id"].strip().lower()
        if ini is None or fim is None:
            raise SyncError("broadcast enviado sem data de criação ou de envio")
        broadcasts.append((bid, _endereco(det.get("from")), det.get("subject"), ini, fim + timedelta(minutes=FOLGA_ENVIO_MIN)))
    casar: list[tuple[str, str]] = []
    for ref in refs:
        em = resend.get(f"/emails/{urllib.parse.quote(ref, safe='')}")
        if em.get("id") != ref:
            raise SyncError("email do Resend com outro id")
        de, assunto, criado = _endereco(em.get("from")), em.get("subject"), _data_resend(em.get("created_at"))
        if not de or not isinstance(assunto, str) or not assunto or criado is None:
            counts["sem_broadcast"] += 1
            continue
        cand = [b for b in broadcasts if b[1] == de and b[2] == assunto and b[3] <= criado <= b[4]]
        if not cand:
            counts["sem_broadcast"] += 1
            continue
        ultimo = max(b[3] for b in cand)
        mais_recentes = [b for b in cand if b[3] == ultimo]
        if len(mais_recentes) == 1:
            casar.append((ref, mais_recentes[0][0]))
            counts["casados"] += 1
        else:
            counts["ambiguos"] += 1
    if apply:
        for ref, bid in casar:
            linhas = BS.d1(c, "UPDATE engagement_events SET campanha = ? WHERE ref = ? AND source = 'resend' AND campanha IS NULL "
                              "RETURNING id", [bid, ref])
            counts["gravados"] += len(linhas)
    for k in sorted(counts):
        print(f"{k}: {counts[k]}", file=out)
    print("gravado" if apply else "simulação (use --apply para gravar)", file=out)
    return counts


# ------------------------------------------------------------------ Devoluções históricas (antes do #250)

REMETENTES_SITE = frozenset({"insights@guifav.dev", "insights@expert.guifav.dev"})  # = HEATING_REMETENTES_SITE do Worker
MAX_PAGINAS_EMAILS = 300


def preencher_devolucoes(c: TS.Clients, resend: Resend, forget_key: str, desde: datetime, *, apply: bool = False,
                         out=None, agora: datetime | None = None) -> Counter:
    """Grava `email_bounce` para devoluções definitivas anteriores à assinatura de `email.bounced` no webhook (#250).

    Percorre `GET /emails` do mais novo para o mais antigo até passar de `desde`; para cada email de um remetente do site
    com `last_event = bounced`, lê o detalhe e grava só com `bounce.type = Permanent` e um destinatário só (as mesmas
    regras do webhook), com `ref` = id do email, `mensagem` = Message-ID e `occurred_at` = criação do email (o Resend não
    expõe o instante da devolução fora do webhook). Respeita `heating_optout` e a devolução já gravada para o mesmo
    email e destinatário na mesma instrução do INSERT (`nao_gravados` conta as recusadas por uma das duas) e nunca grava
    a mensagem do servidor de destino."""
    out = out or sys.stdout
    agora = agora or datetime.now(timezone.utc)
    counts: Counter = Counter({k: 0 for k in ("emails_lidos", "devolvidos_site", "permanentes", "temporarios",
                                                "varios_destinatarios", "ja_gravados", "gravados", "nao_gravados")})
    achados: list[dict] = []
    after, vistos = None, set()
    for _ in range(MAX_PAGINAS_EMAILS):
        q = "/emails?limit=100" + (f"&after={urllib.parse.quote(after, safe='')}" if after else "")
        page = resend.get(q)
        itens = page.get("data")
        if not isinstance(itens, list) or not isinstance(page.get("has_more"), bool):
            raise SyncError("listagem de emails inválida")
        passou = False
        for m in itens:
            if not isinstance(m, dict) or not isinstance(m.get("id"), str) or not m["id"] or m["id"] in vistos:
                raise SyncError("email inválido ou repetido na listagem")
            vistos.add(m["id"])
            criado = _data_resend(m.get("created_at"))
            if criado is None:
                raise SyncError("email sem data de criação")
            if criado < desde:
                passou = True
                continue
            counts["emails_lidos"] += 1
            if m.get("last_event") != "bounced" or _endereco(m.get("from")) not in REMETENTES_SITE:
                continue
            counts["devolvidos_site"] += 1
            det = resend.get(f"/emails/{urllib.parse.quote(m['id'], safe='')}")
            if det.get("id") != m["id"]:
                raise SyncError("email do Resend com outro id")
            bounce = det.get("bounce")
            if not isinstance(bounce, dict) or bounce.get("type") != "Permanent":
                counts["temporarios"] += 1
                continue
            to = det.get("to")
            if not isinstance(to, list) or len(to) != 1 or not isinstance(to[0], str):
                counts["varios_destinatarios"] += 1
                continue
            email = to[0].strip().lower()
            if not CS.valid_email(email) or not re.fullmatch(r"[0-9A-Za-z:_.-]{1,128}", m["id"]):
                counts["varios_destinatarios"] += 1
                continue
            msg = det.get("message_id")
            msg = msg if isinstance(msg, str) and 5 <= len(msg) <= 300 and re.fullmatch(r"<[!-~]*@[!-~]*>", msg) else None
            counts["permanentes"] += 1
            achados.append({"ref": m["id"], "email": email, "occurred_at": CS.stamp(criado), "mensagem": msg})
        if passou or not page["has_more"]:
            break
        if not itens:
            raise SyncError("paginação de emails sem progresso")
        after = itens[-1]["id"]  # página repetida cai no controle de id repetido acima
    else:
        raise SyncError("paginação de emails sem fim")

    agora_iso = CS.stamp(agora)
    # Uma leitura só, antes de qualquer escrita: devoluções já gravadas (o NOT EXISTS do INSERT cobre a corrida).
    gravadas = BS.d1(c, "SELECT ref, email FROM engagement_events WHERE source = 'resend' AND signal = 'email_bounce'")
    ja_set = set()
    for r in gravadas:
        if not isinstance(r, dict) or not isinstance(r.get("ref"), str) or not isinstance(r.get("email"), str):
            raise SyncError("devolução do registro fora do formato")
        ja_set.add((r["ref"], r["email"]))
    for a in achados:
        if (a["ref"], a["email"]) in ja_set:
            counts["ja_gravados"] += 1
            continue
        if not apply:
            continue
        ev_id = "rsb:" + hashlib.sha256(f"{a['ref']}\n{a['email']}".encode("utf-8")).hexdigest()
        # Oposição e devolução já gravada (pelo webhook, entre a leitura acima e aqui) conferidas na mesma instrução.
        linhas = BS.d1(c,
            "INSERT INTO engagement_events (id, context, email, signal, source, ref, occurred_at, recorded_at, mensagem) "
            "SELECT ?, 'site', ?, 'email_bounce', 'resend', ?, ?, ?, ? "
            "WHERE NOT EXISTS (SELECT 1 FROM heating_optout WHERE email_hmac = ?) "
            "AND NOT EXISTS (SELECT 1 FROM engagement_events WHERE source = 'resend' AND signal = 'email_bounce' "
            "AND ref = ? AND email = ?) "
            "ON CONFLICT(id) DO NOTHING RETURNING id",
            [ev_id, a["email"], a["ref"], a["occurred_at"], agora_iso, a["mensagem"],
             CS.heating_optout_hmac(a["email"], forget_key), a["ref"], a["email"]])
        counts["gravados" if len(linhas) == 1 else "nao_gravados"] += 1
    for k in sorted(counts):
        print(f"{k}: {counts[k]}", file=out)
    print("gravado" if apply else "simulação (use --apply para gravar)", file=out)
    return counts


REQUIRED_ENV = ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "D1_DATABASE_ID", "TWENTY_API_KEY", "TWENTY_LOCAL_URL")


def main(argv=None, transport=TS._transport, sleep=time.sleep) -> int:
    ap = argparse.ArgumentParser(description="Engajamento por disparo e email inválido no Twenty (#252).")
    ap.add_argument("--apply", action="store_true")
    modo = ap.add_mutually_exclusive_group()
    modo.add_argument("--preencher-campanha", action="store_true")
    modo.add_argument("--preencher-devolucoes", action="store_true")
    args = ap.parse_args(argv)
    env = dict(os.environ)
    falta = [k for k in REQUIRED_ENV if not env.get(k)]
    if (args.preencher_campanha or args.preencher_devolucoes) and not env.get("RESEND_API_KEY"):
        falta.append("RESEND_API_KEY")
    if args.preencher_devolucoes:
        falta += [k for k in ("FORGET_HMAC_KEY", "HEATING_EMAIL_DESDE") if not env.get(k)]
    if falta:
        print("faltam variáveis: " + ", ".join(falta), file=sys.stderr)
        return 2
    c = TS.Clients(env, transport, sleep=sleep)
    lock = None
    try:
        if args.preencher_devolucoes:
            CS.heating_optout_hmac("chave@exemplo.com", env["FORGET_HMAC_KEY"])  # chave curta para antes de ler
        lock = H._acquire_lock(env.get("CONVERSOES_SYNC_LOCK") or "/tmp/guifav-conversoes-sync.lock", sleep=sleep)
        if args.preencher_campanha:
            preencher_campanha(c, Resend(env["RESEND_API_KEY"], transport, sleep), apply=args.apply)
        elif args.preencher_devolucoes:
            desde = H.parse_iso_dt(env["HEATING_EMAIL_DESDE"])
            if desde is None:
                raise SyncError("HEATING_EMAIL_DESDE fora do formato")
            preencher_devolucoes(c, Resend(env["RESEND_API_KEY"], transport, sleep), env["FORGET_HMAC_KEY"], desde,
                                 apply=args.apply)
        else:
            run(c, apply=args.apply)
    except SyncError as e:
        print(f"erro: {e}", file=sys.stderr)
        return 1
    except Exception as e:  # noqa: BLE001 — rede, formato inesperado: mensagem curta, sem dados pessoais
        print(f"erro inesperado: {type(e).__name__}", file=sys.stderr)
        return 1
    finally:
        if lock is not None:
            lock.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
