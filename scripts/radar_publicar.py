#!/usr/bin/env python3
"""Publicador de uma edição do AI Intelligence Radar (issue #261, corte 3a): confere e abre o PR.

    python3 scripts/radar_publicar.py AAAA-MM-DD              # só confere (nada muda)
    python3 scripts/radar_publicar.py AAAA-MM-DD --publicar   # confere, gera as páginas, commita e abre o PR

Roda na KVM, num worktree limpo no origin/main com só o dados/radar/AAAA-MM-DD.json novo (escrito por quem redige a
edição). Cada passo falha FECHADO: o primeiro problema (inclusive resposta inesperada de rede, API, git ou gh) para
tudo com PublicarError, sem página gerada, commit ou PR.

0. Há token do GitHub (GH_TOKEN, GITHUB_TOKEN ou `gh auth token`).
1. A data é ontem, hoje ou amanhã (America/Sao_Paulo), a edição ainda não está no origin/main, o HEAD é o origin/main
   e o worktree não tem mudança além do JSON da edição e das páginas em radar/ (renomeação conta como saída e entrada).
2. As travas do gerador (build_radar.carregar: todas as edições, inclusive o nome único entre elas).
3. Nenhuma fonte da edição já saiu numa edição anterior: o Radar não repete sinal. A chave é a identidade da fonte
   (dono, repositório e tag de uma release do GitHub; organização e modelo do Hugging Face) ou, nas demais, a URL com
   host em minúsculas, porta 443 igual a nenhuma, escapes de caracteres não reservados desfeitos e sem barras vazias
   ou finais. Confere antes da rede pela URL publicada e de novo pela URL final, depois dos redirecionamentos.
4. Toda fonte responde 200 a um GET, seguindo no máximo 5 redirecionamentos, todos https e no mesmo host. Fonte que
   recusa acesso automatizado também barra: troque-a pela fonte primária que responde.
5. Fontes com data verificável, reconhecidas na URL publicada e na final: release do GitHub
   (`github.com/<dono>/<repo>/releases/tag/<tag>`, `published_at` na API, `draft` falso) e modelo do Hugging Face
   (`huggingface.co/<org>/<modelo>[/...]`, `createdAt` na API). Uma página de releases do GitHub sem tag fixa
   (`/releases`, `/releases/latest`, `/releases/download/...`) e porta diferente de 443 nesses hosts barram. Cada
   fonte datada saiu antes das 07:00 BRT do dia da edição, e em cada sinal com alguma fonte datada a mais nova tem no
   máximo JANELA_DIAS dias antes desse instante (item antigo não é novidade, mesmo com o card atualizado). Fontes sem
   data verificável (artigo, blog, arXiv) passam por este passo sem conferência de data: a data delas continua sendo
   responsabilidade de quem redige.

Fonte em forma de API (`api.github.com`, `huggingface.co/api/...`) barra antes da rede: a fonte publicada é a página
pública, que é a que o passo 5 sabe datar.

Com --publicar: confere que o ramo radar/AAAA-MM-DD não existe no origin, roda build_radar.py e --check, monta o site
como o pages.yml (build do blog, assemble_site.py, build_llm_ranking.py com o snapshot local, build_sitemaps.py,
build_llms_txt.py) e roda check_site.py no _site; só então cria o ramo, commita como roger-guifav, confere que o
commit só muda o JSON da edição e radar/, faz push e abre o PR para main (o gh sempre com --hostname github.com). A saída final é uma linha JSON com o número do PR, a URL
e o SHA do head, para quem orquestra a rodada de revisão. O merge nunca sai daqui: ele espera o gate de revisão e a CI.
"""
from __future__ import annotations

