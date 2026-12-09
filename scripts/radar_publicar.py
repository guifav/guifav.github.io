#!/usr/bin/env python3
"""Publicador de uma edição do AI Intelligence Radar (issue #261, corte 3a): confere e abre o PR.

    python3 scripts/radar_publicar.py AAAA-MM-DD              # só confere (nada muda)
    python3 scripts/radar_publicar.py AAAA-MM-DD --publicar   # confere, gera as páginas, commita e abre o PR

Roda na KVM, num worktree limpo no origin/main com só o dados/radar/AAAA-MM-DD.json novo (escrito por quem redige a
edição). Cada passo falha FECHADO: o primeiro problema (inclusive resposta inesperada de rede, API, git ou gh) para
tudo com PublicarError, sem página gerada, commit ou PR. A mensagem de erro sai com o token em uso, GH_TOKEN, GITHUB_TOKEN e
qualquer texto com forma de token do GitHub trocados por ***.

0. Há token do GitHub (GH_TOKEN, GITHUB_TOKEN ou `gh auth token`).
1. A data é ontem, hoje ou amanhã (America/Sao_Paulo), a edição ainda não está no origin/main, o HEAD é o origin/main
   e o worktree não tem mudança além do JSON da edição e das páginas em radar/ (renomeação conta como saída e entrada).
2. O JSON da edição não contém o token em uso nem nada com forma de token do GitHub, no texto cru e em cada string
   decodificada (escapes \\uXXXX e de URL desfeitos), antes de qualquer acesso à rede: o texto vira página, corpo de
   PR e, na URL, pedido à fonte. As travas do gerador (build_radar.carregar: todas as edições, inclusive o nome único entre elas).
3. Nenhuma fonte da edição já saiu numa edição anterior: o Radar não repete sinal. A chave é a identidade da fonte
   (dono, repositório e tag de uma release do GitHub; organização e modelo do Hugging Face) ou, nas demais, a URL com
   host em minúsculas, porta 443 igual a nenhuma, escapes de caracteres não reservados desfeitos e sem barras vazias
   ou finais, segmentos "." e ".." resolvidos, escapes não reservados desfeitos também na query e no fragmento. O
   fragmento conta (como na chave do gerador): seções diferentes de um changelog de página única são fontes diferentes.
4. Toda fonte responde 200 a um GET em https, sem proxy do ambiente e só para host cujos endereços resolvidos são
   todos públicos (a conexão usa o endereço validado; loopback, rede privada e link-local barram), seguindo no máximo 5 redirecionamentos, todos https e no mesmo host (hostname em
   minúsculas e porta efetiva, 443 quando omitida). A fonte publicada é a URL final: um redirecionamento só passa se
   a URL final tiver a mesma chave da publicada (caixa, barra final, :443, escapes); senão barra, pedindo a URL final.
   Assim as edições guardam só URLs finais, e uma URL nova não repete por alias uma fonte antiga. URL com credencial,
   barra invertida, espaço ou caractere de controle barra, na fonte e em cada destino de redirecionamento. Fonte que
   recusa acesso automatizado também barra: troque-a pela fonte primária que responde.
5. Fontes com data verificável: release do GitHub
   (`github.com/<dono>/<repo>/releases/tag/<tag>`, `published_at` na API, `draft` falso) e modelo do Hugging Face
   (`huggingface.co/<org>/<modelo>[/...]`, `createdAt` na API). Uma página de releases do GitHub sem tag fixa
   (`/releases`, `/releases/latest`, `/releases/download/...`) e porta diferente de 443 nesses hosts barram. Cada
   fonte datada saiu antes das 07:00 BRT do dia da edição, e em cada sinal com alguma fonte datada a mais nova tem no
   máximo JANELA_DIAS dias antes desse instante (item antigo não é novidade, mesmo com o card atualizado). Fontes sem
   data verificável (artigo, blog, arXiv) passam por este passo sem conferência de data: a data delas continua sendo
   responsabilidade de quem redige.

Fonte em forma de API (`api.github.com`, `huggingface.co/api/...`) barra antes da rede: a fonte publicada é a página
pública, que é a que o passo 5 sabe datar.

O blob git do JSON conferido fica guardado: antes e depois da montagem o arquivo tem de ser o mesmo, e o índice do
git, depois do `git add`, tem de ter esse blob. Arquivo que não é comum (link simbólico, FIFO) barra.

Com --publicar: confere que o ramo radar/AAAA-MM-DD não existe no origin, roda build_radar.py e --check, monta o site
como o pages.yml (build do blog, assemble_site.py, build_llm_ranking.py com o snapshot local, build_sitemaps.py,
build_llms_txt.py) e roda check_site.py no _site; só então cria o ramo, commita como roger-guifav, confere que o
commit só muda o JSON da edição e radar/, faz push e abre o PR para main (o gh sempre com --hostname github.com). A saída final é uma linha JSON com o
número do PR, a URL e o SHA do head, para quem orquestra a rodada de revisão. O merge nunca sai daqui: ele espera o gate de revisão e a CI.
"""
from __future__ import annotations

