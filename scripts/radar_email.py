#!/usr/bin/env python3
"""Email de uma edição do AI Intelligence Radar aos inscritos (issue #261, corte 3b).

    python3 scripts/radar_email.py AAAA-MM-DD --previa DIR   # só gera email.html e email.txt em DIR (sem rede)
    python3 scripts/radar_email.py AAAA-MM-DD                # confere tudo e diz o que faria (só leituras)
    python3 scripts/radar_email.py AAAA-MM-DD --enviar       # confere e envia o broadcast (e a cópia, se preciso)

Roda na KVM, a partir do main atualizado, depois que a edição foi publicada no site. Formato do email: a opção A
aprovada pelo Gui em 09/12, com as cores e a fonte do site (faixa amarela, nome do radar e data, nome da edição como
título, abertura, top sinais numerados com link para a seção da página e a linha "O que fazer." do campo `acao` quando
ele existe, botão para a edição completa, contagem do método, rodapé com descadastro e privacidade). Cada passo falha
FECHADO: o primeiro problema para tudo com
EmailError (ou DraftError, da trava de bloqueados) e nada é enviado depois dele.

1. A edição passa pelas travas do gerador (build_radar.carregar: todas as edições). Dia fraco (sem sinais): não sai
   email, como diz a página Como funciona; a saída é `dia_fraco` sem nenhum acesso à rede.
2. Só no dia da edição, a partir das 07:00 (America/Sao_Paulo): antes disso espera; edição de outro dia não é enviada.
3. A página https://guifav.dev/radar/AAAA-MM-DD/ responde 200 nesse endereço, com o canonical da edição e cada sinal
   com a âncora e o título do JSON: o email só aponta para o que já está no ar.
4. Trava dos emails bloqueados igual à do newsletter_draft.py (issue #214): lê `email_bloqueado` do D1 e os contatos
   ativos do segmento no Resend; se a lista não puder ser lida, ou se algum contato ativo do segmento (um conjunto que
   contém os inscritos do Radar) ou o endereço da cópia estiver bloqueado, nada é enviado.
5. Um broadcast por edição, chamado `radar/AAAA-MM-DD`, preso ao tópico do Radar (`RADAR_TOPIC_ID`, padrão opt_out: só
   recebe quem se inscreveu). Já enviado, em fila ou agendado, com o detalhe confirmando tópico e segmento: nada muda
   (`ja_enviado`). Rascunho: é reescrito com o conteúdo de agora e enviado. Cancelado, status desconhecido ou dois com
   o mesmo nome: erro. O envio é em dois passos (cria o rascunho, depois envia), para uma queda no meio deixar um
   rascunho que a próxima execução envia.
6. Cópia ao Gui (`RADAR_COPIA`): se o endereço é contato ativo do segmento e inscrito no tópico, o próprio broadcast
   é a cópia. Senão, sai um email só para ele, marcado como cópia, com chave de idempotência por edição (o Resend
   descarta a repetição por 24 h).

Exclusão mútua por edição (flock) da primeira leitura ao envio. Todas as leituras (bloqueados, broadcasts, detalhe do
broadcast existente, tópicos da cópia) vêm antes da primeira escrita, e a janela do passo 2 é conferida de novo dentro
da trava e logo antes de cada envio (o broadcast e a cópia). A saída final é uma linha JSON com o status
(`enviado`, `ja_enviado`, `dia_fraco` ou, sem --enviar, `conferido`), o id do broadcast e o desfecho da cópia.
"""
from __future__ import annotations

import argparse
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
from datetime import datetime, time
from pathlib import Path
from zoneinfo import ZoneInfo

AQUI = Path(__file__).resolve().parent
sys.path.insert(0, str(AQUI))
sys.path.insert(0, str(AQUI.parent / "blog-src" / "scripts"))
import bloqueados_sync as BS  # noqa: E402  (normalize e HMAC iguais aos do sync e do Worker)
import build_radar as B  # noqa: E402
import newsletter_draft as ND  # noqa: E402  (trava dos bloqueados e contatos do segmento, issue #214)

