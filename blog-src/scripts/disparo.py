"""Disparo manual de email a partir do Twenty: segmento e rascunho no Resend (issue #214, corte 2). Nunca envia.

O Gui monta o disparo no CRM: cria um registro em "Disparos" com o link do Google Doc do texto (primeira linha
"Assunto: ..."; logo abaixo dela, opcional, uma linha "Pre-header: ..." com a prévia que o leitor de email mostra ao
lado do assunto, numa linha só, até 200 caracteres, que não aparece no corpo; sem ela, a prévia é o primeiro trecho do
texto com mais de 40 caracteres), seleciona Pessoas na tabela de People e usa o botão "Adicionar ao disparo" (cria as ligações em
"Destinatários"). Este script, rodado na KVM para um disparo:

1. lê o disparo, todas as ligações dele com a Pessoa de cada uma (`depth=1`) e o texto do Google Doc;
2. separa quem não recebe, com uma contagem por motivo: Pessoa fora do CRM ou na lixeira (`pessoa_ausente`), Pessoa
   com o campo Bloqueado marcado ou com o email na cópia do D1 que as travas usam (`bloqueado`), sem email principal
   (`sem_email`), email fora do formato do Worker ou na lista de supressão do Resend (`invalido`), contato descadastrado
   da conta ou do tópico Expert Insights no Resend (`descadastrado`), email repetido entre Pessoas (`repetido`);
3. com --apply: cria (ou reaproveita) no Resend o segmento `disparo/<id do disparo>`, cria o contato de quem ainda não
   existe no Resend, deixa no segmento exatamente quem recebe, relê o segmento e confere de novo a lista de bloqueados,
   cria ou atualiza o rascunho do broadcast `disparo/<id>` no tópico Expert Insights e grava no disparo as contagens,
   os ids, o resultado e o estado "Rascunho criado".

Garantias:
- toda leitura (Twenty, Google Doc, D1, Resend) termina antes da primeira escrita; leitura incompleta ou fora do formato
  interrompe sem gravar nada;
- o rascunho só é criado ou atualizado depois de o segmento relido bater exatamente com quem recebe e de nenhum
  contato ativo dele estar na lista de bloqueados do D1;
- nunca envia: as rotas de envio, de email avulso e de exclusão de contato ou segmento ficam fora da lista de chamadas;
  o clique de envio é do Gui no painel do Resend;
- broadcast do disparo que já saiu (status diferente de rascunho) não é tocado: o disparo passa a "Enviado";
- rodar de novo é idempotente: o mesmo segmento e o mesmo rascunho, acertados para a lista atual;
- com --apply, uma falha depois da primeira escrita é gravada em "Resultado" do disparo (o que deu errado e que rodar
  de novo completa);
- a saída tem só contagens, nunca emails; lock próprio (DISPARO_LOCK, padrão /tmp/guifav-disparo.lock).

Só para disparos manuais do Gui. Não substitui o envio da newsletter (newsletter_draft.py).

    TWENTY_API_KEY=... TWENTY_LOCAL_URL=http://127.0.0.1:3100 RESEND_API_KEY=... NEWSLETTER_TOPIC_ID=... \\
    CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... D1_DATABASE_ID=... FORGET_HMAC_KEY=... \\
    GOOGLE_OAUTH_FILE=/caminho/google-drive-oauth.json python3 blog-src/scripts/disparo.py <id ou nome> [--apply] [--out DIR]
"""
from __future__ import annotations

import argparse
import datetime
import fcntl
import html as H
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bloqueados_sync as B  # noqa: E402
import newsletter_draft as N  # noqa: E402
import twenty_sync as TS  # noqa: E402

SyncError = TS.SyncError

NOME_PREFIXO = "disparo/"  # nome do segmento e do broadcast no Resend: disparo/<id do disparo no Twenty>
ESTADOS = {"MONTANDO", "RASCUNHO_CRIADO", "ENVIADO"}
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
RESEND_ID = re.compile(r"[A-Za-z0-9-]+")  # o mesmo padrão das rotas permitidas


def _rid(v) -> bool:
    """Id do Resend que cabe nas rotas permitidas; conferido na leitura, antes de qualquer escrita."""
    return isinstance(v, str) and RESEND_ID.fullmatch(v) is not None
DOC_RE = re.compile(r"https://docs\.google\.com/document/d/([A-Za-z0-9_-]{20,})(?:/[^?#\s]*)?(?:[?#]\S*)?")
ASSUNTO_RE = re.compile(r"Assunto:[ \t\u00a0]*(\S[^\r\n]*)")
# #275: rótulo da linha opcional de pre-header (Pre-header, Preheader, Pré-header, Pre header; sem diferença de
# maiúsculas, com ou sem espaço antes dos dois pontos). PREHEADER_LINHA acha o rótulo no começo de QUALQUER linha de
# um bloco (depois de <br> também, e com quebra dentro do rótulo), para que ele nunca saia visível no email.
_ROTULO = r"pr[eé][\s-]*header\s*:"
PREHEADER_RE = re.compile(_ROTULO, re.I)
PREHEADER_LINHA = re.compile(r"(?:^|[\r\n])\s*" + _ROTULO, re.I)
PREHEADER_FORA = ('a linha "Pre-header: ..." precisa vir logo abaixo da linha do Assunto, uma vez só, antes do texto '
                  'do email; apague ou mova a linha no documento')
DEFAULT_FROM = N.DEFAULT_FROM
FOOTER = "Você recebe este email de Guilherme Favaron. Quer comentar? É só responder."
RESEND = "https://api.resend.com"
RESEND_GAP_S = B.RESEND_GAP_S
RESEND_ATTEMPTS = B.RESEND_ATTEMPTS
RESEND_RETRY_S = B.RESEND_RETRY_S
RESEND_PAGE = 100
RESEND_MAX_PAGES = 200
LOCK_DEFAULT = "/tmp/guifav-disparo.lock"
GOOGLE_TOKEN = "https://oauth2.googleapis.com/token"
DRIVE_EXPORT = "https://www.googleapis.com/drive/v3/files/{id}/export?mimeType=text/html"
MOTIVOS = ("pessoa_ausente", "bloqueado", "sem_email", "invalido", "descadastrado", "repetido")
TRANSPORT_ERRORS = (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError, ValueError)


# ---------------------------------------------------------------- Twenty

