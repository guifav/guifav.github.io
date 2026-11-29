"""Testes de newsletter_draft.py (issue #21, parte B). Sem rede: a API do Resend e o site são simulados.

    python3 blog-src/scripts/test_newsletter_draft.py
"""
import io
import http.client
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import newsletter_draft as N  # noqa: E402

SEG = "seg-blog"
TOPIC = "topico-ia"
# Trava dos emails bloqueados (issue #214): credenciais falsas do D1 e a chave do HMAC.
BLOQ_KEY = "chave-hmac-de-teste-com-32-bytes-ou-mais-0123456789"
BLOQUEIO = {"CLOUDFLARE_API_TOKEN": "cf", "CLOUDFLARE_ACCOUNT_ID": "acc", "D1_DATABASE_ID": "db", "FORGET_HMAC_KEY": BLOQ_KEY}
ENV_BLOQ = dict(BLOQUEIO)
D1_URL = "https://api.cloudflare.com/client/v4/accounts/acc/d1/database/db/query"
CFG = N.Config(api_key="re_teste", segment_id=SEG, sender="Guilherme Favaron | Expert Insights <insights@expert.guifav.dev>",
               reply_to="contact@guifav.dev", topic_id=TOPIC, bloqueio=BLOQUEIO)


def trava(method, url, body, blocked=(), contacts=()):
    """Respostas da trava (#214) para os fakes: D1 com os HMACs bloqueados e uma página de contatos do segmento."""
    if url == D1_URL:
        assert method == "POST" and json.loads(body) == {"sql": "SELECT email_hmac FROM email_bloqueado"}
        return 200, {"success": True, "result": [{"results": [{"email_hmac": h} for h in blocked]}]}
    if url.startswith("https://api.resend.com/contacts?"):
        assert method == "GET" and f"segment_id={SEG}&limit=100" in url
        return 200, {"object": "list", "has_more": False, "data": [dict(c) for c in contacts]}
    return None


def broadcasts_only(calls):
    return [c for c in calls if "/broadcasts" in c[1]]


def page(body: str, *, slug="um-post", title="Um post", sub="Subtítulo do post", desc="Descrição curta.",
         cover=True, podcast="") -> str:
    url = cover if isinstance(cover, str) else f"https://guifav.dev/blog/img/{slug}/capa.jpg"
    og = f'<meta property="og:image" content="{url}">' if cover else ""
    pod = (f'<div class="podcast-embed"><iframe src="https://open.spotify.com/embed/episode/{podcast}" '
           f'title="Episódio" height="102"></iframe></div>') if podcast else ""
    return (
        '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">'
        f'<meta name="description" content="{desc}">'
        f'<link rel="canonical" href="https://guifav.dev/blog/{slug}/">{og}'
        '<meta name="robots" content="noindex, follow"></head><body><main>'
        '<article class="post"><header class="post-head"><p class="post-crumb"><a href="/blog/">Blog</a></p>'
        f'<h1>{title}</h1><p class="post-sub">{sub}</p>'
        '<p class="post-meta"><span>Guilherme Favaron</span> &middot; <time datetime="2026-05-14T01:52:42.739Z">14 de maio de 2026</time></p>'
        f'</header>{pod}<div class="post-body">{body}</div></article></main></body></html>'
    )


def conv(body: str, **kw):
    return N.render_email(N.parse_post(page(body, **kw), "um-post"))


class ParseTest(unittest.TestCase):
    def test_reads_header_fields(self):
        p = N.parse_post(page("<p>oi</p>"), "um-post")
        self.assertEqual(p.title, "Um post")
        self.assertEqual(p.subtitle, "Subtítulo do post")
        self.assertEqual(p.description, "Descrição curta.")
        self.assertEqual(p.url, "https://guifav.dev/blog/um-post/")
        self.assertEqual(p.cover, "https://guifav.dev/blog/img/um-post/capa.jpg")
        self.assertEqual(p.spotify, "")

    def test_canonical_must_match_slug(self):
        with self.assertRaises(N.DraftError):
            N.parse_post(page("<p>oi</p>", slug="outro"), "um-post")

    def test_page_without_post_body_fails(self):
        with self.assertRaises(N.DraftError):
            N.parse_post(page("<p>oi</p>").replace('class="post-body"', 'class="x"'), "um-post")

    def test_podcast_player_becomes_spotify_link(self):
        p = N.parse_post(page("<p>oi</p>", podcast="51QWgKwqaADiMzhZKaywvY"), "um-post")
        self.assertEqual(p.spotify, "https://open.spotify.com/episode/51QWgKwqaADiMzhZKaywvY")
        html, text = N.render_email(p)
        self.assertIn('href="https://open.spotify.com/episode/51QWgKwqaADiMzhZKaywvY"', html)
        self.assertIn("https://open.spotify.com/episode/51QWgKwqaADiMzhZKaywvY", text)


