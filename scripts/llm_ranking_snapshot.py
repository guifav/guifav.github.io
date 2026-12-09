"""Grava na KVM o snapshot dos 20 rankings da Arena que o build do /ferramentas/llm-ranking/ lê (issue #113).

Fontes, ranking a ranking (build_llm_ranking.RANKINGS):

- 19 rankings: o dataset oficial `lmarena-ai/leaderboard-dataset` no Hugging Face (CC BY 4.0), lido pela API pública do
  datasets-server (sem login e sem chave): o split `latest` da config e da categoria de cada ranking, os TOP primeiros
  por posição, o total de modelos e a data de publicação. O Steering Index vem como taxa (score); a página da Arena
  mostra pontos = 1.000 + 1.000 x (taxa - taxa da âncora), com a âncora em RANKINGS[i].ancora, e o intervalo também
  vezes 1.000. Conferido contra a página em 09/12/2026: 16 de 18 modelos iguais e 2 com 1 ponto de diferença (a escala
  da Arena fica entre 1.000,7 e 1.001,6 por unidade de taxa, e o número exibido é calculado no navegador, então nem o
  HTML da página traz o valor exato). Sem a linha da âncora na mesma publicação, a rodada falha;
- o Alignment Index, que não está no dataset: a tabela que a própria página da Arena carrega (objeto "dataset" com
  asOf e rows, no payload da página). A Arena bloqueia acesso direto da KVM (Cloudflare), então a página é pedida ao
  Firecrawl (FIRECRAWL_API_KEY no ambiente). Se essa leitura falhar, o snapshot reaproveita o Alignment Index do
  snapshot anterior, com a data dele, e a saída avisa ("aviso: ..."), para o wrapper mandar o alerta; sem snapshot
  anterior, a rodada falha.

O snapshot leva também `verificado_em`, o dia (horário de Brasília) em que a fonte foi conferida com sucesso, que a
página mostra no topo. Por isso a primeira rodada de cada dia sempre grava e pede o deploy, mesmo sem publicação nova; o
lastmod da página continua sendo a data de publicação mais recente entre os rankings.

O snapshot passa pela mesma validação do build (build_llm_ranking.validar) antes de ser gravado. Com --apply, grava
`arena-rankings-top5.json` no clone do guifav/llm-ranking-data e faz commit e push só quando o conteúdo mudou. A saída
termina em três linhas: "gravado" ou "sem mudança"; "no ar: versão <sha256>" (a versão dos dados da página publicada,
ou "não lida"); e "deploy" ou "sem deploy: ...". O wrapper da KVM dispara o deploy do site pela linha "deploy", que sai
quando o snapshot foi gravado ou quando a página no ar não tem a versão dos dados do repositório (ver main). Sem
--apply, só mostra o resumo e não lê a página.

Uso:
    python3 scripts/llm_ranking_snapshot.py --dados /root/.roger/gui-projects/llm-ranking-data [--apply]
"""
from __future__ import annotations

import argparse
import http.client
import json
import math
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_llm_ranking as B  # noqa: E402

API = "https://datasets-server.huggingface.co/filter"
FIRECRAWL = "https://api.firecrawl.dev/v2/scrape"
ARQUIVO = "arena-rankings-top5.json"
RAMO = "main"
GIT_TIMEOUT = 120  # segundos por comando git; fetch ou push travado não prende o cron
UA = f"guifav-llm-ranking/2.0 (+{B.URL})"
PAUSA = 1.0
TENTATIVAS = 5
FUSO = ZoneInfo("America/Sao_Paulo")  # o dia da conferência que a página mostra é o de Brasília
# Colunas de nota, intervalo e amostra, na ordem em que são procuradas: os índices de agente têm index_score; as
# arenas de voto, rating; o Steering Index só traz score (uma taxa), que coletar_hf converte em pontos (ver ancorar).
NOTAS = (("index_score", "index_score_ci_lower", "index_score_ci_upper"), ("rating", "rating_lower", "rating_upper"),
         ("score", "score_ci_lower", "score_ci_upper"))