def ler_disparo(c: TS.Clients, ref: str) -> dict:
    """O disparo pelo id ou pelo nome exato (um só, fora da lixeira), com os campos que o script usa validados."""
    if UUID.fullmatch(ref):
        data = c.twenty("GET", f"/rest/disparos/{ref}", op="ler disparo")
        d = (data.get("data") or {}).get("disparo") if isinstance(data.get("data"), dict) else None
        if not isinstance(d, dict) or d.get("id") != ref:
            raise SyncError("disparo não encontrado")
    else:
        achados = B._paged(c, "disparos", f'name[eq]:"{ref}"', "disparos")
        if len(achados) != 1:
            raise SyncError(f"{len(achados)} disparos com esse nome: use o id")
        d = achados[0]
        if d.get("name") != ref:
            raise SyncError("o Twenty devolveu um disparo com outro nome")
    if "deletedAt" not in d or d["deletedAt"] is not None:
        raise SyncError("disparo na lixeira ou fora do formato")
    if not isinstance(d.get("id"), str) or not UUID.fullmatch(d["id"]) or not isinstance(d.get("name"), str):
        raise SyncError("disparo fora do formato")
    if d.get("estado") not in ESTADOS:
        raise SyncError("Estado vazio ou desconhecido no disparo: escolha Montando no CRM")
    doc = d.get("documento")
    url = doc.get("primaryLinkUrl") if isinstance(doc, dict) else None
    m = DOC_RE.fullmatch(url.strip()) if isinstance(url, str) else None
    if not m:
        raise SyncError("Documento do disparo vazio ou não é um Google Doc: cole o link do documento no CRM")
    for k in ("resendSegmentoId", "resendRascunhoId", "resultado"):
        if d.get(k) is not None and not isinstance(d.get(k), str):
            raise SyncError("disparo fora do formato")
    return {"id": d["id"], "nome": d["name"].strip(), "estado": d["estado"], "doc_id": m.group(1),
            "resultado": (d.get("resultado") or "").strip()}


def ler_destinatarios(c: TS.Clients, disparo_id: str) -> list[dict]:
    """Uma entrada por ligação: {pessoa_id, pessoa (registro ou None)}. Toda a lista, ou erro."""
    out = []
    for rec in B._paged(c, "destinatariosDisparo", f"disparoId[eq]:{disparo_id}", "destinatários", extra="&depth=1"):
        pid = rec.get("pessoaId")
        if (rec.get("disparoId") != disparo_id or "pessoaId" not in rec or not (pid is None or _rid(pid))
                or "deletedAt" not in rec or rec["deletedAt"] is not None):  # a listagem padrão esconde a lixeira
            raise SyncError("destinatário fora do formato")
        if "pessoa" not in rec:  # sem depth=1 ou relação renomeada: não vira "pessoa ausente"
            raise SyncError("destinatário com Pessoa fora do formato")
        p = rec["pessoa"]
        # Pessoa presente precisa do próprio id igual ao da ligação: dois nulos não passam por "pessoa ausente".
        if p is not None and (not isinstance(p, dict) or pid is None or p.get("id") != pid):
            raise SyncError("destinatário com Pessoa fora do formato")
        out.append({"pessoa_id": pid, "pessoa": p})
    return out


def _nome(p: dict) -> tuple[str, str]:
    n = p.get("name")
    first = n.get("firstName") if isinstance(n, dict) else ""
    last = n.get("lastName") if isinstance(n, dict) else ""
    return (first.strip() if isinstance(first, str) else ""), (last.strip() if isinstance(last, str) else "")


def _emails_da_pessoa(p: dict) -> tuple[str | None, list[str]]:
    """(principal bruto ou None, todos os emails normalizados válidos, principal e adicionais)."""
    em = p.get("emails")
    if not isinstance(em, dict) or not all(k in em for k in ("primaryEmail", "additionalEmails")):
        raise SyncError("Pessoa com emails fora do formato")
    primary, extra = em["primaryEmail"], em["additionalEmails"]
    if not B._opt_str(primary) or not (extra is None or (isinstance(extra, list) and all(isinstance(x, str) for x in extra))):
        raise SyncError("Pessoa com emails fora do formato")
    validos = [e for e in (B.normalize(x) for x in [primary or "", *(extra or [])]) if e is not None]
    return primary, validos


def classificar(destinatarios: list[dict], counts: Counter) -> list[dict]:
    """Quem passa pelas regras do CRM: [{email, first, last}]. Conta cada exclusão em `counts`.

    Todos os emails (principal e adicionais) de uma Pessoa bloqueada do disparo ficam fora também quando outra Pessoa do
    disparo tem o mesmo endereço: o campo Bloqueado vale na hora, antes de a cópia do D1 alcançá-lo."""
    vistos_p: set[str] = set()
    ativas = []
    bloqueados_fora: set[str] = set()  # emails de Pessoas bloqueadas que estão na lixeira
    for d in destinatarios:
        pid, p = d["pessoa_id"], d["pessoa"]
        # Toda Pessoa presente é validada antes de qualquer desvio (repetida, ausente ou na lixeira): falha fechada.
        if p is not None and (not isinstance(p, dict) or "deletedAt" not in p
                              or not (p["deletedAt"] is None or (isinstance(p["deletedAt"], str) and p["deletedAt"]))):
            raise SyncError("Pessoa do disparo fora do formato")
        if p is not None and not isinstance(p.get("bloqueado"), bool):  # também na lixeira
            raise SyncError("Pessoa com o campo Bloqueado vazio: marque ou desmarque no CRM")
        primary, validos = _emails_da_pessoa(p) if p is not None else (None, [])
        if pid and pid in vistos_p:
            counts["repetido"] += 1
            continue
        if pid:
            vistos_p.add(pid)
        if not pid or p is None or p["deletedAt"] is not None:
            counts["pessoa_ausente"] += 1
            if p is not None and p["bloqueado"]:  # na lixeira, mas o bloqueio continua valendo para o email
                bloqueados_fora.update(validos)
            continue
        ativas.append((p, primary, validos))

    bloqueados = bloqueados_fora | {e for p, _, validos in ativas if p["bloqueado"] for e in validos}
    vistos_e: set[str] = set()
    out = []
    for p, primary, _ in ativas:
        if p["bloqueado"]:
            counts["bloqueado"] += 1
            continue
        raw = primary or ""
        if not raw.strip(B.JS_TRIM):
            counts["sem_email"] += 1
            continue
        e = B.normalize(raw)
        if e is None:
            counts["invalido"] += 1
            continue
        if e in bloqueados:
            counts["bloqueado"] += 1
            continue
        if e in vistos_e:
            counts["repetido"] += 1
            continue
        vistos_e.add(e)
        first, last = _nome(p)
        out.append({"email": e, "first": first, "last": last})
    return out