import argparse
import hashlib
import http.client
import ipaddress
import json
import os
import re
import socket
import ssl
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, unquote, unquote_plus, urljoin, urlsplit
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_radar as B  # noqa: E402

REPO = "guifav/guifav.github.io"
BRT = ZoneInfo("America/Sao_Paulo")
JANELA_DIAS = 7
MAX_REDIRECTS = 5
TIMEOUT = 20
TIMEOUT_CMD = 900
SNAPSHOT_LLM = os.environ.get("RADAR_LLM_SNAPSHOT", "/root/.roger/gui-projects/llm-ranking-data/arena-rankings-top5.json")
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


UNICAST_GLOBAL_V6 = ipaddress.ip_network("2000::/3")


def _publico(ip) -> bool:
    """Endereço público. IPv4: is_global e não multicast. IPv6: só unicast global (2000::/3) e is_global, e o IPv4
    mapeado (::ffff:a.b.c.d) vale pelo IPv4; NAT64 (64:ff9b::/96 e /48), SIIT, Teredo, 6to4, site-local e blocos
    reservados barram, porque a tradução pode levar a um endereço interno."""
    if ip.version == 6:
        if ip.ipv4_mapped is not None:
            return _publico(ip.ipv4_mapped)
        if ip not in UNICAST_GLOBAL_V6:  # Teredo (2001::/32) e 6to4 (2002::/16) já não são is_global
            return False
    return ip.is_global and not ip.is_multicast


def _resolver(host: str, porta: int) -> list[str]:
    """Os endereços do host, desde que TODOS sejam públicos (_publico). Loopback, rede privada, link-local, CGNAT,
    multicast, NAT64 e reservado barram: a edição não pode fazer a KVM acessar serviço interno."""
    try:
        infos = socket.getaddrinfo(host, porta, type=socket.SOCK_STREAM)
    except (OSError, UnicodeError) as e:
        raise PublicarError(f"{host}: não resolveu ({type(e).__name__})") from e
    ips = []
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if not _publico(ip):
            raise PublicarError(f"{host}: resolve para endereço não público ({ip})")
        ips.append(str(ip))
    if not ips:
        raise PublicarError(f"{host}: não resolveu")
    return list(dict.fromkeys(ips))


class _ConexaoPublica(http.client.HTTPSConnection):
    """HTTPS que conecta no endereço já validado por _resolver (sem nova resolução entre conferir e conectar), com
    SNI e conferência do certificado pelo nome do host."""

    def connect(self):
        erro: OSError | None = None
        for ip in _resolver(self.host, self.port):  # todos já validados; tenta o próximo se um não conecta
            try:
                sock = socket.create_connection((ip, self.port), self.timeout)
            except OSError as e:
                erro = e
                continue
            try:
                self.sock = self._context.wrap_socket(sock, server_hostname=self.host)
            except BaseException:
                sock.close()
                raise
            return
        raise erro if erro else OSError(f"{self.host}: sem endereço")


