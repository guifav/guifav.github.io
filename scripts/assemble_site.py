"""Monta o diretório publicado pelo GitHub Pages (_site/).

O site atual é HTML escrito à mão e o blog é gerado pelo Astro em blog-src/. Este script
junta os dois:

- copia da raiz do repo SOMENTE o que está listado em site-manifest.txt (pasta nova no
  repo, como workers/ ou blog-src/, nunca vai ao ar por acidente);
- copia o build do blog (blog-src/dist) para _site/blog/;
- escreve na home (index.html) quantos artigos tem a página de cada tema do blog, que o build do Astro
  deixa em temas-da-home.json (issue #240), dentro do <span data-tema-artigos="<id>"></span> de cada
  tema, vazio na origem: a contagem nunca é escrita à mão. O JSON é consumido aqui e não vai ao ar: sob
  /blog/ só vão páginas, XML, mídia e o catálogo de posts (blog/catalogo.json, #193), única exceção da
  barreira 2 do contrato de conteúdo;
- verifica que cada arquivo publicado é byte a byte igual à sua origem (a home, igual à origem com
  as contagens escritas) e que nada fora da lista aparece em _site/.

Uso:
    python3 scripts/assemble_site.py [--repo .] [--manifest site-manifest.txt]
                                     [--blog blog-src/dist] [--out _site]
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
from pathlib import Path, PurePosixPath

BLOG_DIR = "blog"
HOME = "index.html"
TOPICS_NAME = "temas-da-home.json"
TOPICS_JSON = f"{BLOG_DIR}/{TOPICS_NAME}"
TOPIC_ID = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
TOPIC_SPAN = re.compile(r'<span data-tema-artigos="([^"]*)">(.*?)</span>', re.S)


class ManifestError(Exception):
    """Manifesto inválido ou entrada que não pode ser publicada."""


class VerifyError(Exception):
    """O diretório montado não corresponde ao manifesto e ao build do blog."""


class RenderError(Exception):
    """A home não tem os marcadores da lista ou a lista do blog é inválida."""


def _topics(path: Path) -> dict[str, int]:
    """{id do tema: artigos} do temas-da-home.json do build do blog, validado."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as err:
        raise RenderError(f"{TOPICS_JSON} ilegível: {err}") from err
    items = data.get("temas") if isinstance(data, dict) else None
    if not isinstance(items, list) or not items:
        raise RenderError(f"{TOPICS_JSON} sem a lista de temas")
    out: dict[str, int] = {}
    for i in items:
        ok = (isinstance(i, dict) and isinstance(i.get("id"), str) and TOPIC_ID.fullmatch(i["id"])
              and i.get("caminho") == f"/blog/tema/{i['id']}/"
              and type(i.get("artigos")) is int and i["artigos"] >= 1)
        if not ok or i["id"] in out:
            raise RenderError(f"{TOPICS_JSON}: tema inválido ou repetido: {i!r}")
        out[i["id"]] = i["artigos"]
    return out


def render_home(source: bytes, topics_json: Path) -> bytes:
    """A home com o número de artigos de cada tema no <span data-tema-artigos="<id>">, que na origem fica vazio."""
    text = source.decode("utf-8")
    topics = _topics(topics_json)
    spans = TOPIC_SPAN.findall(text)
    if text.count("data-tema-artigos") != len(spans):
        raise RenderError(f'{HOME}: data-tema-artigos fora do formato <span data-tema-artigos="<id>"></span>')
    ids = [sid for sid, _ in spans]
    for tid in topics:
        if ids.count(tid) != 1:
            raise RenderError(f'{HOME}: o tema {tid} precisa de um <span data-tema-artigos="{tid}">, tem {ids.count(tid)}')
    unknown = sorted(set(ids) - topics.keys())
    if unknown:
        raise RenderError(f"{HOME}: data-tema-artigos de tema que o blog não tem: {unknown}")
    filled = [sid for sid, inner in spans if inner]
    if filled:
        raise RenderError(f"{HOME}: o número de artigos vem do blog e fica vazio na origem: {filled}")
    return TOPIC_SPAN.sub(lambda m: f'<span data-tema-artigos="{m.group(1)}">{topics[m.group(1)]}</span>',
                          text).encode("utf-8")


def expected_bytes(files: dict[str, Path], blog: Path) -> dict[str, bytes]:
    """Arquivos publicados que não são cópia da origem: a home com as contagens (quando a home é publicada)."""
    if HOME not in files:
        return {}
    topics = blog / TOPICS_NAME
    if topics.is_symlink() or not topics.is_file():
        raise RenderError(f"build do blog sem {TOPICS_NAME}: a home ficaria sem o número de artigos dos temas")
    return {HOME: render_home(files[HOME].read_bytes(), topics)}


def parse_manifest(path: Path) -> list[str]:
    """Lê o manifesto: uma entrada por linha, pasta termina com '/', '#' comenta."""
    entries: list[str] = []
    for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        body = line.rstrip("/")
        if (
            line.startswith("/")
            or "\\" in line
            or any(part in ("..", ".", "") for part in body.split("/"))
        ):
            raise ManifestError(f"{path.name}:{lineno}: caminho inválido: {line!r}")
        if PurePosixPath(body).parts[0] == BLOG_DIR:
            raise ManifestError(f"{path.name}:{lineno}: '{BLOG_DIR}/' é reservado ao build do blog")
        if line in entries:
            raise ManifestError(f"{path.name}:{lineno}: entrada duplicada: {line!r}")
        entries.append(line)
    if not entries:
        raise ManifestError(f"{path.name}: manifesto vazio")
    return entries