def _emails_dos_candidatos(destinatarios: list[dict]) -> set[str]:
    """Os emails que passam pelas regras do CRM, para comparar a releitura do Twenty com a primeira leitura."""
    return {x["email"] for x in classificar(destinatarios, Counter())}


# ---------------------------------------------------------------- Google Doc

def ler_doc(doc_id: str, oauth_file: str, transport) -> str:
    """HTML exportado do Google Doc, com o token renovado pela credencial OAuth (somente leitura) da KVM."""
    try:
        with open(oauth_file, encoding="utf-8") as f:
            cred = json.load(f)
    except (OSError, ValueError):
        raise SyncError("credencial do Google inacessível ou fora do formato") from None
    if not isinstance(cred, dict):
        raise SyncError("credencial do Google inacessível ou fora do formato")
    if not all(isinstance(cred.get(k), str) and cred.get(k) for k in ("client_id", "client_secret", "refresh_token")):
        raise SyncError("credencial do Google sem client_id, client_secret ou refresh_token")
    body = urllib.parse.urlencode({"client_id": cred["client_id"], "client_secret": cred["client_secret"],
                                   "refresh_token": cred["refresh_token"], "grant_type": "refresh_token"})
    try:
        st, tok = transport("POST", GOOGLE_TOKEN, {"Content-Type": "application/x-www-form-urlencoded"}, body)
    except TRANSPORT_ERRORS as e:
        raise SyncError(f"Google sem resposta ao renovar o token ({type(e).__name__})") from None
    if st != 200 or not isinstance(tok, dict) or not isinstance(tok.get("access_token"), str):
        raise SyncError(f"Google respondeu {st} ao renovar o token")
    try:
        st, html = transport("GET", DRIVE_EXPORT.format(id=doc_id), {"Authorization": f"Bearer {tok['access_token']}"}, None)
    except TRANSPORT_ERRORS as e:
        raise SyncError(f"Google sem resposta ao exportar o documento ({type(e).__name__})") from None
    if st != 200 or not isinstance(html, str):
        raise SyncError(f"Google respondeu {st} ao exportar o documento (compartilhado com a conta do Drive da KVM?)")
    return html


