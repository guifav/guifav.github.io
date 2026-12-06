#!/usr/bin/env python3
"""Publicador de uma edição do AI Intelligence Radar (issue #261, corte 3a): confere e abre o PR.

    python3 scripts/radar_publicar.py AAAA-MM-DD              # só confere (nada muda)
    python3 scripts/radar_publicar.py AAAA-MM-DD --publicar   # confere, gera as páginas, commita e abre o PR

Roda na KVM, num worktree limpo no origin/main com só o dados/radar/AAAA-MM-DD.json novo (escrito por quem redige a
edição). Cada passo falha FECHADO: o primeiro problema para tudo, sem página gerada, commit ou PR.

1. A data é ontem, hoje ou amanhã (America/Sao_Paulo), a edição ainda não está no origin/main, o HEAD é o origin/main
   e o worktree não tem mudança além do JSON da edição e das páginas em radar/.
2. As travas do gerador (build_radar.carregar: todas as edições, inclusive o nome único entre elas).
3. Nenhuma fonte da edição já saiu numa edição anterior (mesma chave de deduplicação do gerador): o Radar não repete
   sinal.
4. Toda fonte responde 200 a um GET, seguindo no máximo 5 redirecionamentos, todos https e no mesmo host. Fonte que
   recusa acesso automatizado também barra: troque-a pela fonte primária que responde.
5. Fontes com data verificável: release do GitHub (`github.com/<dono>/<repo>/releases/tag/<tag>`, `published_at` na
   API) e modelo do Hugging Face (`huggingface.co/<org>/<modelo>`, `createdAt` na API). Cada uma saiu antes das 07:00
   BRT do dia da edição, e em cada sinal com alguma fonte datada a mais nova tem no máximo JANELA_DIAS dias antes desse
   instante (item antigo não é novidade, mesmo com o card atualizado). Fontes sem data verificável (artigo, blog,
   arXiv) passam por este passo sem conferência de data: a data delas continua sendo responsabilidade de quem redige.

Com --publicar: build_radar.py e --check, branch radar/AAAA-MM-DD, commit como roger-guifav, push e PR para main.
A saída final é uma linha JSON com o número do PR, a URL e o SHA do head, para quem orquestra a rodada de revisão.
O merge nunca sai daqui: ele espera o gate de revisão e a CI.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, unquote, urljoin, urlsplit
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_radar as B  # noqa: E402

REPO = "guifav/guifav.github.io"
BRT = ZoneInfo("America/Sao_Paulo")
JANELA_DIAS = 7
MAX_REDIRECTS = 5
TIMEOUT = 20
UA = "guifav.dev radar-publicar (+https://guifav.dev/radar/como-funciona/)"
AUTOR = ("roger-guifav", "roger-guifav@proton.me")
GITHUB_RELEASE_RE = re.compile(r"/([A-Za-z0-9-]{1,39})/([A-Za-z0-9._-]{1,100})/releases/tag/(.+?)/?")
HF_RESERVADOS = frozenset({"datasets", "spaces", "docs", "blog", "papers", "collections", "models", "api", "learn",
                           "organizations", "settings", "join", "login", "pricing", "tasks", "posts", "chat"})
HF_MODELO_RE = re.compile(r"/([A-Za-z0-9][A-Za-z0-9._-]{0,95})/([A-Za-z0-9][A-Za-z0-9._-]{0,95})/?")
INSTANTE_RE = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z", re.ASCII)


class PublicarError(Exception):
    pass


# ---------------------------------------------------------------- rede


class Rede:
    """GET sem seguir redirecionamento sozinho; devolve (status, Location, corpo). Os testes trocam por um falso."""

    def __init__(self, token: str = ""):
        self.token = token

    def get(self, url: str, api: bool = False) -> tuple[int, str, bytes]:
        h = {"User-Agent": UA, "Accept": "application/vnd.github+json" if api else "*/*"}
        if api and self.token and urlsplit(url).netloc == "api.github.com":
            h["Authorization"] = f"Bearer {self.token}"

        class _Sem(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *a, **k):
                return None

        op = urllib.request.build_opener(_Sem)
        try:
            with op.open(urllib.request.Request(url, headers=h), timeout=TIMEOUT) as r:
                return r.status, r.headers.get("Location", ""), r.read(2_000_000)
        except urllib.error.HTTPError as e:
            return e.code, e.headers.get("Location", "") if e.headers else "", b""
        except (urllib.error.URLError, OSError, ValueError) as e:
            raise PublicarError(f"{url}: sem resposta ({type(e).__name__})") from e


def conferir_url(rede, url: str) -> None:
    """200 ao fim de no máximo MAX_REDIRECTS redirecionamentos, todos https e no host da URL original."""
    host = urlsplit(url).netloc.lower()
    atual = url
    for _ in range(MAX_REDIRECTS + 1):
        status, local, _corpo = rede.get(atual)
        if status == 200:
            return
        if status not in (301, 302, 303, 307, 308):
            raise PublicarError(f"fonte {url}: HTTP {status}")
        if not local:
            raise PublicarError(f"fonte {url}: redirecionamento {status} sem destino")
        prox = urljoin(atual, local)
        p = urlsplit(prox)
        if p.scheme != "https" or p.netloc.lower() != host:
            raise PublicarError(f"fonte {url}: redireciona para fora do host ({prox})")
        atual = prox
    raise PublicarError(f"fonte {url}: mais de {MAX_REDIRECTS} redirecionamentos")


def _instante(v: object, onde: str) -> datetime:
    if not isinstance(v, str) or not INSTANTE_RE.fullmatch(v):
        raise PublicarError(f"{onde}: data de publicação fora do formato ISO em UTC: {v!r}")
    return datetime.fromisoformat(v.replace("Z", "+00:00"))


def _json(rede, url: str, onde: str) -> dict:
    status, _l, corpo = rede.get(url, api=True)
    if status != 200:
        raise PublicarError(f"{onde}: a API respondeu HTTP {status} ({url})")
    try:
        d = json.loads(corpo)
    except (ValueError, UnicodeDecodeError) as e:
        raise PublicarError(f"{onde}: resposta ilegível da API ({url})") from e
    if not isinstance(d, dict):
        raise PublicarError(f"{onde}: resposta inesperada da API ({url})")
    return d


def data_da_fonte(rede, url: str) -> datetime | None:
    """Instante de publicação na fonte primária, para release do GitHub e modelo do Hugging Face; senão None."""
    p = urlsplit(url)
    host = p.netloc.lower()
    caminho = p.path  # cru: uma tag com "/" codificado ("%2F") continua um segmento só
    if host == "github.com":
        m = GITHUB_RELEASE_RE.fullmatch(caminho)
        if m:
            dono, repo, tag = m.groups()
            api = f"https://api.github.com/repos/{dono}/{repo}/releases/tags/{quote(unquote(tag), safe='')}"
            d = _json(rede, api, f"fonte {url}")
            if d.get("draft") is not False:
                raise PublicarError(f"fonte {url}: release em rascunho ou sem o campo draft")
            return _instante(d.get("published_at"), f"fonte {url}")
    if host == "huggingface.co":
        m = HF_MODELO_RE.fullmatch(caminho)
        if m and m.group(1).lower() not in HF_RESERVADOS:
            d = _json(rede, f"https://huggingface.co/api/models/{m.group(1)}/{m.group(2)}", f"fonte {url}")
            return _instante(d.get("createdAt"), f"fonte {url}")
    return None


# ---------------------------------------------------------------- conferência


def git(run, root: Path, *args: str) -> str:
    r = run(["git", "-C", str(root), *args])
    if r.returncode != 0:
        raise PublicarError(f"git {' '.join(args)}: {(r.stderr or r.stdout).strip()[:300]}")
    return r.stdout


def conferir_repo(run, root: Path, d: str) -> None:
    git(run, root, "fetch", "-q", "origin", "main")
    if run(["git", "-C", str(root), "cat-file", "-e", f"origin/main:dados/radar/{d}.json"]).returncode == 0:
        raise PublicarError(f"a edição de {d} já está no origin/main")
    head = git(run, root, "rev-parse", "HEAD").strip()
    main = git(run, root, "rev-parse", "origin/main").strip()
    if head != main:
        raise PublicarError(f"o HEAD ({head[:7]}) não é o origin/main ({main[:7]})")
    esperado = f"dados/radar/{d}.json"
    vistos = set()
    for linha in git(run, root, "status", "--porcelain", "--untracked-files=all").splitlines():
        caminho = linha[3:]
        if caminho == esperado and linha[:2] in ("??", "A ", " M", "M ", "AM"):
            vistos.add(caminho)
        elif not caminho.startswith("radar/"):
            raise PublicarError(f"mudança fora da edição no worktree: {linha!r}")
    if esperado not in vistos:
        raise PublicarError(f"{esperado} não está no worktree como arquivo novo")


def conferir(d: str, root: Path, rede, run, agora: datetime) -> dict:
    """A edição de `d`, conferida (passos 1 a 5 da docstring). Levanta PublicarError no primeiro problema."""
    if not B.DATA_RE.fullmatch(d):
        raise PublicarError(f"data {d!r} fora do formato AAAA-MM-DD")
    try:
        dia = date.fromisoformat(d)
    except ValueError as e:
        raise PublicarError(f"data inválida {d!r}") from e
    hoje = agora.astimezone(BRT).date()
    if abs((dia - hoje).days) > 1:
        raise PublicarError(f"a edição de {d} não é de ontem, hoje ou amanhã ({hoje.isoformat()} em Brasília)")
    conferir_repo(run, root, d)
    try:
        eds = B.carregar(root / "dados" / "radar")
    except B.BuildError as e:
        raise PublicarError(f"travas do gerador: {e}") from e
    ed = next((e for e in eds if e["data"] == d), None)
    if ed is None:
        raise PublicarError(f"dados/radar/{d}.json não carregou")
    vistas = {B._chave_url(f["url"]): e["data"] for e in eds if e["data"] != d for s in e["sinais"] for f in s["fontes"]}
    for s in ed["sinais"]:
        for f in s["fontes"]:
            if B._chave_url(f["url"]) in vistas:
                raise PublicarError(f"fonte {f['url']} já saiu na edição de {vistas[B._chave_url(f['url'])]}")
    limite = datetime.fromisoformat(B.publicado(ed))
    datas = {}
    for i, s in enumerate(ed["sinais"], 1):
        datadas = []
        for f in s["fontes"]:
            conferir_url(rede, f["url"])
            q = data_da_fonte(rede, f["url"])
            if q is None:
                continue
            if q >= limite:
                raise PublicarError(f"fonte {f['url']}: publicada em {q.isoformat()}, depois das 07:00 de {d}")
            datas[f["url"]] = q
            datadas.append(q)
        if datadas and max(datadas) < limite - timedelta(days=JANELA_DIAS):
            raise PublicarError(f"sinal {i}: a fonte datada mais nova tem mais de {JANELA_DIAS} dias; não é novidade")
    ed["_datas"] = datas
    return ed


# ---------------------------------------------------------------- publicação


def _brt(q: datetime) -> str:
    x = q.astimezone(BRT)
    return f"{x.day:02d}/{x.month:02d}, {x.hour:02d}h{x.minute:02d} BRT"


def corpo_pr(ed: dict) -> str:
    linhas = [f"Edição de {B.data_extenso(ed['data'])} do AI Intelligence Radar, aberta por `scripts/radar_publicar.py` "
              "(#261, corte 3a). O PR traz só o JSON da edição e as páginas que o gerador produz a partir dele.", "",
              f"**Nome:** {ed['nome']}", "", f"**Resumo:** {ed['resumo']}", "", "**Sinais e fontes**", "",
              "| Sinal | Fonte | Publicação na fonte |", "|---|---|---|"]
    for s in ed["sinais"]:
        for f in s["fontes"]:
            q = ed["_datas"].get(f["url"])
            quando = f"{q.strftime('%Y-%m-%dT%H:%M:%SZ')} ({_brt(q)})" if q else "sem data verificável"
            linhas.append(f"| {s['titulo'].replace('|', '/')} | {f['url']} | {quando} |")
    linhas += ["", "**Conferência automática:** travas do gerador, nenhuma fonte repetida de edição anterior, toda fonte "
               "com HTTP 200 (redirecionamento só no mesmo host), fontes datadas antes das 07:00 do dia e com a mais nova "
               f"de cada sinal em até {JANELA_DIAS} dias, `build_radar.py --check` igual ao gerador.", "",
               "Merge só com o gate de revisão no mesmo head e a CI verde."]
    return "\n".join(linhas) + "\n"


def publicar(ed: dict, root: Path, run, token: str) -> dict:
    d = ed["data"]
    for args in ([sys.executable, str(root / "scripts" / "build_radar.py")],
                 [sys.executable, str(root / "scripts" / "build_radar.py"), "--check"]):
        r = run(args)
        if r.returncode != 0:
            raise PublicarError(f"{' '.join(args[1:])}: {(r.stderr or r.stdout).strip()[:300]}")
    ramo = f"radar/{d}"
    if git(run, root, "ls-remote", "--heads", "origin", ramo).strip():
        raise PublicarError(f"o ramo {ramo} já existe no origin")
    git(run, root, "checkout", "-q", "-b", ramo)
    git(run, root, "add", f"dados/radar/{d}.json", "radar")
    git(run, root, "-c", f"user.name={AUTOR[0]}", "-c", f"user.email={AUTOR[1]}", "commit", "-q", "-m",
        f"feat(radar #261): edição de {B.data_extenso(d)} ({ed['nome']})")
    sha = git(run, root, "rev-parse", "HEAD").strip()
    git(run, root, "push", "-q", "-u", "origin", ramo)
    x = date.fromisoformat(d)
    pedido = {"title": f"Radar: edição de {x.day:02d}/{x.month:02d}/{x.year}", "head": ramo, "base": "main",
              "body": corpo_pr(ed)}
    r = run(["gh", "api", f"repos/{REPO}/pulls", "--input", "-"], json.dumps(pedido))
    if r.returncode != 0:
        raise PublicarError(f"abrir o PR: {(r.stderr or r.stdout).strip()[:300]}")
    pr = json.loads(r.stdout)
    if pr.get("head", {}).get("sha") != sha:
        raise PublicarError(f"o PR {pr.get('number')} aponta para outro head que não o commit {sha[:7]}")
    return {"pr": pr["number"], "url": pr["html_url"], "sha": sha}


def _run(args: list[str], entrada: str | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(args, input=entrada, capture_output=True, text=True, timeout=600)


def _token(run) -> str:
    t = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
    if not t:
        r = run(["gh", "auth", "token"])
        t = r.stdout.strip() if r.returncode == 0 else ""
    return t


def main(argv: list[str] | None = None, root: Path = B.ROOT, rede=None, run=_run, agora: datetime | None = None) -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    ap.add_argument("data", help="AAAA-MM-DD da edição")
    ap.add_argument("--publicar", action="store_true", help="gera as páginas, commita e abre o PR")
    a = ap.parse_args(argv)
    try:
        token = _token(run)
        ed = conferir(a.data, root, rede or Rede(token), run, agora or datetime.now(timezone.utc))
        if not a.publicar:
            print(f"radar_publicar: edição de {a.data} conferida ({len(ed['sinais'])} sinais); nada publicado")
            return 0
        print(json.dumps(publicar(ed, root, run, token), ensure_ascii=False))
        return 0
    except PublicarError as e:
        print(f"radar_publicar: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
