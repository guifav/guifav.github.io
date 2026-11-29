#!/usr/bin/env python3
"""Snapshot da playlist Sutskever 30 para o curso em /cursos/sutskever-30/ (issue #221).

Lê a playlist e os vídeos pela API de dados do YouTube (canal IA para leigos) e grava em dados/sutskever-30.json
só o que as páginas mostram: título, nome curto, ano, ato, duração, data de publicação, abertura da descrição,
tópicos ("Neste episódio"), capítulos, referência do trabalho original e o material para baixar.

O texto é o que o Gui publicou no YouTube. Fica de fora da descrição o rodapé repetido da série e as hashtags
(decisão 5A do Gui na #221).

Material (decisão 1A): link direto ao arquivo na origem, nunca cópia no guifav.dev. arXiv vira arxiv.org/pdf/<id>;
um link de PDF fica como está; os anais do NeurIPS usam o PDF do artigo (MATERIAL_PDF); o resto (notas web e posts
de blog, que não têm PDF) abre a página original.

Uso no KVM (o token fica fora do repo):
    python3 scripts/sutskever30_snapshot.py --token /root/.hermes/credentials/youtube-oauth.json [--out dados/sutskever-30.json]
Sem rede nos testes: build_snapshot() recebe as respostas da API já lidas.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import unicodedata
import urllib.parse
import urllib.request
from pathlib import Path

PLAYLIST_ID = "PLR0xVs1cdaVg"
SNAPSHOT = Path(__file__).resolve().parent.parent / "dados" / "sutskever-30.json"
API = "https://www.googleapis.com/youtube/v3"

# Anais sem PDF no link da descrição: o PDF do mesmo artigo no mesmo site (conferido em 29/11/2026).
MATERIAL_PDF = {
    "https://papers.nips.cc/paper/4824-imagenet-classification-with-deep-convolutional-neural-networks":
        "https://papers.nips.cc/paper_files/paper/2012/file/c399862d3b9d6b76c8436e924a68c45b-Paper.pdf",
}

ACT_RE = re.compile(r"^(?:I|II|III|IV|V|VI|VII|VIII|IX|X|Final)\. \S.*$")
EPISODE_LINE_RE = re.compile(r"^(\d{2}) (.+) \((\d{4})\)$")
TITLE_RE = re.compile(r"^(.+) \| Sutskever 30 #(\d{2})$")
CHAPTER_RE = re.compile(r"^(\d{1,2}):(\d{2})(?::(\d{2}))? (\S.*)$")
REF_RE = re.compile(r'^(.+?) "(.+)"\. (\d{4})\.(?: (.+?))?\.?$')
DURATION_RE = re.compile(r"^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$")
SOURCE_PREFIXES = ("Fonte original: ", "Artigo no arXiv: ")
ARXIV_RE = re.compile(r"^https://arxiv\.org/abs/((?:[a-z-]+/)?[0-9]{4}\.?[0-9]{3,5})$")


class SnapshotError(ValueError):
    """Resposta da API fora do formato que as páginas esperam (nada é gravado)."""


def slugify(text: str) -> str:
    t = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", "-", t).strip("-")


def duration_seconds(iso: str) -> int:
    m = DURATION_RE.match(iso or "")
    if not m or not any(m.groups()):
        raise SnapshotError(f"duração fora do formato ISO 8601: {iso!r}")
    h, mi, s = (int(x or 0) for x in m.groups())
    return h * 3600 + mi * 60 + s


def parse_playlist_description(desc: str) -> tuple[list[str], list[dict]]:
    """Parágrafos de abertura (até a lista dos atos) e os atos com o nome curto e o ano de cada episódio."""
    about: list[str] = []
    acts: list[dict] = []
    para: list[str] = []
    in_list = False
    list_done = False
    prev_blank = False
    for raw in desc.splitlines():
        line = raw.strip()
        blank_before, prev_blank = prev_blank, not line
        m = EPISODE_LINE_RE.match(line)
        if list_done:
            # Rodapé depois da lista: um ato ou episódio aqui é cabeçalho em formato novo, não rodapé.
            if ACT_RE.match(line) or m:
                raise SnapshotError(f"ato ou episódio depois do fim da lista dos atos: {line!r}")
            continue
        if ACT_RE.match(line):
            if para:
                about.append(" ".join(para))  # parágrafo colado no primeiro ato, sem linha em branco
                para = []
            in_list = True
            acts.append({"nome": line, "aulas": []})
            continue
        if in_list:
            if m:
                n = int(m.group(1))
                if any(a["n"] == n for act in acts for a in act["aulas"]):
                    raise SnapshotError(f"episódio {n} listado duas vezes nos atos da playlist")
                acts[-1]["aulas"].append({"n": n, "nome_curto": m.group(2), "ano": int(m.group(3))})
            elif line and blank_before:
                list_done = True  # primeira linha do rodapé, depois de uma linha em branco
            elif line:
                raise SnapshotError(f"linha fora do formato dentro da lista dos atos: {line!r}")
            continue
        if line:
            para.append(line)
        elif para:
            about.append(" ".join(para))
            para = []
    # A frase que anuncia a lista ("Os episódios, em oito atos:") não é parágrafo de abertura.
    about = [p for p in about if not p.endswith(":")]
    if not acts:
        raise SnapshotError("descrição da playlist sem a lista dos atos")
    if not about:
        raise SnapshotError("descrição da playlist sem parágrafo de abertura antes dos atos")
    if any(not act["aulas"] for act in acts):
        raise SnapshotError("ato sem episódios na descrição da playlist")
    return about, acts


def parse_reference(line: str) -> dict:
    m = REF_RE.match(line)
    if not m:
        raise SnapshotError(f"referência fora do formato 'Autores. \"Título\". Ano. Veículo.': {line!r}")
    authors, title, year, venue = m.groups()
    authors = authors.strip()
    # O ponto antes do título separa os autores; "et al." mantém o próprio ponto ("et al.." na descrição).
    if authors.endswith("..") or (authors.endswith(".") and not authors.endswith("et al.")):
        authors = authors[:-1]
    return {"autores": authors, "titulo": title.strip(), "ano": int(year), "veiculo": (venue or "").strip()}


def material_for(url: str) -> dict:
    """Material da aula: link direto ao arquivo na origem (PDF) ou a página original quando não há PDF."""
    if not url.startswith("https://"):
        raise SnapshotError(f"link da fonte sem https: {url!r}")
    if re.search(r"\s", url) or not urllib.parse.urlsplit(url).hostname:
        raise SnapshotError(f"link da fonte sem host ou com espaço: {url!r}")
    m = ARXIV_RE.match(url)
    if m:
        pdf = f"https://arxiv.org/pdf/{m.group(1)}"
        return {"tipo": "pdf", "url": pdf, "host": "arxiv.org", "arxiv": m.group(1)}
    host = urllib.parse.urlsplit(url).hostname or ""
    if url in MATERIAL_PDF:
        pdf = MATERIAL_PDF[url]
        return {"tipo": "pdf", "url": pdf, "host": urllib.parse.urlsplit(pdf).hostname}
    if urllib.parse.urlsplit(url).path.lower().endswith(".pdf"):
        return {"tipo": "pdf", "url": url, "host": host}
    return {"tipo": "web", "url": url, "host": host}


def parse_video_description(desc: str) -> dict:
    """Abertura, tópicos, capítulos, referência e link da fonte; ignora o rodapé da série e as hashtags."""
    intro: list[str] = []
    topics: list[str] = []
    chapters: list[dict] = []
    source = None
    reference = None
    mode = "intro"
    for raw in desc.splitlines():
        line = raw.strip()
        if line.startswith("Sutskever 30 ·"):
            break  # rodapé repetido da série (5A)
        if line.startswith(SOURCE_PREFIXES):
            if source is not None:
                raise SnapshotError(f"fonte repetida na descrição: {line!r}")
            source = line.split(": ", 1)[1].strip()
            mode = "ref"
            continue
        if line.startswith("Referência: "):
            if reference is not None:
                raise SnapshotError(f"referência repetida na descrição: {line!r}")
            reference = parse_reference(line[len("Referência: "):])
            mode = "ref"
            continue
        if line == "Neste episódio:":
            mode = "topics"
            continue
        if line == "Capítulos:":
            mode = "chapters"
            continue
        if not line:
            continue
        if mode == "intro":
            intro.append(line)
        elif mode == "topics":
            # Só tópicos com "•" até "Capítulos:"; outro marcador ou seção nova é formato novo, não lixo a ignorar.
            topic = line[1:].strip() if line.startswith("•") else ""
            if not topic:
                raise SnapshotError(f"linha fora do formato de tópico ('• texto'): {line!r}")
            topics.append(topic)
        elif mode == "ref":
            raise SnapshotError(f"linha inesperada depois da fonte e da referência: {line!r}")
        elif mode == "chapters":
            m = CHAPTER_RE.match(line)
            if not m:
                # Depois de "Capítulos:" só vêm capítulos até o rodapé da série; outra linha é formato novo, não lixo a ignorar.
                raise SnapshotError(f"linha fora do formato de capítulo antes do rodapé da série: {line!r}")
            a, b, c, name = m.groups()
            # MM:SS ou H:MM:SS do YouTube: minutos e segundos abaixo de 60 (passou de uma hora, o YouTube usa H:MM:SS).
            if int(b) >= 60 or (c is not None and int(c) >= 60) or (c is None and int(a) >= 60):
                raise SnapshotError(f"capítulo com tempo impossível: {line!r}")
            t = int(a) * 3600 + int(b) * 60 + int(c) if c else int(a) * 60 + int(b)
            chapters.append({"t": t, "rotulo": line.split(" ", 1)[0], "nome": name.strip()})
    if not intro:
        raise SnapshotError("descrição sem parágrafo de abertura")
    if not topics:
        raise SnapshotError("descrição sem 'Neste episódio:'")
    if not chapters or chapters[0]["t"] != 0:
        raise SnapshotError("descrição sem capítulos começando em 00:00")
    if any(b["t"] <= a["t"] for a, b in zip(chapters, chapters[1:])):
        raise SnapshotError("capítulos fora de ordem crescente")
    if source is None or reference is None:
        raise SnapshotError("descrição sem a fonte original ou sem a referência")
    return {"abertura": intro, "topicos": topics, "capitulos": chapters,
            "referencia": reference, "material": material_for(source), "fonte": source}


def build_snapshot(playlist: dict, items: list[dict], videos: list[dict]) -> dict:
    """playlist: recurso playlists.list (snippet); items: playlistItems; videos: videos.list (snippet, contentDetails, status)."""
    about, acts = parse_playlist_description(playlist["snippet"]["description"])
    listed = {a["n"]: (act["nome"], a) for act in acts for a in act["aulas"]}
    by_id = {v["id"]: v for v in videos}
    aulas = []
    seen: set[int] = set()
    for it in items:
        vid = it["contentDetails"]["videoId"]
        v = by_id.get(vid)
        if v is None:
            raise SnapshotError(f"vídeo da playlist sem dados: {vid}")
        st = v.get("status", {})
        if st.get("privacyStatus") != "public" or st.get("embeddable") is not True:
            raise SnapshotError(f"vídeo {vid} não é público e incorporável")
        sn = v["snippet"]
        m = TITLE_RE.match(sn["title"])
        if not m:
            raise SnapshotError(f"título fora do formato '<título> | Sutskever 30 #NN': {sn['title']!r}")
        n = int(m.group(2))
        if n in seen:
            raise SnapshotError(f"episódio {n} repetido na playlist")
        seen.add(n)
        if n not in listed:
            raise SnapshotError(f"episódio {n} fora da lista dos atos da playlist")
        act, info = listed[n]
        aula = {
            "n": n,
            "video_id": vid,
            "slug": f"{n:02d}-{slugify(info['nome_curto'])}",
            "titulo": m.group(1).strip(),
            "nome_curto": info["nome_curto"],
            "ano": info["ano"],
            "ato": act,
            "duracao_s": duration_seconds(v["contentDetails"]["duration"]),
            "publicado_em": sn["publishedAt"],
        }
        try:
            aula.update(parse_video_description(sn["description"]))
        except SnapshotError as e:
            raise SnapshotError(f"episódio {n}: {e}") from None
        if aula["capitulos"][-1]["t"] >= aula["duracao_s"]:
            raise SnapshotError(f"episódio {n}: capítulo em {aula['capitulos'][-1]['rotulo']} depois do fim do vídeo "
                                f"({aula['duracao_s']} s)")
        if aula["referencia"]["ano"] != aula["ano"]:
            raise SnapshotError(f"episódio {n}: ano da referência {aula['referencia']['ano']} "
                                f"diferente do ano na playlist {aula['ano']}")
        aulas.append(aula)
    aulas.sort(key=lambda a: a["n"])
    if [a["n"] for a in aulas] != list(range(1, len(aulas) + 1)) or set(listed) != seen:
        raise SnapshotError(f"episódios da playlist {sorted(seen)} não batem com a lista dos atos {sorted(listed)}")
    if len({a["slug"] for a in aulas}) != len(aulas):
        raise SnapshotError("dois episódios com o mesmo slug")
    return {
        "playlist_id": playlist["id"],
        "titulo": "Sutskever 30",
        "sobre": about,
        "atos": [{"nome": act["nome"], "aulas": [a["n"] for a in act["aulas"]]} for act in acts],
        "aulas": aulas,
    }


def serialize(snapshot: dict) -> str:
    return json.dumps(snapshot, ensure_ascii=False, indent=1, sort_keys=True) + "\n"


def _token(path: Path) -> str:
    cred = json.loads(path.read_text())
    data = urllib.parse.urlencode({"client_id": cred["client_id"], "client_secret": cred["client_secret"],
                                   "refresh_token": cred["refresh_token"], "grant_type": "refresh_token"}).encode()
    with urllib.request.urlopen(urllib.request.Request("https://oauth2.googleapis.com/token", data=data), timeout=30) as r:
        return json.load(r)["access_token"]


def _get(url: str, token: str) -> dict:
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def fetch(token: str, playlist_id: str = PLAYLIST_ID) -> tuple[dict, list[dict], list[dict]]:
    pl = _get(f"{API}/playlists?part=snippet&id={playlist_id}", token)["items"]
    if len(pl) != 1:
        raise SnapshotError(f"playlist {playlist_id} não encontrada")
    items: list[dict] = []
    page = ""
    while True:
        j = _get(f"{API}/playlistItems?part=contentDetails&maxResults=50&playlistId={playlist_id}"
                 + (f"&pageToken={page}" if page else ""), token)
        items += j["items"]
        page = j.get("nextPageToken") or ""
        if not page:
            break
    ids = [i["contentDetails"]["videoId"] for i in items]
    videos: list[dict] = []
    for k in range(0, len(ids), 50):
        videos += _get(f"{API}/videos?part=snippet,contentDetails,status&id={','.join(ids[k:k + 50])}", token)["items"]
    return pl[0], items, videos


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    ap.add_argument("--token", type=Path, required=True, help="JSON com o refresh token do canal (fora do repo)")
    ap.add_argument("--out", type=Path, default=None)
    a = ap.parse_args(argv)
    out = a.out or SNAPSHOT
    try:
        snap = build_snapshot(*fetch(_token(a.token)))
    except SnapshotError as e:
        print(f"erro: {e}", file=sys.stderr)
        return 1
    text = serialize(snap)
    old = out.read_text(encoding="utf-8") if out.is_file() else None
    if old == text:
        print("sem mudança")
        return 0
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    print(f"gravado {out} ({len(snap['aulas'])} aulas); rode scripts/build_sutskever30.py e commite as páginas")
    return 0


if __name__ == "__main__":
    sys.exit(main())