import argparse
import http.client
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
TIMEOUT_CMD = 900
SNAPSHOT_LLM = os.environ.get("RADAR_LLM_SNAPSHOT", "/root/.roger/gui-projects/llm-ranking-data/arena-texto.json")
NODE_DIR = "/root/.nvm/versions/node/v24.19.0/bin"
UA = "guifav.dev radar-publicar (+https://guifav.dev/radar/como-funciona/)"
AUTOR = ("roger-guifav", "roger-guifav@proton.me")
NAO_RESERVADOS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
DONO_RE = re.compile(r"[A-Za-z0-9-]{1,39}", re.ASCII)
REPO_RE = re.compile(r"[A-Za-z0-9._-]{1,100}", re.ASCII)
HF_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,95}", re.ASCII)
HF_RESERVADOS = frozenset({"datasets", "spaces", "docs", "blog", "papers", "collections", "models", "api", "learn",
                           "organizations", "settings", "join", "login", "pricing", "tasks", "posts", "chat",
                           "enterprise", "inference-endpoints", "search", "new"})
INSTANTE_RE = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z", re.ASCII)


class PublicarError(Exception):
    pass


# ---------------------------------------------------------------- rede


class Rede:
    """GET sem seguir redirecionamento sozinho; devolve (status, Location, corpo). Os testes trocam por um falso."""

    def __init__(self, token: str = ""):
        self.token = token

    def get(self, url: str, api: bool = False) -> tuple[int, str, bytes]:
        p = urlsplit(url)
        github = api and p.scheme == "https" and p.netloc.lower() == "api.github.com"
        h = {"User-Agent": UA, "Accept": "application/vnd.github+json" if github else "application/json" if api else "*/*"}
        if github and self.token:
            h["Authorization"] = f"Bearer {self.token}"

        class _Sem(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *a, **k):
                return None

        op = urllib.request.build_opener(_Sem)
        try:
            with op.open(urllib.request.Request(url, headers=h), timeout=TIMEOUT) as r:
                return r.status, r.headers.get("Location", ""), r.read(2_000_000)
        except urllib.error.HTTPError as e:
            try:
                return e.code, e.headers.get("Location", "") if e.headers else "", b""
            finally:
                e.close()
        except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as e:
            raise PublicarError(f"{url}: sem resposta ({type(e).__name__})") from e


def conferir_url(rede, url: str) -> str:
    """URL final, com 200, ao fim de no máximo MAX_REDIRECTS redirecionamentos, todos https e no host da original."""
    host = urlsplit(url).netloc.lower()
    atual = url
    for _ in range(MAX_REDIRECTS + 1):
        status, local, _corpo = rede.get(atual)
        if status == 200:
            return atual
        if status not in (301, 302, 303, 307, 308):
            raise PublicarError(f"fonte {url}: HTTP {status}")
        if not local:
            raise PublicarError(f"fonte {url}: redirecionamento {status} sem destino")
        try:
            prox = urljoin(atual, local)
            p = urlsplit(prox)
        except ValueError as e:
            raise PublicarError(f"fonte {url}: redirecionamento para URL inválida") from e
        if p.scheme != "https" or p.netloc.lower() != host:
            raise PublicarError(f"fonte {url}: redireciona para fora do host ({prox})")
        atual = prox
    raise PublicarError(f"fonte {url}: mais de {MAX_REDIRECTS} redirecionamentos")


def _instante(v: object, onde: str) -> datetime:
    if not isinstance(v, str) or not INSTANTE_RE.fullmatch(v):
        raise PublicarError(f"{onde}: data de publicação fora do formato ISO em UTC: {v!r}")
    try:
        return datetime.fromisoformat(v.replace("Z", "+00:00"))
    except ValueError as e:
        raise PublicarError(f"{onde}: data de publicação inexistente: {v!r}") from e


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


def _desescapar(m: re.Match) -> str:
    c = chr(int(m.group(1), 16))
    return c if c in NAO_RESERVADOS else "%" + m.group(1).upper()


def _segmentos(caminho: str) -> list[str]:
    """Segmentos não vazios do caminho, com escapes de caracteres não reservados desfeitos ("%72" vira "r")."""
    return [s for s in re.sub(r"%([0-9A-Fa-f]{2})", _desescapar, caminho).split("/") if s]