RESEND = ND.RESEND
FUSO = ZoneInfo("America/Sao_Paulo")
HORA_ENVIO = time(7, 0)
TOP = "Top sinais"
CHAMADA = "Ler a edição completa"
ROTULO_ACAO = dict(B.ROTULOS)["o_que_fazer"]  # "O que fazer.", o mesmo rótulo da página
RODAPE = "Você recebe este email porque assinou o AI Intelligence Radar. Quer comentar? É só responder."
PRIVACIDADE = B.SITE + B.ASSINAR_PRIVACIDADE
DEFAULT_REPLY_TO = "contact@guifav.dev"
COPIA_ASSUNTO = "Cópia: "
COPIA_RODAPE = "Cópia da edição para o autor. Os inscritos recebem o broadcast {nome}."
UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
ID_RE = r"[A-Za-z0-9-]+"
ENV = ("RESEND_API_KEY", "NEWSLETTER_SEGMENT_ID", "RADAR_TOPIC_ID", "RADAR_FROM", "RADAR_COPIA")
JA_ENVIADO = {"sent", "queued", "scheduled"}
INSCRICAO = ("opt_in", "opt_out")
BROADCASTS_MAX_PAGES = 50
PAGINA_MAX = 4_000_000
RESPOSTA_MAX = 2_000_000
DEFAULT_LOCK_DIR = os.path.expanduser("~/.cache/guifav-radar-email")
AGENTE = "guifav-radar-email"


class EmailError(Exception):
    pass


# ---------------------------------------------------------------- email


def assunto(ed: dict) -> str:
    return f"{B.NOME}, {B.data_extenso(ed['data'])}"


def _link_sinal(ed: dict, s: dict) -> str:
    return f"{B.SITE}{B.url_edicao(ed)}#{s['ancora']}"


def _sem_crase(texto: str) -> str:
    return B.CODE_RE.sub(r"\1", texto)


# Identidade do guifav.dev (:root do site): cores, destaque amarelo e a fonte Inter com a pilha do sistema. O email é
# HTML de tabelas com estilo inline (Gmail, Outlook e Apple Mail ignoram CSS externo); o botão leva a cor também no
# bgcolor da célula, que o Outlook respeita.
COR_TEXTO, COR_SEC, COR_BORDA, COR_FUNDO, DESTAQUE = "#171717", "#525252", "#e5e5e5", "#fafafa", "#FFBE00"
COR_CORPO, COR_RODAPE = "#262626", "#737373"
FONTE = "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"
S_CODE = "font-family:Menlo,Consolas,monospace;font-size:0.88em;background:#f5f5f5;padding:1px 4px;border-radius:4px;"
# Código curto fica numa linha só (`--root-path`); o longo quebra em qualquer ponto para caber no celular, onde a coluna
# do sinal tem perto de 200 px (CLAUDE_CODE_RUNNER_FORWARDER_ORIGIN, 35 caracteres, edição de 08/12).
CODE_CURTO_MAX = 24
S_CELULA = f"font-family:{FONTE};color:{COR_TEXTO};overflow-wrap:break-word;word-wrap:break-word;word-break:break-word;"
S_ROTULO = (f"font-family:{FONTE};font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;")


def _inline_email(texto: str) -> str:
    """Como build_radar.inline (texto escapado, `código` em <code>), com o estilo do código inline no email."""
    out, last = [], 0
    for m in B.CODE_RE.finditer(texto):
        codigo = m.group(1)
        quebra = "white-space:nowrap;" if len(codigo) <= CODE_CURTO_MAX else "word-break:break-all;"
        out += [H.escape(texto[last:m.start()]), f'<code style="{S_CODE}{quebra}">{H.escape(codigo)}</code>']
        last = m.end()
    out.append(H.escape(texto[last:]))
    return "".join(out)


def contagem(ed: dict) -> str:
    """A linha do fim do email, com os números e as palavras da seção Fontes e método da página."""
    c, P = ed["metodo"]["contagem"], B.plural
    return (f"Nesta edição: {P(c['brutos'], 'item bruto', 'itens brutos')}, "
            f"{P(c['candidatos'], 'candidato avaliado', 'candidatos avaliados')}, "
            f"{P(c['publicados'], 'publicado', 'publicados')}.")


def _sinal_html(ed: dict, i: int, s: dict) -> str:
    e = H.escape
    borda = f"border-top:1px solid {COR_BORDA};" if i > 1 else ""
    acao = (f'<p style="margin:6px 0 0;font-size:15px;line-height:1.55;color:{COR_SEC};">'
            f'<strong style="color:{COR_TEXTO};">{e(ROTULO_ACAO)}</strong> {_inline_email(s["acao"])}</p>'
            if "acao" in s else "")
    return (f'<tr><td style="padding:16px 0;{borda}">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'
            '<td width="36" valign="top" style="width:36px;padding-top:1px;">'
            '<table role="presentation" cellpadding="0" cellspacing="0"><tr>'
            f'<td width="26" height="26" align="center" valign="middle" bgcolor="{DESTAQUE}" style="width:26px;'
            f'height:26px;line-height:26px;border-radius:13px;background:{DESTAQUE};font-family:{FONTE};font-size:13px;'
            f'font-weight:700;color:{COR_TEXTO};">{i}</td></tr></table></td>'
            f'<td valign="top" style="{S_CELULA}">'
            f'<a href="{e(_link_sinal(ed, s), quote=True)}" style="font-size:17px;line-height:1.4;font-weight:600;'
            f'color:{COR_TEXTO};text-decoration:none;">{_inline_email(s["titulo"])}</a>{acao}'
            "</td></tr></table></td></tr>")