AMOSTRAS = ("session_count", "vote_count")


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

    def filtrar(self, config: str, where: str, orderby: str, offset: int, length: int) -> dict:
        q = urllib.parse.urlencode({"dataset": B.DATASET, "config": config, "split": "latest", "where": where,
                                    "orderby": orderby, "offset": offset, "length": length})
        status = None
        for tentativa in range(TENTATIVAS):
            if self.chamadas:
                self.sleep(PAUSA)
            self.chamadas += 1
            status, body, headers = self.get(f"{API}?{q}")
            if status == 200:
                try:
                    data = json.loads(body)
                except ValueError as e:  # JSONDecodeError e UnicodeDecodeError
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


def _q(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def _inteiro(v, onde: str) -> int:
    if not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v) or v != int(v):
        raise SnapshotError(f"{onde}: amostra não inteira: {v!r}")
    return int(v)


def linha(r, posicao: int, onde: str) -> dict:
    """Linha do dataset -> modelo do snapshot. A nota e a amostra vêm da primeira coluna conhecida que a config tem."""
    if not isinstance(r, dict):
        raise SnapshotError(f"{onde}: linha da fonte inválida: {r!r}")
    cols = next((c for c in NOTAS if c[0] in r), None)
    amostra = next((a for a in AMOSTRAS if a in r), None)
    if cols is None or amostra is None:
        raise SnapshotError(f"{onde}: linha sem coluna de nota ou de amostra: {sorted(r)}")
    try:
        return {"posicao": posicao, "modelo": r["model_name"], "organizacao": r["organization"] or "",
                "licenca": r["license"] or "", "nota": r[cols[0]], "inferior": r[cols[1]], "superior": r[cols[2]],
                "amostra": _inteiro(r[amostra], f"{onde} {r.get('model_name')!r}")}
    except KeyError as e:
        raise SnapshotError(f"{onde}: linha da fonte sem o campo {e}") from e


def _dia(s, onde: str) -> str:
    """A data de publicação como AAAA-MM-DD; o datasets-server a devolve com hora ("2026-12-04T00:00:00")."""
    s = str(s)[:10] if s is not None else None
    try:
        B._dia(s, onde)
    except B.RankingError as e:
        raise SnapshotError(str(e)) from e
    return s


def _posicoes(ranks: list, onde: str) -> None:
    """As posições da fonte têm de ser exatamente 1..TOP: o snapshot numera o pódio, e uma lacuna, um empate de posição
    ou um tipo estranho publicariam como 1º um modelo que a fonte não pôs em 1º."""
    if [type(r) for r in ranks] != [int] * B.TOP or ranks != list(range(1, B.TOP + 1)):
        raise SnapshotError(f"{onde}: posições da fonte {ranks}, esperado {list(range(1, B.TOP + 1))}")


def coletar_hf(fonte: Fonte, rk: B.Ranking) -> dict:
    data = fonte.filtrar(rk.config, f'"category"={_q(rk.categoria)}', '"rank"', 0, B.TOP)
    rows = [r.get("row") if isinstance(r, dict) else None for r in data["rows"]]
    total = data.get("num_rows_total")
    if not isinstance(total, int) or total < B.TOP or len(rows) != B.TOP:
        raise SnapshotError(f"{rk.slug}: a fonte devolveu {len(rows)} linhas de {total!r}")
    datas = {_dia(r.get("leaderboard_publish_date") if isinstance(r, dict) else None, f"{rk.slug}: data") for r in rows}
    if len(datas) != 1:
        raise SnapshotError(f"{rk.slug}: mais de uma data de publicação: {sorted(datas)}")
    _posicoes([r.get("rank") for r in rows], rk.slug)
    pub = datas.pop()
    if rk.ancora and any("score" not in r or any(c[0] in r for c in NOTAS[:2]) for r in rows):
        # A conversão vale para a taxa (score). Se a config passar a publicar pontos prontos, converter de novo daria
        # 1.000 vezes mais: a rodada falha para alguém revisar, em vez de publicar o número errado.
        raise SnapshotError(f"{rk.slug}: a fonte não traz só a taxa (score); revise a conversão para pontos")
    top = [linha(r, i, f"{rk.slug}[{i}]") for i, r in enumerate(rows, 1)]
    if rk.ancora:
        top = ancorar(top, _taxa_ancora(fonte, rk, pub))
    return {"publicacao": pub, "total": total, "top": top}