class ConvertTest(unittest.TestCase):
    def test_paragraph_heading_lists_and_emphasis(self):
        html, text = conv("<h2 id=\"a\">Seção</h2><p>Texto <strong>forte</strong> e <em>leve</em>.</p>"
                          "<ul><li>um</li><li>dois</li></ul><ol start=\"3\"><li>três</li></ol>")
        self.assertIn("Seção</h2>", html)
        self.assertNotIn('id="a"', html)
        self.assertIn("<strong", html)
        self.assertIn('start="3"', html)
        self.assertIn("Seção", text)
        self.assertIn("- um", text)
        self.assertIn("3. três", text)

    def test_links_are_absolute(self):
        html, text = conv('<p><a href="/blog/outro/">outro</a> <a href="#sec">aqui</a> '
                          '<a href="https://example.com/x">fora</a> <a href="mailto:a@b.com">mail</a></p>')
        self.assertIn('href="https://guifav.dev/blog/outro/"', html)
        self.assertIn('href="https://guifav.dev/blog/um-post/#sec"', html)
        self.assertIn('href="https://example.com/x"', html)
        self.assertIn('href="mailto:a@b.com"', html)
        self.assertIn("outro (https://guifav.dev/blog/outro/)", text)
        self.assertNotIn('href="/', html)

    def test_active_scheme_fails(self):
        with self.assertRaises(N.DraftError):
            conv('<p><a href="javascript:alert(1)">x</a></p>')
        with self.assertRaises(N.DraftError):
            conv('<p><a href="//evil.example/x">x</a></p>')

    def test_image_absolute_without_srcset_and_capped_width(self):
        html, _ = conv('<figure><img src="/blog/img/um-post/a-1456.webp" srcset="/blog/img/um-post/a-728.webp 728w" '
                       'sizes="100vw" width="1456" height="800" alt="Diagrama" loading="lazy" decoding="async">'
                       '<figcaption>Legenda</figcaption></figure>')
        self.assertIn('src="https://guifav.dev/blog/img/um-post/a-1456.webp"', html)
        self.assertNotIn("srcset", html)
        self.assertNotIn("loading=", html)
        self.assertIn('width="560"', html)
        self.assertIn('alt="Diagrama"', html)
        self.assertIn("Legenda", html)

    def test_small_image_keeps_its_width(self):
        html, _ = conv('<figure><img src="/blog/img/um-post/b.gif" width="300" height="200" alt=""></figure>')
        self.assertIn('width="300"', html)

    def test_youtube_and_spotify_iframes_become_links(self):
        html, text = conv('<div class="video"><iframe src="https://www.youtube-nocookie.com/embed/abcDEF12345" '
                          'title="v" loading="lazy" allowfullscreen></iframe></div>'
                          '<div class="podcast-embed"><iframe src="https://open.spotify.com/embed/episode/XYZ123" title="e"></iframe></div>')
        self.assertNotIn("<iframe", html)
        self.assertIn('href="https://www.youtube.com/watch?v=abcDEF12345"', html)
        self.assertIn('href="https://open.spotify.com/episode/XYZ123"', html)
        self.assertIn("https://www.youtube.com/watch?v=abcDEF12345", text)
        self.assertIn("https://open.spotify.com/episode/XYZ123", text)

    def test_unknown_iframe_host_fails(self):
        with self.assertRaises(N.DraftError):
            conv('<div class="video"><iframe src="https://evil.example/embed/x"></iframe></div>')

    def test_video_becomes_poster_linked_to_post(self):
        html, _ = conv('<video src="/blog/video/um-post/v.mp4" poster="/blog/img/um-post/p.webp" width="1502" '
                       'height="1080" controls preload="none" playsinline></video>')
        self.assertNotIn("<video", html)
        self.assertIn('href="https://guifav.dev/blog/um-post/"', html)
        self.assertIn('src="https://guifav.dev/blog/img/um-post/p.webp"', html)

    def test_code_block_keeps_text_and_newlines_without_shiki_spans(self):
        html, text = conv('<pre class="astro-code" style="--shiki-light:#fff" tabindex="0" data-language="py"><code>'
                          '<span class="line"><span style="--shiki-light:#D73A49">def</span> f():</span>\n'
                          '<span class="line">    return 1 &lt; 2</span></code></pre>')
        self.assertNotIn("shiki", html)
        self.assertNotIn("<span", html)
        self.assertIn("def f():\n    return 1 &lt; 2", html)
        self.assertIn("def f():\n    return 1 < 2", text)

    def test_code_html_block_keeps_link_and_bold(self):
        html, text = conv('<pre class="code-html">Veja <a href="https://bing.com/webmasters/">Bing</a> e <strong>isto</strong>\nfim</pre>')
        self.assertIn('href="https://bing.com/webmasters/"', html)
        self.assertIn("<strong>isto</strong>", html)
        self.assertIn("Bing (https://bing.com/webmasters/)", text)
        self.assertIn("isto\nfim", text)
        with self.assertRaises(N.DraftError):
            conv('<pre class="code-html"><img src="/blog/img/x.webp" width="1" height="1" alt=""></pre>')

    def test_pullquote_callout_blockquote_hr_br(self):
        html, text = conv('<div class="pullquote"><p>Citação</p></div><div class="callout"><p>Caixa</p></div>'
                          '<blockquote><p>Bloco</p></blockquote><hr><p>a<br>b</p>')
        self.assertIn("Citação", html)
        self.assertIn("Caixa", html)
        self.assertIn("<blockquote", html)
        self.assertIn("<hr", html)
        self.assertIn("a<br>b", html)
        self.assertNotIn('class="', html.split("<body", 1)[1])

    def test_unknown_tag_or_class_fails(self):
        for bad in ('<p><script>alert(1)</script></p>', '<table><tr><td>x</td></tr></table>',
                    '<div class="desconhecida"><p>x</p></div>', '<p><span class="x">y</span></p>',
                    '<p onclick="x()">y</p>'):
            with self.assertRaises(N.DraftError, msg=bad):
                conv(bad)

    def test_text_is_escaped(self):
        html, _ = conv("<p>a &lt;b&gt; &amp; c</p>", title='Título com &quot;aspas&quot; &amp; &lt;tags&gt;')
        self.assertIn("a &lt;b&gt; &amp; c", html)
        self.assertIn("Título com &quot;aspas&quot; &amp; &lt;tags&gt;", html)


class EnvelopeTest(unittest.TestCase):
    def test_header_cta_footer_and_unsubscribe_in_html_and_text(self):
        html, text = conv("<p>Corpo.</p>")
        for s in ("Um post", "Subtítulo do post", "https://guifav.dev/blog/img/um-post/capa.jpg",
                  "Ler no site", 'href="https://guifav.dev/blog/um-post/"', "{{{RESEND_UNSUBSCRIBE_URL}}}",
                  'href="https://guifav.dev/privacidade/"', "Você recebe este email porque assinou"):
            self.assertIn(s, html)
        for s in ("Um post", "Corpo.", "https://guifav.dev/blog/um-post/", "{{{RESEND_UNSUBSCRIBE_URL}}}"):
            self.assertIn(s, text)
        self.assertIn("Descrição curta.", html)  # preheader

    def test_footer_has_unsubscribe_and_privacy_without_priority_optout_link(self):
        # A página de oposição saiu em 28/11 (#197): o rodapé tem só Sair da lista e Privacidade.
        html, text = conv("<p>Corpo.</p>")
        self.assertIn(
            '<a href="{{{RESEND_UNSUBSCRIBE_URL}}}" style="color:#777;">Sair da lista</a> &middot; '
            '<a href="https://guifav.dev/privacidade/" style="color:#777;">Privacidade</a>',
            html,
        )
        self.assertIn(
            "Sair da lista: {{{RESEND_UNSUBSCRIBE_URL}}}\n"
            "Privacidade: https://guifav.dev/privacidade/",
            text,
        )
        for s in (html, text):
            self.assertNotIn("prioridade", s)
            self.assertNotIn("Não quero ser pontuado", s)

    def test_no_em_dash_in_template(self):
        html, text = conv("<p>Corpo.</p>")
        self.assertNotIn("\u2014", html + text)