def render(ed: dict, copia: bool = False) -> tuple[str, str]:
    """(html, texto) do email da edição. Com copia=True, o rodapé de descadastro dá lugar à nota de cópia."""
    e = H.escape
    titulo = assunto(ed)
    data = B.data_extenso(ed["data"])
    url = B.SITE + B.url_edicao(ed)
    nome = f"radar/{ed['data']}"
    a_rodape = f"color:{COR_RODAPE};text-decoration:underline;"
    if copia:
        rodape_html = e(COPIA_RODAPE.format(nome=nome))
        rodape_txt = COPIA_RODAPE.format(nome=nome)
    else:
        rodape_html = (e(RODAPE) + f'<br><a href="{{{{{{RESEND_UNSUBSCRIBE_URL}}}}}}" style="{a_rodape}">Sair da lista</a>'
                       f' &middot; <a href="{e(PRIVACIDADE, quote=True)}" style="{a_rodape}">Privacidade</a>')
        rodape_txt = RODAPE + "\nSair da lista: {{{RESEND_UNSUBSCRIBE_URL}}}\nPrivacidade: " + PRIVACIDADE
    linha = f'<tr><td style="padding:{{}};{S_CELULA}">'
    sinais = "".join(_sinal_html(ed, i, s) for i, s in enumerate(ed["sinais"], 1))
    html = (
        '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        '<meta name="color-scheme" content="light only">'
        f'<title>{e(titulo)}</title></head><body style="margin:0;padding:0;background:{COR_FUNDO};">'
        f'<div style="display:none;max-height:0;overflow:hidden;opacity:0;">{e(ed["resumo"])}</div>'
        f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:{COR_FUNDO};"><tr>'
        '<td align="center" style="padding:24px 12px;">'
        '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;'
        f'background:#ffffff;border:1px solid {COR_BORDA};border-radius:12px;overflow:hidden;">'
        f'<tr><td height="4" bgcolor="{DESTAQUE}" style="height:4px;line-height:4px;font-size:0;background:{DESTAQUE};">'
        "&nbsp;</td></tr>"
        + linha.format("24px 28px 0")
        + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>'
        f'<td style="{S_ROTULO}color:{COR_TEXTO};">{e(B.NOME)}</td>'
        f'<td align="right" style="font-family:{FONTE};font-size:13px;color:{COR_SEC};">{e(data)}</td>'
        "</tr></table></td></tr>"
        + linha.format("18px 28px 0")
        + f'<h1 style="margin:0;font-family:{FONTE};font-size:28px;line-height:1.2;font-weight:700;'
        f'letter-spacing:-.01em;color:{COR_TEXTO};">{e(ed["nome"])}</h1>'
        f'<p style="margin:16px 0 0;font-size:16px;line-height:1.65;color:{COR_CORPO};">{_inline_email(ed["abertura"])}</p>'
        "</td></tr>"
        + linha.format("26px 28px 0")
        + f'<p style="margin:0 0 4px;{S_ROTULO}color:{COR_SEC};">{e(TOP)}</p>'
        f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0">{sinais}</table></td></tr>'
        + linha.format("8px 28px 26px")
        + '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 4px;"><tr>'
        f'<td bgcolor="{DESTAQUE}" style="border-radius:8px;background:{DESTAQUE};">'
        f'<a href="{e(url, quote=True)}" style="display:inline-block;padding:13px 22px;font-family:{FONTE};'
        f'font-size:16px;font-weight:600;color:{COR_TEXTO};text-decoration:none;border-radius:8px;">{e(CHAMADA)}</a>'
        "</td></tr></table>"
        f'<p style="margin:14px 0 0;font-size:13px;line-height:1.5;color:{COR_RODAPE};">{e(contagem(ed))}</p>'
        "</td></tr>"
        f'<tr><td style="padding:20px 28px 28px;border-top:1px solid {COR_BORDA};font-family:{FONTE};'
        f'font-size:13px;line-height:1.55;color:{COR_RODAPE};">{rodape_html}</td></tr>'
        "</table></td></tr></table></body></html>"
    )
    linhas = [titulo, ed["nome"], "", _sem_crase(ed["abertura"]), "", TOP]
    for i, s in enumerate(ed["sinais"], 1):
        linhas.append(f"{i}. {_sem_crase(s['titulo'])}")
        if "acao" in s:
            linhas.append(f"   {ROTULO_ACAO} {_sem_crase(s['acao'])}")
        linhas.append(f"   {_link_sinal(ed, s)}")
    linhas += ["", f"{CHAMADA}: {url}", contagem(ed), "", rodape_txt]
    texto = "\n".join(linhas) + "\n"
    limite = ND.GMAIL_CLIP_BYTES - ND.SIZE_MARGIN
    if len(html.encode("utf-8")) >= limite:
        raise EmailError(f"email com {len(html.encode('utf-8'))} bytes, acima do limite em que o Gmail corta")
    return html, texto