def _texto_transport(method, url, headers, body):
    """Transporte real: JSON quando a resposta é JSON, texto quando é HTML (export do Drive)."""
    req = urllib.request.Request(url, data=body.encode("utf-8") if body else None, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw, ctype = r.read(), r.headers.get("Content-Type", "")
            st = r.status
    except urllib.error.HTTPError as e:
        raw, ctype, st = e.read() or b"", e.headers.get("Content-Type", "") if e.headers else "", e.code
    if "json" in ctype.lower():
        try:
            return st, json.loads(raw or b"{}")
        except ValueError:
            return st, {}
    return st, raw.decode("utf-8", "replace")


_ESTILO_LISTA = re.compile(r"lst-kix_[A-Za-z0-9]+-(\d+)")


def _estilo(el: N.El) -> dict:
    out = {}
    for parte in el.attrs.get("style", "").split(";"):
        if ":" in parte:
            k, v = parte.split(":", 1)
            out[k.strip().lower()] = v.strip().lower()
    return out


def _href(raw: str) -> str:
    """Destino real do link: o Docs embrulha em https://www.google.com/url?q=<destino>&sa=..."""
    raw = raw.strip()
    u = urllib.parse.urlsplit(raw)
    if u.scheme == "https" and u.netloc == "www.google.com" and u.path == "/url":
        q = urllib.parse.parse_qs(u.query).get("q")
        if not q:
            raise SyncError("link do documento sem destino")
        raw = q[0].strip()
    if re.search(r"[\x00-\x20\x7f]", raw):
        raise SyncError(f"link com espaço ou caractere de controle no documento: {raw[:80]!r}")
    u = urllib.parse.urlsplit(raw)
    if u.scheme.lower() not in ("https", "http", "mailto") or (u.scheme.lower() != "mailto" and not u.netloc):
        raise SyncError(f"link fora da lista no documento: {raw[:80]!r}")
    return raw


# Email simples (#229, decisão do Gui): só negrito, itálico, sublinhado, espaço e indentação. Nada de fonte, tamanho,
# cor ou fundo; links sem estilo saem sublinhados no azul padrão do leitor de email. Exceção: a cor do rodapé (S_RODAPE).
S_P = "margin:0 0 16px;"
S_TITULO = "margin:32px 0 16px;"  # título do Doc: parágrafo em negrito, com uma linha em branco antes
S_LISTA = "margin:0 0 16px;padding-left:24px;"
S_LI = "margin:0 0 6px;"
S_RODAPE = "color:#999999;"  # única cor do email: rodapé em cinza claro, links inclusive (decisão do Gui, 23/12/2026)


class Doc:
    """Converte o HTML exportado do Google Docs (lista fechada: p, span, a, br, ul/ol/li, h1-h3) em blocos do email."""

    def __init__(self, html: str):
        m = re.search(r"<body[^>]*>(.*)</body>", html, re.S | re.I)
        if not m:
            raise SyncError("documento sem corpo")
        self.root = N.parse_html(m.group(1))

    def inline(self, node, bold=False, ital=False, sub=False) -> tuple[str, str]:
        if isinstance(node, str):
            t = node
            h = H.escape(t, quote=False)
            if bold and t.strip():
                h = f"<strong>{h}</strong>"
            if ital and t.strip():
                h = f"<em>{h}</em>"
            if sub and t.strip():
                h = f"<u>{h}</u>"
            return h, t
        t = node.tag
        if t == "span":
            st = _estilo(node)
            w = st.get("font-weight", "")
            b = bold or w == "bold" or (w.isdigit() and int(w) >= 600)
            i = ital or st.get("font-style") == "italic"
            u = sub or "underline" in st.get("text-decoration", "")
            parts = [self.inline(c, b, i, u) for c in node.children]
            return "".join(p[0] for p in parts), "".join(p[1] for p in parts)
        if t == "a":
            # o link já sai sublinhado pelo leitor de email; o sublinhado que o Docs põe no texto do link é descartado
            parts = [self.inline(c, bold, ital) for c in node.children]
            h, txt = "".join(p[0] for p in parts), "".join(p[1] for p in parts)
            if not txt.strip("\u00a0 \t\n"):
                return h, txt  # link só com espaço: fica o espaço, sem link
            href = _href(node.attrs.get("href", ""))
            return f'<a href="{N._attr(href)}">{h}</a>', (txt if txt.strip() == href else f"{txt} ({href})")
        if t == "br":
            return "<br>", "\n"
        if t in ("b", "strong", "i", "em"):
            parts = [self.inline(c, bold or t in ("b", "strong"), ital or t in ("i", "em"), sub) for c in node.children]
            return "".join(p[0] for p in parts), "".join(p[1] for p in parts)
        raise SyncError(f"elemento fora da lista no documento: <{t}>")

    def _inline_children(self, el: N.El) -> tuple[str, str]:
        parts = [self.inline(c) for c in el.children]
        return "".join(p[0] for p in parts).strip(), re.sub(r"[ \t\u00a0]+", " ", "".join(p[1] for p in parts)).strip()

    def _visivel(self, el: N.El) -> str:
        """O texto que o leitor vê no bloco, sem strip: links só com o texto (sem a URL que o texto do email acrescenta),
        <br> como quebra. O rótulo e as quebras do pre-header são procurados aqui (#275)."""
        h = "".join(self.inline(c)[0] for c in el.children)
        return H.unescape(re.sub(r"<[^>]*>", "", h.replace("<br>", "\n")))

    def convert(self) -> tuple[str, list[tuple[str, str]], str | None]:
        """(assunto, blocos [(html, texto)], pre-header da linha "Pre-header: ..." ou None)."""
        assunto = None
        preheader = None
        logo_abaixo_do_assunto = False  # a próxima linha com texto ainda pode ser a do pre-header
        blocos: list[tuple[str, str]] = []
        lista: list[tuple[str, int, str, str]] = []  # (tag, nível, html, texto) de uma sequência de ul/ol seguidas

        def fecha_lista():
            if lista:
                blocos.append(_render_lista(lista))
                lista.clear()

        for c in self.root.children:
            if isinstance(c, str):
                if c.strip():
                    raise SyncError("texto solto no documento")
                continue
            t = c.tag
            if t in ("ul", "ol"):
                m = _ESTILO_LISTA.search(c.attrs.get("class", ""))
                nivel = int(m.group(1)) if m else 0
                for li in c.children:
                    if isinstance(li, str):
                        if li.strip():
                            raise SyncError("texto solto em lista do documento")
                        continue
                    if li.tag != "li":
                        raise SyncError(f"elemento fora da lista no documento: <{li.tag}> em lista")
                    h, txt = self._inline_children(li)
                    if txt:
                        if PREHEADER_LINHA.search(self._visivel(li)):
                            raise SyncError(PREHEADER_FORA)
                        logo_abaixo_do_assunto = False
                        lista.append((t, nivel, h, txt))
                continue
            fecha_lista()
            if t == "p" or t in ("h1", "h2", "h3"):
                h, txt = self._inline_children(c)
                if not txt:
                    continue
                if assunto is None and not blocos:
                    if "\n" in txt or "\r" in txt:
                        raise SyncError("o assunto precisa ficar sozinho na primeira linha do documento (sem quebra de linha)")
                    m = ASSUNTO_RE.fullmatch(txt)
                    if not m:
                        raise SyncError('a primeira linha do documento precisa ser "Assunto: ..."')
                    assunto = m.group(1).strip()
                    logo_abaixo_do_assunto = True
                    continue
                visivel = self._visivel(c)
                if PREHEADER_LINHA.search(visivel):
                    if not logo_abaixo_do_assunto:
                        raise SyncError(PREHEADER_FORA)
                    preheader = _preheader(visivel)
                    logo_abaixo_do_assunto = False
                    continue
                logo_abaixo_do_assunto = False
                if t == "p":
                    blocos.append((f'<p style="{S_P}">{h}</p>', txt))
                else:
                    blocos.append((f'<p style="{S_TITULO}"><strong>{h}</strong></p>', txt))
                continue
            if t == "hr":
                logo_abaixo_do_assunto = False
                blocos.append((f'<p style="{S_P}">* * *</p>', "* * *"))
                continue
            raise SyncError(f"elemento fora da lista no documento: <{t}>")
        fecha_lista()
        if assunto is None:
            raise SyncError('a primeira linha do documento precisa ser "Assunto: ..."')
        if not blocos:
            raise SyncError("documento sem texto depois do assunto")
        return assunto, blocos, preheader


def _preheader(visivel: str) -> str:
    """Texto da linha "Pre-header: ...", a partir do texto visível do bloco (sem strip): uma linha só (sem quebra em
    lugar nenhum do bloco, pontas incluídas), não vazio, até PREHEADER_MAX caracteres (nunca truncado)."""
    if "\n" in visivel or "\r" in visivel:
        raise SyncError("o pre-header precisa ficar numa linha só, logo abaixo do Assunto (sem quebra de linha)")
    linha = re.sub(r"[ \t\u00a0]+", " ", visivel).strip()
    texto = linha[PREHEADER_RE.match(linha).end():].strip()
    if not texto:
        raise SyncError('linha "Pre-header:" sem texto: escreva a prévia depois dos dois pontos ou apague a linha')
    if len(texto) > N.PREHEADER_MAX:
        raise SyncError(f"pre-header com {len(texto)} caracteres: o máximo é {N.PREHEADER_MAX}; "
                        "encurte a linha no documento")
    return texto


def _render_lista(itens: list[tuple[str, int, str, str]]) -> tuple[str, str]:
    """Lista aninhada a partir dos níveis do Docs (classe lst-kix_..-N), com ul e ol misturados por nível. Um nível nunca
    pula mais de um passo; no texto, itens de ol são numerados por nível."""
    out: list[str] = []
    texto: list[str] = []
    pilha: list[list] = []  # por nível aberto: [tag, li aberto?, contador]
    for tag, nivel, h, t in itens:
        nivel = max(0, min(nivel, len(pilha)))
        while len(pilha) > nivel + 1:
            tg, aberto, _ = pilha.pop()
            out.append(("</li>" if aberto else "") + f"</{tg}>")
        if len(pilha) == nivel + 1 and pilha[-1][0] != tag:  # mesmo nível, outro tipo de lista
            tg, aberto, _ = pilha.pop()
            out.append(("</li>" if aberto else "") + f"</{tg}>")
        if len(pilha) == nivel:
            out.append(f'<{tag} style="{S_LISTA}">')
            pilha.append([tag, False, 0])
        elif pilha[-1][1]:
            out.append("</li>")
        out.append(f'<li style="{S_LI}">{h}')
        pilha[-1][1] = True
        pilha[-1][2] += 1
        texto.append("  " * nivel + (f"{pilha[-1][2]}. " if tag == "ol" else "- ") + t)
    while pilha:
        tg, aberto, _ = pilha.pop()
        out.append(("</li>" if aberto else "") + f"</{tg}>")
    return "".join(out), "\n".join(texto)


def render(assunto: str, blocos: list[tuple[str, str]], preheader: str | None = None) -> tuple[str, str]:
    """HTML e texto do email. Pre-header: o da linha "Pre-header:" do Doc (#275), já validado em convert(); sem ela,
    o primeiro bloco com mais de 40 caracteres, cortado em PREHEADER_MAX."""
    e = H.escape
    corpo = "".join(h for h, _ in blocos)
    if preheader is not None:
        pre = preheader
    else:
        pre = next((t for _, t in blocos if len(t) > 40), blocos[0][1]).replace("\n", " ")
        if len(pre) > N.PREHEADER_MAX:
            pre = pre[:N.PREHEADER_MAX - 3].rstrip() + "..."
    html = (
        '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f'<title>{e(assunto)}</title></head>'
        '<body>'
        f'<div style="display:none;max-height:0;overflow:hidden;opacity:0;">{e(pre)}</div>'  # pré-cabeçalho, invisível
        f'<div style="overflow-wrap:break-word;word-wrap:break-word;">{corpo}'
        f'<p style="margin:32px 0 0;{S_RODAPE}">{e(FOOTER)}<br>'
        '<a href="{{{RESEND_UNSUBSCRIBE_URL}}}" '
        f'style="{S_RODAPE}">Sair da lista</a> &middot; '
        f'<a href="{N.SITE}/privacidade/" style="{S_RODAPE}">Privacidade</a></p>'
        '</div></body></html>'
    )
    texto = "\n\n".join(t.replace("\u00a0", " ") for _, t in blocos)
    texto += ("\n\n" + FOOTER + "\nSair da lista: {{{RESEND_UNSUBSCRIBE_URL}}}\n"
              f"Privacidade: {N.SITE}/privacidade/\n")
    if len(html.encode("utf-8")) >= N.GMAIL_CLIP_BYTES - N.SIZE_MARGIN:
        raise SyncError("email acima do limite em que o Gmail corta a mensagem: encurte o documento")
    return html, texto


# ---------------------------------------------------------------- Resend

def _rota(path: str) -> str:
    """Rota sem consulta e sem o email de /contacts/<email> (a saída nunca leva email)."""
    p = path.split("?")[0]
    return "/contacts/<email>" if "@" in p else p


class Resend:
    """Só as chamadas do disparo, com ritmo e 429 limitados. Envio, email avulso e exclusões ficam de fora."""

    ALLOWED = (
        ("GET", r"/segments\?limit=100(?:&after=[A-Za-z0-9-]+)?"), ("POST", r"/segments"),
        ("GET", r"/broadcasts\?limit=100(?:&after=[A-Za-z0-9-]+)?"), ("POST", r"/broadcasts"),
        ("PATCH", r"/broadcasts/[A-Za-z0-9-]+"), ("GET", r"/broadcasts/[A-Za-z0-9-]+"),
        ("GET", r"/suppressions\?limit=100(?:&after=[A-Za-z0-9-]+)?"),
        ("GET", r"/contacts\?segment_id=[A-Za-z0-9-]+&limit=100(?:&after=[A-Za-z0-9-]+)?"),
        ("GET", r"/contacts/[^/?#\s]+"), ("POST", r"/contacts"),
        ("GET", r"/contacts/[A-Za-z0-9-]+/topics\?limit=100"),
        ("POST", r"/contacts/[A-Za-z0-9-]+/segments/[A-Za-z0-9-]+"),
        ("DELETE", r"/contacts/[A-Za-z0-9-]+/segments/[A-Za-z0-9-]+"),
    )

    def __init__(self, key: str, transport, sleep=time.sleep, now=time.monotonic):
        self.key, self.t, self.sleep, self.now = key, transport, sleep, now
        self._last = None
        self.escreveu = False

    def call(self, method: str, path: str, body: dict | None = None, ok=(200, 201), antes_de_repetir=None) -> tuple[int, dict]:
        """`antes_de_repetir`, se dado, roda depois da espera de cada 429 e antes da nova tentativa."""
        if not any(m == method and re.fullmatch(p, path) for m, p in self.ALLOWED):
            raise SyncError(f"chamada recusada: {method} {_rota(path)}")
        if body and ({"send", "scheduled_at"} & set(body)):
            raise SyncError("chamada recusada: corpo com envio ou agendamento")
        headers = {"Authorization": f"Bearer {self.key}", "Content-Type": "application/json", "User-Agent": "guifav-disparo"}
        for attempt in range(RESEND_ATTEMPTS):
            if self._last is not None:
                wait = RESEND_GAP_S - (self.now() - self._last)
                if wait > 0:
                    self.sleep(wait)
            if method != "GET":
                self.escreveu = True
            try:
                st, data = self.t(method, RESEND + path, headers, json.dumps(body) if body is not None else None)
            except TRANSPORT_ERRORS as e:
                raise SyncError(f"Resend sem resposta em {method} {_rota(path)} ({type(e).__name__})") from None
            self._last = self.now()
            if st == 429:
                if attempt == RESEND_ATTEMPTS - 1:
                    break
                self.sleep(RESEND_RETRY_S)
                if antes_de_repetir is not None:
                    antes_de_repetir()
                continue
            data = data if isinstance(data, dict) else None
            if data is None:
                raise SyncError(f"Resend respondeu {st} fora do formato em {method}")
            if st not in ok:
                raise SyncError(f"Resend respondeu {st} em {method} {_rota(path)}")
            return st, data
        raise SyncError(f"Resend 429 persistente em {method}")

    def listar(self, base: str, what: str) -> list[dict]:
        out, after, ids = [], "", set()
        sep = "&" if "?" in base else "?"
        for _ in range(RESEND_MAX_PAGES):
            _, data = self.call("GET", f"{base}{sep}limit={RESEND_PAGE}" + (f"&after={after}" if after else ""))
            page = data.get("data")
            if not isinstance(page, list) or not isinstance(data.get("has_more"), bool):
                raise SyncError(f"{what} do Resend fora do formato")
            for it in page:
                if not isinstance(it, dict) or not _rid(it.get("id")) or it["id"] in ids:
                    raise SyncError(f"{what} do Resend fora do formato")
                ids.add(it["id"])
                out.append(it)
            if not data["has_more"]:
                return out
            last = page[-1]["id"] if page else ""
            if not last or last == after:
                raise SyncError(f"paginação de {what} do Resend sem progresso")
            after = last
        raise SyncError(f"paginação sem fim em {what} do Resend")

    def contato(self, email: str) -> dict | None:
        st, data = self.call("GET", f"/contacts/{urllib.parse.quote(email, safe='@')}", ok=(200, 404))
        if st == 404:
            if data.get("name") != "not_found":
                raise SyncError("Resend respondeu 404 fora do formato ao ler contato")
            return None
        if (not _rid(data.get("id")) or not isinstance(data.get("unsubscribed"), bool)
                or not isinstance(data.get("email"), str) or B.normalize(data["email"]) != B.normalize(email)):
            raise SyncError("contato do Resend fora do formato")
        return data

    def saiu_do_topico(self, contact_id: str, topic_id: str) -> bool:
        _, data = self.call("GET", f"/contacts/{contact_id}/topics?limit=100")
        page = data.get("data")
        if not isinstance(page, list) or data.get("has_more") is not False:
            raise SyncError("tópicos do contato fora do formato")
        vistos: set[str] = set()
        estado = None
        for t in page:  # a página inteira, com ids únicos, antes de decidir
            if not isinstance(t, dict) or not _rid(t.get("id")) or t["id"] in vistos:
                raise SyncError("tópicos do contato fora do formato")
            vistos.add(t["id"])
            if t["id"] == topic_id:
                if t.get("subscription") not in ("opt_in", "opt_out"):
                    raise SyncError("tópicos do contato fora do formato")
                estado = t["subscription"]
        if estado is not None:
            return estado == "opt_out"
        # O tópico aparece mesmo sem estado explícito (opt_in padrão; import_subscribers.py e o sync do painel): ausente é
        # resposta fora do contrato ou NEWSLETTER_TOPIC_ID errado.
        raise SyncError("tópico da newsletter ausente nos tópicos do contato")


def _um_por_nome(itens: list[dict], nome: str, what: str, nome_opcional: bool = False) -> dict | None:
    for i in itens:
        n = i.get("name")
        if not (isinstance(n, str) or (nome_opcional and n is None)):
            raise SyncError(f"{what} do Resend fora do formato")
    iguais = [i for i in itens if i.get("name") == nome]
    if len(iguais) > 1:
        raise SyncError(f"{len(iguais)} {what} chamados {nome} no Resend: resolva no painel")
    return iguais[0] if iguais else None


def _sem_homonimo(r: Resend, path: str, what: str, nome: str, rotulo: str, nome_opcional: bool = False):
    """Para o POST não idempotente: depois de um 429, relista pelo nome antes de repetir. Se a tentativa anterior
    gravou, para; a execução seguinte encontra o recurso pelo nome em vez de criar outro."""
    def checar():
        if _um_por_nome(r.listar(path, what), nome, what, nome_opcional=nome_opcional) is not None:
            raise SyncError(f"{rotulo} pode ter sido criado antes do 429: rode de novo para reconciliar pelo nome")
    return checar


def membros(r: Resend, segment_id: str) -> dict[str, dict]:
    out = {}
    for c in r.listar(f"/contacts?segment_id={segment_id}", "contatos do segmento"):
        e = B.normalize(c.get("email"))
        if e is None or not isinstance(c.get("unsubscribed"), bool) or e in out:
            raise SyncError("contato do segmento fora do formato ou repetido")
        out[e] = c
    return out


# ---------------------------------------------------------------- execução

def _bloqueados_d1(c: TS.Clients) -> set[str]:
    out = set()
    for row in B.d1(c, "SELECT email_hmac FROM email_bloqueado"):
        h = row.get("email_hmac") if isinstance(row, dict) else None
        if not isinstance(h, str) or not B.HEX64.fullmatch(h):
            raise SyncError("linha da cópia no D1 fora do formato")
        out.add(h)
    return out


def _agora_brt() -> str:
    t = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=-3)))
    return f"{t.day:02d}/{t.month:02d}/{t.year:04d} {t.hour:02d}:{t.minute:02d}"