def _taxa_ancora(fonte: Fonte, rk: B.Ranking, pub: str) -> float:
    """A taxa (score) do modelo âncora na mesma publicação do ranking."""
    data = fonte.filtrar(rk.config, f'"category"={_q(rk.categoria)} AND "model_name"={_q(rk.ancora)}', '"rank"', 0, 2)
    rows = [r.get("row") if isinstance(r, dict) else None for r in data["rows"]]
    if len(rows) != 1 or not isinstance(rows[0], dict):
        raise SnapshotError(f"{rk.slug}: âncora {rk.ancora!r} aparece {len(rows)} vezes na fonte, esperado 1")
    r = rows[0]
    if _dia(r.get("leaderboard_publish_date"), f"{rk.slug}: data da âncora") != pub:
        raise SnapshotError(f"{rk.slug}: a âncora é de outra publicação ({r.get('leaderboard_publish_date')!r})")
    v = r.get("score")
    if not B._num(v):
        raise SnapshotError(f"{rk.slug}: âncora sem taxa numérica: {v!r}")
    return v


def ancorar(top: list[dict], taxa_ancora: float) -> list[dict]:
    """Taxa -> pontos na escala da página da Arena: 1.000 + 1.000 x (taxa - taxa da âncora), intervalo junto."""
    if not B._num(taxa_ancora):
        raise SnapshotError(f"taxa da âncora não numérica na conversão para pontos: {taxa_ancora!r}")

    def pts(x):
        if not B._num(x):
            raise SnapshotError(f"taxa não numérica na conversão para pontos: {x!r}")
        return 1000 + 1000 * (x - taxa_ancora)
    return [{**m, "nota": pts(m["nota"]), "inferior": pts(m["inferior"]), "superior": pts(m["superior"])} for m in top]


# ---------------------------------------------------------------- Alignment Index (página da Arena via Firecrawl)

_PUSH_RE = re.compile(r'self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)')


def tabela_alinhamento(html: str) -> dict:
    """O objeto {"asOf", "rows", ...} que a página do Alignment Index carrega no payload do Next.js."""
    try:
        payload = "".join(json.loads(f'"{c}"') for c in _PUSH_RE.findall(html))
    except json.JSONDecodeError as e:
        raise SnapshotError(f"Alignment Index: payload da página ilegível: {e}") from e
    m = re.search(r'\{"dataset":\s*\{"asOf"', payload)
    if not m:
        raise SnapshotError("Alignment Index: a página não tem a tabela (o formato da Arena mudou?)")
    try:
        obj, _ = json.JSONDecoder().raw_decode(payload[m.start():])
    except json.JSONDecodeError as e:
        raise SnapshotError(f"Alignment Index: tabela ilegível: {e}") from e
    return obj["dataset"]


def alinhamento(tabela: dict) -> dict:
    """Tabela da página -> ranking do snapshot (por modelo, decisão do Gui de 08/12/2026)."""
    try:
        rows = sorted(tabela["rows"], key=lambda r: r["rank"])
        _posicoes([r["rank"] for r in rows[:B.TOP]], "Alignment Index")
        top = [{"posicao": i, "modelo": r["modelName"], "organizacao": r["lab"] or "", "licenca": "",
                "nota": r["index"]["value"], "inferior": r["index"]["low"], "superior": r["index"]["high"],
                "amostra": _inteiro(r["sampleSize"], f"Alignment Index {r.get('modelName')!r}")}
               for i, r in enumerate(rows[:B.TOP], 1)]
        return {"publicacao": _dia(tabela["asOf"], "Alignment Index: asOf"), "total": len(rows), "top": top}
    except (KeyError, TypeError) as e:
        raise SnapshotError(f"Alignment Index: tabela sem o campo {e}") from e


def pagina_firecrawl(url: str, chave: str | None = None, urlopen=urllib.request.urlopen) -> str:
    """O HTML cru de uma página, pedido ao Firecrawl (a Arena bloqueia o acesso direto da KVM)."""
    chave = chave if chave is not None else os.environ.get("FIRECRAWL_API_KEY", "")
    if not chave:
        raise SnapshotError("Alignment Index: sem FIRECRAWL_API_KEY no ambiente")
    req = urllib.request.Request(FIRECRAWL, method="POST", data=json.dumps({"url": url, "formats": ["rawHtml"]}).encode(),
                                 headers={"Authorization": f"Bearer {chave}", "Content-Type": "application/json",
                                          "User-Agent": UA})
    try:
        with urlopen(req, timeout=120) as r:
            corpo = json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise SnapshotError(f"Alignment Index: Firecrawl respondeu HTTP {e.code}") from e
    except (OSError, http.client.HTTPException, ValueError) as e:
        raise SnapshotError(f"Alignment Index: Firecrawl falhou: {e}") from e
    dados = corpo.get("data") if isinstance(corpo, dict) else None
    html = dados.get("rawHtml") if isinstance(dados, dict) else None
    if not isinstance(html, str) or not html:
        raise SnapshotError("Alignment Index: Firecrawl não devolveu o HTML")
    return html


