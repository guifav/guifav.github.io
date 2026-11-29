"""Bloqueio de emails do guifav.dev a partir do Twenty: cópia no D1 e descadastro no Resend (issue #214, corte 1).

O bloqueio mora num único lugar: o campo sim/não `bloqueado` da Pessoa no Twenty (decisão do Gui, 29/11/2026; todo email
bloqueado pertence a uma Pessoa do CRM). Marcado na tela de People, bloqueia TODOS os emails atuais dela (principal e
adicionais), inclusive os que ela ganhar depois. Nenhuma lista é mantida no CRM.

Este script, a cada 15 minutos na KVM:
1. lê as Pessoas com `bloqueado` marcado (a listagem padrão esconde a lixeira) e normaliza cada email com a mesma regra
   do `normalizeEmail` do Worker (`workers/newsletter/src/email.ts`): o conjunto do `trim()` do JavaScript nas pontas e
   minúsculas; entrada fora do formato é contada em `email_invalido` (o wrapper alerta) e não entra;
2. lê a cópia no D1 `blog-admin` (tabela `email_bloqueado`, migração 0016), que guarda só o HMAC-SHA256 em hex minúsculo
   de `bloqueado-v1\\n` + email normalizado, com FORGET_HMAC_KEY (o mesmo segredo de `forgotten` e `heating_optout`);
3. consulta no Resend o contato de cada bloqueado;
4. com --apply: inclui no D1 os HMACs que faltam e retira os que saíram; depois marca no Resend `unsubscribed: true`
   (descadastro da conta inteira, que barra qualquer broadcast) em cada contato bloqueado que ainda não está assim.

Garantias:
- toda leitura (Twenty, D1 e Resend) termina antes da primeira escrita; uma leitura incompleta ou fora do formato
  (página sem lista ou `data` que não é objeto, `hasNextPage` ausente, cursor vazio ou já visto, Pessoa repetida ou sem
  id, total lido diferente de `totalCount`, Pessoa sem `bloqueado: true`, sem `deletedAt` nulo ou sem as duas chaves de
  `emails`, envelope do D1 incompleto, 404 do Resend que não é o `not_found` dele) interrompe sem gravar nada, e a cópia
  anterior do D1 continua valendo para os Workers;
- a cópia do D1 nunca é esvaziada de uma vez: inclui o que falta (INSERT que ignora repetidos) antes de retirar o que
  saiu; uma falha no meio deixa no D1 no máximo emails a mais, nunca a menos do que o Twenty manda bloquear;
- o script não escreve no Twenty;
- desmarcar `bloqueado` na Pessoa (ou ela ir para a lixeira) tira os emails dela do D1 no ciclo seguinte; o Resend não
  é tocado, porque não dá para saber se a pessoa já estava descadastrada por conta própria antes do bloqueio;
- contato inexistente no Resend não é criado (sem contato não há broadcast; os envios do Worker leem o D1);
- o email só vai ao D1 como HMAC e às consultas por parâmetro; a saída tem só contagens, nunca emails;
- um lock próprio (BLOQUEADOS_SYNC_LOCK, padrão /tmp/guifav-bloqueados-sync.lock) impede duas execuções juntas.

Rodar na KVM (todas as credenciais vêm do ambiente):
    CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... D1_DATABASE_ID=... TWENTY_API_KEY=... \\
    TWENTY_LOCAL_URL=http://127.0.0.1:3100 FORGET_HMAC_KEY=... RESEND_API_KEY=... \\
    python3 scripts/bloqueados_sync.py [--apply]
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import hmac
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import twenty_sync as TS  # noqa: E402

SyncError = TS.SyncError

PEOPLE_FILTER = "bloqueado[eq]:true"  # campo `bloqueado` da Pessoa (criado em 29/11); a listagem padrão esconde a lixeira
PAGE = 200
MAX_PAGES = 100
# A mesma regra do normalizeEmail de workers/newsletter/src/email.ts. Classes só ASCII: o \d e o \w do Python aceitam
# dígitos e letras Unicode que o regex do Worker recusa.
_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
EMAIL = re.compile(r"[a-z0-9.!#$%&*+/=?^_`{|}~-]{1,64}@" + _LABEL + r"(?:\." + _LABEL + r")+")
MAX_EMAIL = 254
# O `trim()` do JavaScript (WhiteSpace + LineTerminator do ECMAScript), que o normalizeEmail do Worker usa. O `strip()` do
# Python é outro conjunto: também tira U+001C a U+001F e U+0085, e não tira U+FEFF. Conferido contra o node v24 em todos
# os pontos do plano básico.
JS_TRIM = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
HEX64 = re.compile(r"[0-9a-f]{64}")
BLOQUEADO_PREFIX = "bloqueado-v1\n"
MIN_KEY = 32
D1_CHUNK = 50  # HMACs por instrução no D1 (limite de 100 parâmetros)
_D1_NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ','now')"
RESEND = "https://api.resend.com"
RESEND_GAP_S = 0.25  # 4 req/s: a conta tem 10 req/s, divididos com os Workers
RESEND_ATTEMPTS = 4
RESEND_RETRY_S = 1
LOCK_DEFAULT = "/tmp/guifav-bloqueados-sync.lock"


def normalize(raw) -> str | None:
    """Email normalizado como no Worker (trim do JavaScript + minúsculas, formato e tamanho) ou None."""
    if not isinstance(raw, str):
        return None
    e = raw.strip(JS_TRIM).lower()
    if len(e) > MAX_EMAIL or not EMAIL.fullmatch(e):
        return None
    return e


def bloqueado_hmac(email: str, key: str) -> str:
    """HMAC-SHA256 em hex minúsculo de `bloqueado-v1\\n` + email normalizado, igual ao Worker."""
    if not isinstance(key, str) or len(key) < MIN_KEY:
        raise SyncError("FORGET_HMAC_KEY ausente ou curta demais")
    norm = normalize(email)
    if norm is None:
        raise SyncError("email inválido na entrada")
    return hmac.new(key.encode("utf-8"), (BLOQUEADO_PREFIX + norm).encode("utf-8"), hashlib.sha256).hexdigest()


def _paged(c: TS.Clients, plural: str, flt: str, what: str, extra: str = "") -> list[dict]:
    """Todos os registros de `/rest/<plural>?filter=<flt>`, com paginação completa e falha fechada. `extra` vai no fim da
    consulta (o disparo.py passa `&depth=1` para receber a Pessoa de cada ligação)."""
    out: list[dict] = []
    cursor, total = "", None
    seen_cursors: set[str] = set()
    seen_ids: set[str] = set()
    q_flt = urllib.parse.quote(flt, safe="[]:(),")
    for _ in range(MAX_PAGES):
        q = f"?limit={PAGE}&filter={q_flt}" + (f"&starting_after={urllib.parse.quote(cursor)}" if cursor else "") + extra
        data = c.twenty("GET", f"/rest/{plural}{q}", op=f"listar {what}")
        inner = data.get("data")
        page = inner.get(plural) if isinstance(inner, dict) else None
        info = data.get("pageInfo")
        count = data.get("totalCount")
        if (not isinstance(page, list) or not isinstance(info, dict) or not isinstance(info.get("hasNextPage"), bool)
                or not isinstance(count, int) or isinstance(count, bool)):
            raise SyncError(f"listagem de {what} inválida")
        if total is None:
            total = count
        elif count != total:
            raise SyncError(f"total de {what} mudou durante a leitura")
        for rec in page:
            rid = rec.get("id") if isinstance(rec, dict) else None
            if not isinstance(rid, str) or not rid or rid in seen_ids:
                # Registro repetido entre páginas (cursor em ciclo) ou sem id: a leitura não prova que cobriu a lista.
                raise SyncError(f"registro de {what} repetido ou sem id na listagem")
            seen_ids.add(rid)
            out.append(rec)
        if not info["hasNextPage"]:
            if len(out) != total:
                raise SyncError(f"listagem de {what} incompleta")
            return out
        nxt = info.get("endCursor") or ""
        if not isinstance(nxt, str) or not nxt or nxt in seen_cursors:  # o cursor atual já está em seen_cursors
            raise SyncError(f"paginação de {what} sem progresso")
        seen_cursors.add(nxt)
        cursor = nxt
    raise SyncError(f"paginação sem fim em {what}")


def _opt_str(v) -> bool:
    return v is None or isinstance(v, str)


def list_pessoas_bloqueadas(c: TS.Clients) -> list[dict]:
    """Pessoas fora da lixeira com `bloqueado` marcado: {id, emails (texto bruto, principal e adicionais)}."""
    out = []
    for p in _paged(c, "people", PEOPLE_FILTER, "pessoas bloqueadas"):
        if p.get("bloqueado") is not True:
            raise SyncError("pessoa sem o campo bloqueado marcado na listagem filtrada")
        if "deletedAt" not in p or p["deletedAt"] is not None:  # a listagem padrão esconde a lixeira; outra coisa é formato novo
            raise SyncError("pessoa da lixeira ou sem deletedAt na listagem")
        em = p.get("emails")
        if not isinstance(em, dict) or not all(k in em for k in ("primaryEmail", "additionalEmails")):
            raise SyncError("pessoa com emails fora do formato")
        primary, extra = em["primaryEmail"], em["additionalEmails"]
        if not _opt_str(primary) or not (extra is None or (isinstance(extra, list) and all(isinstance(x, str) for x in extra))):
            raise SyncError("pessoa com emails fora do formato")
        out.append({"id": p["id"], "emails": [x for x in [primary or "", *(extra or [])] if x.strip(JS_TRIM)]})
    return out


class Resend:
    """Cliente mínimo do Resend: só GET e PATCH de contato pelo email, com ritmo e 429 limitados."""

    def __init__(self, key: str, transport=TS._transport, sleep=time.sleep, now=time.monotonic):
        self.key, self.t, self.sleep, self.now = key, transport, sleep, now
        self._last = None

    def _path(self, email: str) -> str:
        return f"{RESEND}/contacts/{urllib.parse.quote(email, safe='@')}"

    def call(self, method: str, email: str, body: dict | None = None) -> tuple[int, dict]:
        headers = {"Authorization": f"Bearer {self.key}", "Content-Type": "application/json", "User-Agent": "guifav-bloqueados-sync"}
        for attempt in range(RESEND_ATTEMPTS):
            if self._last is not None:
                wait = RESEND_GAP_S - (self.now() - self._last)
                if wait > 0:
                    self.sleep(wait)
            try:
                st, data = self.t(method, self._path(email), headers, json.dumps(body) if body is not None else None)
            except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError, ValueError) as e:
                raise SyncError(f"Resend sem resposta em {method} contato ({type(e).__name__})") from None
            self._last = self.now()
            if st == 429:
                if attempt == RESEND_ATTEMPTS - 1:
                    break
                # O transporte não expõe o Retry-After; a janela do limite do Resend é de 1 s.
                self.sleep(RESEND_RETRY_S)
                continue
            return st, data if isinstance(data, dict) else {}
        raise SyncError(f"Resend 429 persistente em {method} contato")

    def contact(self, email: str) -> dict | None:
        """O contato, ou None se o Resend responde 404. Qualquer outra resposta fora de 200 é erro."""
        st, data = self.call("GET", email)
        if st == 404 and data.get("name") == "not_found":  # o 404 estruturado do Resend; outro 404 (proxy, HTML) é erro
            return None
        if st != 200 or not isinstance(data.get("unsubscribed"), bool):
            raise SyncError(f"Resend respondeu {st} ao ler contato")
        return data

    def unsubscribe(self, email: str) -> None:
        st, _ = self.call("PATCH", email, {"unsubscribed": True})
        if st != 200:
            raise SyncError(f"Resend respondeu {st} ao descadastrar contato")


def d1(c: TS.Clients, sql: str, params: list | None = None) -> list:
    """Consulta ao D1 com envelope estrito: exige `success: true` e `result[0].results` como lista. O `Clients.d1` do
    twenty_sync trata `result` ou `results` ausentes como lista vazia, o que aqui viraria "nenhum bloqueado" e abriria
    o envio."""
    e = c.env
    url = (f"https://api.cloudflare.com/client/v4/accounts/{e['CLOUDFLARE_ACCOUNT_ID']}/d1/database/"
           f"{e['D1_DATABASE_ID']}/query")
    payload = {"sql": sql} if params is None else {"sql": sql, "params": params}  # valores sempre por parâmetro
    try:
        st, data = c.t("POST", url, {"Authorization": f"Bearer {e['CLOUDFLARE_API_TOKEN']}", "Content-Type": "application/json",
                                     "User-Agent": "guifav-bloqueados-sync"}, json.dumps(payload))
    except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError, ValueError) as err:
        raise SyncError(f"D1 sem resposta ({type(err).__name__})") from None
    if st != 200 or not isinstance(data, dict) or data.get("success") is not True:
        raise SyncError(f"D1 respondeu {st}")
    res = data.get("result")
    if not isinstance(res, list) or len(res) != 1 or not isinstance(res[0], dict) or not isinstance(res[0].get("results"), list):
        raise SyncError("D1 respondeu fora do formato")
    if "success" in res[0] and res[0]["success"] is not True:  # a instrução falhou, mesmo com o envelope em sucesso
        raise SyncError("D1 respondeu com a instrução em falha")
    return res[0]["results"]


def _chunks(xs: list, n: int):
    for i in range(0, len(xs), n):
        yield xs[i:i + n]


def run(c: TS.Clients, r: Resend, key: str, *, apply: bool = False, out=None) -> Counter:
    out = out or sys.stdout
    counts: Counter = Counter()
    if not isinstance(key, str) or len(key) < MIN_KEY:
        raise SyncError("FORGET_HMAC_KEY ausente ou curta demais")
    # 1) Leituras: Pessoas marcadas no Twenty, cópia do D1 e o estado de cada bloqueado no Resend. Nada é gravado antes.
    pessoas = list_pessoas_bloqueadas(c)
    emails: set[str] = set()
    for p in pessoas:
        for raw in p["emails"]:
            e = normalize(raw)
            if e is None:
                counts["email_invalido"] += 1
            elif e in emails:
                counts["email_repetido"] += 1
            else:
                emails.add(e)
    wanted = {bloqueado_hmac(e, key): e for e in emails}
    rows = d1(c, "SELECT email_hmac FROM email_bloqueado")
    have: set[str] = set()
    for row in rows:
        h = row.get("email_hmac") if isinstance(row, dict) else None
        if not isinstance(h, str) or not HEX64.fullmatch(h):
            raise SyncError("linha da cópia no D1 fora do formato")
        have.add(h)
    to_add = sorted(h for h in wanted if h not in have)
    to_remove = sorted(h for h in have if h not in wanted)
    to_unsub: list[str] = []
    for e in sorted(emails):
        contact = r.contact(e)
        if contact is None:
            counts["resend_sem_contato"] += 1
        elif contact["unsubscribed"]:
            counts["resend_ja_descadastrado"] += 1
        else:
            to_unsub.append(e)
    counts["bloqueados"] = len(emails)
    counts["pessoas_bloqueadas"] = len(pessoas)
    counts["d1_incluir"], counts["d1_retirar"] = len(to_add), len(to_remove)
    counts["resend_descadastrar"] = len(to_unsub)
    for k in ("email_invalido", "email_repetido", "resend_sem_contato", "resend_ja_descadastrado"):
        counts[k] += 0  # sempre visível na saída (o wrapper lê email_invalido)

    # 2) Escritas, só com --apply: primeiro a trava (D1: inclui antes de retirar), depois o descadastro no Resend.
    if apply:
        for part in _chunks(to_add, D1_CHUNK):
            values = ", ".join(f"(?, {_D1_NOW_SQL})" for _ in part)
            d1(c, f"INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES {values} ON CONFLICT (email_hmac) DO NOTHING", part)
        for part in _chunks(to_remove, D1_CHUNK):
            d1(c, f"DELETE FROM email_bloqueado WHERE email_hmac IN ({', '.join('?' for _ in part)})", part)
        for e in to_unsub:
            r.unsubscribe(e)
    for k in sorted(counts):
        print(f"{k}: {counts[k]}", file=out)
    print("gravado" if apply else "simulação: nada foi gravado (use --apply)", file=out)
    return counts


class _Parser(argparse.ArgumentParser):
    def error(self, message):  # noqa: ARG002
        print("ERRO: argumentos inválidos (veja --help)", file=sys.stderr)
        raise SystemExit(2)


REQUIRED_ENV = ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "D1_DATABASE_ID", "TWENTY_API_KEY", "TWENTY_LOCAL_URL",
                "FORGET_HMAC_KEY", "RESEND_API_KEY")


def main(argv=None, transport=TS._transport, sleep=time.sleep) -> int:
    ap = _Parser(description="Bloqueio de emails a partir do campo Bloqueado da Pessoa no Twenty: D1 e Resend (simulação por padrão).")
    ap.add_argument("--apply", action="store_true", help="grava no D1 e no Resend")
    a = ap.parse_args(argv)
    env = {k: os.environ.get(k, "") for k in REQUIRED_ENV}
    if not all(env.values()):
        print("ERRO: faltam variáveis de ambiente: " + ", ".join(k for k, v in env.items() if not v), file=sys.stderr)
        return 2
    if len(env["FORGET_HMAC_KEY"]) < MIN_KEY:
        print(f"ERRO: FORGET_HMAC_KEY curta demais (mínimo {MIN_KEY} caracteres)", file=sys.stderr)
        return 2
    lock = None
    try:
        try:
            lock = open(os.environ.get("BLOQUEADOS_SYNC_LOCK") or LOCK_DEFAULT, "a")
        except OSError:
            print("ERRO: arquivo de lock inacessível", file=sys.stderr)
            return 1
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            print("ERRO: outra execução em andamento (lock ocupado)", file=sys.stderr)
            return 1
        try:
            run(TS.Clients(env, transport, sleep), Resend(env["RESEND_API_KEY"], transport, sleep), env["FORGET_HMAC_KEY"],
                apply=a.apply)
        except SyncError as e:
            print(f"ERRO: {e}", file=sys.stderr)
            return 1
        except Exception as e:  # noqa: BLE001
            print(f"ERRO: falha inesperada ({type(e).__name__})", file=sys.stderr)
            return 1
        return 0
    finally:
        if lock is not None:
            lock.close()


if __name__ == "__main__":
    sys.exit(main())