def identidade(url: str) -> tuple | None:
    """("gh", dono, repo, tag) da release do GitHub, ("hf", org, modelo) do modelo do Hugging Face, senão None.

    Caixa original (a API distingue o caminho que recebe; a chave de deduplicação passa para minúsculas).
    Barra (PublicarError) porta diferente de 443 nesses hosts e página de releases do GitHub sem tag fixa."""
    p = urlsplit(url)
    host = (p.hostname or "").lower()
    if host == "api.github.com":
        raise PublicarError(f"fonte {url}: forma de API; use a página pública (github.com/<dono>/<repo>/releases/tag/<tag>)")
    if host not in ("github.com", "huggingface.co"):
        return None
    try:
        porta = p.port
    except ValueError as e:
        raise PublicarError(f"fonte {url}: porta inválida") from e
    if porta not in (None, 443):
        raise PublicarError(f"fonte {url}: porta {porta} em {host}")
    seg = _segmentos(p.path)
    if host == "github.com":
        if len(seg) < 3 or seg[2].lower() != "releases":
            return None
        if len(seg) < 5 or seg[3].lower() != "tag" or not DONO_RE.fullmatch(seg[0]) or not REPO_RE.fullmatch(seg[1]):
            raise PublicarError(f"fonte {url}: página de releases sem tag fixa; use .../releases/tag/<tag>")
        return ("gh", seg[0], seg[1], unquote("/".join(seg[4:])))
    if seg and seg[0].lower() == "api":
        raise PublicarError(f"fonte {url}: forma de API; use a página pública (huggingface.co/<org>/<modelo>)")
    if len(seg) < 2 or seg[0].lower() in HF_RESERVADOS:
        return None
    if not HF_ID_RE.fullmatch(seg[0]) or not HF_ID_RE.fullmatch(seg[1]):
        raise PublicarError(f"fonte {url}: modelo do Hugging Face com nome fora do formato")
    return ("hf", seg[0], seg[1])


def chave(url: str) -> tuple:
    """Chave de deduplicação (ver o passo 3 da docstring)."""
    try:
        i = identidade(url)
    except PublicarError:
        i = None
    if i:  # dono, repositório, organização e modelo não distinguem caixa; a tag distingue
        return (i[0], i[1].lower(), i[2].lower(), *i[3:])
    p = urlsplit(url)
    host, _, porta = p.netloc.lower().partition(":")
    caminho = "/".join([""] + _segmentos(p.path)) or "/"
    return ("url", host + ("" if porta in ("", "443") else ":" + porta), caminho, p.query, p.fragment)


def data_da_fonte(rede, url: str) -> datetime | None:
    """Instante de publicação na fonte primária, para release do GitHub e modelo do Hugging Face; senão None."""
    i = identidade(url)
    if i is None:
        return None
    if i[0] == "gh":
        _, dono, repo, tag = i
        d = _json(rede, f"https://api.github.com/repos/{dono}/{repo}/releases/tags/{quote(tag, safe='')}",
                  f"fonte {url}")
        if d.get("draft") is not False:
            raise PublicarError(f"fonte {url}: release em rascunho ou sem o campo draft")
        return _instante(d.get("published_at"), f"fonte {url}")
    d = _json(rede, f"https://huggingface.co/api/models/{i[1]}/{i[2]}", f"fonte {url}")
    return _instante(d.get("createdAt"), f"fonte {url}")


# ---------------------------------------------------------------- conferência


def git(run, root: Path, *args: str) -> str:
    r = run(["git", "-C", str(root), *args])
    if r.returncode != 0:
        raise PublicarError(f"git {' '.join(args)}: {(r.stderr or r.stdout).strip()[:300]}")
    return r.stdout


def _caminhos_ok(nomes: list[str], esperado: str, onde: str) -> None:
    if esperado not in nomes:
        raise PublicarError(f"{esperado} não está {onde}")
    for n in nomes:
        if n != esperado and not n.startswith("radar/"):
            raise PublicarError(f"mudança fora da edição {onde}: {n!r}")


