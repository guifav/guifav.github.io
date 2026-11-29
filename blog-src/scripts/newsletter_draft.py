"""Cria o rascunho do email de um post do blog no Resend (issue #21, parte B). Nunca envia.

    RESEND_API_KEY=... NEWSLETTER_SEGMENT_ID=... NEWSLETTER_TOPIC_ID=... CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \\
    D1_DATABASE_ID=... FORGET_HMAC_KEY=... python3 blog-src/scripts/newsletter_draft.py <slug>
    python3 blog-src/scripts/newsletter_draft.py <slug> --dry-run --out /tmp/email    # só gera os arquivos

Roda na KVM, por linha de comando (decisão do Gui em 2026-11-10: sem GitHub Actions). A chave do Resend
fica só no ambiente da KVM.

Fonte: a página publicada em https://guifav.dev/blog/<slug>/ (ou blog-src/dist com --source dist). O email
sai do mesmo HTML que o leitor vê no site, já limpo pelo contrato da #17. A conversão é por lista fechada,
como no importador: tag, classe, atributo ou esquema de link fora da lista interrompe o script.

Garantias:
- um único broadcast por post, chamado "blog/<slug>": se já existe um rascunho, nada muda (ou, com --update,
  ele é reescrito); se já existe um enviado, agendado ou em envio, o script para;
- o único POST é a criação do rascunho, sem "send"; a classe Api recusa a rota de envio, /emails, DELETE e
  qualquer corpo com "send" ou "scheduled_at";
- HTML acima do limite em que o Gmail corta a mensagem (102 KB) leva só o começo do post e o link;
- rodapé com o link de descadastro do Resend ({{{RESEND_UNSUBSCRIBE_URL}}}) no HTML e no texto.
- o rascunho sai preso ao tópico "Expert Insights, de Guilherme Favaron" (NEWSLETTER_TOPIC_ID): o link de descadastro tira a pessoa só da
  newsletter, não de todos os broadcasts da conta do Resend;
- trava dos emails bloqueados (issue #214): antes de qualquer chamada de broadcast, lê a lista `email_bloqueado` do D1
  (só HMACs, copiada do Twenty pelo bloqueados_sync.py) e os contatos do segmento no Resend; se algum contato ativo
  (`unsubscribed: false`) do segmento estiver bloqueado, recusa sem criar nem alterar rascunho. Falha em qualquer das
  duas leituras também recusa. Exige CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, D1_DATABASE_ID e FORGET_HMAC_KEY no
  ambiente (os mesmos do wrapper do sync na KVM).
"""
from __future__ import annotations

import argparse
import datetime
import contextlib
import fcntl
import html as H
import http.client
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from html.parser import HTMLParser

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bloqueados_sync as B  # noqa: E402  (normalize e HMAC iguais aos do sync e do Worker)

SITE = "https://guifav.dev"
BLOG = SITE + "/blog"
RESEND = "https://api.resend.com"
LIST_NAME = "Expert Insights"  # nome da lista (Gui, 12/11/2026); em frase, "os Expert Insights"
DEFAULT_FROM = f"Guilherme Favaron | {LIST_NAME} <insights@expert.guifav.dev>"
DEFAULT_REPLY_TO = "contact@guifav.dev"
SENDER_DOMAIN = "expert.guifav.dev"
_ADDR = r"[A-Za-z0-9._%+-]+@" + re.escape(SENDER_DOMAIN)
# Um único remetente: "Nome <local@expert.guifav.dev>" ou "local@expert.guifav.dev"; sem quebra de linha,
# vírgula, ponto e vírgula, aspas ou outro endereço.
SENDER_RE = re.compile(r"(?:[^<>@,;\"\r\n]+ <" + _ADDR + r">|" + _ADDR + r")")
GMAIL_CLIP_BYTES = 102 * 1024
SIZE_MARGIN = 4 * 1024  # folga para a reescrita de links do rastreamento de clique
IMG_MAX = 560
TRUNCATED_NOTE = "Este email traz só o começo do texto. A versão completa está no site."
FOOTER = f"Você recebe este email porque assinou os {LIST_NAME}, de Guilherme Favaron."
# Lembrete da mudança de nome no rodapé até três meses depois do primeiro envio pelo Resend (19/11/2026).
FOOTER_HISTORY = "Até novembro de 2026 a lista se chamava IA Aplicada e ficava no Substack."
FOOTER_HISTORY_UNTIL = datetime.date(2027, 2, 19)
FOOTER_REPLY = "Quer comentar? É só responder a este email."
# Aviso de transição no topo, escolhido pelo --aviso: completo no 1º envio, curto no 2º e no 3º.
NOTICES = {
    "completo": ("A IA Aplicada mudou de casa e de nome. Saiu do Substack: os artigos agora ficam em guifav.dev/blog e "
                 f"chegam por email como {LIST_NAME}, enviados de insights@expert.guifav.dev. Autor, temas e ritmo são os "
                 "mesmos, um email a cada artigo novo. Você não precisa fazer nada. Se preferir sair, o link está no fim "
                 "deste email."),
    "curto": f"A IA Aplicada agora se chama {LIST_NAME} e sai de guifav.dev. Mesmo autor, mesmos temas.",
}
NOTICE_PREHEADER = f"A IA Aplicada agora é {LIST_NAME}. Mesmo autor, mesmos temas."
PREHEADER_MAX = 200
DEFAULT_LOCK_DIR = os.path.expanduser("~/.cache/guifav-newsletter-draft")
# Trava dos emails bloqueados (issue #214)
BLOQUEIO_ENV = ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "D1_DATABASE_ID", "FORGET_HMAC_KEY")
BLOQUEADOS_SQL = "SELECT email_hmac FROM email_bloqueado"
CONTACTS_PAGE = 100
CONTACTS_MAX_PAGES = 200
CODE_START, CODE_END = "\x02", "\x03"  # delimitam código no texto puro, que não é normalizado