# ---------------------------------------------------------------- edição e página


def edicao(d: str, dados: Path) -> dict:
    if not B.DATA_RE.fullmatch(d):
        raise EmailError(f"data inválida {d!r}")
    try:
        eds = B.carregar(dados)
    except (B.BuildError, OSError, UnicodeDecodeError, RecursionError) as e:
        raise EmailError(f"travas do gerador: {e}") from e
    achadas = [ed for ed in eds if ed["data"] == d]
    if not achadas:
        raise EmailError(f"dados/radar/{d}.json não existe")
    return achadas[0]


def janela(d: str, agora: datetime) -> None:
    local = agora.astimezone(FUSO)
    if local.date().isoformat() != d:
        raise EmailError(f"a edição de {d} não é de hoje ({local.date().isoformat()} em Brasília): o email não sai "
                         "atrasado nem adiantado")
    if local.time() < HORA_ENVIO:
        raise EmailError(f"antes das {HORA_ENVIO:%H:%M} de {d} em Brasília: o email sai a partir desse horário")


def baixar_pagina(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": AGENTE, "Cache-Control": "no-cache"})
    try:
        with _abrir(req) as r:
            if r.status != 200 or r.geturl() != url:
                raise EmailError(f"{url} respondeu {r.status} em {r.geturl()}")
            corpo = r.read(PAGINA_MAX + 1)
            if len(corpo) > PAGINA_MAX:
                raise EmailError(f"{url} passa de {PAGINA_MAX} bytes: a página não foi conferida inteira")
            if getattr(r, "length", None):
                raise EmailError(f"{url} veio incompleta ({r.length} bytes faltando)")
            return corpo.decode("utf-8")
    except urllib.error.HTTPError as e:
        e.close()
        raise EmailError(f"{url} respondeu {e.code}: a edição precisa estar no ar antes do email") from None
    except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError) as e:
        raise EmailError(f"{url} sem resposta ({type(e).__name__})") from None


def _todos(el, pred) -> list:
    out = []
    for c in el.children:
        if not isinstance(c, str):
            if pred(c):
                out.append(c)
            out += _todos(c, pred)
    return out


def _igual(a: str, b: str) -> bool:
    return " ".join(a.split()) == " ".join(b.split())


def conferir_pagina(ed: dict, pagina: str) -> None:
    """A página no ar é a desta edição: canonical, a abertura, e os sinais (quantos e, cada bloco `sinal`, na ordem, com
    a âncora e o título do JSON). O email copia a abertura e os títulos: o que ele diz já tem de estar no ar."""
    url = B.SITE + B.url_edicao(ed)
    try:
        _conferir_arvore(ed, url, ND.parse_html(pagina))
    except RecursionError:
        raise EmailError(f"{url}: HTML aninhado demais para conferir") from None


def _conferir_arvore(ed: dict, url: str, raiz) -> None:
    canons = _todos(raiz, lambda el: el.tag == "link" and el.attrs.get("rel") == "canonical")
    hrefs = [c.attrs.get("href") for c in canons]
    if hrefs != [url]:
        raise EmailError(f"{url}: a página no ar não é a edição (canonical {hrefs or None})")
    descr = _todos(raiz, lambda el: el.tag == "meta" and el.attrs.get("name") == "description")
    if len(descr) != 1 or descr[0].attrs.get("content") != ed["resumo"]:
        raise EmailError(f"{url}: o resumo no ar não é o do JSON; espere o deploy")
    leads = _todos(raiz, lambda el: el.tag == "p" and el.attrs.get("class") == "lead")
    if len(leads) != 1 or not _igual(leads[0].text(), _sem_crase(ed["abertura"])):
        raise EmailError(f"{url}: a abertura no ar não é a do JSON; espere o deploy")
    blocos = _todos(raiz, lambda el: el.tag == "div" and el.attrs.get("class") == "sinal")
    if len(blocos) != len(ed["sinais"]):
        raise EmailError(f"{url}: {len(blocos)} sinais no ar, {len(ed['sinais'])} no JSON; espere o deploy")
    for i, (s, bloco) in enumerate(zip(ed["sinais"], blocos), 1):
        h3 = bloco.attrs.get("id") == s["ancora"] and ND.find(bloco, lambda el: el.tag == "h3")
        esperado = f"{i}. {_sem_crase(s['titulo'])}"
        if not h3 or not _igual(h3.text(), esperado):
            raise EmailError(f"{url}: o sinal {i} ({s['ancora']}) no ar não é o do JSON; espere o deploy")