def hoje_brt(agora: datetime | None = None) -> date:
    """O dia em Brasília: o cron roda às 08:45 UTC (05:45 em Brasília), mas uma rodada manual de madrugada em UTC ainda
    é o dia anterior para quem lê a página."""
    return (agora or datetime.now(timezone.utc)).astimezone(FUSO).date()


def anterior(dados: Path) -> dict | None:
    """O snapshot que está no clone de dados (o último publicado, depois de sincronizar), ou None."""
    try:
        return json.loads((dados / ARQUIVO).read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None


def coletar(fonte: Fonte, verificado_em: str | None = None, pagina=pagina_firecrawl,
            antes: dict | None = None) -> tuple[dict, list[str]]:
    """O snapshot e os avisos (hoje, só o do Alignment Index reaproveitado)."""
    verificado_em = verificado_em or hoje_brt().isoformat()
    rankings, avisos = {}, []
    for rk in B.RANKINGS:
        if rk.config is not None:
            rankings[rk.slug] = coletar_hf(fonte, rk)
            continue
        try:
            novo = alinhamento(tabela_alinhamento(pagina(rk.url)))
            B.validar_ranking(rk.slug, novo, date.fromisoformat(verificado_em))
            rankings[rk.slug] = novo
        except (SnapshotError, B.RankingError) as e:
            velhos = antes.get("rankings") if isinstance(antes, dict) else None
            velho = velhos.get(rk.slug) if isinstance(velhos, dict) else None
            if not isinstance(velho, dict):
                raise SnapshotError(f"{e}; sem snapshot anterior para reaproveitar") from e
            rankings[rk.slug] = velho
            avisos.append(f"aviso: {rk.nome} reaproveitado da publicação de {velho.get('publicacao')} ({e})")
    snap = {"schema": B.SCHEMA, "verificado_em": verificado_em, "rankings": rankings}
    return snap, avisos


serializar = B.serializar  # a forma canônica fica no build, que calcula a versão (dados-versao) do mesmo jeito


def _git(dados: Path, *args: str) -> subprocess.CompletedProcess:
    """git no clone de dados, com limite de tempo. Nunca levanta exceção: timeout ou git ausente voltam como
    returncode 1 com o motivo no stderr, e o chamador transforma isso em SnapshotError (alerta e saída 1)."""
    cmd = ["git", "-C", str(dados), *args]
    try:
        return subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=GIT_TIMEOUT)
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(cmd, 1, "", f"não terminou em {GIT_TIMEOUT}s")
    except OSError as e:
        return subprocess.CompletedProcess(cmd, 1, "", f"não rodou: {e}")


def sincronizar(dados: Path, git=_git) -> None:
    """Alinha o clone ao remoto (fetch, reset --hard e clean). O clone da KVM só serve para gravar: assim um commit que
    ficou só local (push que falhou) ou um arquivo fora do índice não fazem a rodada achar que nada mudou."""
    if not (dados / ".git").exists():
        raise SnapshotError(f"{dados} não é um clone do guifav/llm-ranking-data")
    # Trava que sobrou de um git morto pelo timeout no meio de add ou commit. O wrapper roda sob flock, então este
    # processo é o único escritor do clone e a trava não pertence a ninguém vivo.
    (dados / ".git" / "index.lock").unlink(missing_ok=True)
    for args in (("fetch", "-q", "origin", RAMO), ("reset", "-q", "--hard", f"origin/{RAMO}"), ("clean", "-fdq")):
        r = git(dados, *args)
        if r.returncode != 0:
            raise SnapshotError(f"git {args[0]} falhou: {r.stderr.strip()}")