def conferir_repo(run, root: Path, d: str) -> None:
    esperado = f"dados/radar/{d}.json"
    git(run, root, "fetch", "-q", "origin", "main")
    if git(run, root, "ls-tree", "--name-only", "origin/main", "--", esperado).strip():
        raise PublicarError(f"a edição de {d} já está no origin/main")
    head = git(run, root, "rev-parse", "HEAD").strip()
    main = git(run, root, "rev-parse", "origin/main").strip()
    if head != main:
        raise PublicarError(f"o HEAD ({head[:7]}) não é o origin/main ({main[:7]})")
    nomes = []
    for item in git(run, root, "status", "--porcelain", "--untracked-files=all", "--no-renames", "-z").split("\0"):
        if not item:
            continue
        xy, caminho = item[:2], item[3:]
        if caminho == esperado and xy not in ("??", "A ", " M", "M ", "AM", "MM"):
            raise PublicarError(f"{esperado} no worktree com estado {xy!r}; precisa ser arquivo novo")
        nomes.append(caminho)
    _caminhos_ok(nomes, esperado, "no worktree")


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
    except (B.BuildError, OSError, UnicodeDecodeError) as e:
        raise PublicarError(f"travas do gerador: {e}") from e
    ed = next((e for e in eds if e["data"] == d), None)
    if ed is None:
        raise PublicarError(f"dados/radar/{d}.json não carregou")
    vistas = {chave(f["url"]): e["data"] for e in eds if e["data"] != d for s in e["sinais"] for f in s["fontes"]}

    def repetida(url: str, origem: str) -> None:
        k = chave(url)
        if k in vistas:
            raise PublicarError(f"fonte {origem} já saiu na edição de {vistas[k]}")

    for s in ed["sinais"]:
        for f in s["fontes"]:
            repetida(f["url"], f["url"])
            identidade(f["url"])  # porta ou página de releases sem tag barram antes da rede
    limite = datetime.fromisoformat(B.publicado(ed))
    datas = {}
    for i, s in enumerate(ed["sinais"], 1):
        datadas = []
        for f in s["fontes"]:
            final = conferir_url(rede, f["url"])
            urls = [f["url"]]
            if final != f["url"]:
                repetida(final, f"{f['url']} (redireciona para {final})")
                urls.append(final)
            qs = [q for q in (data_da_fonte(rede, u) for u in urls) if q is not None]
            if not qs:
                continue
            q = max(qs)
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
            linhas.append(f"| {s['titulo'].replace('|', '/')} | {f['url'].replace('|', '%7C')} | {quando} |")
    linhas += ["", "**Conferência automática:** travas do gerador, nenhuma fonte repetida de edição anterior, toda fonte "
               "com HTTP 200 (redirecionamento só no mesmo host), fontes datadas antes das 07:00 do dia e com a mais nova "
               f"de cada sinal em até {JANELA_DIAS} dias, `build_radar.py --check` igual ao gerador.", "",
               "Merge só com o gate de revisão no mesmo head e a CI verde."]
    return "\n".join(linhas) + "\n"


def _pr(saida: str) -> dict:
    try:
        pr = json.loads(saida)
    except ValueError as e:
        raise PublicarError("abrir o PR: resposta ilegível do gh") from e
    if (not isinstance(pr, dict) or not isinstance(pr.get("head"), dict) or not isinstance(pr["head"].get("sha"), str)
            or type(pr.get("number")) is not int or not isinstance(pr.get("html_url"), str)
            or not pr["html_url"].startswith(f"https://github.com/{REPO}/pull/")):
        raise PublicarError("abrir o PR: resposta inesperada do gh")
    return pr


def montagem(root: Path) -> list[tuple[str, list[str]]]:
    """Os passos do pages.yml que geram e conferem o _site, na ordem (nome, comando)."""
    py, sc = sys.executable, root / "scripts"
    return [("build_radar.py", [py, str(sc / "build_radar.py")]),
            ("build_radar.py --check", [py, str(sc / "build_radar.py"), "--check"]),
            ("build do blog", ["npm", "--prefix", str(root / "blog-src"), "run", "build"]),
            ("assemble_site.py", [py, str(sc / "assemble_site.py")]),
            ("build_llm_ranking.py", [py, str(sc / "build_llm_ranking.py"), "--snapshot", SNAPSHOT_LLM, "--site",
                                      str(root / "_site")]),
            ("build_sitemaps.py", [py, str(sc / "build_sitemaps.py")]),
            ("build_llms_txt.py", [py, str(sc / "build_llms_txt.py")]),
            ("check_site.py", [py, str(sc / "check_site.py")])]