# ---------------------------------------------------------------- Resend


@dataclass
class Config:
    api_key: str
    segment_id: str
    topic_id: str
    sender: str
    copia: str
    reply_to: str = DEFAULT_REPLY_TO
    bloqueio: dict = field(default_factory=dict)

    @classmethod
    def from_env(cls, env) -> "Config":
        faltam = [k for k in ENV + ND.BLOQUEIO_ENV if not env.get(k, "").strip()]
        if faltam:
            raise EmailError("faltam no ambiente: " + ", ".join(faltam))
        seg, topic = env["NEWSLETTER_SEGMENT_ID"].strip(), env["RADAR_TOPIC_ID"].strip()
        if not UUID_RE.fullmatch(seg) or not UUID_RE.fullmatch(topic):
            raise EmailError("NEWSLETTER_SEGMENT_ID e RADAR_TOPIC_ID precisam ser UUIDs")
        sender = env["RADAR_FROM"].strip()
        if not ND.SENDER_RE.fullmatch(sender):
            raise EmailError(f"o remetente precisa ser um único endereço de {ND.SENDER_DOMAIN}: {sender!r}")
        copia = BS.normalize(env["RADAR_COPIA"])
        reply = BS.normalize(env.get("RADAR_REPLY_TO", DEFAULT_REPLY_TO))
        if copia is None or reply is None:
            raise EmailError("RADAR_COPIA e RADAR_REPLY_TO precisam ser um endereço de email")
        bloqueio = {k: env[k] if k == "FORGET_HMAC_KEY" else env[k].strip() for k in ND.BLOQUEIO_ENV}
        if len(bloqueio["FORGET_HMAC_KEY"]) < BS.MIN_KEY:
            raise EmailError(f"FORGET_HMAC_KEY curta demais (mínimo {BS.MIN_KEY} caracteres)")
        return cls(env["RESEND_API_KEY"].strip(), seg, topic, sender, copia, reply, bloqueio)


