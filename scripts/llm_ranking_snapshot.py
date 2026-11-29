"""Grava na KVM o snapshot da arena de texto da Arena que o build do /ferramentas/llm-ranking/ lê (issue #113).

Fonte: o dataset oficial `lmarena-ai/leaderboard-dataset` no Hugging Face (CC BY 4.0), subconjunto
`text_style_control`, lido pela API pública do datasets-server (sem login e sem chave). O snapshot tem:

- a lista inteira da categoria overall da publicação mais recente (split `latest`);
- os TOP_CATEGORIA primeiros de cada categoria de build_llm_ranking.CATEGORIAS;
- a lista overall da publicação mais recente com data até JANELA_DIAS antes (split `full`), para o "o que mudou".

O snapshot leva também `verificado_em`, o dia (horário de Brasília) em que a fonte foi conferida com sucesso, que a
página mostra ao lado da data dos dados. Por isso a primeira rodada de cada dia sempre grava e pede o deploy, mesmo
sem publicação nova; o lastmod da página continua sendo a data da publicação.

O snapshot passa pela mesma validação do build (build_llm_ranking.validar) antes de ser gravado. Com --apply, grava
`arena-texto.json` no clone do guifav/llm-ranking-data e faz commit e push só quando o conteúdo mudou. A saída termina
em três linhas: "gravado" ou "sem mudança"; "no ar: versão <sha256>" (a versão dos dados da página publicada, ou "não
lida"); e "deploy" ou "sem deploy: ...". O wrapper da KVM dispara o deploy do site pela linha "deploy", que sai quando
o snapshot foi gravado ou quando a página no ar não tem a versão dos dados do repositório (ver main). Sem --apply, só mostra o resumo e
não lê a página.

Uso:
    python3 scripts/llm_ranking_snapshot.py --dados /root/.roger/gui-projects/llm-ranking-data [--apply]
"""
from __future__ import annotations

import argparse
import http.client
import json
import math
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_llm_ranking as B  # noqa: E402

API = "https://datasets-server.huggingface.co/filter"
ARQUIVO = "arena-texto.json"
RAMO = "main"
GIT_TIMEOUT = 120  # segundos por comando git; fetch ou push travado não prende o cron
PAGINA = 100
UA = f"guifav-llm-ranking/1.0 (+{B.URL})"
PAUSA = 1.0
TENTATIVAS = 5
FUSO = ZoneInfo("America/Sao_Paulo")  # o dia da conferência que a página mostra é o de Brasília


class SnapshotError(Exception):
    """A fonte respondeu algo que não dá para usar, ou o git falhou."""


def http_get(url: str, urlopen=urllib.request.urlopen, accept: str = "application/json",
             no_cache: bool = False) -> tuple[int, bytes, dict[str, str]]:
    """GET com o status HTTP. Falha de transporte (rede, DNS, timeout, corpo truncado) volta como status 0, que o
    Fonte.filtrar trata como erro transitório, igual a um 5xx."""
    headers = {"User-Agent": UA, "Accept": accept}
    if no_cache:
        headers["Cache-Control"] = "no-cache"
    req = urllib.request.Request(url, headers=headers)
    try:
        with urlopen(req, timeout=60) as r:
            return r.status, r.read(), {k.lower(): v for k, v in r.headers.items()}
    except urllib.error.HTTPError as e:
        try:
            body = e.read()
        except (OSError, http.client.HTTPException):
            body = b""
        return e.code, body, {k.lower(): v for k, v in (e.headers or {}).items()}
    except (OSError, http.client.HTTPException, ValueError):
        return 0, b"", {}