def _no_symlink_on_path(root: Path, p: Path) -> None:
    """Recusa p se ele ou qualquer pasta entre root e p for link simbólico."""
    cur = root
    for part in p.relative_to(root).parts:
        cur = cur / part
        if cur.is_symlink():
            raise ManifestError(f"link simbólico não é publicado: {cur}")


def _same_bytes(a: Path, b: Path) -> bool:
    """Compara o conteúdo inteiro, sem o cache de filecmp (que confia em tamanho e mtime)."""
    if a.stat().st_size != b.stat().st_size:
        return False
    with a.open("rb") as fa, b.open("rb") as fb:
        while True:
            ca, cb = fa.read(1 << 20), fb.read(1 << 20)
            if ca != cb:
                return False
            if not ca:
                return True


def _files_under(base: Path) -> list[Path]:
    """Lista os arquivos de uma pasta, recusando links simbólicos (podem apontar para fora)."""
    out: list[Path] = []
    for p in sorted(base.rglob("*")):
        if p.is_symlink():
            raise ManifestError(f"link simbólico não é publicado: {p}")
        if p.is_file():
            out.append(p)
    return out


def expected_files(repo: Path, manifest: Path, blog: Path) -> dict[str, Path]:
    """Mapa caminho publicado (relativo a _site) -> arquivo de origem."""
    files: dict[str, Path] = {}
    for entry in parse_manifest(manifest):
        src = repo / entry.rstrip("/")
        _no_symlink_on_path(repo, src)
        if entry.endswith("/"):
            if not src.is_dir():
                raise ManifestError(f"entrada de pasta não existe como pasta: {entry}")
            for f in _files_under(src):
                files[f.relative_to(repo).as_posix()] = f
        else:
            if not src.is_file():
                raise ManifestError(f"entrada de arquivo não existe como arquivo: {entry}")
            files[entry] = src
    if blog.is_symlink():
        raise ManifestError(f"link simbólico não é publicado: {blog}")
    if blog.is_relative_to(repo):
        # O build fica dentro do repo (blog-src/dist): nenhuma pasta no caminho pode ser link.
        _no_symlink_on_path(repo, blog)
    if not (blog / "index.html").is_file():
        raise ManifestError(f"build do blog ausente: {blog / 'index.html'}")
    for f in _files_under(blog):
        rel = f"{BLOG_DIR}/{f.relative_to(blog).as_posix()}"
        if rel != TOPICS_JSON:  # entrada da home, não página do blog
            files[rel] = f
    return files


def assemble(repo: Path, manifest: Path, blog: Path, out: Path) -> dict[str, Path]:
    files = expected_files(repo, manifest, blog)
    rendered = expected_bytes(files, blog)  # antes de apagar o _site: com erro, o anterior fica
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    for rel, src in files.items():
        dst = out / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        if rel in rendered:
            dst.write_bytes(rendered[rel])
        else:
            shutil.copyfile(src, dst)
    return files


def verify(repo: Path, manifest: Path, blog: Path, out: Path) -> int:
    files = expected_files(repo, manifest, blog)
    published = {p.relative_to(out).as_posix() for p in out.rglob("*") if p.is_file() or p.is_symlink()}
    extra = sorted(published - files.keys())
    missing = sorted(files.keys() - published)
    rendered = expected_bytes(files, blog)
    changed = sorted(
        rel for rel in files.keys() & published
        if (out / rel).is_symlink() or not (
            (out / rel).read_bytes() == rendered[rel] if rel in rendered else _same_bytes(files[rel], out / rel))
    )
    problems = []
    if extra:
        problems.append("fora do manifesto: " + ", ".join(extra[:20]))
    if missing:
        problems.append("faltando: " + ", ".join(missing[:20]))
    if changed:
        problems.append("diferente da origem: " + ", ".join(changed[:20]))
    if problems:
        raise VerifyError("; ".join(problems))
    return len(files)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Monta o diretório publicado pelo GitHub Pages (_site/).")
    ap.add_argument("--repo", default=".")
    ap.add_argument("--manifest", default="site-manifest.txt")
    ap.add_argument("--blog", default="blog-src/dist")
    ap.add_argument("--out", default="_site")
    args = ap.parse_args(argv)
    repo = Path(args.repo).resolve()
    manifest = repo / args.manifest
    blog = repo / args.blog
    out = repo / args.out
    try:
        assemble(repo, manifest, blog, out)
        n = verify(repo, manifest, blog, out)
    except (ManifestError, VerifyError, RenderError) as e:
        print(f"ERRO: {e}", file=sys.stderr)
        return 1
    blog_n = sum(1 for p in (out / BLOG_DIR).rglob("*") if p.is_file())
    print(f"_site montado: {n} arquivos ({n - blog_n} do site, {blog_n} do blog), verificados byte a byte")
    return 0


if __name__ == "__main__":
    sys.exit(main())