class _SemRedirecionar(urllib.request.HTTPRedirectHandler):
    """Um 3xx não é seguido: chega como HTTPError e vira erro (um POST redirecionado viraria GET e confirmaria nada)."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _abrir(req):
    return urllib.request.build_opener(_SemRedirecionar).open(req, timeout=60)


def _transporte(method, url, headers, body):
    req = urllib.request.Request(url, data=body.encode("utf-8") if body else None, method=method, headers=headers)
    try:
        with _abrir(req) as r:
            corpo = r.read(RESPOSTA_MAX + 1)
            if len(corpo) > RESPOSTA_MAX or getattr(r, "length", None):
                raise ValueError("resposta maior que o limite ou mais curta que o Content-Length")
            try:
                return r.status, json.loads(corpo or b"{}")
            except RecursionError:
                raise ValueError("JSON aninhado demais") from None
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read(200_000) or b"{}")
        except (ValueError, RecursionError):
            return e.code, {}
        finally:
            e.close()


class Api(ND.Api):
    """Só as chamadas do email do Radar. Excluir, cancelar ou mexer em contato e tópico é recusado aqui."""

    ALLOWED = {("GET", rf"/broadcasts\?limit=100(?:&after={ID_RE})?"), ("GET", rf"/broadcasts/{ID_RE}"),
               ("POST", r"/broadcasts"), ("PATCH", rf"/broadcasts/{ID_RE}"), ("POST", rf"/broadcasts/{ID_RE}/send"),
               ("GET", rf"/contacts\?segment_id={ID_RE}&limit=100(?:&after={ID_RE})?"),
               ("GET", r"/contacts/(?:[A-Za-z0-9._~+-]|%(?!2F)[0-9A-F]{2})+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/topics"),
               ("POST", r"/emails")}

    def __init__(self, cfg: Config, transport=_transporte):
        super().__init__(cfg, transport)

    def _chamar(self, method: str, path: str, body: dict | None, chave: str) -> tuple[int, object]:
        if not any(m == method and re.fullmatch(p, path) for m, p in self.ALLOWED):
            raise EmailError(f"chamada recusada: {method} {path}")
        if body is not None and "scheduled_at" in body:
            raise EmailError("chamada recusada: agendamento")
        if body is not None and "send" in body:
            raise EmailError("chamada recusada: o broadcast nasce rascunho e só é enviado pela rota /send")
        headers = {"Authorization": f"Bearer {self.cfg.api_key}", "Content-Type": "application/json",
                   "User-Agent": AGENTE}
        if chave:
            headers["Idempotency-Key"] = chave
        try:
            return self.transport(method, RESEND + path, headers, json.dumps(body) if body is not None else None)
        except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError, RecursionError) as e:
            raise EmailError(f"Resend sem resposta em {method} {path} ({type(e).__name__}){_desfecho(method)}") from None

    def request(self, method: str, path: str, body: dict | None = None, *, chave: str = "") -> dict:
        status, data = self._chamar(method, path, body, chave)
        if not isinstance(data, dict):
            raise EmailError(f"Resend respondeu {status} fora do formato em {method} {path}{_desfecho(method)}")
        if not (status == 200 if method == "GET" else 200 <= status < 300):  # leitura parcial (206) ou adiada (202) não serve
            msg = data.get("message") or data.get("name")
            raise EmailError(f"Resend respondeu {status} em {method} {path}: {msg}{_desfecho(method)}")
        return data

    def broadcasts(self) -> list[dict]:
        out, after, vistos = [], "", set()
        for _ in range(BROADCASTS_MAX_PAGES):
            data = self.request("GET", "/broadcasts?limit=100" + (f"&after={after}" if after else ""))
            page = data.get("data")
            if not isinstance(page, list) or not isinstance(data.get("has_more"), bool):
                raise EmailError("lista de broadcasts em formato inválido: nada foi enviado")
            for b in page:
                if (not isinstance(b, dict) or not isinstance(b.get("id"), str) or not re.fullmatch(ID_RE, b["id"])
                        or "name" not in b or not isinstance(b["name"], (str, type(None)))):
                    raise EmailError("broadcast em formato inválido na lista: nada foi enviado")
                if b["id"] in vistos:
                    raise EmailError("broadcast repetido na paginação: nada foi enviado")
                vistos.add(b["id"])
            out += page
            if not data["has_more"]:
                return out
            if not page:
                raise EmailError("paginação dos broadcasts sem progresso: nada foi enviado")
            after = page[-1]["id"]
        raise EmailError("paginação sem fim nos broadcasts: nada foi enviado")

    def segment_active(self) -> list[str]:
        """Emails dos contatos ativos do segmento, com paginação completa: id repetido (na página ou entre páginas)
        ou email repetido barra, para uma resposta inconsistente não esconder um contato bloqueado."""
        out, after, vistos, emails = [], "", set(), set()
        for _ in range(ND.CONTACTS_MAX_PAGES):
            q = f"/contacts?segment_id={self.cfg.segment_id}&limit=100" + (f"&after={after}" if after else "")
            data = self.request("GET", q)
            page = data.get("data")
            if not isinstance(page, list) or not isinstance(data.get("has_more"), bool):
                raise EmailError("contatos do segmento em formato inválido: nada foi enviado")
            for c in page:
                if (not isinstance(c, dict) or not isinstance(c.get("id"), str) or not re.fullmatch(ID_RE, c["id"])
                        or not isinstance(c.get("email"), str) or not isinstance(c.get("unsubscribed"), bool)):
                    raise EmailError("contato do segmento em formato inválido: nada foi enviado")
                if c["id"] in vistos or c["email"].lower() in emails:
                    raise EmailError("contato repetido na paginação do segmento: nada foi enviado")
                vistos.add(c["id"])
                emails.add(c["email"].lower())
                if not c["unsubscribed"]:
                    out.append(c["email"])
            if not data["has_more"]:
                return out
            if not page:
                raise EmailError("paginação dos contatos do segmento sem progresso: nada foi enviado")
            after = page[-1]["id"]
        raise EmailError("paginação sem fim nos contatos do segmento: nada foi enviado")

    def inscrito(self, email: str, topic_id: str) -> bool:
        """Se o contato `email`, que a listagem do segmento acabou de dar como ativo, está em opt_in no tópico."""
        path = f"/contacts/{urllib.parse.quote(email, safe='@')}/topics"
        status, data = self._chamar("GET", path, None, "")
        if status != 200 or not isinstance(data, dict):  # 404 também: a cópia acabou de aparecer ativa no segmento
            raise EmailError(f"Resend respondeu {status} em GET {path}: nada foi enviado")
        topicos = data.get("data")
        if (not isinstance(topicos, list) or data.get("has_more") is not False
                or not all(isinstance(t, dict) and isinstance(t.get("id"), str) and t.get("subscription") in INSCRICAO
                           for t in topicos)):
            raise EmailError("tópicos do contato da cópia em formato inválido: nada foi enviado")
        if len({t["id"] for t in topicos}) != len(topicos):
            raise EmailError("tópico repetido na resposta do contato da cópia: nada foi enviado")
        return any(t["id"] == topic_id and t["subscription"] == "opt_in" for t in topicos)


def _desfecho(method: str) -> str:
    """Num GET nada foi escrito; num POST/PATCH que caiu no meio, o Resend pode ter gravado antes da queda."""
    return "" if method == "GET" else "; confira no painel do Resend o broadcast e a cópia desta edição"


def trava_bloqueados(api: Api, cfg: Config) -> set[str]:
    """Os contatos ativos do segmento (normalizados), depois de conferir que nenhum deles nem a cópia está bloqueado."""
    bloqueados = api.bloqueados()
    norm = {BS.normalize(e) for e in api.segment_active()}
    if None in norm:
        raise EmailError("contato do segmento com email fora do formato: nada foi enviado")
    try:
        hits = sum(BS.bloqueado_hmac(n, cfg.bloqueio["FORGET_HMAC_KEY"]) in bloqueados for n in norm | {cfg.copia})
    except BS.SyncError as err:
        raise EmailError(f"trava dos emails bloqueados: {err}") from None
    if hits:
        raise EmailError(f"{hits} endereço(s) do segmento ou da cópia na lista de emails bloqueados: nada foi enviado. "
                         "Rode o bloqueados_sync.py --apply (descadastra no Resend) e tente de novo")
    return norm


@contextlib.contextmanager
def trava_edicao(lock_dir: str, d: str):
    os.makedirs(lock_dir, exist_ok=True)
    with open(os.path.join(lock_dir, f"{d}.lock"), "w") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(f, fcntl.LOCK_UN)


def _conferir_detalhe(api: Api, cfg: Config, bid: str, nome: str, estados: set[str]) -> str:
    """O broadcast `bid` é o desta edição, no tópico e no segmento do Radar, num dos `estados`. Devolve o status."""
    d = api.request("GET", f"/broadcasts/{bid}")
    if (d.get("id") != bid or d.get("name") != nome or not isinstance(d.get("status"), str) or d["status"] not in estados or d.get("topic_id") != cfg.topic_id
            or d.get("segment_id") != cfg.segment_id):
        raise EmailError(f"{nome} ({bid}) não está no tópico e no segmento do Radar com status esperado "
                         f"({d.get('status')!r}): nada foi enviado")
    return d["status"]


def enviar(ed: dict, cfg: Config, api: Api, *, enviar_de_fato: bool, relogio, lock_dir: str | None = None) -> dict:
    """Broadcast e cópia de uma edição já conferida (passos 4 a 6 do topo do arquivo). Todas as leituras vêm antes da
    primeira escrita, e a janela do dia é conferida de novo com `relogio()` logo antes de cada envio."""
    html, texto = render(ed)
    nome = f"radar/{ed['data']}"
    with trava_edicao(lock_dir or DEFAULT_LOCK_DIR, ed["data"]):
        janela(ed["data"], relogio())
        ativos = trava_bloqueados(api, cfg)
        mesmos = [b for b in api.broadcasts() if b["name"] == nome]
        if len(mesmos) > 1:
            raise EmailError(f"{len(mesmos)} broadcasts chamados {nome}: resolva no painel do Resend")
        if mesmos and (not isinstance(mesmos[0].get("status"), str) or mesmos[0]["status"] not in JA_ENVIADO | {"draft"}):
            raise EmailError(f"{nome} existe com status {mesmos[0].get('status')!r} ({mesmos[0]['id']}): nada foi enviado")
        copia_no_broadcast = cfg.copia in ativos and api.inscrito(cfg.copia, cfg.topic_id)
        out = {"data": ed["data"], "broadcast": mesmos[0]["id"] if mesmos else None}
        conteudo = {"topic_id": cfg.topic_id, "from": cfg.sender, "reply_to": cfg.reply_to,
                    "subject": assunto(ed), "html": html, "text": texto}
        if mesmos and mesmos[0]["status"] in JA_ENVIADO:
            st = _conferir_detalhe(api, cfg, mesmos[0]["id"], nome, JA_ENVIADO)
            out.update(status="ja_enviado", broadcast_status=st)
        else:
            if mesmos:
                _conferir_detalhe(api, cfg, mesmos[0]["id"], nome, {"draft"})
            if not enviar_de_fato:
                out["status"] = "conferido"
                out["faria"] = "reescrever o rascunho e enviar" if mesmos else "criar o broadcast e enviar"
            else:
                if mesmos:
                    bid = mesmos[0]["id"]
                    if api.request("PATCH", f"/broadcasts/{bid}", conteudo).get("id") != bid:
                        raise EmailError(f"Resend não confirmou a reescrita de {nome} ({bid}): nada foi enviado")
                else:
                    r = api.request("POST", "/broadcasts", {"segment_id": cfg.segment_id, "name": nome, **conteudo})
                    bid = r.get("id")
                    if not isinstance(bid, str) or not re.fullmatch(ID_RE, bid):
                        raise EmailError(f"Resend criou {nome} sem id legível: confira no painel antes de rodar de novo")
                _conferir_detalhe(api, cfg, bid, nome, {"draft"})
                janela(ed["data"], relogio())
                if api.request("POST", f"/broadcasts/{bid}/send", {}).get("id") != bid:
                    raise EmailError(f"Resend aceitou o envio de {nome} ({bid}) sem confirmar o id: a cópia não saiu; "
                                     "confira no painel do Resend se o broadcast foi enviado")
                out.update(status="enviado", broadcast=bid)
        if copia_no_broadcast:
            out["copia"] = "no_broadcast"
        elif not enviar_de_fato:
            out["copia"] = "sairia_a_parte"
        else:
            c_html, c_texto = render(ed, copia=True)
            janela(ed["data"], relogio())
            r = api.request("POST", "/emails", {"from": cfg.sender, "to": [cfg.copia], "reply_to": cfg.reply_to,
                                                "subject": COPIA_ASSUNTO + assunto(ed), "html": c_html, "text": c_texto,
                                                "tags": [{"name": "tipo", "value": "copia_radar"}]},
                            chave=f"radar-copia-{ed['data']}")
            if not isinstance(r.get("id"), str) or not re.fullmatch(ID_RE, r["id"]):
                raise EmailError("Resend aceitou a cópia sem devolver o id: confira no painel do Resend se ela saiu")
            out["copia"] = "enviada"
            out["copia_id"] = r["id"]
    return out


# ---------------------------------------------------------------- CLI


def main(argv=None, *, dados: Path | None = None, agora: datetime | None = None, api_factory=Api,
         pagina=baixar_pagina, env=None) -> int:
    ap = argparse.ArgumentParser(description="Email de uma edição do AI Intelligence Radar aos inscritos.")
    ap.add_argument("data")
    modo = ap.add_mutually_exclusive_group()
    modo.add_argument("--enviar", action="store_true", help="envia o broadcast (e a cópia, se preciso)")
    modo.add_argument("--previa", metavar="DIR", help="só grava email.html e email.txt em DIR, sem rede")
    a = ap.parse_args(argv)
    try:
        ed = edicao(a.data, dados or B.DADOS)
        if a.previa is not None:
            if not a.previa.strip():
                raise EmailError("--previa precisa de um diretório")
            if not ed["sinais"]:
                raise EmailError(f"a edição de {a.data} não tem sinais (dia fraco): não sai email")
            html, texto = render(ed)
            os.makedirs(a.previa, exist_ok=True)
            for n, c in (("email.html", html), ("email.txt", texto)):
                Path(a.previa, n).write_text(c, encoding="utf-8")
            print(f"radar_email: prévia de {a.data} em {a.previa} ({len(html.encode('utf-8'))} bytes de HTML)")
            return 0
        if not ed["sinais"]:
            print(json.dumps({"data": a.data, "status": "dia_fraco"}, ensure_ascii=False))
            return 0
        relogio = (lambda: agora) if agora is not None else (lambda: datetime.now(FUSO))
        janela(a.data, relogio())
        render(ed)  # tamanho e formato antes da rede
        conferir_pagina(ed, pagina(B.SITE + B.url_edicao(ed)))
        cfg = Config.from_env(os.environ if env is None else env)
        print(json.dumps(enviar(ed, cfg, api_factory(cfg), enviar_de_fato=a.enviar, relogio=relogio), ensure_ascii=False))
        return 0
    except (EmailError, ND.DraftError) as e:
        print(f"radar_email: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