class Fonte:
    """Cliente do /filter do datasets-server, com pausa entre chamadas e nova tentativa em 429 e 5xx."""

    def __init__(self, get=http_get, sleep=time.sleep):
        self.get, self.sleep, self.chamadas = get, sleep, 0

    def filtrar(self, split: str, where: str, orderby: str, offset: int, length: int) -> dict:
        q = urllib.parse.urlencode({"dataset": B.DATASET, "config": B.CONFIG, "split": split, "where": where,
                                    "orderby": orderby, "offset": offset, "length": length})
        for tentativa in range(TENTATIVAS):
            if self.chamadas:
                self.sleep(PAUSA)
            self.chamadas += 1
            status, body, headers = self.get(f"{API}?{q}")
            if status == 200:
                try:
                    data = json.loads(body)
                except json.JSONDecodeError as e:
                    raise SnapshotError(f"datasets-server devolveu JSON inválido: {e}") from e
                if not isinstance(data, dict) or not isinstance(data.get("rows"), list):
                    raise SnapshotError("datasets-server devolveu um envelope sem rows")
                return data
            if status == 0 or status == 429 or status >= 500:
                if tentativa + 1 < TENTATIVAS:
                    espera = headers.get("retry-after", "")
                    self.sleep(min(float(espera), 120.0) if espera.replace(".", "", 1).isdigit() else 10.0 * (tentativa + 1))
                continue
            raise SnapshotError(f"datasets-server respondeu HTTP {status}")
        raise SnapshotError(f"datasets-server não respondeu depois de {TENTATIVAS} tentativas (último status {status})")

    def todas(self, split: str, where: str) -> list[dict]:
        rows: list[dict] = []
        total = None
        while total is None or len(rows) < total:
            data = self.filtrar(split, where, '"rank"', len(rows), PAGINA)
            total = data.get("num_rows_total")
            if not isinstance(total, int) or total < 0:
                raise SnapshotError("datasets-server sem num_rows_total")
            page = [r.get("row") for r in data["rows"]]
            if not page and len(rows) < total:
                raise SnapshotError("datasets-server devolveu página vazia antes do total")
            rows.extend(page)
        return rows