def publicar(ed: dict, root: Path, run) -> dict:
    d = ed["data"]
    esperado = f"dados/radar/{d}.json"
    ramo = f"radar/{d}"
    if git(run, root, "ls-remote", "--heads", "origin", f"refs/heads/{ramo}").strip():
        raise PublicarError(f"o ramo {ramo} já existe no origin")
    for nome, args in montagem(root):
        r = run(args)
        if r.returncode != 0:
            raise PublicarError(f"{nome}: {(r.stderr or r.stdout).strip()[-300:]}")
    git(run, root, "checkout", "-q", "-b", ramo)
    git(run, root, "add", esperado, "radar")
    git(run, root, "-c", f"user.name={AUTOR[0]}", "-c", f"user.email={AUTOR[1]}", "commit", "-q", "-m",
        f"feat(radar #261): edição de {B.data_extenso(d)} ({ed['nome']})")
    nomes = [n for n in git(run, root, "diff", "--name-only", "--no-renames", "-z", "origin/main", "HEAD").split("\0") if n]
    _caminhos_ok(nomes, esperado, "no commit")
    sha = git(run, root, "rev-parse", "HEAD").strip()
    git(run, root, "push", "-q", "-u", "origin", ramo)
    x = date.fromisoformat(d)
    pedido = {"title": f"Radar: edição de {x.day:02d}/{x.month:02d}/{x.year}", "head": ramo, "base": "main",
              "body": corpo_pr(ed)}
    r = run(["gh", "api", "--hostname", "github.com", f"repos/{REPO}/pulls", "--input", "-"], json.dumps(pedido))
    if r.returncode != 0:
        raise PublicarError(f"abrir o PR: {(r.stderr or r.stdout).strip()[:300]}")
    pr = _pr(r.stdout)
    if pr["head"]["sha"] != sha:
        raise PublicarError(f"o PR {pr['number']} aponta para outro head que não o commit {sha[:7]}")
    return {"pr": pr["number"], "url": pr["html_url"], "sha": sha}


def _run(args: list[str], entrada: str | None = None) -> subprocess.CompletedProcess:
    """Roda no ROOT do repositório (os scripts de montagem usam caminhos relativos), com o Node no PATH."""
    oque = " ".join([Path(args[0]).name, *args[1:2]])
    env = dict(os.environ, ASTRO_TELEMETRY_DISABLED="1")
    if Path(NODE_DIR).is_dir():
        env["PATH"] = NODE_DIR + os.pathsep + env.get("PATH", "")
    try:
        return subprocess.run(args, input=entrada, capture_output=True, text=True, timeout=TIMEOUT_CMD, cwd=B.ROOT,
                              env=env)
    except UnicodeDecodeError as e:
        raise PublicarError(f"{oque}: saída fora de UTF-8") from e
    except subprocess.TimeoutExpired as e:
        raise PublicarError(f"{oque}: passou de {TIMEOUT_CMD} s") from e
    except OSError as e:
        raise PublicarError(f"{oque}: não executou ({type(e).__name__})") from e


def _token(run) -> str:
    t = (os.environ.get("GH_TOKEN") or "").strip() or (os.environ.get("GITHUB_TOKEN") or "").strip()
    if t:
        return t
    r = run(["gh", "auth", "token", "--hostname", "github.com"])
    t = r.stdout.strip() if r.returncode == 0 else ""
    if not t:
        raise PublicarError("sem token do GitHub (GH_TOKEN, GITHUB_TOKEN ou gh auth token)")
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
        print(json.dumps(publicar(ed, root, run), ensure_ascii=False))
        return 0
    except PublicarError as e:
        print(f"radar_publicar: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
