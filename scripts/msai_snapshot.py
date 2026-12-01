#!/usr/bin/env python3
"""Snapshot do curso Matemática e Estatística para IA (issue #246) a partir do repositório guifav/math-statistics-for-ai.

Lê, num commit fixo de um clone local, o catálogo (notebooks/catalogo.json, guifav/math-statistics-for-ai#80) e o
cabeçalho de cada notebook, e grava em dados/matematica-e-estatistica-para-ia.json só o que as páginas mostram:
ordem das aulas, módulo, título, descrição, tempo estimado, pré-requisitos, número de células, número de exercícios
com solução e os tópicos da aula. O conteúdo continua no repositório (decisão 2A do Gui na #246): o site não copia
notebook nenhum.

Regras (cada uma falha em vez de pular, e nada é gravado com erro):
- Cabeçalho do notebook: '<!-- notebook-header -->', '# título', '**Descrição:** ...' e o selo do Colab apontando
  para o próprio arquivo em blob/main (o mesmo link que a página publica).
- Endereço da aula (decisão do Gui de 01/12): o nome do notebook sem o código numérico, com hífens
  ('0_4_calculo_derivadas' -> 'calculo-derivadas'; 'parte1' -> 'parte-1'). Endereço repetido é erro.
- Exercícios com solução: o número de células com a tag 'solution' (cada exercício tem a sua; a tag 'exercise'
  marca também o enunciado em markdown e o esboço de código, e somá-la conta células, não exercícios).
- Tópicos ('Nesta aula', texto 11 aprovado): o índice do notebook ('## Índice' ou '## Conteúdo' com lista
  numerada); sem índice, os títulos de seção numerados ('## 3. ...'); sem eles, os títulos de seção. Saem as seções
  de fechamento (exercícios, erros comuns, resumo, soluções, próximos passos) e as de abertura (pré-requisitos,
  índice, objetivo, visão geral, mapa). Aula sem tópico é erro.
- Marcação nos tópicos: `código` fica marcado como código; LaTeX só com os símbolos de LATEX_SIMBOLOS (outro
  comando é erro, para não publicar '$\\foo$' cru).

Uso no KVM:
    python3 scripts/msai_snapshot.py --repo /root/.roger/gui-projects/math-statistics-for-ai --commit <sha de 40 hex>
Sem git nos testes: build_snapshot() recebe uma função que lê um caminho do repositório.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).resolve().parent.parent
SNAPSHOT = ROOT / "dados" / "matematica-e-estatistica-para-ia.json"
REPO = "guifav/math-statistics-for-ai"
CATALOGO = "notebooks/catalogo.json"
COLAB = f"https://colab.research.google.com/github/{REPO}/blob/main/"
SHA_RE = re.compile(r"[0-9a-f]{40}")
STEM_RE = re.compile(r"([0-6][A-D]?_\d)_([a-z0-9]+(?:_[a-z0-9]+)*)")
SLUG_RE = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
MODULE_ID_RE = re.compile(r"0[0-6][A-D]?")
HEADER_MARK = "<!-- notebook-header -->"
TITLE_RE = re.compile(r"^# (\S.*?)\s*$", re.M)
DESC_RE = re.compile(r"^\*\*Descrição:\*\*\s*(\S.*?)\s*$", re.M)
COLAB_RE = re.compile(r"\]\((https://colab\.research\.google\.com/github/[^)\s]+)\)")
INDEX_HEAD_RE = re.compile(r"(?im)^#{2,3} (?:Índice|Conteúdo)(?: \(Parte \d\))?\s*$")
INDEX_ITEM_RE = re.compile(r"^\s*\d+\.\s+(\S.*?)\s*$")
H2_RE = re.compile(r"^## (\S.*?)\s*$")
NUMBERED_RE = re.compile(r"^\d+\.\s+(\S.*)$")
ANCHOR_RE = re.compile(r"<a\s[^>]*>\s*</a>", re.I)
LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]*\)")
# Seções de fechamento e de abertura: não são tópicos da aula.
SKIP_RE = re.compile(
    r"(?i)^(?:exerc[íi]cios|erros comuns|armadilhas comuns|resumo|solu[çc][õo]es|pr[óo]ximos passos|"
    r"pr[ée]-requisitos|[íi]ndice|conte[úu]do|objetivo|vis[ãa]o geral|mapa de aprendizado|continua[çc][ãa]o do conte[úu]do)"
    r"|\be resumo$"
)
LATEX_SIMBOLOS = {r"\beta": "β", r"\leftrightarrow": "↔", r"\lambda": "λ", r"\alpha": "α", r"\sigma": "σ"}
MATH_RE = re.compile(r"\$([^$]+)\$")


class SnapshotError(ValueError):
    """Repositório fora do formato que as páginas esperam (nada é gravado)."""


def slug_of(stem: str) -> str:
    m = STEM_RE.fullmatch(stem)
    if not m:
        raise SnapshotError(f"nome de notebook fora do padrão <código>_<nome>: {stem!r}")
    slug = re.sub(r"parte(\d)$", r"parte-\1", m.group(2)).replace("_", "-")
    if not SLUG_RE.fullmatch(slug):
        raise SnapshotError(f"endereço inválido para {stem!r}: {slug!r}")
    return slug


def code_of(stem: str) -> str:
    m = STEM_RE.fullmatch(stem)
    if not m:
        raise SnapshotError(f"nome de notebook fora do padrão <código>_<nome>: {stem!r}")
    return m.group(1)


def clean_inline(text: str, where: str) -> str:
    """Tira âncoras HTML e links markdown, troca o LaTeX conhecido pelo símbolo e recusa o desconhecido."""
    text = LINK_RE.sub(r"\1", ANCHOR_RE.sub("", text))

    def sub(m: re.Match) -> str:
        body = m.group(1).strip()
        for cmd, sym in LATEX_SIMBOLOS.items():
            body = re.sub(re.escape(cmd) + r"(?![A-Za-z])", sym, body)
        if "\\" in body or "{" in body or "^" in body or "_" in body:
            raise SnapshotError(f"{where}: LaTeX sem tradução no tópico: {m.group(0)!r}")
        return body

    text = MATH_RE.sub(sub, text)
    if "$" in text:
        raise SnapshotError(f"{where}: '$' sem par no tópico: {text!r}")
    text = text.replace("**", "")
    return " ".join(text.split())


def _markdown(nb: dict) -> list[str]:
    return ["".join(c.get("source") or []) for c in nb["cells"] if c.get("cell_type") == "markdown"]


def topics(nb: dict, where: str) -> list[str]:
    md = _markdown(nb)
    found: list[str] | None = None
    for cell in md[:6]:
        m = INDEX_HEAD_RE.search(cell)
        if m:
            items = []
            for line in cell[m.end():].splitlines():
                if line.startswith("#"):
                    break
                im = INDEX_ITEM_RE.match(line)
                if im:
                    items.append(im.group(1))
            if items:
                found = items
                break
    def keep(raws: list[str]) -> list[str]:
        out = []
        for raw in raws:
            t = clean_inline(NUMBERED_RE.sub(r"\1", raw.strip()), where)
            if t and not SKIP_RE.search(t):
                out.append(t)
        return out

    if found is not None:
        out = keep(found)
    else:
        heads = [ANCHOR_RE.sub("", h.group(1)).strip() for cell in md[1:] for line in cell.splitlines()
                 if (h := H2_RE.match(line))]
        # Títulos numerados primeiro; se nenhum sobra depois do filtro (a parte 2 que só numera o resumo), todos.
        out = keep([h for h in heads if NUMBERED_RE.match(h)]) or keep(heads)
    if not out:
        raise SnapshotError(f"{where}: aula sem tópico (índice ou títulos de seção)")
    return out


def header(nb: dict, arquivo: str) -> tuple[str, str]:
    cells = nb.get("cells") or []
    if not cells or cells[0].get("cell_type") != "markdown":
        raise SnapshotError(f"{arquivo}: a primeira célula precisa ser o cabeçalho em markdown")
    h = "".join(cells[0].get("source") or [])
    if not h.startswith(HEADER_MARK):
        raise SnapshotError(f"{arquivo}: cabeçalho sem {HEADER_MARK}")
    titles = TITLE_RE.findall(h)
    descs = DESC_RE.findall(h)
    if len(titles) != 1:
        raise SnapshotError(f"{arquivo}: o cabeçalho precisa de um '# título', tem {len(titles)}")
    if len(descs) != 1:
        raise SnapshotError(f"{arquivo}: o cabeçalho precisa de uma linha **Descrição:**, tem {len(descs)}")
    colabs = COLAB_RE.findall(h)
    if colabs != [COLAB + arquivo]:
        raise SnapshotError(f"{arquivo}: o selo do Colab precisa apontar para {COLAB + arquivo}, aponta para {colabs}")
    return " ".join(titles[0].split()), " ".join(descs[0].split())


def build_snapshot(read: Callable[[str], bytes], commit: str) -> dict:
    if not SHA_RE.fullmatch(commit):
        raise SnapshotError(f"commit precisa ser o sha completo (40 hex): {commit!r}")
    try:
        cat = json.loads(read(CATALOGO))
    except (KeyError, FileNotFoundError) as e:
        raise SnapshotError(f"{CATALOGO} ausente no commit {commit}") from e
    except ValueError as e:
        raise SnapshotError(f"{CATALOGO}: JSON inválido: {e}") from e
    if not isinstance(cat, dict) or not isinstance(cat.get("modulos"), list) or not isinstance(cat.get("notebooks"), list):
        raise SnapshotError(f"{CATALOGO}: precisa de 'modulos' e 'notebooks' em lista")
    modulos = []
    ids: set[str] = set()
    for m in cat["modulos"]:
        mid, titulo, pai = m.get("id"), m.get("titulo"), m.get("modulo_pai")
        if not isinstance(mid, str) or not MODULE_ID_RE.fullmatch(mid) or mid in ids:
            raise SnapshotError(f"{CATALOGO}: id de módulo inválido ou repetido: {mid!r}")
        if not isinstance(titulo, str) or not titulo.strip():
            raise SnapshotError(f"{CATALOGO}: módulo {mid} sem título")
        if pai is not None and pai not in ids:
            raise SnapshotError(f"{CATALOGO}: módulo {mid} com modulo_pai {pai!r} que não vem antes")
        ids.add(mid)
        modulos.append({"id": mid, "titulo": titulo.strip(), **({"pai": pai} if pai else {})})
    pais = {m["id"]: m.get("pai") for m in modulos}
    # Última posição de cada módulo (um submódulo conta também para o pai): pré-requisito de módulo precisa estar
    # inteiro antes da aula que o pede.
    ultima: dict[str, int] = {}
    for n, entry in enumerate(cat["notebooks"], 1):
        mid = entry.get("modulo") if isinstance(entry, dict) else None
        vistos: set[str] = set()
        while isinstance(mid, str) and mid in pais and mid not in vistos:
            vistos.add(mid)
            ultima[mid] = n  # n cresce: fica a última aula do módulo
            mid = pais[mid]
    aulas: list[dict] = []
    by_stem: dict[str, dict] = {}
    slugs: set[str] = set()
    for n, entry in enumerate(cat["notebooks"], 1):
        arquivo = entry.get("arquivo")
        if not isinstance(arquivo, str) or not arquivo.startswith("notebooks/") or not arquivo.endswith(".ipynb"):
            raise SnapshotError(f"{CATALOGO}: notebooks[{n - 1}] com arquivo inválido: {arquivo!r}")
        stem = Path(arquivo).stem
        slug = slug_of(stem)
        if slug in slugs:
            raise SnapshotError(f"{arquivo}: endereço {slug!r} repetido")
        slugs.add(slug)
        if entry.get("modulo") not in ids:
            raise SnapshotError(f"{arquivo}: módulo {entry.get('modulo')!r} fora de 'modulos'")
        tempo = entry.get("tempo_estimado_horas")
        if (not isinstance(tempo, list) or len(tempo) != 2 or not all(type(v) is int for v in tempo)
                or not 1 <= tempo[0] <= tempo[1]):
            raise SnapshotError(f"{arquivo}: tempo_estimado_horas inválido: {tempo!r}")
        pre = []
        for p in entry.get("pre_requisitos") or []:
            if p in by_stem:
                pre.append({"aula": by_stem[p]["slug"]})
            elif p in ids:
                if ultima.get(p, n) >= n:
                    raise SnapshotError(f"{arquivo}: pré-requisito de módulo {p!r} precisa estar inteiro antes desta aula")
                pre.append({"modulo": p})
            else:
                raise SnapshotError(f"{arquivo}: pré-requisito {p!r} não é aula anterior nem módulo")
        try:
            nb = json.loads(read(arquivo))
        except (KeyError, FileNotFoundError) as e:
            raise SnapshotError(f"{arquivo} ausente no commit {commit}") from e
        except ValueError as e:
            raise SnapshotError(f"{arquivo}: JSON inválido: {e}") from e
        titulo, descricao = header(nb, arquivo)
        cells = nb["cells"]
        exercicios = sum("solution" in ((c.get("metadata") or {}).get("tags") or []) for c in cells)
        aula = {
            "n": n,
            "arquivo": arquivo,
            "slug": slug,
            "codigo": code_of(stem),
            "titulo": titulo,
            "descricao": descricao,
            "modulo": entry["modulo"],
            "tempo_h": tempo,
            "pre": pre,
            "celulas": len(cells),
            "exercicios": exercicios,
            "topicos": topics(nb, arquivo),
        }
        aulas.append(aula)
        by_stem[stem] = aula
    if not aulas:
        raise SnapshotError(f"{CATALOGO}: nenhuma aula")
    return {"fonte": {"repositorio": REPO, "commit": commit}, "modulos": modulos, "aulas": aulas}


def git_reader(repo: Path, commit: str) -> Callable[[str], bytes]:
    def read(path: str) -> bytes:
        r = subprocess.run(["git", "-C", str(repo), "show", f"{commit}:{path}"], capture_output=True)
        if r.returncode != 0:
            raise KeyError(path)
        return r.stdout
    return read


def render(snap: dict) -> str:
    return json.dumps(snap, ensure_ascii=False, indent=1) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    ap.add_argument("--repo", required=True, type=Path, help="clone local de guifav/math-statistics-for-ai")
    ap.add_argument("--commit", required=True, help="sha completo do commit lido (40 hex)")
    ap.add_argument("--out", type=Path, default=SNAPSHOT)
    a = ap.parse_args(argv)
    try:
        text = render(build_snapshot(git_reader(a.repo, a.commit), a.commit))
    except SnapshotError as e:
        print(f"msai_snapshot: {e}; nada foi gravado", file=sys.stderr)
        return 1
    if a.out.is_file() and a.out.read_text(encoding="utf-8") == text:
        print(f"msai_snapshot: {a.out} já está igual ao commit {a.commit[:12]}")
        return 0
    a.out.parent.mkdir(parents=True, exist_ok=True)
    # Temporário no mesmo diretório + os.replace: uma falha de escrita deixa o JSON anterior intacto.
    fd, tmp = tempfile.mkstemp(prefix=f".{a.out.name}.", dir=a.out.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, a.out)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise
    print(f"msai_snapshot: {a.out} gravado a partir de {REPO}@{a.commit[:12]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