class DraftError(Exception):
    pass


# ---------------------------------------------------------------- árvore mínima

VOID = {"img", "br", "hr", "source", "meta", "link", "input"}


@dataclass
class El:
    tag: str
    attrs: dict
    children: list = field(default_factory=list)

    def text(self) -> str:
        return "".join(c if isinstance(c, str) else c.text() for c in self.children)


class _Tree(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = El("#root", {})
        self.stack = [self.root]

    def handle_starttag(self, tag, attrs):
        el = El(tag, {k: (v if v is not None else "") for k, v in attrs})
        self.stack[-1].children.append(el)
        if tag not in VOID:
            self.stack.append(el)

    def handle_startendtag(self, tag, attrs):
        self.stack[-1].children.append(El(tag, {k: (v if v is not None else "") for k, v in attrs}))

    def handle_endtag(self, tag):
        for i in range(len(self.stack) - 1, 0, -1):
            if self.stack[i].tag == tag:
                del self.stack[i:]
                return

    def handle_data(self, data):
        self.stack[-1].children.append(data)


def parse_html(s: str) -> El:
    t = _Tree()
    t.feed(s)
    t.close()
    return t.root


def find(el: El, pred) -> El | None:
    for c in el.children:
        if isinstance(c, El):
            if pred(c):
                return c
            r = find(c, pred)
            if r:
                return r
    return None


# ---------------------------------------------------------------- post

@dataclass
class Post:
    slug: str
    title: str
    subtitle: str
    description: str
    url: str
    cover: str
    spotify: str
    body: El


def _spotify_link(src: str) -> str:
    m = re.fullmatch(r"https://open\.spotify\.com/embed/episode/([A-Za-z0-9]+)(?:\?.*)?", src)
    if not m:
        raise DraftError(f"iframe do Spotify fora do formato: {src}")
    return f"https://open.spotify.com/episode/{m.group(1)}"


def parse_post(page: str, slug: str) -> Post:
    root = parse_html(page)
    url = f"{BLOG}/{slug}/"
    canon = find(root, lambda e: e.tag == "link" and e.attrs.get("rel") == "canonical")
    if not canon or canon.attrs.get("href") != url:
        raise DraftError(f"{slug}: a página não é o post (canonical {canon.attrs.get('href') if canon else None})")
    art = find(root, lambda e: e.tag == "article" and e.attrs.get("class") == "post")
    body = find(art, lambda e: e.tag == "div" and e.attrs.get("class") == "post-body") if art else None
    if art is None or body is None:
        raise DraftError(f"{slug}: página sem div.post-body")
    head = find(art, lambda e: e.tag == "header")
    h1 = head and find(head, lambda e: e.tag == "h1")
    if not h1 or not h1.text().strip():
        raise DraftError(f"{slug}: post sem título")
    sub = head and find(head, lambda e: e.tag == "p" and e.attrs.get("class") == "post-sub")
    desc = find(root, lambda e: e.tag == "meta" and e.attrs.get("name") == "description")
    og = find(root, lambda e: e.tag == "meta" and e.attrs.get("property") == "og:image")
    pod = next((c for c in art.children if isinstance(c, El) and c.attrs.get("class") == "podcast-embed"), None)
    spotify = ""
    if pod:
        fr = find(pod, lambda e: e.tag == "iframe")
        spotify = _spotify_link(fr.attrs.get("src", "")) if fr else ""
    post = Post(slug, h1.text().strip(), sub.text().strip() if sub else "",
                desc.attrs.get("content", "").strip() if desc else "", url, "", spotify, body)
    if og and og.attrs.get("content", "").strip():
        post.cover = absolute(og.attrs["content"], post, link=False)
    return post


# ---------------------------------------------------------------- conversão

S_P = "margin:0 0 16px;font-size:17px;line-height:1.6;color:#1a1a1a;"
STYLE = {
    "p": S_P,
    "h2": "margin:32px 0 12px;font-size:24px;line-height:1.3;color:#111;",
    "h3": "margin:28px 0 10px;font-size:20px;line-height:1.35;color:#111;",
    "h4": "margin:24px 0 8px;font-size:18px;line-height:1.4;color:#111;",
    "h5": "margin:20px 0 8px;font-size:17px;line-height:1.4;color:#111;",
    "h6": "margin:20px 0 8px;font-size:16px;line-height:1.4;color:#333;",
    "ul": "margin:0 0 16px;padding-left:24px;",
    "ol": "margin:0 0 16px;padding-left:24px;",
    "li": "margin:0 0 6px;font-size:17px;line-height:1.6;color:#1a1a1a;",
    "a": "color:#0b57d0;text-decoration:underline;",
    "blockquote": "margin:0 0 16px;padding:4px 16px;border-left:3px solid #d0d0d0;color:#444;",
    "figure": "margin:0 0 20px;",
    "figcaption": "margin:6px 0 0;font-size:14px;line-height:1.4;color:#666;",
    # width:100% com max-width na largura real: numa célula de tabela, max-width:100% sozinho não encolhe.
    "img": "display:block;width:100%;height:auto;border:0;",
    "hr": "border:0;border-top:1px solid #e0e0e0;margin:28px 0;",
    "pre": ("margin:0 0 16px;padding:12px;background:#f6f8fa;border-radius:6px;font-family:Menlo,Consolas,monospace;"
            "font-size:13px;line-height:1.5;white-space:pre-wrap;word-break:break-word;color:#1a1a1a;"),
    "code": "font-family:Menlo,Consolas,monospace;font-size:0.9em;background:#f3f3f3;padding:1px 4px;border-radius:3px;",
    "pullquote": "margin:0 0 16px;padding:8px 20px;border-left:4px solid #0b57d0;font-size:19px;font-style:italic;color:#222;",
    "callout": "margin:0 0 16px;padding:12px 16px;background:#f4f6fb;border-radius:6px;",
}
INLINE = {"strong", "em", "b", "i"}
ALLOWED_ATTRS = {
    "a": {"href"}, "img": {"src", "srcset", "sizes", "width", "height", "alt", "loading", "decoding"},
    "ol": {"start"}, "pre": {"class", "style", "tabindex", "data-language"},
    "h2": {"id"}, "h3": {"id"}, "h4": {"id"}, "h5": {"id"}, "h6": {"id"},
    "iframe": {"src", "title", "loading", "allow", "referrerpolicy", "allowfullscreen", "height"},
    "video": {"src", "poster", "width", "height", "controls", "preload", "playsinline"},
    "div": {"class"}, "span": {"class", "style"},
}
DIV_CLASSES = {"pullquote", "callout", "video", "podcast-embed"}


def _attr(v: str) -> str:
    return H.escape(v, quote=True)


def absolute(href: str, post: Post, *, link: bool) -> str:
    href = href.strip()
    if href.startswith("#") and link:
        return post.url + href
    if href.startswith("/") and not href.startswith("//"):
        return SITE + href
    scheme = urllib.parse.urlsplit(href).scheme.lower()
    if scheme == "https" or (scheme == "http" and link) or (scheme == "mailto" and link):
        return href
    raise DraftError(f"{post.slug}: URL fora da lista: {href!r}")


def _check_attrs(el: El, post: Post):
    allowed = ALLOWED_ATTRS.get(el.tag, set())
    extra = set(el.attrs) - allowed
    if extra:
        raise DraftError(f"{post.slug}: atributo fora da lista em <{el.tag}>: {sorted(extra)}")


def _link_block(href: str, label: str) -> str:
    return f'<p style="{S_P}"><a href="{_attr(href)}" style="{STYLE["a"]}">{H.escape(label)}</a></p>'


def _iframe(el: El, post: Post) -> tuple[str, str]:
    src = el.attrs.get("src", "")
    m = re.fullmatch(r"https://www\.youtube-nocookie\.com/embed/([A-Za-z0-9_-]{11})(?:\?.*)?", src)
    if m:
        u = f"https://www.youtube.com/watch?v={m.group(1)}"
        return _link_block(u, "Assistir ao vídeo no YouTube"), f"Assistir ao vídeo no YouTube: {u}"
    if src.startswith("https://open.spotify.com/embed/"):
        u = _spotify_link(src)
        return _link_block(u, "Ouvir no Spotify"), f"Ouvir no Spotify: {u}"
    raise DraftError(f"{post.slug}: iframe fora da lista: {src}")


def _img(el: El, post: Post) -> str:
    src = absolute(el.attrs.get("src", ""), post, link=False)
    try:
        w, h = int(el.attrs.get("width", "0")), int(el.attrs.get("height", "0"))
    except ValueError:
        raise DraftError(f"{post.slug}: dimensão inválida em {src}")
    size, nw = "", IMG_MAX
    if w > 0:
        nw = min(w, IMG_MAX)
        size = f' width="{nw}"' + (f' height="{round(h * nw / w)}"' if h > 0 else "")
    return (f'<img src="{_attr(src)}" alt="{_attr(el.attrs.get("alt", ""))}"{size} '
            f'style="{STYLE["img"]}max-width:{nw}px;">')


class Converter:
    """Converte o corpo em blocos (html, texto). Cada bloco é um filho direto de div.post-body."""

    def __init__(self, post: Post):
        self.post = post

    # --- html
    def html(self, node, in_pre=False) -> str:
        if isinstance(node, str):
            return H.escape(node, quote=False)
        el = node
        _check_attrs(el, self.post)
        t = el.tag
        if in_pre:
            # Bloco realçado: os spans do Shiki saem, fica o texto. Bloco code-html (#19): link e ênfase ficam.
            if t in ("span", "code"):
                return "".join(self.html(c, True) for c in el.children)
            if t in INLINE:
                return f"<{t}>" + "".join(self.html(c, True) for c in el.children) + f"</{t}>"
            if t == "a":
                href = absolute(el.attrs.get("href", ""), self.post, link=True)
                return f'<a href="{_attr(href)}" style="{STYLE["a"]}">' + "".join(self.html(c, True) for c in el.children) + "</a>"
            raise DraftError(f"{self.post.slug}: <{t}> dentro de bloco de código")
        inner = lambda: "".join(self.html(c) for c in el.children)  # noqa: E731
        if t in STYLE and t not in ("img", "hr", "pre", "a", "code", "pullquote", "callout"):
            start = f' start="{_attr(el.attrs["start"])}"' if t == "ol" and "start" in el.attrs else ""
            return f'<{t}{start} style="{STYLE[t]}">{inner()}</{t}>'
        if t in INLINE:
            return f"<{t}>{inner()}</{t}>"
        if t == "a":
            href = absolute(el.attrs.get("href", ""), self.post, link=True)
            return f'<a href="{_attr(href)}" style="{STYLE["a"]}">{inner()}</a>'
        if t == "code":
            return f'<code style="{STYLE["code"]}">{inner()}</code>'
        if t == "br":
            return "<br>"
        if t == "hr":
            return f'<hr style="{STYLE["hr"]}">'
        if t == "img":
            return _img(el, self.post)
        if t == "pre":
            return f'<pre style="{STYLE["pre"]}">' + "".join(self.html(c, True) for c in el.children) + "</pre>"
        if t == "iframe":
            return _iframe(el, self.post)[0]
        if t == "video":
            poster = el.attrs.get("poster", "")
            img = ""
            if poster:
                img = (f'<a href="{_attr(self.post.url)}"><img src="{_attr(absolute(poster, self.post, link=False))}" '
                       f'alt="Vídeo do post" width="{IMG_MAX}" style="{STYLE["img"]}max-width:{IMG_MAX}px;"></a>')
            return f'<div style="{STYLE["figure"]}">{img}{_link_block(self.post.url, "Assistir ao vídeo no site")}</div>'
        if t == "div":
            cls = el.attrs.get("class", "")
            if cls not in DIV_CLASSES:
                raise DraftError(f"{self.post.slug}: div com classe fora da lista: {cls!r}")
            if cls in ("pullquote", "callout"):
                return f'<div style="{STYLE[cls]}">{inner()}</div>'
            return inner()
        if t == "span":
            raise DraftError(f"{self.post.slug}: <span> fora de bloco de código")
        raise DraftError(f"{self.post.slug}: tag fora da lista: <{t}>")

    # --- texto
    def text(self, node, ctx=None) -> str:
        ctx = ctx or {}
        if isinstance(node, str):
            return node if ctx.get("pre") else re.sub(r"\s+", " ", node)
        el, t = node, node.tag
        if ctx.get("pre"):
            inner_pre = "".join(self.text(c, ctx) for c in el.children)
            if t == "a":
                href = absolute(el.attrs.get("href", ""), self.post, link=True)
                return inner_pre if inner_pre.strip() in ("", href) else f"{inner_pre} ({href})"
            return inner_pre
        inner = lambda c=ctx: "".join(self.text(x, c) for x in el.children)  # noqa: E731
        if t in ("h2", "h3", "h4", "h5", "h6"):
            return "\n\n" + inner().strip() + "\n\n"
        if t in ("p", "figcaption", "blockquote", "figure") or (t == "div" and el.attrs.get("class") in ("pullquote", "callout")):
            return "\n\n" + inner().strip() + "\n\n"
        if t in ("ul", "ol"):
            n = int(el.attrs.get("start", "1") or 1)
            items = []
            for c in el.children:
                if isinstance(c, El) and c.tag == "li":
                    mark = f"{n}." if t == "ol" else "-"
                    item = _outside_code(self.text(c, ctx).strip(), lambda x: re.sub(r"\n{2,}", "\n", x))
                    items.append(f"{mark} " + item)
                    n += 1
            return "\n\n" + "\n".join(items) + "\n\n"
        if t == "li":
            return inner()
        if t == "a":
            raw = inner()
            label = raw.strip()
            href = absolute(el.attrs.get("href", ""), self.post, link=True)
            if not label:
                img = next((c for c in el.children if isinstance(c, El) and c.tag == "img"), None)
                label = (img.attrs.get("alt", "") if img else "").strip()
            out = href if label in ("", href) else f"{label} ({href})"
            lead = " " if raw[:1].isspace() else ""
            trail = " " if raw[-1:].isspace() else ""
            return lead + out + trail
        if t == "br":
            return "\n"
        if t == "hr":
            return "\n\n* * *\n\n"
        if t == "img":
            return ""
        if t == "pre":
            code = "".join(self.text(c, {"pre": True}) for c in el.children).strip("\n")
            return "\n\n" + CODE_START + code + CODE_END + "\n\n"
        if t == "iframe":
            return "\n\n" + _iframe(el, self.post)[1] + "\n\n"
        if t == "video":
            return f"\n\nAssistir ao vídeo no site: {self.post.url}\n\n"
        return inner()

    def blocks(self) -> list[tuple[str, str]]:
        out = []
        for c in self.post.body.children:
            if isinstance(c, str):
                if c.strip():
                    raise DraftError(f"{self.post.slug}: texto solto no corpo: {c.strip()[:40]!r}")
                continue
            out.append((self.html(c), _clean_text(self.text(c))))
        return out


def _outside_code(s: str, fn) -> str:
    """Aplica fn só fora do código (entre CODE_START e CODE_END), mantendo os delimitadores."""
    parts = re.split(f"({CODE_START}.*?{CODE_END})", s, flags=re.S)
    return "".join(p if i % 2 else fn(p) for i, p in enumerate(parts))


def _clean_text(s: str) -> str:
    """Normaliza espaços e linhas em branco entre blocos; o código fica literal, inclusive a indentação.

    O strip acontece com os delimitadores ainda no texto (eles não são espaço), e só depois eles saem."""
    s = _outside_code(s, lambda x: re.sub(r"\n{3,}", "\n\n", re.sub(r"[ \t]+\n", "\n", x)))
    return s.strip().replace(CODE_START, "").replace(CODE_END, "")


# ---------------------------------------------------------------- envelope

def _footer_lines(today: datetime.date) -> list[str]:
    return [FOOTER] + ([FOOTER_HISTORY] if today < FOOTER_HISTORY_UNTIL else []) + [FOOTER_REPLY]


def _envelope(post: Post, body_html: str, truncated: bool, notice: str = "", today: datetime.date | None = None) -> str:
    e = H.escape
    today = today or datetime.date.today()
    pre_text = NOTICE_PREHEADER if notice == "completo" else (post.description or post.subtitle)
    if len(pre_text) > PREHEADER_MAX:
        pre_text = pre_text[:PREHEADER_MAX - 3].rstrip() + "..."
    pre = e(pre_text)
    cover = (f'<tr><td style="padding:0 0 24px;"><img src="{_attr(post.cover)}" alt="" width="{IMG_MAX}" '
             f'style="{STYLE["img"]}max-width:{IMG_MAX}px;"></td></tr>') if post.cover else ""
    sub = f'<p style="margin:0 0 20px;font-size:19px;line-height:1.45;color:#555;">{e(post.subtitle)}</p>' if post.subtitle else ""
    pod = _link_block(post.spotify, "Ouvir o episódio no Spotify") if post.spotify else ""
    note = f'<p style="{S_P}font-style:italic;color:#555;">{e(TRUNCATED_NOTE)}</p>' if truncated else ""
    top = (f'<p style="margin:0 0 24px;padding:14px 16px;background:#f3f3f1;border-left:3px solid #111;'
           f'font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#333;">{e(NOTICES[notice])}</p>') if notice else ""
    cta = ('<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 8px;"><tr>'
           f'<td style="background:#111;border-radius:6px;"><a href="{_attr(post.url)}" '
           'style="display:inline-block;padding:12px 22px;color:#fff;text-decoration:none;font-size:16px;font-weight:bold;">'
           'Ler no site</a></td></tr></table>')
    return (
        '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f'<title>{e(post.title)}</title></head>'
        '<body style="margin:0;padding:0;background:#f5f5f5;">'
        f'<div style="display:none;max-height:0;overflow:hidden;opacity:0;">{pre}</div>'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;"><tr><td align="center" style="padding:24px 12px;">'
        '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;">'
        '<tr><td style="padding:28px 20px 0;font-family:Georgia,\'Times New Roman\',serif;overflow-wrap:break-word;word-wrap:break-word;word-break:break-word;">'
        f'<p style="margin:0 0 20px;font-family:Arial,sans-serif;font-size:13px;letter-spacing:1px;text-transform:uppercase;">'
        f'<a href="{BLOG}/" style="color:#666;text-decoration:none;">{e(LIST_NAME)}</a></p>{top}'
        f'<h1 style="margin:0 0 12px;font-size:30px;line-height:1.25;color:#111;">{e(post.title)}</h1>{sub}'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">' + cover + '</table>'
        f'{pod}{body_html}{note}{cta}'
        '</td></tr>'
        '<tr><td style="padding:24px 20px 28px;border-top:1px solid #eee;font-family:Arial,sans-serif;font-size:13px;line-height:1.5;color:#777;">'
        + e(" ".join(_footer_lines(today))) + '<br>'
        '<a href="{{{RESEND_UNSUBSCRIBE_URL}}}" style="color:#777;">Sair da lista</a> &middot; '
        f'<a href="{SITE}/privacidade/" style="color:#777;">Privacidade</a>'
        '</td></tr></table></td></tr></table></body></html>'
    )


def _text(post: Post, body_text: str, truncated: bool, notice: str = "", today: datetime.date | None = None) -> str:
    today = today or datetime.date.today()
    parts = [LIST_NAME.upper(), NOTICES[notice] if notice else "", post.title]
    if post.subtitle:
        parts.append(post.subtitle)
    if post.spotify:
        parts.append(f"Ouvir o episódio no Spotify: {post.spotify}")
    parts.append(body_text)
    if truncated:
        parts.append(TRUNCATED_NOTE)
    parts.append(f"Ler no site: {post.url}")
    parts.append(" ".join(_footer_lines(today)) + "\n"
                 "Sair da lista: {{{RESEND_UNSUBSCRIBE_URL}}}\n"
                 f"Privacidade: {SITE}/privacidade/")
    return "\n\n".join(p for p in parts if p) + "\n"


def render_email(post: Post, notice: str = "", today: datetime.date | None = None) -> tuple[str, str]:
    if notice and notice not in NOTICES:
        raise DraftError(f"aviso desconhecido: {notice!r}")
    limit = GMAIL_CLIP_BYTES - SIZE_MARGIN
    blocks = Converter(post).blocks()
    full = _envelope(post, "".join(h for h, _ in blocks), False, notice, today)
    if len(full.encode("utf-8")) < limit:
        return full, _text(post, "\n\n".join(t for _, t in blocks if t), False, notice, today)
    budget = limit - len(_envelope(post, "", True, notice, today).encode("utf-8"))
    if budget <= 0:
        raise DraftError(f"{post.slug}: título e subtítulo sozinhos passam do limite do Gmail")
    used, keep = 0, []
    for h, t in blocks:
        n = len(h.encode("utf-8"))
        if used + n >= budget:
            break
        used += n
        keep.append((h, t))
    if not keep:
        raise DraftError(f"{post.slug}: o primeiro bloco do post sozinho passa do limite do Gmail; o email não teria o começo do texto")
    html = _envelope(post, "".join(h for h, _ in keep), True, notice, today)
    if len(html.encode("utf-8")) >= limit:
        raise DraftError(f"{post.slug}: email com {len(html.encode('utf-8'))} bytes, acima do limite")
    return html, _text(post, "\n\n".join(t for _, t in keep if t), True, notice, today)


# ---------------------------------------------------------------- Resend

@dataclass
class Config:
    api_key: str
    segment_id: str
    sender: str = DEFAULT_FROM
    reply_to: str = DEFAULT_REPLY_TO
    topic_id: str = ""
    bloqueio: dict = field(default_factory=dict)  # credenciais do D1 e FORGET_HMAC_KEY (issue #214)

    @classmethod
    def from_env(cls, env) -> "Config":
        key, seg = env.get("RESEND_API_KEY", ""), env.get("NEWSLETTER_SEGMENT_ID", "")
        if not key or not seg:
            raise DraftError("faltam RESEND_API_KEY e NEWSLETTER_SEGMENT_ID no ambiente")
        topic = env.get("NEWSLETTER_TOPIC_ID", "")
        if not topic:  # sem tópico, o descadastro pelo email valeria para todos os broadcasts da conta
            raise DraftError("falta NEWSLETTER_TOPIC_ID no ambiente")
        sender = env.get("NEWSLETTER_FROM", DEFAULT_FROM)
        if not SENDER_RE.fullmatch(sender):
            raise DraftError(f"o remetente precisa ser um único endereço de {SENDER_DOMAIN}: {sender!r}")
        bloqueio = {k: env.get(k, "") for k in BLOQUEIO_ENV}
        missing = [k for k, v in bloqueio.items() if not v]
        if missing:
            raise DraftError("a trava dos emails bloqueados (issue #214) exige no ambiente: " + ", ".join(missing))
        if len(bloqueio["FORGET_HMAC_KEY"]) < B.MIN_KEY:
            raise DraftError(f"FORGET_HMAC_KEY curta demais (mínimo {B.MIN_KEY} caracteres)")
        return cls(key, seg, sender, env.get("NEWSLETTER_REPLY_TO", DEFAULT_REPLY_TO), topic, bloqueio)


def _urllib_transport(method, url, headers, body):
    req = urllib.request.Request(url, data=body.encode("utf-8") if body else None, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {}


class Api:
    """Só as chamadas que o rascunho precisa. Envio, agendamento e exclusão são recusados aqui."""

    ALLOWED = {("GET", r"/broadcasts"), ("GET", r"/broadcasts/[A-Za-z0-9-]+"), ("POST", r"/broadcasts"),
               ("PATCH", r"/broadcasts/[A-Za-z0-9-]+"),
               ("GET", r"/contacts\?segment_id=[A-Za-z0-9-]+&limit=100(?:&after=[A-Za-z0-9-]+)?")}

    def __init__(self, cfg: Config, transport=_urllib_transport):
        self.cfg = cfg
        self.transport = transport

    def request(self, method: str, path: str, body: dict | None = None):
        if not any(m == method and re.fullmatch(p, path) for m, p in self.ALLOWED):
            raise DraftError(f"chamada recusada: {method} {path}")
        if body and ({"send", "scheduled_at"} & set(body)):
            raise DraftError(f"chamada recusada: corpo com {sorted({'send', 'scheduled_at'} & set(body))}")
        headers = {"Authorization": f"Bearer {self.cfg.api_key}", "Content-Type": "application/json",
                   "User-Agent": "guifav-blog-newsletter-draft"}
        try:
            status, data = self.transport(method, RESEND + path, headers, json.dumps(body) if body is not None else None)
        except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as e:
            raise DraftError(f"Resend sem resposta em {method} {path} ({type(e).__name__}){_desfecho(method)}") from None
        if not isinstance(data, dict):
            raise DraftError(f"Resend respondeu {status} fora do formato em {method} {path}{_desfecho(method)}")
        if not 200 <= status < 300:
            raise DraftError(f"Resend respondeu {status} em {method} {path}: {data.get('message') or data.get('name')}")
        return data

    def bloqueados(self) -> set[str]:
        """HMACs da tabela `email_bloqueado` no D1 (issue #214). Só esta consulta, só leitura; formato inválido é erro."""
        b = self.cfg.bloqueio
        if not b or not all(b.get(k) for k in BLOQUEIO_ENV):
            raise DraftError("trava dos emails bloqueados sem configuração: nada foi criado")
        if not isinstance(b["FORGET_HMAC_KEY"], str) or len(b["FORGET_HMAC_KEY"]) < B.MIN_KEY:
            raise DraftError("trava dos emails bloqueados: FORGET_HMAC_KEY ausente ou curta demais")
        url = (f"https://api.cloudflare.com/client/v4/accounts/{b['CLOUDFLARE_ACCOUNT_ID']}/d1/database/"
               f"{b['D1_DATABASE_ID']}/query")
        headers = {"Authorization": f"Bearer {b['CLOUDFLARE_API_TOKEN']}", "Content-Type": "application/json",
                   "User-Agent": "guifav-blog-newsletter-draft"}
        try:
            status, data = self.transport("POST", url, headers, json.dumps({"sql": BLOQUEADOS_SQL}))
        except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as e:
            raise DraftError(f"lista de emails bloqueados não lida ({type(e).__name__}): nada foi criado") from None
        res = data.get("result") if isinstance(data, dict) else None
        if (status != 200 or not isinstance(data, dict) or data.get("success") is not True or not isinstance(res, list) or len(res) != 1
                or not isinstance(res[0], dict) or ("success" in res[0] and res[0]["success"] is not True)):
            raise DraftError(f"lista de emails bloqueados não lida (D1 respondeu {status}): nada foi criado")
        rows = res[0].get("results")
        if not isinstance(rows, list):
            raise DraftError("lista de emails bloqueados em formato inválido: nada foi criado")
        out = set()
        for r in rows:
            h = r.get("email_hmac") if isinstance(r, dict) else None
            if not isinstance(h, str) or not B.HEX64.fullmatch(h):
                raise DraftError("lista de emails bloqueados em formato inválido: nada foi criado")
            out.add(h)
        return out

    def segment_active(self) -> list[str]:
        """Emails dos contatos do segmento com `unsubscribed: false`, com paginação completa (falha fechada)."""
        out, after = [], ""
        for _ in range(CONTACTS_MAX_PAGES):
            q = f"/contacts?segment_id={self.cfg.segment_id}&limit={CONTACTS_PAGE}" + (f"&after={after}" if after else "")
            data = self.request("GET", q)
            page = data.get("data")
            if not isinstance(page, list) or not isinstance(data.get("has_more"), bool):
                raise DraftError("contatos do segmento em formato inválido: nada foi criado")
            for c in page:
                if (not isinstance(c, dict) or not isinstance(c.get("email"), str) or not isinstance(c.get("unsubscribed"), bool)
                        or not isinstance(c.get("id"), str) or not c["id"]):
                    raise DraftError("contato do segmento em formato inválido: nada foi criado")
                if not c["unsubscribed"]:
                    out.append(c["email"])
            if not data["has_more"]:
                return out
            last = page[-1]["id"] if page else ""
            if not last or last == after:
                raise DraftError("paginação dos contatos do segmento sem progresso: nada foi criado")
            after = last
        raise DraftError("paginação sem fim nos contatos do segmento: nada foi criado")


def _desfecho(method: str) -> str:
    """Num GET nada foi escrito; num POST/PATCH que caiu no meio, o Resend pode ter gravado antes da queda."""
    return ": nada foi criado" if method == "GET" else ": confira no painel do Resend se o rascunho foi criado ou alterado"


def check_bloqueados(api: "Api", cfg: Config) -> None:
    """Recusa o rascunho se algum contato ativo do segmento estiver na lista de emails bloqueados (issue #214)."""
    blocked = api.bloqueados()
    active = api.segment_active()
    key = cfg.bloqueio["FORGET_HMAC_KEY"]
    hits = 0
    for e in active:
        n = B.normalize(e)
        if n is None:
            raise DraftError("contato do segmento com email fora do formato: nada foi criado")
        try:
            if B.bloqueado_hmac(n, key) in blocked:
                hits += 1
        except B.SyncError as err:
            raise DraftError(f"trava dos emails bloqueados: {err}") from None
    if hits:
        raise DraftError(f"o segmento tem {hits} contato(s) ativo(s) na lista de emails bloqueados: nada foi criado. "
                         "Rode o bloqueados_sync.py --apply (descadastra no Resend) e tente de novo")


@contextlib.contextmanager
def slug_lock(lock_dir: str, slug: str):
    """Exclusão mútua entre execuções na KVM, do GET ao POST/PATCH: o nome do broadcast não é único no Resend."""
    os.makedirs(lock_dir, exist_ok=True)
    with open(os.path.join(lock_dir, f"{slug}.lock"), "w") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def create_draft(api: Api, post: Post, cfg: Config, *, update: bool = False,
                 lock_dir: str | None = None, notice: str = "") -> tuple[str, str]:
    # Resolvido na chamada (não na importação), para o diretório do lock acompanhar DEFAULT_LOCK_DIR.
    with slug_lock(lock_dir or DEFAULT_LOCK_DIR, post.slug):
        return _create_draft(api, post, cfg, update=update, notice=notice)


def _create_draft(api: Api, post: Post, cfg: Config, *, update: bool = False, notice: str = "") -> tuple[str, str]:
    if not cfg.topic_id:  # antes de qualquer chamada: sem tópico, o descadastro valeria para a conta inteira
        raise DraftError("rascunho sem tópico recusado: o descadastro valeria para a conta inteira")
    html, text = render_email(post, notice)
    check_bloqueados(api, cfg)  # issue #214: antes de qualquer chamada de broadcast
    name = f"blog/{post.slug}"
    data = api.request("GET", "/broadcasts").get("data") or []
    same = [b for b in data if b.get("name") == name]
    if len(same) > 1:
        raise DraftError(f"{len(same)} broadcasts chamados {name}: resolva no painel do Resend")
    content = {"topic_id": cfg.topic_id, "from": cfg.sender, "reply_to": cfg.reply_to, "subject": post.title,
               "html": html, "text": text}
    if same:
        b = same[0]
        if b.get("status") != "draft":
            raise DraftError(f"{name} já existe com status {b.get('status')} ({b.get('id')}): nada foi alterado")
        if not update:
            # A listagem não traz topic_id: confere no detalhe. Rascunho antigo sem o tópico não passa calado.
            if api.request("GET", f"/broadcasts/{b['id']}").get("topic_id") != cfg.topic_id:
                raise DraftError(f"{name} existe sem o tópico da newsletter ({b['id']}): rode com --update")
            return "existe", b["id"]
        api.request("PATCH", f"/broadcasts/{b['id']}", content)
        return "atualizado", b["id"]
    r = api.request("POST", "/broadcasts", {"segment_id": cfg.segment_id, "name": name, **content})
    return "criado", r["id"]


# ---------------------------------------------------------------- CLI

def fetch_page(slug: str, source: str, dist: str) -> str:
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", slug):
        raise DraftError(f"slug inválido: {slug!r}")
    if source == "dist":
        path = os.path.join(dist, slug, "index.html")
        if not os.path.exists(path):
            raise DraftError(f"{path} não existe: rode o build antes")
        return open(path, encoding="utf-8").read()
    url = f"{BLOG}/{slug}/"
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "guifav-blog-newsletter-draft"}), timeout=60) as r:
            if r.status != 200 or r.geturl() != url:
                raise DraftError(f"{url} respondeu {r.status} em {r.geturl()}")
            return r.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        raise DraftError(f"{url} respondeu {e.code}: o post precisa estar publicado antes do rascunho")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Cria o rascunho do email de um post no Resend. Nunca envia.")
    ap.add_argument("slug")
    ap.add_argument("--source", choices=["live", "dist"], default="live")
    ap.add_argument("--dist", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "dist"))
    ap.add_argument("--update", action="store_true", help="reescreve o rascunho que já existe")
    ap.add_argument("--dry-run", action="store_true", help="não chama o Resend; grava email.html e email.txt em --out")
    ap.add_argument("--out", default=".")
    ap.add_argument("--aviso", choices=sorted(NOTICES), default="",
                    help="aviso da mudança para Expert Insights no topo: completo no 1º envio, curto no 2º e no 3º")
    a = ap.parse_args(argv)
    try:
        post = parse_post(fetch_page(a.slug, a.source, a.dist), a.slug)
        html, text = render_email(post, a.aviso)
        size = len(html.encode("utf-8"))
        cut = TRUNCATED_NOTE in html
        if a.dry_run:
            os.makedirs(a.out, exist_ok=True)
            for n, c in (("email.html", html), ("email.txt", text)):
                with open(os.path.join(a.out, n), "w", encoding="utf-8") as f:
                    f.write(c)
            print(f"{a.slug}: {size} bytes de HTML{' (cortado)' if cut else ''}; arquivos em {a.out}")
            return 0
        cfg = Config.from_env(os.environ)
        what, bid = create_draft(Api(cfg), post, cfg, update=a.update, notice=a.aviso)
        print(f"{a.slug}: rascunho {what} ({bid}); {size} bytes de HTML{' (cortado)' if cut else ''}. "
              "O envio é feito pelo Gui no painel do Resend.")
        return 0
    except DraftError as e:
        print(f"ERRO: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