class _HttpsPublico(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(_ConexaoPublica, req, context=self._context)


class Rede:
    """GET sem seguir redirecionamento sozinho; devolve (status, Location, corpo). Os testes trocam por um falso.

    Só https, sem proxy do ambiente e só para endereço público (_HttpsPublico)."""

    def __init__(self, token: str = ""):
        self.token = token

    def get(self, url: str, api: bool = False) -> tuple[int, str, bytes]:
        p = urlsplit(url)
        github = api and p.netloc.lower() == "api.github.com"  # o esquema já é https (barra abaixo)
        h = {"User-Agent": UA, "Accept": "application/vnd.github+json" if github else "application/json" if api else "*/*"}
        if github and self.token:
            h["Authorization"] = f"Bearer {self.token}"

        class _Sem(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *a, **k):
                return None

        if p.scheme != "https":
            raise PublicarError(f"{url}: só https")
        op = urllib.request.build_opener(_Sem, urllib.request.ProxyHandler({}),
                                         _HttpsPublico(context=ssl.create_default_context()))
        try:
            with op.open(urllib.request.Request(url, headers=h), timeout=TIMEOUT) as r:
                return r.status, "", r.read(2_000_000)
        except urllib.error.HTTPError as e:
            try:
                todos = e.headers.get_all("Location") or [] if e.headers is not None else []
                if len(todos) > 1:
                    raise PublicarError(f"{url}: resposta {e.code} com {len(todos)} cabeçalhos Location")
                return e.code, todos[0] if todos else "", b""
            except (AttributeError, ValueError, OSError) as x:
                raise PublicarError(f"{url}: resposta {e.code} ilegível ({type(x).__name__})") from x
            finally:
                try:
                    e.close()
                except OSError as x:
                    raise PublicarError(f"{url}: resposta {e.code} não fechou ({type(x).__name__})") from x
        except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as e:
            raise PublicarError(f"{url}: sem resposta ({type(e).__name__})") from e


URL_PROIBIDO_RE = re.compile(r"[\x00-\x20\x7f\\]")
ESQUEMA_RE = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*:")
ABSOLUTA_RE = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://[^/?#]")


def _origem(url: str, onde: str) -> tuple[str, str, int]:
    """(esquema, hostname em minúsculas, porta efetiva) de uma URL sem credencial nem caractere ambíguo."""
    if URL_PROIBIDO_RE.search(url):
        raise PublicarError(f"{onde}: URL com barra invertida, espaço ou caractere de controle ({url!r})")
    try:
        p = urlsplit(url)
        porta = p.port
    except ValueError as e:
        raise PublicarError(f"{onde}: URL inválida ({url!r})") from e
    if p.username is not None or "@" in p.netloc:
        raise PublicarError(f"{onde}: URL com credencial ({url!r})")
    return p.scheme, (p.hostname or "").lower(), porta if porta is not None else 443 if p.scheme == "https" else 80


def conferir_url(rede, url: str) -> str:
    """URL final, com 200, ao fim de no máximo MAX_REDIRECTS redirecionamentos, todos https e no host da original."""
    origem = _origem(url, f"fonte {url}")
    if origem[0] != "https":
        raise PublicarError(f"fonte {url}: precisa usar https")
    atual = url
    for _ in range(MAX_REDIRECTS + 1):
        status, local, _corpo = rede.get(atual)
        if status == 200:
            return atual
        if status not in (301, 302, 303, 307, 308):
            raise PublicarError(f"fonte {url}: HTTP {status}")
        if not local:
            raise PublicarError(f"fonte {url}: redirecionamento {status} sem destino")
        if URL_PROIBIDO_RE.search(local):
            raise PublicarError(f"fonte {url}: redirecionamento com barra invertida, espaço ou caractere de controle "
                                f"({local!r})")
        # o navegador (WHATWG) lê "//host", "///host" e "https:///host" como outro host; o urljoin, como caminho
        if local.startswith("//") or (ESQUEMA_RE.match(local) and not ABSOLUTA_RE.match(local)):
            raise PublicarError(f"fonte {url}: redirecionamento ambíguo ({local!r}); só caminho (/x) ou URL absoluta")
        try:
            prox = urljoin(atual, local)
            frag = urlsplit(atual).fragment
        except ValueError as e:
            raise PublicarError(f"fonte {url}: redirecionamento para URL inválida") from e
        if "#" not in local and frag:  # RFC 9110, 10.2.2: sem fragmento no Location, herda o da URL anterior
            prox = f"{prox}#{frag}"
        destino = _origem(prox, f"fonte {url}: redirecionamento")
        if destino != origem:  # a origem é https (trava do gerador), então isso também barra http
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
    except (ValueError, UnicodeDecodeError, RecursionError) as e:
        raise PublicarError(f"{onde}: resposta ilegível da API ({url})") from e
    if not isinstance(d, dict):
        raise PublicarError(f"{onde}: resposta inesperada da API ({url})")
    return d


def _desescapar(m: re.Match) -> str:
    c = chr(int(m.group(1), 16))
    return c if c in NAO_RESERVADOS else "%" + m.group(1).upper()


def _sem_escape(texto: str) -> str:
    """Escapes de caracteres não reservados desfeitos ("%72" vira "r"); os demais em maiúsculas."""
    return re.sub(r"%([0-9A-Fa-f]{2})", _desescapar, texto)


def _segmentos(caminho: str) -> list[str]:
    """Segmentos não vazios do caminho, sem escapes não reservados e com "." e ".." resolvidos como na RFC 3986, 5.2.4
    (e no urljoin e no navegador): o segmento vazio de "//" conta ao resolver "..", e só depois sai."""
    seg: list[str] = []
    for s in _sem_escape(caminho).split("/")[1:]:  # o caminho começa com "/" (ou é vazio)
        if s == "..":
            if seg:
                seg.pop()
        elif s != ".":
            seg.append(s)
    return [s for s in seg if s]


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
    try:
        porta = p.port
    except ValueError:
        porta = p.netloc  # inválida: a conferência da URL barra depois; aqui só não pode quebrar
    host = (p.hostname or "").lower() + ("" if porta in (None, 443) else f":{porta}")
    caminho = "/".join([""] + _segmentos(p.path)) or "/"
    return ("url", host, caminho, _sem_escape(p.query), _sem_escape(p.fragment))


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
        raise PublicarError(f"git {' '.join(args)}: {(r.stderr or r.stdout).strip()}")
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


SEGREDO_RE = re.compile(r"gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}")


# na redação, tudo o que vem depois de um prefixo de token sai, mesmo curto ou colado a outro token: redigir demais é
# inofensivo, e a busca gulosa da SEGREDO_RE engoliria o prefixo de um segundo token colado ao primeiro
REDIGIR_RE = re.compile(r"(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]*")


def _formas(v: str) -> list[str]:
    """O texto e as formas decodificadas que podem chegar à rede ou à página (escape de URL, inclusive repetido)."""
    formas = [v]
    for dec in (unquote, unquote_plus):
        x = v
        for _ in range(5):
            y = dec(x)
            if y == x:
                break
            formas.append(y)
            x = y
    return formas


def _textos(o) -> list[str]:
    """Todas as strings (chaves e valores) do JSON já decodificado (escapes \\uXXXX resolvidos)."""
    if isinstance(o, str):
        return [o]
    if isinstance(o, dict):
        return [t for k, v in o.items() for t in _textos(k) + _textos(v)]
    if isinstance(o, list):
        return [t for v in o for t in _textos(v)]
    return []


def sem_segredo(texto: str, token: str, onde: str) -> None:
    """Barra o token em uso ou qualquer texto com forma de token do GitHub no JSON da edição: no texto cru e em cada
    string do JSON decodificado, também com os escapes de URL desfeitos. Roda antes de qualquer acesso à rede (o fetch
    do git inclusive) e de qualquer escrita."""
    def sem_repetidas(pares: list) -> dict:
        chaves = [k for k, _ in pares]
        if len(set(chaves)) != len(chaves):  # json.loads guardaria só a última ocorrência
            raise PublicarError(f"{onde}: chave repetida no JSON")
        return dict(pares)

    try:
        textos = [texto] + _textos(json.loads(texto, object_pairs_hook=sem_repetidas))
    except (ValueError, RecursionError) as e:
        raise PublicarError(f"{onde}: JSON inválido ou aninhado demais") from e
    for v in textos:
        for f in _formas(v):
            if (token and token in f) or SEGREDO_RE.search(f):
                raise PublicarError(f"{onde}: contém um token do GitHub; tire-o antes de publicar")


def encurtar(msg: str, lado: int = 600) -> str:
    """Começo e fim de uma mensagem longa (saída de processo). Sempre DEPOIS de redigir: cortar antes partiria um token
    ao meio, e a metade escaparia da redação."""
    return msg if len(msg) <= 2 * lado + 5 else f"{msg[:lado]} [...] {msg[-lado:]}"


def redigir(msg: str, *tokens: str) -> str:
    """Mensagem sem os tokens dados nem texto com forma de token do GitHub."""
    for t in sorted(tokens, key=len, reverse=True):  # o maior antes: um token contido noutro não o quebra ao meio
        if t:
            msg = msg.replace(t, "***")
    return REDIGIR_RE.sub("***", msg)


def blob_git(cru: bytes) -> str:
    """Id do blob que o git (SHA-1) dá a esses bytes: liga o conteúdo conferido ao que entra no commit."""
    return hashlib.sha1(b"blob %d\0" % len(cru) + cru).hexdigest()


def mesmo_arquivo(root: Path, d: str, blob: str, quando: str) -> None:
    arq = root / "dados" / "radar" / f"{d}.json"
    try:
        atual = blob_git(arq.read_bytes()) if arq.is_file() and not arq.is_symlink() else ""
    except OSError:
        atual = ""
    if not blob or atual != blob:
        raise PublicarError(f"dados/radar/{d}.json mudou {quando}; confira de novo")


def conferir(d: str, root: Path, rede, run, agora: datetime, token: str = "") -> dict:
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
    arq = root / "dados" / "radar" / f"{d}.json"
    if arq.is_symlink():
        raise PublicarError(f"dados/radar/{d}.json é um link simbólico; precisa ser arquivo comum")
    blob = ""
    if arq.exists():  # ausente: conferir_repo diz que a edição não está no worktree
        if not arq.is_file():
            raise PublicarError(f"dados/radar/{d}.json não é arquivo comum")
        try:
            cru = arq.read_bytes()
            bruto = cru.decode("utf-8")
        except (OSError, UnicodeDecodeError) as e:
            raise PublicarError(f"dados/radar/{d}.json: leitura falhou ({type(e).__name__})") from e
        sem_segredo(bruto, token, f"dados/radar/{d}.json")
        blob = blob_git(cru)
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
            if final != f["url"]:
                identidade(final)  # destino em forma de API ou releases sem tag: a mensagem certa
                if chave(final) != chave(f["url"]):
                    raise PublicarError(f"fonte {f['url']}: redireciona para {final}; publique a URL final")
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
    ed["_blob"] = blob
    mesmo_arquivo(root, d, blob, "durante a conferência")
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
    except (ValueError, RecursionError) as e:
        raise PublicarError("abrir o PR: resposta ilegível do gh") from e
    if (not isinstance(pr, dict) or not isinstance(pr.get("head"), dict) or not isinstance(pr["head"].get("sha"), str)
            or type(pr.get("number")) is not int or pr["number"] <= 0
            or pr.get("html_url") != f"https://github.com/{REPO}/pull/{pr['number']}"):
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
    mesmo_arquivo(root, d, ed["_blob"], "depois da conferência")
    for nome, args in montagem(root):
        r = run(args)
        if r.returncode != 0:
            raise PublicarError(f"{nome}: {(r.stderr or r.stdout).strip()}")
    mesmo_arquivo(root, d, ed["_blob"], "durante a montagem")
    git(run, root, "checkout", "-q", "-b", ramo)
    git(run, root, "add", esperado, "radar")
    if git(run, root, "rev-parse", f":{esperado}").strip() != ed["_blob"]:
        raise PublicarError(f"{esperado} no índice do git não é o conteúdo conferido")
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
        raise PublicarError(f"abrir o PR: {(r.stderr or r.stdout).strip()}")
    pr = _pr(r.stdout)
    if pr["head"]["sha"] != sha:
        raise PublicarError(f"o PR {pr['number']} aponta para outro head que não o commit {sha[:7]}")
    return {"pr": pr["number"], "url": pr["html_url"], "sha": sha}


def _run(args: list[str], entrada: str | None = None, cwd: Path = B.ROOT, token: str = "") -> subprocess.CompletedProcess:
    """Roda na raiz do repositório (os scripts de montagem usam caminhos relativos), com o Node no PATH.

    GH_TOKEN e GITHUB_TOKEN nunca passam do ambiente ao processo filho. Só gh e git (o git autentica pelo helper
    `gh auth git-credential`) recebem o token escolhido por _token, como GH_TOKEN, para resolverem a mesma credencial
    que o Python; a montagem (npm e scripts Python) roda sem credencial do GitHub."""
    oque = " ".join([Path(args[0]).name, *args[1:2]])
    env = dict(os.environ, ASTRO_TELEMETRY_DISABLED="1")
    for k in ("GH_TOKEN", "GITHUB_TOKEN"):
        env.pop(k, None)
    if token and Path(args[0]).name in ("gh", "git"):
        env["GH_TOKEN"] = token
    if Path(NODE_DIR).is_dir():
        env["PATH"] = NODE_DIR + os.pathsep + env.get("PATH", "")
    try:
        return subprocess.run(args, input=entrada, capture_output=True, text=True, encoding="utf-8",
                              timeout=TIMEOUT_CMD, cwd=cwd, env=env)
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


def main(argv: list[str] | None = None, root: Path = B.ROOT, rede=None, run=None, agora: datetime | None = None) -> int:
    escolhido = {"token": ""}
    run = run or (lambda args, entrada=None: _run(args, entrada, cwd=root, token=escolhido["token"]))
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    ap.add_argument("data", help="AAAA-MM-DD da edição")
    ap.add_argument("--publicar", action="store_true", help="gera as páginas, commita e abre o PR")
    a = ap.parse_args(argv)
    token = ""
    try:
        token = _token(run)
        escolhido["token"] = token
        ed = conferir(a.data, root, rede or Rede(token), run, agora or datetime.now(timezone.utc), token)
        if not a.publicar:
            print(f"radar_publicar: edição de {a.data} conferida ({len(ed['sinais'])} sinais); nada publicado")
            return 0
        print(json.dumps(publicar(ed, root, run), ensure_ascii=False))
        return 0
    except PublicarError as e:
        msg = encurtar(redigir(str(e), token, os.environ.get("GH_TOKEN", "").strip(),
                               os.environ.get("GITHUB_TOKEN", "").strip()))
        print(f"radar_publicar: {msg}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