class ExpertInsightsTest(unittest.TestCase):
    """Nome da lista (Gui, 12/11/2026): Expert Insights, de Guilherme Favaron; sem "newsletter" nem "IA Aplicada" como nome."""

    def render(self, notice="", today=None):
        return N.render_email(N.parse_post(page("<p>Corpo.</p>"), "um-post"), notice, today)

    def test_name_header_and_footer(self):
        html, text = self.render(today=N.datetime.date(2026, 11, 19))
        self.assertIn(">Expert Insights</a></p>", html)
        self.assertTrue(text.startswith("EXPERT INSIGHTS\n"))
        for out in (html, text):
            self.assertIn("Você recebe este email porque assinou os Expert Insights, de Guilherme Favaron.", out)
            self.assertNotIn("newsletter", out.lower())
            self.assertIn("Até novembro de 2026 a lista se chamava IA Aplicada e ficava no Substack.", out)
            self.assertEqual(out.count("Quer comentar? É só responder a este email."), 1)  # r1 (Kimi): frase aprovada nos dois
            self.assertNotIn("Para responder", out)

    def test_history_line_leaves_after_three_months(self):
        for day, has in ((N.datetime.date(2027, 2, 18), True), (N.datetime.date(2027, 2, 19), False), (N.datetime.date(2027, 6, 1), False)):
            with self.subTest(day=day):
                html, text = self.render(today=day)
                for out in (html, text):
                    self.assertEqual("se chamava IA Aplicada" in out, has)
                    self.assertNotIn("IA Aplicada", out) if not has else None

    def test_default_sender(self):
        self.assertEqual(N.DEFAULT_FROM, "Guilherme Favaron | Expert Insights <insights@expert.guifav.dev>")
        self.assertTrue(N.SENDER_RE.fullmatch(N.DEFAULT_FROM))

    def test_full_notice_on_top_and_preheader(self):
        html, text = self.render("completo", N.datetime.date(2026, 11, 19))
        notice = N.NOTICES["completo"]
        self.assertIn(N.H.escape(notice), html)
        self.assertLess(html.index(N.H.escape(notice)), html.index("<h1"))  # acima do título
        self.assertIn(N.NOTICE_PREHEADER, html.split("<table", 1)[0])  # preheader
        self.assertNotIn("Descrição curta.", html.split("<table", 1)[0])
        self.assertLess(text.index(notice), text.index("Um post"))

    def test_short_notice_keeps_preheader(self):
        html, text = self.render("curto", N.datetime.date(2026, 11, 26))
        self.assertIn(N.NOTICES["curto"], html)
        self.assertIn(N.NOTICES["curto"], text)
        self.assertIn("Descrição curta.", html.split("<table", 1)[0])
        self.assertNotIn(N.NOTICES["completo"][:40], html)

    def test_no_notice_by_default(self):
        html, text = self.render(today=N.datetime.date(2026, 11, 19))
        for n in N.NOTICES.values():
            self.assertNotIn(n[:30], html + text)

    def test_unknown_notice_refused(self):
        with self.assertRaisesRegex(N.DraftError, "aviso desconhecido"):
            self.render("gritado")

    def test_cli_flag_reaches_draft(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(N, "fetch_page", return_value=page("<p>Corpo.</p>")):
            self.assertEqual(N.main(["um-post", "--dry-run", "--out", d, "--aviso", "completo"]), 0)
            self.assertIn(N.NOTICES["completo"][:40], open(os.path.join(d, "email.txt"), encoding="utf-8").read())
        fake = FakeResend()
        N.create_draft(N.Api(CFG, fake), post(), CFG, notice="curto", lock_dir=tempfile.mkdtemp())
        sent = [b for m, url, b in broadcasts_only(fake.calls) if m == "POST"][0]
        self.assertIn(N.NOTICES["curto"], sent["text"])

    def test_cli_without_dry_run_passes_notice_to_draft(self):
        # r1 (Astra P3): o caminho real da CLI (main -> create_draft), com transporte falso; nunca envia.
        fake, real_api = FakeResend(), N.Api
        env = {"RESEND_API_KEY": "re_test", "NEWSLETTER_SEGMENT_ID": SEG, "NEWSLETTER_TOPIC_ID": "top", **ENV_BLOQ}
        for notice in ("completo", "curto", ""):
            with self.subTest(notice=notice), tempfile.TemporaryDirectory() as lock, \
                    mock.patch.dict(os.environ, env, clear=False), \
                    mock.patch.object(N, "DEFAULT_LOCK_DIR", lock), \
                    mock.patch.object(N, "fetch_page", return_value=page("<p>Corpo.</p>")), \
                    mock.patch.object(N, "Api", lambda cfg: real_api(cfg, fake)):
                fake.calls.clear()
                args = ["um-post"] + (["--aviso", notice] if notice else [])
                self.assertEqual(N.main(args), 0)
                posts = [b for m, url, b in broadcasts_only(fake.calls) if m == "POST"]
                self.assertEqual(len(posts), 1)
                self.assertFalse(any("/send" in url for m, url, b in fake.calls))
                for field in ("html", "text"):
                    if notice:
                        self.assertIn(N.H.escape(N.NOTICES[notice]) if field == "html" else N.NOTICES[notice], posts[0][field])
                    else:
                        self.assertFalse(any(n[:30] in posts[0][field] for n in N.NOTICES.values()))


class SizeTest(unittest.TestCase):
    def test_small_post_is_full(self):
        p = N.parse_post(page("<p>Curto.</p>"), "um-post")
        html, text = N.render_email(p)
        self.assertNotIn(N.TRUNCATED_NOTE, html)

    def test_big_post_is_cut_below_gmail_limit_with_link(self):
        body = "".join(f"<p>Parágrafo {i} " + "texto " * 60 + "</p>" for i in range(400))
        html, text = N.render_email(N.parse_post(page(body), "um-post"))
        self.assertLess(len(html.encode("utf-8")), N.GMAIL_CLIP_BYTES)
        self.assertIn(N.TRUNCATED_NOTE, html)
        self.assertIn(N.TRUNCATED_NOTE, text)
        self.assertIn("Parágrafo 0 ", html)
        self.assertNotIn("Parágrafo 399 ", html)
        self.assertNotIn("Parágrafo 399 ", text)
        self.assertIn("{{{RESEND_UNSUBSCRIBE_URL}}}", html)

    def test_cut_happens_between_blocks(self):
        body = "".join(f"<p>P{i} " + "x" * 2000 + "</p>" for i in range(80))
        html, _ = N.render_email(N.parse_post(page(body), "um-post"))
        self.assertEqual(html.count("<p") - html.count("</p>"), 0)


class FakeResend:
    def __init__(self, broadcasts=None, fail=None, blocked=(), contacts=()):
        self.broadcasts = broadcasts or []
        self.calls = []
        self.fail = fail
        self.blocked, self.contacts = blocked, contacts

    def __call__(self, method, url, headers, body):
        self.calls.append((method, url, json.loads(body) if body else None))
        t = trava(method, url, body, self.blocked, self.contacts)
        if t:
            return t
        if self.fail:
            return self.fail, {"message": "erro"}
        if method == "GET" and url == "https://api.resend.com/broadcasts":
            # a listagem real não traz topic_id (conferido na API em 2026-11-12); só o detalhe traz
            return 200, {"object": "list", "has_more": False, "data": [{k: v for k, v in b.items() if k != "topic_id"} for b in self.broadcasts]}
        if method == "GET" and url.startswith("https://api.resend.com/broadcasts/"):
            b = next(b for b in self.broadcasts if b["id"] == url.rsplit("/", 1)[1])
            return 200, {"object": "broadcast", "topic_id": None, **b}
        if method == "POST" and url == "https://api.resend.com/broadcasts":
            return 201, {"id": "b-novo"}
        if method == "PATCH" and url.startswith("https://api.resend.com/broadcasts/"):
            return 200, {"id": url.rsplit("/", 1)[1]}
        return 500, {"message": "inesperado"}


def post():
    return N.parse_post(page("<p>Corpo.</p>"), "um-post")


class DraftTest(unittest.TestCase):
    def test_creates_one_draft_with_exact_fields_and_never_send(self):
        f = FakeResend()
        r = N.create_draft(N.Api(CFG, f), post(), CFG)
        self.assertEqual(r, ("criado", "b-novo"))
        self.assertEqual([(m, u) for m, u, _ in broadcasts_only(f.calls)],
                         [("GET", "https://api.resend.com/broadcasts"), ("POST", "https://api.resend.com/broadcasts")])
        body = broadcasts_only(f.calls)[1][2]
        self.assertEqual(set(body), {"segment_id", "topic_id", "from", "reply_to", "subject", "html", "text", "name"})
        self.assertEqual(body["segment_id"], SEG)
        self.assertEqual(body["topic_id"], TOPIC)  # descadastro pelo link do email vale só para a newsletter
        self.assertEqual(body["from"], "Guilherme Favaron | Expert Insights <insights@expert.guifav.dev>")
        self.assertEqual(body["reply_to"], "contact@guifav.dev")
        self.assertEqual(body["subject"], "Um post")
        self.assertEqual(body["name"], "blog/um-post")

    def test_existing_draft_is_kept_without_changes(self):
        f = FakeResend([{"id": "b1", "name": "blog/um-post", "status": "draft", "topic_id": TOPIC}])
        self.assertEqual(N.create_draft(N.Api(CFG, f), post(), CFG), ("existe", "b1"))
        self.assertEqual([(m, u) for m, u, _ in broadcasts_only(f.calls)], [("GET", "https://api.resend.com/broadcasts"),
                                                            ("GET", "https://api.resend.com/broadcasts/b1")])

    def test_config_without_topic_is_refused_before_any_call(self):
        def never(*a):
            raise AssertionError(f"transporte chamado: {a[:2]}")
        cfg = N.Config(api_key="re_teste", segment_id=SEG)  # montado sem from_env e sem tópico
        with self.assertRaisesRegex(N.DraftError, "tópico"):
            N.create_draft(N.Api(cfg, never), post(), cfg)

    def test_existing_draft_without_the_topic_is_refused_unless_updated(self):
        for topic in (None, "outro-topico"):
            f = FakeResend([{"id": "b1", "name": "blog/um-post", "status": "draft", "topic_id": topic}])
            with self.assertRaisesRegex(N.DraftError, "--update"):
                N.create_draft(N.Api(CFG, f), post(), CFG)
            self.assertEqual([m for m, _, _ in broadcasts_only(f.calls)], ["GET", "GET"], topic)
            self.assertEqual(N.create_draft(N.Api(CFG, f), post(), CFG, update=True), ("atualizado", "b1"))
            self.assertEqual(f.calls[-1][2]["topic_id"], TOPIC)

    def test_update_rewrites_only_a_draft(self):
        f = FakeResend([{"id": "b1", "name": "blog/um-post", "status": "draft"}])
        self.assertEqual(N.create_draft(N.Api(CFG, f), post(), CFG, update=True), ("atualizado", "b1"))
        self.assertEqual([(m, u) for m, u, _ in f.calls][-1], ("PATCH", "https://api.resend.com/broadcasts/b1"))
        self.assertEqual(set(f.calls[-1][2]), {"topic_id", "from", "reply_to", "subject", "html", "text"})
        self.assertEqual(f.calls[-1][2]["topic_id"], TOPIC)

    def test_sent_or_scheduled_broadcast_blocks(self):
        for st in ("sent", "queued", "scheduled", "sending"):
            f = FakeResend([{"id": "b1", "name": "blog/um-post", "status": st}])
            with self.assertRaises(N.DraftError, msg=st):
                N.create_draft(N.Api(CFG, f), post(), CFG, update=True)
            self.assertEqual([m for m, _, _ in broadcasts_only(f.calls)], ["GET"], st)

    def test_two_broadcasts_with_the_same_name_block(self):
        f = FakeResend([{"id": "b1", "name": "blog/um-post", "status": "draft"},
                        {"id": "b2", "name": "blog/um-post", "status": "draft"}])
        with self.assertRaises(N.DraftError):
            N.create_draft(N.Api(CFG, f), post(), CFG)

    def test_api_error_is_reported(self):
        with self.assertRaises(N.DraftError):
            N.create_draft(N.Api(CFG, FakeResend(fail=422)), post(), CFG)

    def test_api_refuses_any_send_path_or_flag(self):
        # O transporte falha o teste se for chamado: a recusa precisa acontecer antes de qualquer rede.
        def never(*a):
            raise AssertionError(f"transporte chamado: {a[:2]}")
        api = N.Api(CFG, never)
        for method, path, body in (("POST", "/broadcasts/b1/send", None), ("POST", "/emails", {"to": "x"}),
                                   ("POST", "/broadcasts", {"send": True}), ("POST", "/broadcasts", {"send": False}),
                                   ("PATCH", "/broadcasts/b1", {"scheduled_at": "in 1 hour"}),
                                   ("POST", "/broadcasts", {"scheduled_at": "in 1 hour"}),
                                   ("DELETE", "/broadcasts/b1", None), ("GET", "/broadcasts/b1/send", None)):
            with self.assertRaises(N.DraftError, msg=(method, path)):
                api.request(method, path, body)

    def test_source_has_no_send_call(self):
        src = open(N.__file__, encoding="utf-8").read()
        self.assertNotIn('"send":', src)
        self.assertNotIn('"/emails', src)
        self.assertNotIn("/send", src.split('"""', 2)[2])


class ConfigTest(unittest.TestCase):
    def test_config_from_env_requires_key_and_segment(self):
        with self.assertRaises(N.DraftError):
            N.Config.from_env({"NEWSLETTER_SEGMENT_ID": "s"})
        with self.assertRaises(N.DraftError):
            N.Config.from_env({"RESEND_API_KEY": "k"})
        with self.assertRaisesRegex(N.DraftError, "NEWSLETTER_TOPIC_ID"):  # sem tópico, o descadastro seria da conta inteira
            N.Config.from_env({"RESEND_API_KEY": "k", "NEWSLETTER_SEGMENT_ID": "s"})
        c = N.Config.from_env({"RESEND_API_KEY": "k", "NEWSLETTER_SEGMENT_ID": "s", "NEWSLETTER_TOPIC_ID": "t", **ENV_BLOQ})
        self.assertEqual(c.topic_id, "t")
        self.assertEqual(c.bloqueio, BLOQUEIO)
        self.assertEqual(c.sender, "Guilherme Favaron | Expert Insights <insights@expert.guifav.dev>")
        self.assertEqual(c.reply_to, "contact@guifav.dev")

    def test_sender_must_be_on_expert_subdomain(self):
        with self.assertRaises(N.DraftError):
            N.Config.from_env({"RESEND_API_KEY": "k", "NEWSLETTER_SEGMENT_ID": "s", "NEWSLETTER_TOPIC_ID": "t", **ENV_BLOQ,
                               "NEWSLETTER_FROM": "Guilherme Favaron | Expert Insights <insights@guifav.dev>"})



# ---------------------------------------------------------------- rodada 1 do gate (#33)

class StatefulResend:
    """Resend simulado com estado; o GET espera o outro processo numa barreira, para forçar a corrida."""

    def __init__(self):
        self.broadcasts = []
        self.lock = threading.Lock()
        self.barrier = threading.Barrier(2, timeout=1)
        self.posts = 0

    def __call__(self, method, url, headers, body):
        t = trava(method, url, body)
        if t:
            return t
        if method == "GET" and url != "https://api.resend.com/broadcasts":  # detalhe: sem barreira
            with self.lock:
                b = next(b for b in self.broadcasts if b["id"] == url.rsplit("/", 1)[1])
            return 200, {"object": "broadcast", **b}
        if method == "GET":
            with self.lock:
                snap = list(self.broadcasts)
            try:
                self.barrier.wait()
            except threading.BrokenBarrierError:
                pass
            return 200, {"object": "list", "has_more": False, "data": snap}
        if method == "POST":
            with self.lock:
                self.posts += 1
                b = {"id": f"b{self.posts}", "name": json.loads(body)["name"], "status": "draft",
                     "topic_id": json.loads(body).get("topic_id")}
                self.broadcasts.append(b)
            return 201, {"id": b["id"]}
        return 500, {}


class RaceTest(unittest.TestCase):
    def test_two_concurrent_runs_create_a_single_draft(self):
        f = StatefulResend()
        out = []
        with tempfile.TemporaryDirectory() as d:
            def run():
                out.append(N.create_draft(N.Api(CFG, f), post(), CFG, lock_dir=d))
            ts = [threading.Thread(target=run) for _ in range(2)]
            [t.start() for t in ts]
            [t.join(10) for t in ts]
        self.assertEqual(f.posts, 1)
        self.assertEqual(sorted(w for w, _ in out), ["criado", "existe"])


class TextFidelityTest(unittest.TestCase):
    def test_image_link_keeps_destination_in_text(self):
        html, text = conv('<p><a href="https://youtu.be/CCXTyC09zv0"><img src="/blog/img/um-post/v.webp" width="10" height="10" alt="Vídeo"></a></p>'
                          '<p><a href="https://example.com/sem-alt"><img src="/blog/img/um-post/w.webp" width="10" height="10" alt=""></a></p>')
        self.assertIn("Vídeo (https://youtu.be/CCXTyC09zv0)", text)
        self.assertIn("https://example.com/sem-alt", text)

    def test_spaces_around_link_survive_in_text(self):
        _, text = conv('<p><a href="https://claude.ai/">Claude</a> e<a href="https://chatgpt.com/">\u00a0ChatGPT</a> fim</p>')
        self.assertIn("Claude (https://claude.ai/) e ChatGPT (https://chatgpt.com/) fim", text)

    def test_code_keeps_blank_lines_in_text(self):
        html, text = conv('<pre><code>print("""a\n\n\nb""")</code></pre><p>x</p>\n\n\n<p>y</p>')
        self.assertIn('print("""a\n\n\nb""")', text)
        self.assertNotIn("x\n\n\ny", text)

    def test_text_has_subtitle_reason_and_privacy(self):
        _, text = conv("<p>Corpo.</p>")
        for s in ("Subtítulo do post", "Você recebe este email porque assinou", "Privacidade: https://guifav.dev/privacidade/"):
            self.assertIn(s, text)


class CoverTest(unittest.TestCase):
    def test_cover_goes_through_url_policy(self):
        for bad in ("javascript:alert(1)", "data:image/svg+xml,abc", "//evil.example/a.jpg", "http://example.com/a.jpg"):
            with self.assertRaises(N.DraftError, msg=bad):
                conv("<p>x</p>", cover=bad)
        html, _ = conv("<p>x</p>", cover="/blog/img/um-post/capa.jpg")
        self.assertIn('src="https://guifav.dev/blog/img/um-post/capa.jpg"', html)


class LimitTest(unittest.TestCase):
    def test_huge_description_does_not_blow_the_limit(self):
        html, _ = conv("<p>Pequeno.</p>", desc="x" * 110000)
        self.assertLess(len(html.encode("utf-8")), N.GMAIL_CLIP_BYTES - N.SIZE_MARGIN)
        self.assertIn("Pequeno.", html)

    def test_huge_title_fails_clearly(self):
        with self.assertRaisesRegex(N.DraftError, "título e subtítulo"):
            conv("<p>x</p>", title="T" * 120000)

    def test_first_block_bigger_than_budget_fails(self):
        with self.assertRaisesRegex(N.DraftError, "primeiro bloco"):
            conv("<p>" + "á" * 200000 + "</p><p>depois</p>")

    def test_kept_blocks_are_the_same_in_html_and_text(self):
        body = "".join(f"<p>B{i:03d} " + "y" * 3000 + "</p>" for i in range(60))
        html, text = conv(body)
        last_html = max(int(x) for x in __import__("re").findall(r"B(\d{3}) ", html))
        last_text = max(int(x) for x in __import__("re").findall(r"B(\d{3}) ", text))
        self.assertEqual(last_html, last_text)


class FetchTest(unittest.TestCase):
    class Resp:
        def __init__(self, status, url, body=b"<html></html>"):
            self.status, self._url, self._body = status, url, body

        def geturl(self):
            return self._url

        def read(self):
            return self._body

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    def test_live_requires_200_at_the_post_url_without_redirect(self):
        url = "https://guifav.dev/blog/um-post/"
        seen = []

        def ok(req, timeout=0):
            seen.append(req.full_url)
            return self.Resp(200, url, b"pagina")
        with mock.patch.object(N.urllib.request, "urlopen", ok):
            self.assertEqual(N.fetch_page("um-post", "live", ""), "pagina")
        self.assertEqual(seen, [url])
        with mock.patch.object(N.urllib.request, "urlopen", lambda req, timeout=0: self.Resp(200, "https://guifav.dev/blog/")):
            with self.assertRaises(N.DraftError):
                N.fetch_page("um-post", "live", "")

        def notfound(req, timeout=0):
            raise urllib.error.HTTPError(url, 404, "nf", {}, __import__("io").BytesIO(b""))
        with mock.patch.object(N.urllib.request, "urlopen", notfound):
            with self.assertRaises(N.DraftError):
                N.fetch_page("um-post", "live", "")

    def test_slug_is_validated(self):
        with self.assertRaises(N.DraftError):
            N.fetch_page("../etc", "live", "")



# ---------------------------------------------------------------- rodada 2 do gate (#33)

class Round2Test(unittest.TestCase):
    def test_content_cell_breaks_long_words(self):
        # overflow-wrap não entra no cálculo de largura mínima da tabela; word-break:break-word entra (P2 do Astra).
        html, _ = conv('<p><a href="https://example.com/x">https://example.com/' + "a" * 300 + "</a></p>")
        cell = html.split("serif;", 1)[1].split('">', 1)[0]
        self.assertIn("word-break:break-word", cell)

    def test_code_in_list_and_leading_indent_are_literal_in_text(self):
        _, t1 = conv("<pre><code>    a\n    b</code></pre>")
        self.assertIn("    a\n    b", t1)
        _, t2 = conv('<ul><li><pre><code>print("""a\n\n\nb""")</code></pre></li></ul>')
        self.assertIn('print("""a\n\n\nb""")', t2)

    def test_limits_with_literal_numbers(self):
        body = "".join(f"<p>Parágrafo {i} " + "texto " * 60 + "</p>" for i in range(400))
        html, _ = conv(body)
        self.assertLess(len(html.encode("utf-8")), 100_352)        # 102 KB do Gmail menos 4 KB de folga
        self.assertGreater(len(html.encode("utf-8")), 95_000)       # e o corte aproveita o espaço
        html, _ = conv("<p>x</p>", desc="d" * 500)
        pre = html.split('opacity:0;">', 1)[1].split("</div>", 1)[0]
        self.assertEqual(len(pre), 200)
        self.assertTrue(pre.endswith("..."))
        html, _ = conv("<p>x</p>", desc="e" * 200)
        self.assertEqual(html.split('opacity:0;">', 1)[1].split("</div>", 1)[0], "e" * 200)

    def test_attributes_are_escaped(self):
        html, _ = conv('<figure><img src="/blog/img/um-post/a.webp" width="10" height="10" alt="diz &quot;oi&quot; &amp; &lt;b&gt;"></figure>')
        self.assertIn('alt="diz &quot;oi&quot; &amp; &lt;b&gt;"', html)

    def test_body_image_scheme_policy(self):
        for bad in ("javascript:alert(1)", "http://example.com/a.png", "data:image/png;base64,AAAA", "//evil.example/a.png"):
            with self.assertRaises(N.DraftError, msg=bad):
                conv(f'<figure><img src="{bad}" width="10" height="10" alt=""></figure>')

    def test_any_status_other_than_draft_blocks(self):
        for st in ("canceled", "failed", "desconhecido", None):
            f = FakeResend([{"id": "b1", "name": "blog/um-post", "status": st}])
            with self.assertRaises(N.DraftError, msg=st):
                N.create_draft(N.Api(CFG, f), post(), CFG, update=True)

    def test_live_rejects_non_200_success_codes(self):
        url = "https://guifav.dev/blog/um-post/"
        for st in (204, 206, 203):
            with mock.patch.object(N.urllib.request, "urlopen", lambda req, timeout=0, st=st: FetchTest.Resp(st, url)):
                with self.assertRaises(N.DraftError, msg=st):
                    N.fetch_page("um-post", "live", "")

    def test_sender_must_be_a_single_address_on_the_exact_domain(self):
        base = {"RESEND_API_KEY": "k", "NEWSLETTER_SEGMENT_ID": "s", "NEWSLETTER_TOPIC_ID": "t", **ENV_BLOQ}
        for ok in ("Guilherme Favaron | Expert Insights <insights@expert.guifav.dev>", "insights@expert.guifav.dev",
                   "Guilherme Favaron <gui.f+blog@expert.guifav.dev>"):
            self.assertEqual(N.Config.from_env({**base, "NEWSLETTER_FROM": ok}).sender, ok)
        for bad in ("IA <insights@expert.guifav.dev>\n", "insights@guifav.dev\nBcc: destino@expert.guifav.dev",
                    "a@guifav.dev, b@expert.guifav.dev", "IA <insights@expert.guifav.dev.evil>",
                    "IA <insights@guifav.dev> expert.guifav.dev", "insights@sub.expert.guifav.dev",
                    "IA <a@expert.guifav.dev", "x <a@b> <c@expert.guifav.dev>", "IA\r\n <a@expert.guifav.dev>"):
            with self.assertRaises(N.DraftError, msg=repr(bad)):
                N.Config.from_env({**base, "NEWSLETTER_FROM": bad})


# ---------------------------------------------------------------- trava dos emails bloqueados (#214, corte 1b)

VETOR_BLOQ = "f1001aa8e6b5631f483a94a1ed8580d1285a567fcaad1b5f26a46cd831c38c54"  # o mesmo de workers/newsletter/tests/bloqueio.test.ts


def contato(email, unsub=False, cid=None):
    return {"id": cid or f"c-{abs(hash(email)) % 10**8}", "email": email, "unsubscribed": unsub, "created_at": "2026-11-11 10:00:00+00"}


class Paged:
    """Resend + D1 falsos com contatos do segmento em várias páginas (cursor `after` pelo id do último)."""

    def __init__(self, pages, blocked=(), d1=None, contacts_resp=None):
        self.pages, self.blocked, self.d1, self.contacts_resp = pages, blocked, d1, contacts_resp
        self.calls = []

    def __call__(self, method, url, headers, body):
        self.calls.append((method, url, json.loads(body) if body else None))
        if url == D1_URL:
            if self.d1:
                return self.d1()
            return 200, {"success": True, "result": [{"results": [{"email_hmac": h} for h in self.blocked]}]}
        if url.startswith("https://api.resend.com/contacts?"):
            if self.contacts_resp:
                return self.contacts_resp(url)
            q = N.urllib.parse.parse_qs(url.split("?", 1)[1])
            i = 0 if "after" not in q else next(n + 1 for n, p in enumerate(self.pages) if p[-1]["id"] == q["after"][0])
            return 200, {"object": "list", "has_more": i < len(self.pages) - 1, "data": [dict(c) for c in self.pages[i]]}
        if method == "GET" and url == "https://api.resend.com/broadcasts":
            return 200, {"object": "list", "has_more": False, "data": []}
        if method == "POST" and url == "https://api.resend.com/broadcasts":
            return 201, {"id": "b-novo"}
        return 500, {"message": "inesperado"}


def hb(email):
    return N.B.bloqueado_hmac(email, BLOQ_KEY)


class BloqueioTest(unittest.TestCase):
    def assertRefused(self, fake, regex, cfg=CFG, **kw):
        with self.assertRaisesRegex(N.DraftError, regex):
            N.create_draft(N.Api(cfg, fake), post(), cfg, lock_dir=tempfile.mkdtemp(), **kw)
        self.assertEqual(broadcasts_only(fake.calls), [])  # nenhum GET, POST ou PATCH de broadcast

    def test_cross_language_vector(self):
        self.assertEqual(hb("leitor@exemplo.com"), VETOR_BLOQ)
        self.assertEqual(hb("  Leitor@Exemplo.COM "), VETOR_BLOQ)

    def test_active_blocked_contact_refuses_the_draft(self):
        f = Paged([[contato("outra@x.com"), contato("Leitor@Exemplo.com")]], blocked=[VETOR_BLOQ])
        self.assertRefused(f, "1 contato\\(s\\) ativo\\(s\\) na lista de emails bloqueados")

    def test_unsubscribed_blocked_contact_does_not_refuse(self):
        f = Paged([[contato("outra@x.com"), contato("leitor@exemplo.com", unsub=True)]], blocked=[VETOR_BLOQ])
        self.assertEqual(N.create_draft(N.Api(CFG, f), post(), CFG, lock_dir=tempfile.mkdtemp()), ("criado", "b-novo"))

    def test_blocked_on_a_later_page(self):
        pages = [[contato(f"p{i}@x.com", cid=f"id{i}") for i in range(100)], [contato("leitor@exemplo.com", cid="id-last")]]
        f = Paged(pages, blocked=[VETOR_BLOQ])
        self.assertRefused(f, "ativo")
        urls = [u for m, u, _ in f.calls if "/contacts?" in u]
        self.assertEqual(urls, [f"https://api.resend.com/contacts?segment_id={SEG}&limit=100",
                                f"https://api.resend.com/contacts?segment_id={SEG}&limit=100&after=id99"])

    def test_counts_every_blocked_contact(self):
        f = Paged([[contato("a@x.com"), contato("b@x.com"), contato("c@x.com")]], blocked=[hb("a@x.com"), hb("c@x.com")])
        self.assertRefused(f, "2 contato")

    def test_check_runs_on_update_and_on_existing_draft(self):
        for update in (False, True):
            f = FakeResend([{"id": "b1", "name": "blog/um-post", "status": "draft", "topic_id": TOPIC}],
                           blocked=[VETOR_BLOQ], contacts=[contato("leitor@exemplo.com")])
            self.assertRefused(f, "ativo", update=update)

    def test_d1_failures_refuse(self):
        for name, resp in (("500", lambda: (500, {"success": False})), ("success_false", lambda: (200, {"success": False, "result": [{"results": []}]})),
                           ("sem_result", lambda: (200, {"success": True})), ("result_vazio", lambda: (200, {"success": True, "result": []})),
                           ("linha_ruim", lambda: (200, {"success": True, "result": [{"results": [{"email_hmac": "zz"}]}]})),
                           ("results_nao_lista", lambda: (200, {"success": True, "result": [{"results": None}]})),
                           ("success_string", lambda: (200, {"success": "true", "result": [{"results": []}]})),
                           ("dois_results", lambda: (200, {"success": True, "result": [{"results": []}, {"results": []}]})),
                           ("instrucao_em_falha", lambda: (200, {"success": True, "result": [{"results": [], "success": False}]})),
                           ("corpo_lista", lambda: (200, [])), ("corpo_null", lambda: (200, None)),
                           ("instrucao_success_string", lambda: (200, {"success": True, "result": [{"results": [], "success": "true"}]}))):
            with self.subTest(name):
                self.assertRefused(Paged([[contato("a@x.com")]], d1=resp), "lista de emails bloqueados")

    def test_d1_transport_error_refuses(self):
        def boom():
            raise urllib.error.URLError("sem rede")
        self.assertRefused(Paged([[contato("a@x.com")]], d1=boom), "não lida \\(URLError\\)")

    def test_d1_http_exception_refuses(self):
        def boom():
            raise http.client.IncompleteRead(b"x")
        self.assertRefused(Paged([[contato("a@x.com")]], d1=boom), "não lida \\(IncompleteRead\\)")

    def test_resend_contacts_failures_refuse(self):
        def boom(exc):
            def f(url):
                raise exc
            return f
        casos = {"lista": (lambda url: (200, [])), "null": (lambda url: (200, None)), "500_lista": (lambda url: (500, [])),
                 "IncompleteRead": boom(http.client.IncompleteRead(b"x")), "URLError": boom(urllib.error.URLError("x")),
                 "ValueError": boom(ValueError("json"))}
        for nome, resp in casos.items():
            with self.subTest(nome):
                self.assertRefused(Paged([[contato("a@x.com")]], contacts_resp=resp), "Resend")

    def test_cli_returns_controlled_error_on_malformed_d1_body(self):
        f, real_api = Paged([[contato("a@x.com")]], d1=lambda: (200, [])), N.Api
        env = {"RESEND_API_KEY": "re_test", "NEWSLETTER_SEGMENT_ID": SEG, "NEWSLETTER_TOPIC_ID": "top", **ENV_BLOQ}
        with tempfile.TemporaryDirectory() as lock, mock.patch.dict(os.environ, env, clear=False), \
                mock.patch.object(N, "DEFAULT_LOCK_DIR", lock), \
                mock.patch.object(N, "fetch_page", return_value=page("<p>Corpo.</p>")), \
                mock.patch.object(N, "Api", lambda cfg: real_api(cfg, f)), \
                mock.patch("sys.stderr", new=io.StringIO()) as err:
            self.assertEqual(N.main(["um-post"]), 1)
        self.assertIn("lista de emails bloqueados não lida", err.getvalue())
        self.assertNotIn("Traceback", err.getvalue())
        self.assertEqual(broadcasts_only(f.calls), [])

    def test_failure_message_after_a_write_does_not_claim_nothing_was_created(self):
        def boom(m, url, h, b):
            if m in ("POST", "PATCH"):
                raise http.client.RemoteDisconnected("caiu")
            return 200, {"object": "list", "has_more": False, "data": []}
        api = N.Api(CFG, boom)
        for m, path, body in (("POST", "/broadcasts", {"name": "x"}), ("PATCH", "/broadcasts/b1", {"name": "x"})):
            with self.subTest(m=m):
                with self.assertRaises(N.DraftError) as ctx:
                    api.request(m, path, body)
                self.assertNotIn("nada foi criado", str(ctx.exception))
                self.assertIn("confira no painel do Resend", str(ctx.exception))
        with self.assertRaisesRegex(N.DraftError, "nada foi criado"):
            N.Api(CFG, lambda *a: (_ for _ in ()).throw(OSError("x"))).request("GET", "/broadcasts")

    def test_malformed_body_message_depends_on_the_method(self):
        api = N.Api(CFG, lambda *a: (200, []))
        for m, path, body, esperado in (("GET", "/broadcasts", None, ": nada foi criado"),
                                        ("POST", "/broadcasts", {"name": "x"}, ": confira no painel do Resend"),
                                        ("PATCH", "/broadcasts/b1", {"name": "x"}, ": confira no painel do Resend")):
            with self.subTest(m=m):
                with self.assertRaises(N.DraftError) as ctx:
                    api.request(m, path, body)
                self.assertIn(f"fora do formato em {m} {path}{esperado}", str(ctx.exception))

    def test_cli_lock_follows_default_lock_dir(self):
        f, real_api = Paged([[contato("a@x.com")]], d1=lambda: (200, [])), N.Api
        env = {"RESEND_API_KEY": "re_test", "NEWSLETTER_SEGMENT_ID": SEG, "NEWSLETTER_TOPIC_ID": "top", **ENV_BLOQ}
        with tempfile.TemporaryDirectory() as lock, mock.patch.dict(os.environ, env, clear=False), \
                mock.patch.object(N, "DEFAULT_LOCK_DIR", lock), \
                mock.patch.object(N, "fetch_page", return_value=page("<p>Corpo.</p>")), \
                mock.patch.object(N, "Api", lambda cfg: real_api(cfg, f)), \
                mock.patch("sys.stderr", new=io.StringIO()):
            N.main(["um-post"])
            self.assertTrue(os.path.exists(os.path.join(lock, "um-post.lock")))

    def test_short_key_refuses_even_with_no_active_contact(self):
        cfg = N.Config(**{**CFG.__dict__, "bloqueio": {**CFG.bloqueio, "FORGET_HMAC_KEY": "k" * 31}})
        f = Paged([[contato("a@x.com", unsub=True)]])
        self.assertRefused(f, "curta demais", cfg=cfg)
        self.assertEqual(f.calls, [])  # recusa antes de qualquer leitura (D1 ou Resend)

    def test_d1_inner_success_true_or_absent_is_accepted(self):
        for inner in ({"results": [{"email_hmac": VETOR_BLOQ}], "success": True}, {"results": [{"email_hmac": VETOR_BLOQ}]}):
            with self.subTest(inner=inner):
                f = Paged([[contato("a@x.com")]], d1=lambda inner=inner: (200, {"success": True, "result": [inner]}))
                self.assertEqual(N.Api(CFG, f).bloqueados(), {VETOR_BLOQ})

    def test_segment_listing_failures_refuse(self):
        cases = {
            "sem_has_more": (lambda u: (200, {"data": [contato("a@x.com")]}), "contatos do segmento em formato inválido"),
            "data_nao_lista": (lambda u: (200, {"data": None, "has_more": False}), "contatos do segmento em formato inválido"),
            "sem_unsubscribed": (lambda u: (200, {"data": [{"id": "c", "email": "a@x.com"}], "has_more": False}), "contato do segmento em formato inválido"),
            "unsub_nao_bool": (lambda u: (200, {"data": [{"id": "c", "email": "a@x.com", "unsubscribed": "false"}], "has_more": False}),
                               "contato do segmento em formato inválido"),
            "sem_id": (lambda u: (200, {"data": [{"email": "a@x.com", "unsubscribed": False}], "has_more": False}), "contato do segmento em formato inválido"),
            "cursor_parado": (lambda u: (200, {"data": [contato("a@x.com", cid="mesmo")], "has_more": True}), "sem progresso"),
            "pagina_vazia_com_mais": (lambda u: (200, {"data": [], "has_more": True}), "sem progresso"),
            "http_500": (lambda u: (500, {"message": "erro"}), "Resend respondeu 500"),
        }
        for name, (resp, regex) in cases.items():
            with self.subTest(name):
                self.assertRefused(Paged([], contacts_resp=resp), regex)

    def test_contact_with_invalid_email_refuses(self):
        self.assertRefused(Paged([[contato("nao e email")]]), "fora do formato")

    def test_config_without_bloqueio_refuses_before_any_call(self):
        cfg = N.Config(api_key="re_teste", segment_id=SEG, topic_id=TOPIC)  # montado sem from_env
        def never(*a):
            raise AssertionError(f"transporte chamado: {a[:2]}")
        with self.assertRaisesRegex(N.DraftError, "sem configuração"):
            N.create_draft(N.Api(cfg, never), post(), cfg, lock_dir=tempfile.mkdtemp())

    def test_from_env_requires_each_bloqueio_variable_and_a_long_key(self):
        base = {"RESEND_API_KEY": "k", "NEWSLETTER_SEGMENT_ID": "s", "NEWSLETTER_TOPIC_ID": "t", **ENV_BLOQ}
        for k in N.BLOQUEIO_ENV:
            with self.subTest(k), self.assertRaisesRegex(N.DraftError, k):
                N.Config.from_env({**base, k: ""})
        with self.assertRaisesRegex(N.DraftError, "curta demais"):
            N.Config.from_env({**base, "FORGET_HMAC_KEY": "x" * 31})
        self.assertEqual(N.BLOQUEIO_ENV, ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "D1_DATABASE_ID", "FORGET_HMAC_KEY"))

    def test_cli_refuses_with_rc_1_and_creates_nothing(self):
        f, real_api = Paged([[contato("leitor@exemplo.com")]], blocked=[VETOR_BLOQ]), N.Api
        env = {"RESEND_API_KEY": "re_test", "NEWSLETTER_SEGMENT_ID": SEG, "NEWSLETTER_TOPIC_ID": "top", **ENV_BLOQ}
        with tempfile.TemporaryDirectory() as lock, mock.patch.dict(os.environ, env, clear=False), \
                mock.patch.object(N, "DEFAULT_LOCK_DIR", lock), \
                mock.patch.object(N, "fetch_page", return_value=page("<p>Corpo.</p>")), \
                mock.patch.object(N, "Api", lambda cfg: real_api(cfg, f)), \
                mock.patch("sys.stderr", new=io.StringIO()) as err:
            self.assertEqual(N.main(["um-post"]), 1)
        self.assertIn("lista de emails bloqueados", err.getvalue())
        self.assertNotIn("@", err.getvalue())
        self.assertEqual(broadcasts_only(f.calls), [])

    def test_contacts_route_allowlist_is_exact(self):
        def never(*a):
            raise AssertionError(f"transporte chamado: {a[:2]}")
        api = N.Api(CFG, never)
        for path in ("/contacts", "/contacts?segment_id=x&limit=100&after=y&unsubscribed=true", "/contacts?limit=100",
                     "/contacts/leitor@exemplo.com", "/contacts?segment_id=x/../&limit=100"):
            with self.subTest(path), self.assertRaisesRegex(N.DraftError, "chamada recusada"):
                api.request("GET", path)
        with self.assertRaisesRegex(N.DraftError, "chamada recusada"):
            api.request("PATCH", f"/contacts?segment_id={SEG}&limit=100")

if __name__ == "__main__":
    unittest.main()