def _resumo(counts: Counter) -> str:
    excl = ", ".join(f"{k.replace('_', ' ')} {counts[k]}" for k in MOTIVOS if counts[k])
    return f"{counts['destinatarios']} destinatários, {counts['enviaveis']} vão receber" + (f" (fora: {excl})" if excl else "")


def _detalhe(r: "Resend", bid: str) -> dict:
    """O detalhe do broadcast, com o status atual; precisa ser do mesmo id."""
    _, bc = r.call("GET", f"/broadcasts/{bid}")
    if not isinstance(bc, dict) or bc.get("id") != bid:
        raise SyncError("broadcast do Resend fora do formato")
    return bc


def _status(bc: dict) -> str:
    st = bc.get("status")
    if not isinstance(st, str) or not st:
        raise SyncError("broadcast do Resend fora do formato")
    return st


def _gravar_enviado(c: TS.Clients, disparo: dict, agora) -> None:
    """Estado Enviado, mantendo no Resultado o resumo anterior (contagens do rascunho) depois da linha nova."""
    novo = f"{agora()}: o Resend já enviou este disparo; nada foi alterado"
    anterior = disparo.get("resultado") or ""
    c.twenty("PATCH", f"/rest/disparos/{disparo['id']}",
             {"estado": "ENVIADO", "resultado": novo + (f"\n{anterior}" if anterior else "")}, op="gravar disparo")