def _q(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def linha(r) -> dict:
    """Linha da fonte -> linha do snapshot. Votos vêm como float (4255.0) e viram int."""
    if not isinstance(r, dict):
        raise SnapshotError(f"linha da fonte inválida: {r!r}")
    try:
        votos = r["vote_count"]
        if (not isinstance(votos, (int, float)) or isinstance(votos, bool) or not math.isfinite(votos)
                or votos != int(votos)):
            raise SnapshotError(f"votos não inteiros em {r.get('model_name')!r}: {votos!r}")
        return {"posicao": r["rank"], "modelo": r["model_name"], "organizacao": r["organization"],
                "licenca": r["license"], "pontuacao": r["rating"], "inferior": r["rating_lower"],
                "superior": r["rating_upper"], "votos": int(votos)}
    except KeyError as e:
        raise SnapshotError(f"linha da fonte sem o campo {e}") from e


def _uma_data(rows: list[dict], onde: str) -> str:
    datas = {r.get("leaderboard_publish_date") for r in rows}
    if len(datas) != 1:
        raise SnapshotError(f"{onde}: mais de uma data de publicação: {sorted(map(str, datas))}")
    return datas.pop()


def hoje_brt(agora: datetime | None = None) -> date:
    """O dia em Brasília: o cron roda às 08:45 UTC (05:45 em Brasília), mas uma rodada manual de madrugada em UTC ainda
    é o dia anterior para quem lê a página."""
    return (agora or datetime.now(timezone.utc)).astimezone(FUSO).date()


def coletar(fonte: Fonte, verificado_em: str | None = None) -> dict:
    atual = fonte.todas("latest", "\"category\"='overall'")
    pub = _uma_data(atual, "latest/overall")
    try:
        B._dia(pub, "latest/overall: leaderboard_publish_date")
    except B.RankingError as e:
        raise SnapshotError(str(e)) from e
    categorias = {}
    for c in B.CATEGORIAS:
        data = fonte.filtrar("latest", f"\"category\"={_q(c)}", '"rank"', 0, B.TOP_CATEGORIA)
        rows = [r.get("row") for r in data["rows"]]
        if rows and _uma_data(rows, f"latest/{c}") != pub:
            raise SnapshotError(f"latest/{c} com data diferente da overall")
        categorias[c] = [linha(r) for r in rows]
    limite = (date.fromisoformat(pub) - timedelta(days=B.JANELA_DIAS)).isoformat()
    datas = fonte.filtrar("full", f"\"category\"='overall' AND \"rank\"=1 AND \"leaderboard_publish_date\"<={_q(limite)}",
                          '"leaderboard_publish_date" DESC', 0, 1)
    anterior = None
    if datas["rows"]:
        d_ant = datas["rows"][0].get("row", {}).get("leaderboard_publish_date")
        rows = fonte.todas("full", f"\"category\"='overall' AND \"leaderboard_publish_date\"={_q(str(d_ant))}")
        if _uma_data(rows, "full/anterior") != d_ant:
            raise SnapshotError("full/anterior com data diferente da pedida")
        anterior = {"publicacao": d_ant, "modelos": [linha(r) for r in rows]}
    return {"schema": B.SCHEMA, "fonte": {"dataset": B.DATASET, "config": B.CONFIG}, "publicacao": pub,
            "modelos": [linha(r) for r in atual], "categorias": categorias, "anterior": anterior,
            "verificado_em": verificado_em or hoje_brt().isoformat()}


serializar = B.serializar  # a forma canônica fica no build, que calcula a versão (dados-versao) do mesmo jeito


def _git(dados: Path, *args: str) -> subprocess.CompletedProcess:
    """git no clone de dados, com limite de tempo. Nunca levanta exceção: timeout ou git ausente voltam como
    returncode 1 com o motivo no stderr, e o gravar() transforma isso em SnapshotError (alerta e saída 1)."""
    cmd = ["git", "-C", str(dados), *args]
    try:
        return subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=GIT_TIMEOUT)
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(cmd, 1, "", f"não terminou em {GIT_TIMEOUT}s")
    except OSError as e:
        return subprocess.CompletedProcess(cmd, 1, "", f"não rodou: {e}")


def gravar(dados: Path, texto: str, pub: str, git=_git, verificado_em: str | None = None) -> bool:
    """Grava e publica o snapshot no repositório de dados. Devolve False se o conteúdo é o mesmo do remoto.

    O clone da KVM só serve para gravar: antes de comparar, ele é alinhado ao remoto (fetch, reset --hard e clean).
    Assim um commit que ficou só local (push que falhou) ou um arquivo que ficou fora do índice (add ou commit que
    falhou) não fazem a rodada seguinte achar que nada mudou: ela compara com o que está publicado e grava de novo."""
    if not (dados / ".git").exists():
        raise SnapshotError(f"{dados} não é um clone do guifav/llm-ranking-data")
    # Trava que sobrou de um git morto pelo timeout no meio de add ou commit. O wrapper roda sob flock, então este
    # processo é o único escritor do clone e a trava não pertence a ninguém vivo.
    (dados / ".git" / "index.lock").unlink(missing_ok=True)
    for args in (("fetch", "-q", "origin", RAMO), ("reset", "-q", "--hard", f"origin/{RAMO}"), ("clean", "-fdq")):
        r = git(dados, *args)
        if r.returncode != 0:
            raise SnapshotError(f"git {args[0]} falhou: {r.stderr.strip()}")
    alvo = dados / ARQUIVO
    if alvo.is_file() and alvo.read_text(encoding="utf-8") == texto:
        return False
    alvo.write_text(texto, encoding="utf-8")
    msg = f"Arena, arena de texto: publicação de {pub}" + (f", conferida em {verificado_em}" if verificado_em else "")
    for args in (("add", ARQUIVO), ("commit", "-q", "-m", msg),
                 ("push", "-q", "origin", f"HEAD:{RAMO}")):
        r = git(dados, *args)
        if r.returncode != 0:
            raise SnapshotError(f"git {args[0]} falhou: {r.stderr.strip()}")
    return True