def gravar(dados: Path, texto: str, pub: str, git=_git, verificado_em: str | None = None) -> bool:
    """Grava e publica o snapshot no repositório de dados (já sincronizado). Devolve False se o conteúdo é o mesmo."""
    if not (dados / ".git").exists():
        raise SnapshotError(f"{dados} não é um clone do guifav/llm-ranking-data")
    alvo = dados / ARQUIVO
    if alvo.is_file() and alvo.read_bytes() == texto.encode("utf-8"):
        return False
    alvo.write_text(texto, encoding="utf-8")
    msg = f"Arena, 20 rankings: publicação mais recente de {pub}" + (f", conferida em {verificado_em}" if verificado_em else "")
    for args in (("add", ARQUIVO), ("commit", "-q", "-m", msg), ("push", "-q", "origin", f"HEAD:{RAMO}")):
        r = git(dados, *args)
        if r.returncode != 0:
            raise SnapshotError(f"git {args[0]} falhou: {r.stderr.strip()}")
    return True


_META_RE = re.compile(r'<meta name="%s" content="([^"]*)">' % re.escape(B.VERSAO_META))
_VERSAO_RE = re.compile(r"[0-9a-f]{64}")


def versao_no_ar(get=None, urlopen=urllib.request.urlopen) -> str | None:
    """Versão dos dados do /ferramentas/llm-ranking/ que está no ar (sha256 do snapshot, B.versao), lida da meta que o build
    grava. None quando não dá para saber (fora do ar, página antiga sem a meta, duas metas, valor fora do formato). Pede
    HTML sem cache (Cache-Control e um parâmetro na URL), para não ler uma cópia velha."""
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
         hoje=hoje_brt, pagina=pagina_firecrawl) -> int:
    """Com --apply, a saída termina em três linhas que o wrapper do cron lê:
    "gravado" ou "sem mudança"; "no ar: versão <sha256>" (ou "no ar: não lida"); e "deploy" ou "sem deploy: ...".
    Linhas "aviso: ..." antes delas pedem alerta, sem impedir a gravação. O deploy é pedido quando o snapshot foi gravado
    e também quando a página no ar não tem a versão dos dados do repositório: assim uma rodada que publicou e falhou
    depois (push aceito com timeout no cliente, disparo do deploy que falhou, deploy que quebrou) é recuperada pela
    rodada seguinte. A versão inclui o dia da conferência: a primeira rodada de cada dia grava e pede o deploy."""
    ap = argparse.ArgumentParser(description="Snapshot dos 20 rankings da Arena para o /ferramentas/llm-ranking/.")
    ap.add_argument("--dados", required=True, type=Path, help="clone do guifav/llm-ranking-data")
    ap.add_argument("--apply", action="store_true", help="grava, faz commit e push quando mudou")
    ap.add_argument("--alinhamento-html", type=Path,
                    help="HTML da página do Alignment Index já baixado (uso manual, no lugar do Firecrawl)")
    args = ap.parse_args(argv)
    fonte = fonte or Fonte()
    try:
        if args.alinhamento_html:
            # HTML passado à mão: falha fechada se não der para ler, sem reaproveitar o anterior em silêncio.
            try:
                html_manual = args.alinhamento_html.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError) as e:
                raise SnapshotError(f"--alinhamento-html: {e}") from e

            def pagina(url):
                return html_manual
        dia = hoje()
        if args.apply:
            sincronizar(args.dados, git)
        # Com --alinhamento-html o operador escolheu aquele HTML: sem reaproveitar o anterior, qualquer falha de leitura,
        # parse ou validação derruba a rodada (r2 do #273).
        antes = None if args.alinhamento_html else anterior(args.dados)
        snap, avisos = coletar(fonte, dia.isoformat(), pagina, antes)
        B.validar(snap, dia)
        texto = serializar(snap)
        pub = B.publicacao_mais_recente(snap).isoformat()
        print(f"publicacao mais recente: {pub}")
        for rk in B.RANKINGS:
            r = snap["rankings"][rk.slug]
            print(f"{rk.slug}: {r['publicacao']}, {r['total']} modelos, 1º {r['top'][0]['modelo']}")
        print(f"chamadas: {fonte.chamadas}")
        print(f"verificado_em: {snap['verificado_em']}")
        for a in avisos:
            print(a)
        if not args.apply:
            print("simulação: nada foi gravado (use --apply)")
            return 0
        gravou = gravar(args.dados, texto, pub, git, snap["verificado_em"])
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