def _ativos_no_topico(r: Resend, membros_seg: dict[str, dict], topic: str) -> bool:
    """Todos os contatos do segmento ativos na conta e no tópico (a conferência final antes do rascunho)."""
    return all(not ct["unsubscribed"] and not r.saiu_do_topico(ct["id"], topic) for ct in membros_seg.values())


def run(c: TS.Clients, r: Resend, env: dict, ref: str, *, apply: bool = False, out=None, preview_dir: str | None = None,
        transport=None, agora=_agora_brt) -> Counter:
    out = out or sys.stdout
    key, topic = env["FORGET_HMAC_KEY"], env["NEWSLETTER_TOPIC_ID"]
    if not isinstance(key, str) or len(key) < B.MIN_KEY:
        raise SyncError("FORGET_HMAC_KEY ausente ou curta demais")
    counts: Counter = Counter()
    for k in MOTIVOS + ("destinatarios", "enviaveis", "contatos_criar", "segmento_incluir", "segmento_retirar"):
        counts[k] += 0

    # 1) Leituras. Nada é gravado antes de todas terminarem.
    disparo = ler_disparo(c, ref)
    nome = NOME_PREFIXO + disparo["id"]
    bc = _um_por_nome(r.listar("/broadcasts", "broadcasts"), nome, "broadcasts", nome_opcional=True)
    if bc is not None:
        bc = _detalhe(r, bc["id"])
    if disparo["estado"] == "ENVIADO" or (bc is not None and _status(bc) != "draft"):
        # Só o estado no Twenty muda, e só depois das duas leituras de que ele depende (disparo e detalhe do broadcast).
        if apply and disparo["estado"] != "ENVIADO":
            _gravar_enviado(c, disparo, agora)
        print("disparo já enviado: nada foi alterado", file=out)
        counts["ja_enviado"] = 1
        return counts
    dests = ler_destinatarios(c, disparo["id"])
    counts["destinatarios"] = len(dests)
    candidatos = classificar(dests, counts)
    assunto, blocos, preheader = Doc(ler_doc(disparo["doc_id"], env["GOOGLE_OAUTH_FILE"], transport)).convert()
    html, texto = render(assunto, blocos, preheader)
    if preview_dir:
        os.makedirs(preview_dir, exist_ok=True)
        for n, conteudo in (("email.html", html), ("email.txt", texto)):
            with open(os.path.join(preview_dir, n), "w", encoding="utf-8") as f:
                f.write(conteudo)
    bloqueados = _bloqueados_d1(c)
    supr = set()
    for s in r.listar("/suppressions", "supressões"):
        raw = s.get("email")
        e = B.normalize(raw) if isinstance(raw, str) else None
        if e is None:  # ausente, vazio, outro tipo ou fora do formato: a mudança de formato não passa calada
            raise SyncError("supressão do Resend fora do formato")
        supr.add(e)
    recebem, criar = [], []
    for p in candidatos:
        if B.bloqueado_hmac(p["email"], key) in bloqueados:
            counts["bloqueado"] += 1
            continue
        if p["email"] in supr:
            counts["invalido"] += 1
            continue
        ct = r.contato(p["email"])
        if ct is None:
            criar.append(p)
            recebem.append(p)
            continue
        if ct["unsubscribed"] or r.saiu_do_topico(ct["id"], topic):
            counts["descadastrado"] += 1
            continue
        recebem.append({**p, "contact_id": ct["id"]})
    counts["enviaveis"] = len(recebem)
    counts["contatos_criar"] = len(criar)
    seg = _um_por_nome(r.listar("/segments", "segmentos"), nome, "segmentos")
    atuais = membros(r, seg["id"]) if seg else {}
    quer = {p["email"] for p in recebem}
    incluir = [p for p in recebem if p["email"] not in atuais]
    retirar = [ct for e, ct in atuais.items() if e not in quer]
    counts["segmento_incluir"], counts["segmento_retirar"] = len(incluir), len(retirar)
    if not recebem and seg is None:
        raise SyncError("ninguém para receber depois das exclusões: nada foi criado (" + _resumo(counts) + ")")

    # 2) Escritas, só com --apply.
    if apply:
        try:
            if seg is None:
                _, seg = r.call("POST", "/segments", {"name": nome},
                                antes_de_repetir=_sem_homonimo(r, "/segments", "segmentos", nome, "o segmento"))
                if not _rid(seg.get("id")):
                    raise SyncError("Resend criou o segmento sem id")
            for p in criar:
                # O POST é upsert: quem apareceu no Resend depois da primeira leitura (e pode ter saído) não é reativado.
                # A releitura se repete antes de cada nova tentativa depois de um 429.
                def ainda_novo(e=p["email"]):
                    if r.contato(e) is not None:
                        raise SyncError("um contato novo apareceu no Resend durante a execução: rode de novo para reclassificar")
                ainda_novo()
                _, ct = r.call("POST", "/contacts", {"email": p["email"], "first_name": p["first"], "last_name": p["last"], "unsubscribed": False},
                               antes_de_repetir=ainda_novo)
                if not _rid(ct.get("id")):
                    raise SyncError("Resend criou o contato sem id")
                p["contact_id"] = ct["id"]
            for p in incluir:
                r.call("POST", f"/contacts/{p['contact_id']}/segments/{seg['id']}")
            for ct in retirar:
                r.call("DELETE", f"/contacts/{ct['id']}/segments/{seg['id']}")
            # Confere o segmento relido antes do rascunho: exatamente quem recebe, todos ativos na conta e no tópico,
            # nenhum bloqueado no D1.
            agora_seg = membros(r, seg["id"])
            if set(agora_seg) != quer or not _ativos_no_topico(r, agora_seg, topic):
                raise SyncError("o segmento relido não bate com a lista de quem recebe: rascunho não criado")
            bloqueados = _bloqueados_d1(c)
            if any(B.bloqueado_hmac(e, key) in bloqueados for e in agora_seg):
                raise SyncError("o segmento tem contato na lista de bloqueados: rascunho não criado")
            # O Twenty relido: bloqueio, lixeira, email ou ligação mudados durante a execução param antes do rascunho.
            if _emails_dos_candidatos(ler_destinatarios(c, disparo["id"])) != {x["email"] for x in candidatos}:
                raise SyncError("o disparo mudou no CRM durante a execução: rascunho não criado. Rode de novo para reclassificar")
            campos = {"resendSegmentoId": seg["id"], "totalDestinatarios": counts["destinatarios"], "enviaveis": counts["enviaveis"],
                      "excluidosBloqueado": counts["bloqueado"], "excluidosSemEmail": counts["sem_email"],
                      "excluidosInvalido": counts["invalido"], "excluidosDescadastrado": counts["descadastrado"]}
            if not recebem:
                # O segmento já existia e ficou vazio: um rascunho anterior não alcança mais ninguém. Se o Gui enviou
                # durante as retiradas, o disparo é "Enviado", não volta a "Montando".
                if bc is not None and _status(_detalhe(r, bc["id"])) != "draft":
                    _gravar_enviado(c, disparo, agora)
                    print("disparo enviado durante a execução: estado Enviado", file=out)
                    counts["ja_enviado"] = 1
                    return counts
                c.twenty("PATCH", f"/rest/disparos/{disparo['id']}", {**campos, "estado": "MONTANDO",
                         "resultado": f"{agora()}: ninguém para receber; segmento esvaziado, o rascunho não alcança ninguém; {_resumo(counts)}"},
                         op="gravar disparo")
            else:
                conteudo = {"topic_id": topic, "from": env.get("DISPARO_FROM") or DEFAULT_FROM, "reply_to": N.DEFAULT_REPLY_TO,
                            "subject": assunto, "html": html, "text": texto}
                if bc is None:
                    _, bc = r.call("POST", "/broadcasts", {"segment_id": seg["id"], "name": nome, **conteudo},
                                   antes_de_repetir=_sem_homonimo(r, "/broadcasts", "broadcasts", nome, "o rascunho", True))
                    if not _rid(bc.get("id")):
                        raise SyncError("Resend criou o rascunho sem id")
                else:
                    atual = _detalhe(r, bc["id"])  # o Gui pode ter enviado durante a execução
                    if _status(atual) != "draft":
                        _gravar_enviado(c, disparo, agora)
                        print("disparo enviado durante a execução: rascunho não alterado", file=out)
                        counts["ja_enviado"] = 1
                        return counts
                    r.call("PATCH", f"/broadcasts/{bc['id']}", {"segment_id": seg["id"], **conteudo})
                resultado = f"{agora()}: rascunho pronto no Resend; {_resumo(counts)}. O envio é feito pelo Gui no painel do Resend."
                c.twenty("PATCH", f"/rest/disparos/{disparo['id']}", {**campos, "estado": "RASCUNHO_CRIADO", "resultado": resultado,
                                                                      "resendRascunhoId": bc["id"]}, op="gravar disparo")
        except Exception as e:  # noqa: BLE001 - registra e relança o original
            if r.escreveu:
                motivo = str(e) if isinstance(e, SyncError) else f"falha inesperada: {type(e).__name__}"
                try:
                    c.twenty("PATCH", f"/rest/disparos/{disparo['id']}",
                             {"resultado": f"{agora()}: ERRO depois de começar a gravar no Resend ({motivo}). Rode de novo: completa o que faltou."},
                             op="gravar erro no disparo")
                except Exception:  # noqa: BLE001 - a falha ao registrar não mascara o erro original
                    pass
            raise
    for k in sorted(counts):
        print(f"{k}: {counts[k]}", file=out)
    print(f"assunto: {len(assunto)} caracteres; html: {len(html.encode('utf-8'))} bytes", file=out)
    if not recebem:
        print("ninguém para receber: segmento esvaziado" if apply else "simulação: ninguém para receber; o --apply esvazia o segmento", file=out)
    else:
        print("rascunho pronto no Resend (o envio é do Gui)" if apply else "simulação: nada foi gravado (use --apply)", file=out)
    return counts


