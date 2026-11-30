#!/usr/bin/env python3
"""Rodapé único do site (issue #240): uma fonte só para todas as páginas.

A fonte é blog-src/src/partials/rodape.html (dentro do blog-src porque a prévia de rascunho copia só essa pasta).
Quem usa:
- o Base.astro do blog importa o arquivo (`?raw`) e o põe em toda página do blog;
- o scripts/build_sutskever30.py põe o mesmo texto nas páginas do curso que gera;
- este script escreve o rodapé em toda página HTML escrita à mão que o site-manifest.txt publica, no lugar do
  <footer>...</footer> que ela já tem (uma página publicada sem rodapé, ou com dois, é erro).

Página sem o GA4 (a 404) não carrega o consent.js, então o link Cookies dela sai sem data-consent-open (regra da #146
no check_site); fora isso, o rodapé é o mesmo byte a byte. As traduções em inglês vão no próprio rodapé, em
data-i18n-en, e o assets/site.js as usa nas páginas com o botão EN.

    python3 scripts/rodape.py           # reescreve o rodapé das páginas
    python3 scripts/rodape.py --check   # falha se alguma página diferir da fonte (CI)
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PARTIAL = ROOT / "blog-src" / "src" / "partials" / "rodape.html"
MANIFEST = ROOT / "site-manifest.txt"
GA4_TAG = "googletagmanager.com/gtag/js?id=G-K7Y87QNCX8"
CONSENT_ATTR = " data-consent-open"
# Os mockups do portfólio são telas de projeto abertas dentro do carrossel, sem rodapé do site (como no check_site).
EXEMPT_PREFIXES = ("portfolio/mockups/",)
FOOTER_RE = re.compile(r"<footer\b.*?</footer\s*>", re.S | re.I)


class RodapeError(ValueError):
    pass


def rodape(ga4: bool = True, partial: Path = PARTIAL) -> str:
    """O rodapé, sem a quebra de linha final; sem data-consent-open quando a página não tem o GA4."""
    text = partial.read_text(encoding="utf-8").rstrip("\n")
    if not text.startswith("<footer") or not text.endswith("</footer>") or len(FOOTER_RE.findall(text)) != 1:
        raise RodapeError(f"{partial}: a fonte precisa ser um único <footer>...</footer>")
    if text.count(CONSENT_ATTR) != 1:
        raise RodapeError(f"{partial}: a fonte precisa de um link Cookies com data-consent-open")
    return text if ga4 else text.replace(CONSENT_ATTR, "")


def apply(html: str, rel: str, partial: Path = PARTIAL) -> str:
    """A página com o rodapé da fonte no lugar do <footer> que ela tem."""
    found = FOOTER_RE.findall(html)
    if len(found) != 1:
        raise RodapeError(f"{rel}: esperado 1 <footer>, achei {len(found)}")
    new = rodape(GA4_TAG in html, partial)
    return FOOTER_RE.sub(lambda _: new, html, count=1)


def pages(root: Path = ROOT, manifest: Path = MANIFEST) -> list[str]:
    """As páginas .html publicadas da raiz do repo (site-manifest.txt), fora os mockups do portfólio."""
    out: list[str] = []
    for raw in manifest.read_text(encoding="utf-8").splitlines():
        entry = raw.strip()
        if not entry or entry.startswith("#"):
            continue
        src = root / entry.rstrip("/")
        files = sorted(src.rglob("*.html")) if entry.endswith("/") else [src]
        for f in files:
            rel = f.relative_to(root).as_posix()
            if f.suffix == ".html" and f.is_file() and not rel.startswith(EXEMPT_PREFIXES):
                out.append(rel)
    return out


def main(argv: list[str] | None = None, root: Path = ROOT, manifest: Path = MANIFEST, partial: Path = PARTIAL) -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    ap.add_argument("--check", action="store_true", help="só confere; falha se alguma página diferir da fonte")
    a = ap.parse_args(argv)
    try:
        rels = pages(root, manifest)
        new = {}
        for rel in rels:  # tudo calculado antes de escrever: com erro, nenhuma página muda
            old = (root / rel).read_text(encoding="utf-8")
            text = apply(old, rel, partial)
            if text != old:
                new[rel] = text
        changed = list(new)
        if not a.check:
            for rel, text in new.items():
                (root / rel).write_text(text, encoding="utf-8")
    except (RodapeError, OSError) as e:
        print(f"rodape: {e}", file=sys.stderr)
        return 1
    if a.check and changed:
        print(f"rodape: {len(changed)} página(s) com o rodapé diferente da fonte (rode scripts/rodape.py): "
              f"{', '.join(changed[:5])}", file=sys.stderr)
        return 1
    verb = "iguais à fonte" if a.check else f"conferidas, {len(changed)} reescrita(s)"
    print(f"rodape: {len(rels)} páginas {verb}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