_META_RE = re.compile(r'<meta name="%s" content="([^"]*)">' % re.escape(B.VERSAO_META))
_VERSAO_RE = re.compile(r"[0-9a-f]{64}")


def versao_no_ar(get=None, urlopen=urllib.request.urlopen) -> str | None:
    """Versão dos dados do /ferramentas/llm-ranking/ que está no ar (sha256 do snapshot, B.versao), lida da meta que o build
    grava. None quando não dá para saber (fora do ar, página antiga sem a meta, duas metas, valor fora do formato). Pede
    HTML sem cache (Cache-Control e um parâmetro na URL), para não ler uma cópia velha nem ser recusado por quem negocia
    o Accept."""
    if get is None:
        def get(url):
            return http_get(url, urlopen=urlopen, accept="text/html", no_cache=True)
    status, body, _ = get(f"{B.URL}?snapshot={int(time.time())}")
    if status != 200:
        return None
    try:
        achados = _META_RE.findall(body.decode("utf-8"))
    except UnicodeDecodeError:
        return None
    if len(achados) != 1 or not _VERSAO_RE.fullmatch(achados[0]):
        return None
    return achados[0]


def main(argv: list[str] | None = None, fonte: Fonte | None = None, git=_git, no_ar=versao_no_ar,
         hoje=hoje_brt) -> int:
    """Com --apply, a saída termina em três linhas que o wrapper do cron lê:
    "gravado" ou "sem mudança"; "no ar: versão <sha256>" (ou "no ar: não lida"); e "deploy" ou "sem deploy: ...".
    O deploy é pedido quando o snapshot foi gravado e também quando a página no ar não tem a versão dos dados do
    repositório: assim uma rodada que publicou e falhou depois (push aceito com timeout no cliente, disparo do deploy
    que falhou, deploy que quebrou) é recuperada pela rodada seguinte, mesmo sem dado novo e mesmo quando a fonte
    republicou com a mesma data. A versão é o sha256 da forma canônica do snapshot (B.versao), que inclui o dia da
    conferência: a primeira rodada de cada dia grava e pede o deploy, e a página mostra a conferência mesmo sem dado novo."""
    ap = argparse.ArgumentParser(description="Snapshot da arena de texto da Arena para o /ferramentas/llm-ranking/.")
    ap.add_argument("--dados", required=True, type=Path, help="clone do guifav/llm-ranking-data")
    ap.add_argument("--apply", action="store_true", help="grava, faz commit e push quando mudou")
    args = ap.parse_args(argv)
    fonte = fonte or Fonte()
    try:
        dia = hoje()
        snap = coletar(fonte, dia.isoformat())
        B.validar(snap, dia)
        texto = serializar(snap)
        ant = snap["anterior"]["publicacao"] if snap["anterior"] else "nenhuma"
        print(f"publicacao: {snap['publicacao']}")
        print(f"modelos: {len(snap['modelos'])}")
        print(f"anterior: {ant}")
        print(f"chamadas: {fonte.chamadas}")
        print(f"verificado_em: {snap['verificado_em']}")
        if not args.apply:
            print("simulação: nada foi gravado (use --apply)")
            return 0
        gravou = gravar(args.dados, texto, snap["publicacao"], git, snap["verificado_em"])
        print("gravado" if gravou else "sem mudança")
        v = no_ar()
        print(f"no ar: versão {v}" if v else "no ar: não lida")
        if gravou or v != B.versao(snap):
            print("deploy")
        else:
            print(f"sem deploy: a página no ar já tem a versão {v}")
    except (SnapshotError, B.RankingError) as e:
        print(f"llm_ranking_snapshot: ERRO: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