class _Parser(argparse.ArgumentParser):
    def error(self, message):  # noqa: ARG002
        print("ERRO: argumentos inválidos (veja --help)", file=sys.stderr)
        raise SystemExit(2)


REQUIRED_ENV = ("TWENTY_API_KEY", "TWENTY_LOCAL_URL", "RESEND_API_KEY", "NEWSLETTER_TOPIC_ID", "CLOUDFLARE_API_TOKEN",
                "CLOUDFLARE_ACCOUNT_ID", "D1_DATABASE_ID", "FORGET_HMAC_KEY", "GOOGLE_OAUTH_FILE")


def main(argv=None, transport=_texto_transport, sleep=time.sleep) -> int:
    ap = _Parser(description="Segmento e rascunho no Resend para um disparo do Twenty (simulação por padrão). Nunca envia.")
    ap.add_argument("disparo", help="id do disparo no Twenty ou o nome exato")
    ap.add_argument("--apply", action="store_true", help="grava no Resend e no disparo")
    ap.add_argument("--out", help="grava email.html e email.txt neste diretório para conferência")
    a = ap.parse_args(argv)
    env = {k: os.environ.get(k, "") for k in REQUIRED_ENV}
    env["DISPARO_FROM"] = os.environ.get("DISPARO_FROM", "")
    faltam = [k for k in REQUIRED_ENV if not env[k]]
    if faltam:
        print("ERRO: faltam variáveis de ambiente: " + ", ".join(faltam), file=sys.stderr)
        return 2
    if len(env["FORGET_HMAC_KEY"]) < B.MIN_KEY:
        print(f"ERRO: FORGET_HMAC_KEY curta demais (mínimo {B.MIN_KEY} caracteres)", file=sys.stderr)
        return 2
    if env["DISPARO_FROM"] and not N.SENDER_RE.fullmatch(env["DISPARO_FROM"]):
        print(f"ERRO: o remetente precisa ser um único endereço de {N.SENDER_DOMAIN}", file=sys.stderr)
        return 2
    lock = None
    try:
        try:
            lock = open(os.environ.get("DISPARO_LOCK") or LOCK_DEFAULT, "a")
        except OSError:
            print("ERRO: arquivo de lock inacessível", file=sys.stderr)
            return 1
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            print("ERRO: outra execução em andamento (lock ocupado)", file=sys.stderr)
            return 1
        try:
            run(TS.Clients(env, transport, sleep), Resend(env["RESEND_API_KEY"], transport, sleep), env, a.disparo,
                apply=a.apply, preview_dir=a.out, transport=transport)
        except SyncError as e:
            print(f"ERRO: {e}", file=sys.stderr)
            return 1
        except Exception as e:  # noqa: BLE001
            print(f"ERRO: falha inesperada ({type(e).__name__})", file=sys.stderr)
            return 1
        return 0
    finally:
        if lock is not None:
            lock.close()


if __name__ == "__main__":
    raise SystemExit(main())
