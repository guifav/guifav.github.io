"""Copia a lista "Emails bloqueados" do Twenty para o D1 e descadastra os bloqueados na conta do Resend (issue #214, corte 1).

O Gui mantém à mão, no objeto `emailBloqueado` do Twenty (item "Emails bloqueados" no menu), os emails que nunca recebem
nada enviado pelo guifav.dev. Este script, de hora em hora na KVM:

1. lê a lista inteira no Twenty (só registros fora da lixeira e com o campo Email preenchido) e normaliza cada email com a
   mesma regra do `normalizeEmail` do Worker (`workers/newsletter/src/email.ts`): sem espaços nas pontas, em minúsculas;
   entrada fora do formato é contada em `email_invalido` (o wrapper alerta) e não entra;
2. lê a cópia no D1 `blog-admin` (tabela `email_bloqueado`, migração 0016), que guarda só o HMAC-SHA256 em hex minúsculo
   de `bloqueado-v1\\n` + email normalizado, com FORGET_HMAC_KEY (o mesmo segredo de `forgotten` e `heating_optout`);
3. consulta no Resend o contato de cada bloqueado;
4. com --apply: inclui no D1 os HMACs que faltam, retira os que saíram da lista e marca no Resend `unsubscribed: true`
   (descadastro da conta inteira, que barra qualquer broadcast) em cada contato bloqueado que ainda não está assim.

Garantias:
- toda leitura (Twenty, D1 e Resend) termina antes da primeira escrita; uma leitura incompleta ou fora do formato
  (página sem lista, `hasNextPage` ausente, cursor que não avança, total lido diferente de `totalCount`, objeto ausente)
  interrompe sem gravar nada, e a cópia anterior do D1 continua valendo para os Workers;
- a cópia do D1 nunca é esvaziada de uma vez: inclui o que falta (INSERT que ignora repetidos) antes de retirar o que
  saiu; uma falha no meio deixa no D1 no máximo emails a mais, nunca a menos do que o Twenty manda bloquear;
- retirar um email da lista (apagar no Twenty, inclusive para a lixeira) só o tira do D1: o Resend não é tocado, porque
  não dá para saber se a pessoa já estava descadastrada por conta própria antes do bloqueio (o descadastro fica);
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
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import twenty_sync as TS  # noqa: E402

SyncError = TS.SyncError

OBJ_PLURAL = "emailsBloqueados"  # objeto `emailBloqueado` criado no Twenty em 28/11 (issue #214)
PAGE = 200
MAX_PAGES = 100
# A mesma regra do normalizeEmail de workers/newsletter/src/email.ts. Classes só ASCII: o \d e o \w do Python aceitam
# dígitos e letras Unicode que o regex do Worker recusa.
_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
EMAIL = re.compile(r"[a-z0-9.!#$%&*+/=?^_`{|}~-]{1,64}@" + _LABEL + r"(?:\." + _LABEL + r")+")
MAX_EMAIL = 254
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
    """Email normalizado como no Worker (strip + minúsculas, formato e tamanho) ou None."""
    if not isinstance(raw, str):
        return None
    e = raw.strip().lower()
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


def list_bloqueados(c: TS.Clients) -> list[str]:
    """Campo Email de todos os registros fora da lixeira e preenchidos, com paginação completa (falha fechada)."""
    out: list[str] = []
    cursor, total = "", None
    flt = urllib.parse.quote("name[is]:NOT_NULL", safe="[]:")
    for _ in range(MAX_PAGES):
        q = f"?limit={PAGE}&filter={flt}" + (f"&starting_after={urllib.parse.quote(cursor)}" if cursor else "")
        data = c.twenty("GET", f"/rest/{OBJ_PLURAL}{q}", op="listar emails bloqueados")
        page = (data.get("data") or {}).get(OBJ_PLURAL)
        info = data.get("pageInfo")
        count = data.get("totalCount")
        if (not isinstance(page, list) or not isinstance(info, dict) or not isinstance(info.get("hasNextPage"), bool)
                or not isinstance(count, int) or isinstance(count, bool)):
            raise SyncError("listagem de emails bloqueados inválida")
        if total is None:
            total = count
        elif count != total:
            raise SyncError("total de emails bloqueados mudou durante a leitura")
        for rec in page:
            if not isinstance(rec, dict) or not isinstance(rec.get("name"), str):
                raise SyncError("registro de email bloqueado sem o campo Email")
            out.append(rec["name"])
        if not info["hasNextPage"]:
            if len(out) != total:
                raise SyncError("listagem de emails bloqueados incompleta")
            return out
        nxt = info.get("endCursor") or ""
        if not isinstance(nxt, str) or not nxt or nxt == cursor:
            raise SyncError("paginação de emails bloqueados sem progresso")
        cursor = nxt
    raise SyncError("paginação sem fim em emails bloqueados")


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
            except (urllib.error.URLError, TimeoutError, OSError, ValueError) as e:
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
        if st == 404:
            return None
        if st != 200 or not isinstance(data.get("unsubscribed"), bool):
            raise SyncError(f"Resend respondeu {st} ao ler contato")
        return data

    def unsubscribe(self, email: str) -> None:
        st, data = self.call("PATCH", email, {"unsubscribed": True})
        if st != 200:
            raise SyncError(f"Resend respondeu {st} ao descadastrar contato")


def _chunks(xs: list, n: int):
    for i in range(0, len(xs), n):
        yield xs[i:i + n]


def run(c: TS.Clients, r: Resend, key: str, *, apply: bool = False, out=None) -> Counter:
    out = out or sys.stdout
    counts: Counter = Counter()
    if not isinstance(key, str) or len(key) < MIN_KEY:
        raise SyncError("FORGET_HMAC_KEY ausente ou curta demais")
    # 1) Leituras: Twenty inteiro, cópia do D1 e o estado de cada bloqueado no Resend. Nada é gravado antes disso.
    raw = list_bloqueados(c)
    emails: set[str] = set()
    for v in raw:
        e = normalize(v)
        if e is None:
            counts["email_invalido"] += 1
        elif e in emails:
            counts["email_repetido"] += 1
        else:
            emails.add(e)
    wanted = {bloqueado_hmac(e, key): e for e in emails}
    rows = c.d1("SELECT email_hmac FROM email_bloqueado")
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
    counts["d1_incluir"], counts["d1_retirar"] = len(to_add), len(to_remove)
    counts["resend_descadastrar"] = len(to_unsub)
    for k in ("email_invalido", "email_repetido", "resend_sem_contato", "resend_ja_descadastrado"):
        counts[k] += 0  # sempre visível na saída (o wrapper lê email_invalido)

    # 2) Escritas, só com --apply: inclui antes de retirar (o D1 nunca fica com menos do que o Twenty bloqueia), depois
    # o descadastro no Resend.
    if apply:
        for part in _chunks(to_add, D1_CHUNK):
            values = ", ".join(f"(?, {_D1_NOW_SQL})" for _ in part)
            c.d1(f"INSERT INTO email_bloqueado (email_hmac, incluido_em) VALUES {values} ON CONFLICT (email_hmac) DO NOTHING", part)
        for part in _chunks(to_remove, D1_CHUNK):
            c.d1(f"DELETE FROM email_bloqueado WHERE email_hmac IN ({', '.join('?' for _ in part)})", part)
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
    ap = _Parser(description="Copia os emails bloqueados do Twenty para o D1 e descadastra no Resend (simulação por padrão).")
    ap.add_argument("--apply", action="store_true", help="grava no D1 e no Resend")
    a = ap.parse_args(argv)
    env = {k: os.environ.get(k, "") for k in REQUIRED_ENV}
    if not all(env.values()):
        print("ERRO: faltam variáveis de ambiente: " + ", ".join(k for k, v in env.items() if not v), file=sys.stderr)
        return 2
    if len(env["FORGET_HMAC_KEY"]) < MIN_KEY:
        print(f"ERRO: FORGET_HMAC_KEY curta demais (mínimo {MIN_KEY} caracteres)", file=sys.stderr)
        return 2
    lock = open(os.environ.get("BLOQUEADOS_SYNC_LOCK") or LOCK_DEFAULT, "a")
    try:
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
        lock.close()


if __name__ == "__main__":
    sys.exit(main())
