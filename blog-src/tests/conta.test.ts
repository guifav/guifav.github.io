// Testes do /assets/conta.js (issue #284, cortes 1, 3, 4 e 5): restauração de sessão, GET|PUT /conta/perfil,
// modal LGPD, aba Início (faixa perfil incompleto, progresso Sutskever 30, RSS do Radar + interruptor rápido, 3 últimos salvos),
// aba Artigos salvos, aba Cursos, aba Materiais e ferramentas e aba Emails e Radar (GET|PUT /conta/emails).
// Roda num contexto vm com DOM mínimo, window.guifavAuthGate falso e fetch interceptado, como auth.test.ts e curso.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const CONTA_SRC = readFileSync(new URL('../../assets/conta.js', import.meta.url), 'utf8');
const CERT_SRC = readFileSync(new URL('../../assets/certificado.js', import.meta.url), 'utf8');
const CONTA_HTML = readFileSync(new URL('../../conta/index.html', import.meta.url), 'utf8');
const PERFIL_URL = 'https://insights.guifav.dev/conta/perfil';
const VINCULOS_URL = 'https://insights.guifav.dev/conta/vinculos';
const LGPD_URL = 'https://insights.guifav.dev/conta/lgpd-remocao';
const SALVOS_URL = 'https://insights.guifav.dev/conta/salvos';
const CURSO_URL = 'https://insights.guifav.dev/curso/progresso?curso=sutskever-30';
const CHAT_URL = 'https://insights.guifav.dev/curso/progresso?curso=chatgpt-no-dia-a-dia';
const MATERIAL_URL = 'https://insights.guifav.dev/conta/material';
const MATERIAIS_URL = 'https://insights.guifav.dev/conta/materiais';
const EMAILS_URL = 'https://insights.guifav.dev/conta/emails';
const CATALOGO_URL = '/blog/catalogo.json';
const CERT_URL = 'https://insights.guifav.dev/conta/certificados';
const RADAR_RSS_URL = '/radar/rss.xml';
// O selo de download omite o ano corrente e mostra os outros: os dados de teste seguem o relógio, para não vencer na virada do ano.
const ANO = new Date().getUTCFullYear();

class El {
  tag: string;
  attrs: Record<string, string> = {};
  hidden = false;
  _disabled = false;
  inert = false;
  value = '';
  _text = '';
  children: El[] = [];
  parentNode: El | null = null;
  clicked = 0;
  handlers: Record<string, Array<(e: unknown) => void>> = {};
  onFocus?: (el: El) => void;
  onDisable?: (el: El) => void;
  constructor(tag: string, attrs: Record<string, string> = {}, onFocus?: (el: El) => void, onDisable?: (el: El) => void) {
    this.tag = tag;
    this.attrs = { ...attrs };
    this.onFocus = onFocus;
    this.onDisable = onDisable;
  }
  get disabled(): boolean {
    return this._disabled;
  }
  set disabled(v: boolean) {
    this._disabled = Boolean(v);
    if (this._disabled) this.onDisable?.(this);
  }
  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this.children.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.children = [];
    this._text = String(v);
  }
  get firstChild(): El | null {
    return this.children[0] ?? null;
  }
  appendChild(child: El): El {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child: El): El {
    const i = this.children.indexOf(child);
    if (i >= 0) {
      this.children.splice(i, 1);
      child.parentNode = null;
    }
    return child;
  }
  findAll(pred: (e: El) => boolean): El[] {
    const out: El[] = [];
    if (pred(this)) out.push(this);
    for (const c of this.children) out.push(...c.findAll(pred));
    return out;
  }
  getAttribute(k: string) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = String(v);
  }
  removeAttribute(k: string) {
    delete this.attrs[k];
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    (this.handlers[type] ??= []).push(fn);
  }
  dispatch(type: string, ev: Record<string, unknown> = {}) {
    for (const fn of this.handlers[type] ?? []) fn({ target: this, preventDefault: () => {}, ...ev });
  }
  click() {
    this.clicked += 1;
    this.dispatch('click');
  }
  focus() {
    this.onFocus?.(this);
  }
  querySelector(tag: string): El | null {
    return this.findAll((e) => e !== this && e.tag === tag)[0] ?? null;
  }
  contains(node: El | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
}

class Storage {
  m = new Map<string, string>();
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

// DOMParser XML leve para testes de /radar/rss.xml: parseia elementos, respeita prefixos (ex.: content:encoded)
// e devolve <parsererror> quando o XML está malformado.
class FakeXmlNode {
  nodeType = 1;
  nodeName: string;
  tagName: string;
  textContent: string;
  childNodes: FakeXmlNode[] = [];
  constructor(name: string, text = '') {
    this.nodeName = name;
    this.tagName = name;
    this.textContent = text;
  }
  getElementsByTagName(name: string): FakeXmlNode[] {
    const out: FakeXmlNode[] = [];
    const target = name.toLowerCase();
    const walk = (n: FakeXmlNode) => {
      for (const c of n.childNodes) {
        if (c.nodeName.toLowerCase() === target) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

class FakeDOMParser {
  parseFromString(text: string, _mime: string) {
    const root = new FakeXmlNode('#document');
    if (typeof text !== 'string' || !text.includes('<rss') || !text.includes('</rss>')) {
      root.childNodes.push(new FakeXmlNode('parsererror', 'XML inválido'));
      return root;
    }
    const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/g;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(text)) !== null) {
      const itemNode = new FakeXmlNode('item');
      const inner = m[1];
      const tagRe = /<([A-Za-z][A-Za-z0-9:_-]*)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g;
      let tm: RegExpExecArray | null;
      while ((tm = tagRe.exec(inner)) !== null) {
        itemNode.childNodes.push(new FakeXmlNode(tm[1], unescapeXml(tm[2])));
      }
      root.childNodes.push(itemNode);
    }
    return root;
  }
}

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise<void>((r) => setTimeout(r, 0));
};

type SavedEntry = { slug: string; read: boolean; saved_at: string; updated_at: string };
type CatEntry = { caminho: string; titulo: string; data: string; slug: string; resumo: string; temas: string[]; leituraMin: number };
type FetchInit = { method?: string; headers?: Record<string, string>; body?: string };
type FetchResp = { ok: boolean; status: number; json?: () => Promise<unknown>; text?: () => Promise<string> };

const SAMPLE_CATALOGO: CatEntry[] = [
  {
    caminho: '/blog/mcp-ou-aplicacao-dados-da-empresa-na-ia/',
    titulo: 'MCP aberto ou aplicação: quem garante a resposta da IA',
    data: '2026-11-20',
    slug: 'mcp-ou-aplicacao-dados-da-empresa-na-ia',
    resumo: 'Comparação entre servidor MCP e aplicação própria sobre dados corporativos.',
    temas: ['ia-sobre-dados-da-empresa', 'agentes-de-ia'],
    leituraMin: 12,
  },
  {
    caminho: '/blog/quanto-custa-rodar-ia-sobre-dados-da-empresa/',
    titulo: 'Quanto custa rodar IA sobre os dados da empresa',
    data: '2026-11-24',
    slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa',
    resumo: 'Contas de API, assinatura por usuário e GPU própria em produção.',
    temas: ['custos-e-modelos-de-ia'],
    leituraMin: 15,
  },
  {
    caminho: '/blog/rag-contexto-longo-ou-text-to-sql-teste-80-contratos/',
    titulo: 'RAG, contexto longo ou Text-to-SQL em 80 contratos',
    data: '2026-11-24',
    slug: 'rag-contexto-longo-ou-text-to-sql-teste-80-contratos',
    resumo: 'Teste prático de precisão e custo de tokens.',
    temas: [],
    leituraMin: 11,
  },
];

const SAMPLE_RADAR_XML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>AI Intelligence Radar</title>
    <item>
      <title>vLLM corrige vazamento, Claude Code aperta regras: AI Intelligence Radar, 9 de dezembro de 2026</title>
      <link>https://guifav.dev/radar/2026-12-09/</link>
      <pubDate>Wed, 09 Dec 2026 10:00:00 +0000</pubDate>
      <description>Resumo da edição de hoje.</description>
      <content:encoded>&lt;script&gt;alert('xss')&lt;/script&gt;&lt;p&gt;Conteúdo longo ignorado&lt;/p&gt;</content:encoded>
    </item>
    <item>
      <title>Edição anterior que não deve aparecer</title>
      <link>https://guifav.dev/radar/2026-12-08/</link>
      <pubDate>Tue, 08 Dec 2026 10:00:00 +0000</pubDate>
      <description>Resumo antigo.</description>
    </item>
  </channel>
</rss>`;

interface ProfileMock {
  email: string;
  name: string;
  role: string;
  company: string;
  company_website: string;
  updated_at: string | null;
}

interface CertMock {
  codigo: string;
  curso: string;
  curso_titulo: string;
  total_aulas: number;
  nome: string;
  concluido_em_sp: string;
  concluido_ano_sp: number;
  concluido_mes_sp: number;
  publico: boolean;
  url: string;
}

const certMock = (curso: string, over: Partial<CertMock> = {}): CertMock => {
  const codigo = over.codigo ?? 'AbcDef1234567890AbcDe1';
  return {
    codigo,
    curso,
    curso_titulo: curso === 'sutskever-30' ? 'Sutskever 30' : 'ChatGPT no dia a dia',
    total_aulas: curso === 'sutskever-30' ? 30 : 31,
    nome: 'Ana Mendes',
    concluido_em_sp: '18 de dezembro de 2026',
    concluido_ano_sp: 2026,
    concluido_mes_sp: 12,
    publico: true,
    url: 'https://guifav.dev/certificados/' + codigo,
    ...over,
  };
};

// #350: o servidor devolve `conta` nas leituras da conta. Quem quer outro valor, ou nenhum, põe a chave na resposta.
const CONTA_TESTE = 'conta-teste';
const LEITURAS_COM_CONTA = [PERFIL_URL, VINCULOS_URL, SALVOS_URL, CERT_URL, CURSO_URL, CHAT_URL];
function comConta(url: string, init: FetchInit | undefined, res: FetchResp): FetchResp {
  if ((init?.method ?? 'GET') !== 'GET' || !res?.ok || !res.json || !LEITURAS_COM_CONTA.includes(url)) return res;
  const json = res.json;
  return { ...res, json: async () => {
    const corpo = await json();
    return corpo && typeof corpo === 'object' ? { conta: CONTA_TESTE, ...corpo } : corpo;
  } };
}

interface SetupOpts {
  hasGate?: boolean;
  omitSignOut?: boolean;
  menuSignOutBtn?: El | null;
  logged?: boolean;
  uid?: string | null;
  firstName?: string | null;
  displayName?: string | null;
  token?: string | null;
  idTokenFn?: () => Promise<string | null>;
  readyFn?: () => Promise<boolean>;
  requireFn?: () => Promise<boolean>;
  signOutFn?: () => Promise<void>;
  fetchFn?: (url: string, init?: FetchInit) => Promise<FetchResp>;
  hash?: string;
  profile?: Partial<ProfileMock>;
  initialSalvos?: SavedEntry[];
  catalogo?: CatEntry[];
  certificados?: CertMock[];
  linkedinAtivo?: boolean;
  /** Troca funções de assets/certificado.js (a imagem e a publicação dependem do navegador). */
  certStub?: Record<string, unknown>;
  chatProgresso?: { inscrito: boolean; aulas: number[] };
  cursoProgresso?: { inscrito: boolean; aulas: number[] };
  radarXml?: string;
  downloads?: Record<string, string>;
  initialEmails?: { expert_insights?: boolean; radar?: boolean; bloqueado?: boolean; eiOptedOut?: boolean };
  vinculos?: {
    principal?: string;
    login?: string;
    adicionais?: Array<{ email: string; confirmado_em: string }>;
  };
  session?: Storage;
  local?: Storage;
  cookie?: string;
  guifavOrigin?: unknown;
  guifavGaIds?: () => { ga_cid: string; ga_sid: string };
}

function setupConta(opts: SetupOpts = {}) {
  const bodyEl = new El('body');
  let activeEl: El | null = bodyEl;
  const onFocus = (el: El) => {
    const prev = activeEl;
    if (prev && prev !== el) {
      prev.dispatch('blur', { relatedTarget: el });
      let p = prev.parentNode;
      while (p) {
        p.dispatch('focusout', { relatedTarget: el });
        p = p.parentNode;
      }
    }
    activeEl = el;
    el.dispatch('focus', { relatedTarget: prev });
    let anc: El | null = el;
    while (anc) {
      anc.dispatch('focusin', { relatedTarget: prev });
      anc = anc.parentNode;
    }
  };
  const onDisable = (el: El) => {
    if (activeEl === el) activeEl = bodyEl;
  };
  const mkEl = (tag: string, attrs: Record<string, string> = {}) => new El(tag, attrs, onFocus, onDisable);

  const els: Record<string, El> = {
    'conta-page': new El('div', { id: 'conta-page', class: 'container' }, onFocus),
    'conta-main': new El('main', { id: 'conta-main', 'data-clarity-mask': 'true' }, onFocus),
    'conta-carregando': new El('div', { id: 'conta-carregando' }, onFocus),
    'conta-fora': new El('div', { id: 'conta-fora' }, onFocus),
    'conta-logado': new El('div', { id: 'conta-logado' }, onFocus),
    'conta-entrar': new El('button', { id: 'conta-entrar' }, onFocus),
    'conta-entrar-status': new El('p', { id: 'conta-entrar-status' }, onFocus),
    'conta-saudacao': new El('h1', { id: 'conta-saudacao' }, onFocus),
    'conta-email': new El('p', { id: 'conta-email' }, onFocus),
    'conta-login': new El('p', { id: 'conta-login' }, onFocus),

    // Início
    'p-inicio': new El('section', { id: 'p-inicio', class: 'conta-panel' }, onFocus),
    'inicio-perfil-nota': new El('p', { id: 'inicio-perfil-nota' }, onFocus),
    'inicio-perfil-nota-msg': new El('span', { id: 'inicio-perfil-nota-msg' }, onFocus),
    'inicio-perfil-agora-nao': new El('button', { id: 'inicio-perfil-agora-nao' }, onFocus),
    'inicio-curso-carregando': new El('p', { id: 'inicio-curso-carregando' }, onFocus),
    'inicio-curso-lista': new El('ul', { id: 'inicio-curso-lista' }, onFocus),
    'inicio-curso-vazio': new El('p', { id: 'inicio-curso-vazio' }, onFocus),
    'inicio-curso-erro': new El('p', { id: 'inicio-curso-erro' }, onFocus),
    'inicio-radar-carregando': new El('p', { id: 'inicio-radar-carregando' }, onFocus),
    'inicio-radar-lista': new El('ul', { id: 'inicio-radar-lista' }, onFocus),
    'inicio-radar-erro': new El('p', { id: 'inicio-radar-erro' }, onFocus),
    'inicio-radar-email': mkEl('div', { id: 'inicio-radar-email', class: 'conta-row conta-radar-email' }),
    'inicio-radar-sw-label': mkEl('span', { id: 'inicio-radar-sw-label', class: 'conta-row-m', role: 'status' }),
    'inicio-radar-sw-retry': mkEl('button', { id: 'inicio-radar-sw-retry', class: 'conta-lnk' }),
    'sw-radar-inicio': mkEl('button', { id: 'sw-radar-inicio', class: 'conta-sw is-pending', role: 'switch', 'aria-checked': 'false' }),
    'inicio-salvos-carregando': new El('p', { id: 'inicio-salvos-carregando' }, onFocus),
    'inicio-salvos-lista': new El('ul', { id: 'inicio-salvos-lista' }, onFocus),
    'inicio-salvos-vazio': new El('p', { id: 'inicio-salvos-vazio' }, onFocus),
    'inicio-salvos-erro': new El('p', { id: 'inicio-salvos-erro' }, onFocus),

    // Artigos salvos
    'p-salvos': new El('section', { id: 'p-salvos', class: 'conta-panel' }, onFocus),
    'salvos-erro-load': new El('div', { id: 'salvos-erro-load' }, onFocus),
    'salvos-erro-msg': new El('span', { id: 'salvos-erro-msg' }, onFocus),
    'salvos-recarregar': new El('button', { id: 'salvos-recarregar' }, onFocus),
    'salvos-carregando': new El('p', { id: 'salvos-carregando' }, onFocus),
    'salvos-filtros': new El('div', { id: 'salvos-filtros' }, onFocus),
    'salvos-busca': new El('input', { id: 'salvos-busca' }, onFocus),
    'salvos-tema': new El('select', { id: 'salvos-tema' }, onFocus),
    'salvos-status': new El('select', { id: 'salvos-status' }, onFocus),
    'salvos-lista': new El('ul', { id: 'salvos-lista' }, onFocus),
    'salvos-vazio-filtro': new El('p', { id: 'salvos-vazio-filtro' }, onFocus),
    'salvos-vazio': new El('p', { id: 'salvos-vazio' }, onFocus),

    // Cursos
    'p-cursos': new El('section', { id: 'p-cursos', class: 'conta-panel' }, onFocus),
    'curso-sutskever-carregando': new El('div', { id: 'curso-sutskever-carregando' }, onFocus),
    'curso-sutskever-erro': new El('div', { id: 'curso-sutskever-erro' }, onFocus),
    'curso-sutskever-recarregar': new El('button', { id: 'curso-sutskever-recarregar' }, onFocus),
    'curso-sutskever-prog': new El('div', { id: 'curso-sutskever-prog' }, onFocus),
    'curso-sutskever-bar': new El('i', { id: 'curso-sutskever-bar' }, onFocus),
    'curso-sutskever-texto': new El('div', { id: 'curso-sutskever-texto' }, onFocus),
    'curso-sutskever-cta': new El('a', { id: 'curso-sutskever-cta', href: '/cursos/sutskever-30/', class: 'conta-btn' }, onFocus),
    'curso-chatgpt-carregando': new El('div', { id: 'curso-chatgpt-carregando' }, onFocus),
    'curso-chatgpt-erro': new El('div', { id: 'curso-chatgpt-erro' }, onFocus),
    'curso-chatgpt-recarregar': new El('button', { id: 'curso-chatgpt-recarregar' }, onFocus),
    'curso-chatgpt-prog': new El('div', { id: 'curso-chatgpt-prog' }, onFocus),
    'curso-chatgpt-bar': new El('i', { id: 'curso-chatgpt-bar' }, onFocus),
    'curso-chatgpt-texto': new El('div', { id: 'curso-chatgpt-texto' }, onFocus),
    'curso-sutskever-cert': mkEl('div', { id: 'curso-sutskever-cert' }),
    'curso-chatgpt-cert': mkEl('div', { id: 'curso-chatgpt-cert' }),
    'curso-chatgpt-cta': new El('a', { id: 'curso-chatgpt-cta', href: '/cursos/chatgpt-no-dia-a-dia/', class: 'conta-btn' }, onFocus),

    // Materiais e ferramentas
    'p-materiais': new El('section', { id: 'p-materiais', class: 'conta-panel' }, onFocus),
    'materiais-intro': new El('p', { id: 'materiais-intro', class: 'conta-intro' }, onFocus),
    'materiais-email': new El('strong', { id: 'materiais-email' }, onFocus),
    'materiais-perfil-erro': new El('div', { id: 'materiais-perfil-erro', class: 'conta-alert', role: 'alert' }, onFocus),
    'materiais-perfil-recarregar': new El('button', { id: 'materiais-perfil-recarregar' }, onFocus),
    'materiais-erro-load': new El('div', { id: 'materiais-erro-load' }, onFocus),
    'materiais-erro-msg': new El('span', { id: 'materiais-erro-msg' }, onFocus),
    'materiais-recarregar': new El('button', { id: 'materiais-recarregar' }, onFocus),
    'mat-badge-livro-desbloqueando-a-inteligencia-artificial': mkEl('span', { id: 'mat-badge-livro-desbloqueando-a-inteligencia-artificial' }),
    'mat-btn-livro-desbloqueando-a-inteligencia-artificial': mkEl('button', { id: 'mat-btn-livro-desbloqueando-a-inteligencia-artificial', 'data-label': 'Receber link por email' }),
    'mat-status-livro-desbloqueando-a-inteligencia-artificial': mkEl('span', { id: 'mat-status-livro-desbloqueando-a-inteligencia-artificial' }),
    'mat-badge-planilha-custos-ia': mkEl('span', { id: 'mat-badge-planilha-custos-ia' }),
    'mat-btn-planilha-custos-ia': mkEl('button', { id: 'mat-btn-planilha-custos-ia', 'data-label': 'Receber link por email' }),
    'mat-status-planilha-custos-ia': mkEl('span', { id: 'mat-status-planilha-custos-ia' }),
    'mat-badge-mapa-decisao-ia': mkEl('span', { id: 'mat-badge-mapa-decisao-ia' }),
    'mat-btn-mapa-decisao-ia': mkEl('button', { id: 'mat-btn-mapa-decisao-ia', 'data-label': 'Receber links por email' }),
    'mat-status-mapa-decisao-ia': mkEl('span', { id: 'mat-status-mapa-decisao-ia' }),

    // Emails e Radar
    'p-emails': mkEl('section', { id: 'p-emails', class: 'conta-panel' }),
    'emails-intro': mkEl('p', { id: 'emails-intro', class: 'conta-intro' }),
    'emails-email': mkEl('strong', { id: 'emails-email' }),
    'emails-perfil-erro': mkEl('div', { id: 'emails-perfil-erro', class: 'conta-alert', role: 'alert' }),
    'emails-perfil-recarregar': mkEl('button', { id: 'emails-perfil-recarregar' }),
    'emails-erro-load': mkEl('div', { id: 'emails-erro-load' }),
    'emails-erro-msg': mkEl('span', { id: 'emails-erro-msg' }),
    'emails-recarregar': mkEl('button', { id: 'emails-recarregar' }),
    'emails-bloqueado': mkEl('div', { id: 'emails-bloqueado' }),
    'emails-carregando': mkEl('p', { id: 'emails-carregando' }),
    'emails-lista': mkEl('ul', { id: 'emails-lista' }),
    'emails-foot': mkEl('p', { id: 'emails-foot' }),
    'sw-radar': mkEl('button', { id: 'sw-radar', class: 'conta-sw is-pending', role: 'switch', 'aria-checked': 'false' }),
    'sw-ei': mkEl('button', { id: 'sw-ei', class: 'conta-sw is-pending', role: 'switch', 'aria-checked': 'false' }),

    // Perfil e dados
    'p-perfil': new El('section', { id: 'p-perfil', class: 'conta-panel' }, onFocus),
    'perfil-erro-load': new El('div', { id: 'perfil-erro-load' }, onFocus),
    'perfil-erro-msg': new El('span', { id: 'perfil-erro-msg' }, onFocus),
    'perfil-recarregar': new El('button', { id: 'perfil-recarregar' }, onFocus),
    'perfil-form': new El('form', { id: 'perfil-form', 'data-clarity-mask': 'true' }, onFocus),
    'f-nome': new El('input', { id: 'f-nome' }, onFocus),
    'f-cargo': new El('input', { id: 'f-cargo' }, onFocus),
    'f-emp': new El('input', { id: 'f-emp' }, onFocus),
    'f-site': new El('input', { id: 'f-site' }, onFocus),
    'f-email': new El('input', { id: 'f-email' }, onFocus),
    'perfil-salvar': new El('button', { id: 'perfil-salvar' }, onFocus),
    'perfil-status': new El('span', { id: 'perfil-status' }, onFocus),
    'conta-sair': new El('button', { id: 'conta-sair' }, onFocus),
    'lgpd-abrir': new El('button', { id: 'lgpd-abrir' }, onFocus),
    'lgpd-modal': new El('div', { id: 'lgpd-modal' }, onFocus),
    'lgpd-modal-box': new El('div', { id: 'lgpd-modal-box', tabindex: '-1' }, onFocus),
    'lgpd-modal-email': new El('strong', { id: 'lgpd-modal-email' }, onFocus),
    'lgpd-modal-listas': new El('span', { id: 'lgpd-modal-listas' }, onFocus),
    'lgpd-modal-status': new El('p', { id: 'lgpd-modal-status' }, onFocus),
    'lgpd-cancelar': new El('button', { id: 'lgpd-cancelar' }, onFocus),
    'lgpd-confirmar': new El('button', { id: 'lgpd-confirmar' }, onFocus),
    'vinculos-bloco': new El('div', { id: 'vinculos-bloco' }, onFocus),
    'vinculos-erro-load': new El('div', { id: 'vinculos-erro-load' }, onFocus),
    'vinculos-erro-msg': new El('span', { id: 'vinculos-erro-msg' }, onFocus),
    'vinculos-recarregar': new El('button', { id: 'vinculos-recarregar' }, onFocus),
    'vinculos-carregando': new El('p', { id: 'vinculos-carregando' }, onFocus),
    'vinculos-lista': new El('ul', { id: 'vinculos-lista' }, onFocus),
    'vinculos-form': new El('form', { id: 'vinculos-form', 'data-clarity-mask': 'true' }, onFocus),
    'vinculos-novo-email': new El('input', { id: 'vinculos-novo-email' }, onFocus),
    'vinculos-adicionar': new El('button', { id: 'vinculos-adicionar' }, onFocus),
    'vinculos-status': new El('p', { id: 'vinculos-status' }, onFocus),
    'vinculos-limite': new El('p', { id: 'vinculos-limite' }, onFocus),
    'vinculo-remover-modal': new El('div', { id: 'vinculo-remover-modal' }, onFocus),
    'vinculo-remover-box': new El('div', { id: 'vinculo-remover-box', tabindex: '-1' }, onFocus),
    'vinculo-remover-email': new El('strong', { id: 'vinculo-remover-email' }, onFocus),
    'vinculo-remover-email-2': new El('strong', { id: 'vinculo-remover-email-2' }, onFocus),
    'vinculo-remover-principal': new El('strong', { id: 'vinculo-remover-principal' }, onFocus),
    'vinculo-remover-status': new El('p', { id: 'vinculo-remover-status' }, onFocus),
    'vinculo-remover-cancelar': new El('button', { id: 'vinculo-remover-cancelar' }, onFocus),
    'vinculo-remover-confirmar': new El('button', { id: 'vinculo-remover-confirmar' }, onFocus),
    'cert-modal': mkEl('div', { id: 'cert-modal' }),
    'cert-modal-sub': mkEl('p', { id: 'cert-modal-sub' }),
    'cert-modal-form': mkEl('form', { id: 'cert-modal-form' }),
    'cert-nome-input': mkEl('input', { id: 'cert-nome-input' }),
    'cert-modal-aviso': mkEl('p', { id: 'cert-modal-aviso' }),
    'cert-modal-status': mkEl('p', { id: 'cert-modal-status' }),
    'cert-modal-cancelar': mkEl('button', { id: 'cert-modal-cancelar' }),
    'cert-modal-confirmar': mkEl('button', { id: 'cert-modal-confirmar' }),
    'cert-modal-box': mkEl('div', { id: 'cert-modal-box' }),
    'linkedin-modal': mkEl('div', { id: 'linkedin-modal' }),
    'linkedin-modal-box': mkEl('div', { id: 'linkedin-modal-box' }),
    'linkedin-modal-form': mkEl('form', { id: 'linkedin-modal-form' }),
    'linkedin-post-texto': mkEl('textarea', { id: 'linkedin-post-texto' }),
    'linkedin-modal-status': mkEl('p', { id: 'linkedin-modal-status' }),
    'linkedin-modal-fechar': mkEl('button', { id: 'linkedin-modal-fechar' }),
    'linkedin-modal-fallback': mkEl('a', { id: 'linkedin-modal-fallback' }),
    'linkedin-modal-confirmar': mkEl('button', { id: 'linkedin-modal-confirmar' }),
    'cert-print-sheet': mkEl('div', { id: 'cert-print-sheet' }),
    'conta-toast': new El('div', { id: 'conta-toast' }, onFocus),
    'conta-toast-msg': new El('span', { id: 'conta-toast-msg' }, onFocus),
    'conta-toast-undo': new El('button', { id: 'conta-toast-undo' }, onFocus),
  };

  els['inicio-perfil-nota'].appendChild(els['inicio-perfil-nota-msg']);
  els['inicio-perfil-nota'].appendChild(els['inicio-perfil-agora-nao']);
  els['inicio-radar-email'].appendChild(els['inicio-radar-sw-label']);
  els['inicio-radar-email'].appendChild(els['inicio-radar-sw-retry']);
  els['inicio-radar-email'].appendChild(els['sw-radar-inicio']);
  els['materiais-intro'].appendChild(els['materiais-email']);
  els['materiais-perfil-erro'].appendChild(els['materiais-perfil-recarregar']);
  els['emails-intro'].appendChild(els['emails-email']);
  els['emails-perfil-erro'].appendChild(els['emails-perfil-recarregar']);
  els['salvos-vazio'].appendChild(new El('a', { class: 'conta-more', href: '/blog/' }, onFocus));
  els['lgpd-modal-listas'].textContent = 'o email';
  els['vinculos-adicionar'].textContent = 'Adicionar email';
  els['conta-toast'].appendChild(els['conta-toast-msg']);
  els['conta-toast'].appendChild(els['conta-toast-undo']);

  for (const id of [
    'conta-fora', 'conta-logado', 'conta-entrar-status',
    'inicio-perfil-nota', 'inicio-curso-lista', 'inicio-curso-vazio', 'inicio-curso-erro',
    'inicio-radar-lista', 'inicio-radar-erro', 'inicio-radar-sw-retry', 'sw-radar-inicio',
    'inicio-salvos-lista', 'inicio-salvos-vazio', 'inicio-salvos-erro',
    'p-salvos', 'salvos-erro-load', 'salvos-carregando', 'salvos-filtros', 'salvos-lista', 'salvos-vazio-filtro', 'salvos-vazio',
    'p-cursos', 'curso-sutskever-erro', 'curso-sutskever-recarregar', 'curso-sutskever-prog', 'curso-sutskever-cta',
    'p-materiais', 'materiais-intro', 'materiais-perfil-erro', 'materiais-erro-load',
    'mat-badge-livro-desbloqueando-a-inteligencia-artificial', 'mat-status-livro-desbloqueando-a-inteligencia-artificial',
    'mat-badge-planilha-custos-ia', 'mat-status-planilha-custos-ia',
    'mat-badge-mapa-decisao-ia', 'mat-status-mapa-decisao-ia',
    'p-emails', 'emails-intro', 'emails-perfil-erro', 'emails-erro-load', 'emails-bloqueado', 'emails-carregando', 'emails-lista', 'emails-foot',
    'curso-sutskever-cert', 'curso-chatgpt-cert', 'cert-modal', 'cert-modal-status', 'linkedin-modal', 'linkedin-modal-status',
    'p-perfil', 'perfil-erro-load', 'lgpd-modal', 'lgpd-modal-status', 'conta-toast', 'conta-toast-undo',
    'vinculos-erro-load', 'vinculos-lista', 'vinculos-form', 'vinculos-status', 'vinculos-limite',
    'vinculo-remover-modal', 'vinculo-remover-status',
  ]) {
    els[id].hidden = true;
  }
  els['perfil-salvar'].disabled = true;
  els['sw-radar'].disabled = true;
  els['sw-ei'].disabled = true;
  els['sw-radar-inicio'].disabled = true;
  els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].disabled = true;
  els['mat-btn-planilha-custos-ia'].disabled = true;
  els['mat-btn-mapa-decisao-ia'].disabled = true;

  const tabInicio = new El('a', { href: '#inicio', 'data-tab': 'inicio', 'aria-current': 'page' }, onFocus);
  const tabSalvos = new El('a', { href: '#salvos', 'data-tab': 'salvos' }, onFocus);
  const tabCursos = new El('a', { href: '#cursos', 'data-tab': 'cursos' }, onFocus);
  const tabMateriais = new El('a', { href: '#materiais', 'data-tab': 'materiais' }, onFocus);
  const tabEmails = new El('a', { href: '#emails', 'data-tab': 'emails' }, onFocus);
  const tabPerfil = new El('a', { href: '#perfil', 'data-tab': 'perfil' }, onFocus);

  const docHandlers: Record<string, Array<(e: unknown) => void>> = {};
  const winHandlers: Record<string, Array<(e: unknown) => void>> = {};
  const timers: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
  let nextTimerId = 1;

  const profileData: ProfileMock = {
    email: 'ana@horizonte.com.br',
    name: 'Ana Mendes',
    role: 'Head de Dados',
    company: 'Horizonte',
    company_website: 'horizonte.com.br',
    updated_at: '2026-12-10T03:00:00.000Z',
    ...(opts.profile ?? {}),
  };

  const vinculosStateMock = {
    principal: opts.vinculos?.principal ?? profileData.email,
    login: opts.vinculos?.login ?? profileData.email,
    adicionais: (opts.vinculos?.adicionais ?? []).map((x) => ({ ...x })),
  };

  const state = {
    logged: opts.logged ?? false,
    uid: opts.uid ?? (opts.logged ? 'Uid1' : null),
    firstName: opts.firstName ?? (opts.logged ? 'Ana' : null),
    displayName: opts.displayName !== undefined ? opts.displayName : (opts.logged ? 'Ana Mendes' : null),
    token: opts.token ?? 'jwt-valido',
    signOutCalls: 0,
    requireCalls: 0,
    certificados: (opts.certificados ?? []).map((x) => ({ ...x })),
    salvos: (opts.initialSalvos ?? []).map((x) => ({ ...x })),
    emails: {
      expert_insights: opts.initialEmails?.expert_insights ?? false,
      radar: opts.initialEmails?.radar ?? false,
      bloqueado: opts.initialEmails?.bloqueado ?? false,
      eiOptedOut: opts.initialEmails?.eiOptedOut ?? false,
    },
  };

  const session = opts.session ?? new Storage();
  const local = opts.local ?? new Storage();

  const fetchCalls: Array<{ url: string; init?: FetchInit }> = [];
  const defaultFetch = async (url: string, init?: FetchInit): Promise<FetchResp> => {
    const method = init?.method ?? 'GET';
    if (url === PERFIL_URL && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ...profileData }) };
    }
    if (url === VINCULOS_URL && method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          principal: vinculosStateMock.principal,
          login: vinculosStateMock.login,
          adicionais: vinculosStateMock.adicionais.map((x) => ({ ...x })),
        }),
      };
    }
    if (url === VINCULOS_URL && method === 'POST') {
      return { ok: true, status: 202, json: async () => ({ ok: true }) };
    }
    if (url === VINCULOS_URL && method === 'DELETE') {
      const b = JSON.parse(init?.body ?? '{}') as { email?: string };
      vinculosStateMock.adicionais = vinculosStateMock.adicionais.filter((x) => x.email !== b.email);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (url === PERFIL_URL && method === 'PUT') {
      const b = JSON.parse(init?.body ?? '{}') as Record<string, string>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          email: profileData.email,
          name: (b.name ?? '').trim(),
          role: (b.role ?? '').trim(),
          company: (b.company ?? '').trim(),
          company_website: (b.company_website ?? '').trim().replace(/^https?:\/\/(www\.)?/i, '').toLowerCase(),
          updated_at: '2026-12-10T03:05:00.000Z',
        }),
      };
    }
    if (url === LGPD_URL && method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          mensagem: 'Pedido recebido. Você receberá a confirmação por email em até 15 dias.',
        }),
      };
    }
    if (url === CATALOGO_URL && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ posts: opts.catalogo ?? SAMPLE_CATALOGO }) };
    }
    if (url === RADAR_RSS_URL && method === 'GET') {
      return { ok: true, status: 200, text: async () => opts.radarXml ?? SAMPLE_RADAR_XML };
    }
    if (url === CHAT_URL && method === 'GET') {
      return { ok: true, status: 200, json: async () => (opts.chatProgresso ?? { inscrito: false, aulas: [] }) };
    }
    if (url === CURSO_URL && method === 'GET') {
      return { ok: true, status: 200, json: async () => (opts.cursoProgresso ?? { inscrito: false, aulas: [] }) };
    }
    if (url === CERT_URL && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({
        certificados: state.certificados.map((x) => ({ ...x })), elegiveis: [], linkedin_publicacao_ativa: opts.linkedinAtivo ?? false,
      }) };
    }
    if (url === CERT_URL && method === 'POST') {
      const b = JSON.parse(init?.body ?? '{}') as { curso: string; nome: string };
      const certificado = certMock(b.curso, { nome: b.nome });
      state.certificados.push(certificado);
      return { ok: true, status: 201, json: async () => ({ ok: true, certificado: { ...certificado } }) };
    }
    if (url === MATERIAIS_URL && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ downloads: opts.downloads ?? {} }) };
    }
    if (url === MATERIAL_URL && method === 'POST') {
      const b = JSON.parse(init?.body ?? '{}') as { material?: string };
      const plural = b.material === 'mapa-decisao-ia';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          mensagem: plural
            ? `Enviamos os links para ${profileData.email}. Eles valem por 7 dias.`
            : `Enviamos o link para ${profileData.email}. Ele vale por 7 dias.`,
        }),
      };
    }
    if (url === SALVOS_URL && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ salvos: state.salvos.map((x) => ({ ...x })) }) };
    }
    if (url === SALVOS_URL && method === 'PUT') {
      const b = JSON.parse(init?.body ?? '{}') as { slug: string; read?: boolean; saved_at?: string; only_existing?: boolean };
      const now = '2026-12-10T04:10:00.000Z';
      const existing = state.salvos.find((x) => x.slug === b.slug);
      if (existing) {
        if (typeof b.read === 'boolean') existing.read = b.read;
        existing.updated_at = now;
        return { ok: true, status: 200, json: async () => ({ ok: true, salvo: { ...existing } }) };
      }
      if (b.only_existing === true) {
        return { ok: false, status: 404, json: async () => ({ ok: false, erro: 'Artigo não encontrado nos salvos.' }) };
      }
      const savedAt = (typeof b.saved_at === 'string' && b.saved_at) ? b.saved_at : now;
      const created: SavedEntry = { slug: b.slug, read: Boolean(b.read), saved_at: savedAt, updated_at: now };
      state.salvos.unshift(created);
      return { ok: true, status: 200, json: async () => ({ ok: true, salvo: { ...created } }) };
    }
    if (url.startsWith(SALVOS_URL + '?slug=') && method === 'DELETE') {
      const slug = decodeURIComponent(url.slice((SALVOS_URL + '?slug=').length));
      state.salvos = state.salvos.filter((x) => x.slug !== slug);
      return { ok: true, status: 200, json: async () => ({ ok: true, slug }) };
    }
    if (url === EMAILS_URL && method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          expert_insights: state.emails.bloqueado ? false : state.emails.expert_insights,
          radar: state.emails.bloqueado ? false : state.emails.radar,
          bloqueado: state.emails.bloqueado,
        }),
      };
    }
    if (url === EMAILS_URL && method === 'PUT') {
      const b = JSON.parse(init?.body ?? '{}') as { lista?: string; ativo?: boolean };
      if (b.ativo && state.emails.bloqueado) {
        return {
          ok: false,
          status: 403,
          json: async () => ({
            ok: false,
            bloqueado: true,
            erro: 'Este email está bloqueado para envios no momento. Se quiser reativar, escreva para contact@guifav.dev.',
          }),
        };
      }
      let eiJunto = false;
      if (b.lista === 'radar') {
        if (b.ativo) {
          const wasEi = state.emails.expert_insights;
          state.emails.radar = true;
          if (!wasEi && !state.emails.eiOptedOut) {
            state.emails.expert_insights = true;
            eiJunto = true;
          }
        } else {
          state.emails.radar = false;
        }
      } else if (b.lista === 'expert_insights') {
        if (b.ativo) {
          state.emails.expert_insights = true;
          state.emails.eiOptedOut = false;
        } else {
          state.emails.expert_insights = false;
          state.emails.eiOptedOut = true;
        }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          expert_insights: state.emails.expert_insights,
          radar: state.emails.radar,
          expert_insights_ligado_junto: eiJunto,
        }),
      };
    }
    return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'erro' }) };
  };

  const makeGate = () => {
    const g: Record<string, unknown> = {
      logged: () => state.logged,
      uid: () => (state.logged ? state.uid : null),
      firstName: () => (state.logged ? state.firstName : null),
      displayName: () => (state.logged ? state.displayName : null),
      idToken: opts.idTokenFn ?? (async () => (state.logged ? state.token : null)),
      ready: opts.readyFn ?? (async () => state.logged),
      require: async () => {
        state.requireCalls += 1;
        if (opts.requireFn) return opts.requireFn();
        state.logged = true;
        state.uid = state.uid ?? 'Uid1';
        state.firstName = state.firstName ?? 'Ana';
        return true;
      },
    };
    if (!opts.omitSignOut) {
      g.signOut = async () => {
        state.signOutCalls += 1;
        if (opts.signOutFn) return opts.signOutFn();
        state.logged = false;
        state.uid = null;
        for (const fn of winHandlers['guifav-auth-change'] ?? []) fn({});
      };
    }
    return g;
  };

  const locationObj = { hash: opts.hash ?? '' };
  const ctx: Record<string, unknown> = {
    document: {
      body: bodyEl,
      cookie: opts.cookie ?? '',
      getElementById: (id: string) => els[id] ?? null,
      // Canvas sem contexto 2D: a imagem do certificado não fica pronta, e a janela segue usável.
      createElement: (tag: string) => tag === 'canvas' ? Object.assign(mkEl(tag), { getContext: () => null }) : mkEl(tag),
      // Os controles do teste ficam soltos: basta existir para contar como parte do documento.
      contains: (el: El | null) => Boolean(el),
      createTextNode: (text: string) => { const n = mkEl('#text'); n.textContent = text; return n; },
      querySelector: (sel: string) => {
        if (sel === '#guifav-auth-menu button[role="menuitem"]') return opts.menuSignOutBtn ?? null;
        if (sel === '.conta-tabs a[data-tab="inicio"]') return tabInicio;
        if (sel === '.conta-tabs a[aria-current="page"]') return [tabInicio, tabSalvos, tabCursos, tabMateriais, tabEmails, tabPerfil].find((t) => t.getAttribute('aria-current') === 'page') ?? null;
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel === '.conta-panel') return [els['p-inicio'], els['p-salvos'], els['p-cursos'], els['p-materiais'], els['p-emails'], els['p-perfil']];
        if (sel === '.conta-tabs a[data-tab]') return [tabInicio, tabSalvos, tabCursos, tabMateriais, tabEmails, tabPerfil];
        return [];
      },
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        (docHandlers[type] ??= []).push(fn);
      },
      get activeElement() {
        return activeEl;
      },
    },
    location: locationObj,
    sessionStorage: session,
    localStorage: local,
    DOMParser: FakeDOMParser,
    URL,
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      (winHandlers[type] ??= []).push(fn);
    },
    fetch: async (url: string, init?: FetchInit) => {
      fetchCalls.push({ url, init });
      return comConta(url, init, await (opts.fetchFn ?? defaultFetch)(url, init));
    },
    setTimeout: (fn: () => void, ms: number) => {
      const t = { id: nextTimerId++, fn, ms, cleared: false };
      timers.push(t);
      return t.id;
    },
    clearTimeout: (id: number) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    encodeURIComponent,
    print: () => {},
    Date,
    JSON,
    Promise,
  };
  if (opts.hasGate !== false) ctx.guifavAuthGate = makeGate();
  if (opts.guifavOrigin) ctx.guifavOrigin = opts.guifavOrigin;
  if (opts.guifavGaIds) ctx.guifavGaIds = opts.guifavGaIds;
  ctx.window = ctx;

  vm.createContext(ctx);
  vm.runInContext(CERT_SRC, ctx);
  Object.assign(ctx.guifavCertificado as object, opts.certStub ?? {});
  vm.runInContext(CONTA_SRC, ctx);

  return {
    els,
    tabs: { inicio: tabInicio, salvos: tabSalvos, cursos: tabCursos, materiais: tabMateriais, emails: tabEmails, perfil: tabPerfil },
    location: locationObj,
    state,
    session,
    local,
    fetchCalls,
    timers,
    activeElement: () => activeEl,
    blur: () => { activeEl = null; },
    keydown: (key: string, extra: Record<string, unknown> = {}) => {
      let prevented = false;
      for (const fn of docHandlers.keydown ?? []) {
        fn({ key, preventDefault: () => { prevented = true; }, ...extra });
      }
      return prevented;
    },
    emitWin: (type: string) => {
      for (const fn of winHandlers[type] ?? []) fn({});
    },
    attachGateLater: () => {
      ctx.guifavAuthGate = makeGate();
      for (const fn of winHandlers['guifav-auth-gate'] ?? []) fn({});
    },
  };
}

test('segurança e estrutura estática de /conta/: sem innerHTML em conta.js, 6 abas ativas incluindo Emails e Radar, links reais e GIF direto', () => {
  assert.ok(!CONTA_SRC.includes('innerHTML'), 'conta.js nunca deve usar innerHTML');
  assert.ok(CONTA_HTML.includes('data-tab="emails"'), 'aba Emails e Radar ativa no Corte 5');
  assert.ok(CONTA_HTML.includes('id="p-emails"'), 'painel #p-emails presente');
  assert.ok(CONTA_HTML.includes('id="emails-lista" hidden'), '#emails-lista inicia oculta para nunca mostrar switches como desligado antes da leitura');
  assert.ok(CONTA_HTML.includes('role="switch"'), 'interruptores acessíveis presentes em #p-emails');
  assert.ok(CONTA_HTML.includes('escolhe quais emails quer receber.'), 'lista deslogada atualizada com Emails e Radar');
  assert.ok(CONTA_HTML.includes('href="/assets/ciclo-dados-ia.gif" download data-ga-download="ciclo-dados-ia.gif"'));
  assert.ok(CONTA_HTML.includes('href="https://talkwithdata.ai"'));
  assert.ok(CONTA_HTML.includes('href="https://ia-caramelo.com"'));
  assert.ok(CONTA_HTML.includes('href="/ferramentas/llm-ranking/"'));
  assert.ok(CONTA_HTML.includes('href="/ferramentas/seo-geo-aeo-framework/framework-seo-aeo.html"'));
  assert.ok(CONTA_HTML.includes('href="/cursos/chatgpt-no-dia-a-dia/"'));
  assert.ok(CONTA_HTML.includes('href="/cursos/matematica-e-estatistica-para-ia/"'));
  // Item 9: redação da aba Emails alinhada com a Decisão 2 e com a Política.
  assert.ok(
    CONTA_HTML.includes(
      'Emails enviados para <strong id="emails-email"></strong>. Ao ligar o Radar, os Expert Insights ligam junto, a menos que você já os tenha desligado; depois, cada um liga e desliga separadamente. As mudanças valem na hora.',
    ),
    'texto da aba Emails deve refletir a regra de desligamento individual dos Expert Insights',
  );
  assert.ok(!CONTA_HTML.includes('pela primeira vez'), 'redação antiga "pela primeira vez" não deve mais aparecer');
  // Item 5: intros com email iniciam ocultas e alertas de falha de perfil trazem o texto aprovado.
  assert.ok(CONTA_HTML.includes('id="materiais-intro" hidden'));
  assert.ok(CONTA_HTML.includes('id="emails-intro" hidden'));
  assert.equal(
    CONTA_HTML.split('Não foi possível carregar seu perfil agora. Tente novamente para ver seu email e usar esta seção.').length - 1,
    2,
    'aviso aprovado de falha de perfil deve constar nas abas Materiais e Emails',
  );
  // Item 4: interruptor do Radar no Início é único no DOM e nunca recriado dinamicamente em conta.js.
  assert.equal(CONTA_HTML.split('id="sw-radar-inicio"').length - 1, 1);
  assert.equal(CONTA_HTML.split('id="inicio-radar-sw-label"').length - 1, 1);
  assert.equal(CONTA_HTML.split('id="inicio-radar-sw-retry"').length - 1, 1);
  assert.ok(!CONTA_SRC.includes("setAttribute('id', 'sw-radar-inicio')"));
  assert.ok(!CONTA_SRC.includes("setAttribute('id', 'inicio-radar-sw-label')"));
});

test('sem guifavAuthGate (ex.: prévia local), sai do carregamento no timeout e mostra estado deslogado', () => {
  const s = setupConta({ hasGate: false });
  assert.equal(s.els['conta-carregando'].hidden, false);
  assert.equal(s.els['conta-fora'].hidden, true);
  assert.equal(s.els['conta-logado'].hidden, true);

  const gateTimer = s.timers.find((t) => t.ms === 5000);
  assert.ok(gateTimer);
  gateTimer!.fn();
  assert.equal(s.els['conta-carregando'].hidden, true);
  assert.equal(s.els['conta-fora'].hidden, false);

  s.els['conta-entrar'].dispatch('click');
  assert.equal(s.els['conta-entrar-status'].hidden, false);
  assert.match(s.els['conta-entrar-status'].textContent, /guifav\.dev/);
});

test('estado deslogado: ready() false mostra Entrar; clique chama require() e trata falha ou sucesso', async () => {
  let ok = false;
  const s = setupConta({
    logged: false,
    hash: '#perfil',
    requireFn: async () => {
      if (ok) {
        s.state.logged = true;
        s.state.uid = 'UidAna';
      }
      return ok;
    },
  });
  await flush();
  assert.equal(s.els['conta-carregando'].hidden, true);
  assert.equal(s.els['conta-fora'].hidden, false);
  assert.equal(s.els['conta-logado'].hidden, true);
  assert.equal(s.fetchCalls.length, 0);

  s.els['conta-entrar'].dispatch('click');
  await flush();
  assert.equal(s.state.requireCalls, 1);
  assert.equal(s.els['conta-entrar'].disabled, false);
  assert.match(s.els['conta-entrar-status'].textContent, /não foi concluído/);

  ok = true;
  s.els['conta-entrar'].dispatch('click');
  await flush();
  assert.equal(s.els['conta-logado'].hidden, false);
  assert.equal(s.els['conta-fora'].hidden, true);
  assert.equal(s.els['conta-email'].textContent, 'ana@horizonte.com.br');
});

test('aba #perfil: GET /conta/perfil preenche campos e saudação sem chamar outras abas; PUT salva e normaliza', async () => {
  const s = setupConta({ logged: true, uid: 'UidAna', token: 'tok-ana', hash: '#perfil' });
  await flush();

  assert.equal(s.fetchCalls.length, 2);
  assert.deepEqual(
    s.fetchCalls.map((c) => `${c.init?.method}:${c.url}`).sort(),
    [`GET:${PERFIL_URL}`, `GET:${VINCULOS_URL}`].sort(),
  );
  assert.equal(s.fetchCalls[0].init?.headers?.Authorization, 'Bearer tok-ana');

  assert.equal(s.els['conta-carregando'].hidden, true);
  assert.equal(s.els['conta-logado'].hidden, false);
  assert.equal(s.els['p-perfil'].hidden, false);
  assert.equal(s.els['p-inicio'].hidden, true);
  assert.equal(s.els['p-salvos'].hidden, true);
  assert.equal(s.tabs.perfil.getAttribute('aria-current'), 'page');
  assert.equal(s.tabs.inicio.getAttribute('aria-current'), null);
  assert.equal(s.els['conta-saudacao'].textContent, 'Olá, Ana');
  assert.equal(s.els['conta-email'].textContent, 'ana@horizonte.com.br');
  assert.equal(s.els['materiais-email'].textContent, 'ana@horizonte.com.br');
  assert.equal(s.els['f-email'].value, 'ana@horizonte.com.br');
  assert.equal(s.els['lgpd-modal-email'].textContent, 'ana@horizonte.com.br');
  assert.equal(s.els['f-nome'].value, 'Ana Mendes');
  assert.equal(s.els['f-cargo'].value, 'Head de Dados');
  assert.equal(s.els['f-emp'].value, 'Horizonte');
  assert.equal(s.els['f-site'].value, 'horizonte.com.br');
  assert.equal(s.els['perfil-salvar'].disabled, false);

  s.els['f-nome'].value = 'Beatriz Lima';
  s.els['f-cargo'].value = 'CTO';
  s.els['f-emp'].value = 'Nova Tech';
  s.els['f-site'].value = 'https://www.NovaTech.com.br';
  s.els['perfil-form'].dispatch('submit');
  await flush();

  assert.equal(s.fetchCalls.length, 3);
  const putCall = s.fetchCalls[2];
  assert.equal(putCall.url, PERFIL_URL);
  assert.equal(putCall.init?.method, 'PUT');
  assert.equal(putCall.init?.headers?.['Content-Type'], 'application/json');
  assert.equal(s.els['f-site'].value, 'novatech.com.br');
  assert.equal(s.els['conta-saudacao'].textContent, 'Olá, Beatriz');
  assert.equal(s.els['perfil-status'].textContent, 'Perfil salvo.');
  assert.equal(s.els['conta-toast'].hidden, false);
  assert.equal(s.els['conta-toast-msg'].textContent, 'Perfil salvo.');
  assert.equal(s.els['conta-toast-undo'].hidden, true);
});

test('aba #perfil: pré-preenche Nome com gate.displayName() só quando updated_at === null e respeita Nome vazio já salvo', async () => {
  // 1) Perfil ainda nunca salvo (updated_at: null, name: ''): pré-preenche f-nome só no cliente, sem disparar PUT.
  const sNew = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#perfil',
    displayName: 'Ana Paula Mendes',
    profile: { name: '', role: '', company: '', company_website: '', updated_at: null },
  });
  await flush();
  assert.equal(sNew.els['f-nome'].value, 'Ana Paula Mendes');
  assert.equal(sNew.fetchCalls.filter((c) => c.url === PERFIL_URL && c.init?.method === 'PUT').length, 0);

  // 2) Sanitização defensiva em conta.js (espaços/controle, rejeita @, trunca em 200 caracteres).
  const sDirty = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#perfil',
    displayName: '  Maria\n\t  Silva\u0007  ',
    profile: { name: '', updated_at: null },
  });
  await flush();
  assert.equal(sDirty.els['f-nome'].value, 'Maria Silva');

  const sEmail = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#perfil',
    displayName: 'ana@horizonte.com.br',
    profile: { name: '', updated_at: null },
  });
  await flush();
  assert.equal(sEmail.els['f-nome'].value, '');

  const sLong = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#perfil',
    displayName: 'B'.repeat(230),
    profile: { name: '', updated_at: null },
  });
  await flush();
  assert.equal(sLong.els['f-nome'].value, 'B'.repeat(200));

  // 3) Perfil já salvo antes com Nome deixado em branco (updated_at !== null, name: ''): NÃO sobrescreve com displayName.
  const sSavedBlank = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#perfil',
    displayName: 'Ana Paula Mendes',
    profile: { name: '', role: 'CTO', company: 'Horizonte', updated_at: '2026-12-10T03:00:00.000Z' },
  });
  await flush();
  assert.equal(sSavedBlank.els['f-nome'].value, '', 'perfil já salvo com nome vazio deve permanecer vazio');

  // 4) Perfil já salvo com nome próprio: mantém o nome salvo no D1.
  const sSavedCustom = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#perfil',
    displayName: 'Ana Paula Mendes',
    profile: { name: 'Ana M.', updated_at: '2026-12-10T03:00:00.000Z' },
  });
  await flush();
  assert.equal(sSavedCustom.els['f-nome'].value, 'Ana M.');
});

test('falha em GET /conta/perfil bloqueia salvar até recarregar com sucesso; PUT 400 exibe erro da API', async () => {
  let failGet = true;
  let failPut = false;
  const s = setupConta({
    logged: true,
    uid: 'Uid1',
    hash: '#perfil',
    fetchFn: async (url, init) => {
      if (url === PERFIL_URL && (init?.method ?? 'GET') === 'GET') {
        if (failGet) return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha temporária.' }) };
        return {
          ok: true,
          status: 200,
          json: async () => ({ email: 'ana@x.com', name: '', role: '', company: '', company_website: '', updated_at: null }),
        };
      }
      if (url === PERFIL_URL && init?.method === 'PUT' && failPut) {
        return { ok: false, status: 400, json: async () => ({ ok: false, erro: 'Informe um site público válido.' }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  await flush();

  assert.equal(s.els['perfil-erro-load'].hidden, false);
  assert.equal(s.els['perfil-salvar'].disabled, true, 'não pode sobrescrever perfil se GET falhou');

  failGet = false;
  s.els['perfil-recarregar'].dispatch('click');
  await flush();
  assert.equal(s.els['perfil-erro-load'].hidden, true);
  assert.equal(s.els['perfil-salvar'].disabled, false);

  failPut = true;
  s.els['f-site'].value = 'localhost';
  s.els['perfil-form'].dispatch('submit');
  await flush();
  assert.equal(s.els['perfil-status'].textContent, 'Informe um site público válido.');
  assert.match(s.els['perfil-status'].attrs.class, /is-err/);
});

test('Sair limpa dados pessoais, salvos, cursos e materiais do DOM; resposta atrasada de conta anterior é descartada', async () => {
  let resolveSlowGet: ((v: FetchResp) => void) | null = null;
  let callIdx = 0;
  const s = setupConta({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    hash: '#perfil',
    fetchFn: async (url) => {
      if (url === PERFIL_URL) {
        callIdx += 1;
        if (callIdx === 1) {
          return new Promise((r) => { resolveSlowGet = r; });
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ email: 'conta-b@x.com', name: 'Bruno', role: '', company: '', company_website: '', updated_at: null }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ salvos: [], posts: [], downloads: {}, inscrito: false, aulas: [] }) };
    },
  });
  await flush();
  assert.ok(resolveSlowGet, 'GET de UidA em andamento');

  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();
  assert.equal(s.els['conta-email'].textContent, 'conta-b@x.com');

  resolveSlowGet!({
    ok: true,
    status: 200,
    json: async () => ({ email: 'conta-a@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }),
  });
  await flush();
  assert.equal(s.els['conta-email'].textContent, 'conta-b@x.com');

  s.els['conta-sair'].dispatch('click');
  await flush();
  assert.equal(s.state.signOutCalls, 1);
  assert.equal(s.els['conta-fora'].hidden, false);
  assert.equal(s.els['conta-logado'].hidden, true);
  assert.equal(s.els['conta-email'].textContent, '');
  assert.equal(s.els['materiais-email'].textContent, '');
  assert.equal(s.els['f-email'].value, '');
  assert.equal(s.els['f-nome'].value, '');
  assert.equal(s.els['lgpd-modal-email'].textContent, '');
  assert.equal(s.els['salvos-lista'].children.length, 0);
  assert.equal(s.els['inicio-curso-lista'].children.length, 0);
});

test('modal LGPD acessível (foco, Tab, Escape, backdrop) e tratamento de 200, 429 (trava 24 h) e 502', async () => {
  let lgpdResp: FetchResp = { ok: true, status: 200, json: async () => ({ ok: true, mensagem: 'Pedido recebido. Em até 15 dias.' }) };
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#perfil',
    fetchFn: async (url, init) => {
      if (url === PERFIL_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ email: 'ana@horizonte.com.br', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }),
        };
      }
      if (url === VINCULOS_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, principal: 'ana@horizonte.com.br', login: 'ana@horizonte.com.br', adicionais: [] }),
        };
      }
      if (url === LGPD_URL && init?.method === 'POST') return lgpdResp;
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  s.els['lgpd-abrir'].focus();
  s.els['lgpd-abrir'].dispatch('click');
  assert.equal(s.els['lgpd-modal'].hidden, false);
  assert.equal(s.els['lgpd-confirmar'].disabled, true, 'aguarda revalidação ao abrir');
  assert.equal(s.els['conta-page'].inert, true);
  assert.equal(s.els['conta-page'].getAttribute('aria-hidden'), 'true');
  assert.equal(s.activeElement(), s.els['lgpd-cancelar']);

  await flush();
  assert.equal(s.els['lgpd-confirmar'].disabled, false);

  assert.equal(s.keydown('Tab', { shiftKey: true }), true);
  assert.equal(s.activeElement(), s.els['lgpd-confirmar']);
  assert.equal(s.keydown('Tab', { shiftKey: false }), true);
  assert.equal(s.activeElement(), s.els['lgpd-cancelar']);

  assert.equal(s.keydown('Escape'), true);
  assert.equal(s.els['lgpd-modal'].hidden, true);
  assert.equal(s.els['conta-page'].inert, false);
  assert.equal(s.els['conta-page'].getAttribute('aria-hidden'), null);
  assert.equal(s.activeElement(), s.els['lgpd-abrir']);

  s.els['lgpd-abrir'].dispatch('click');
  await flush();
  assert.equal(s.els['lgpd-modal'].hidden, false);
  s.els['lgpd-modal'].dispatch('click', { target: s.els['lgpd-modal'] });
  assert.equal(s.els['lgpd-modal'].hidden, true);

  lgpdResp = {
    ok: false,
    status: 429,
    json: async () => ({ ok: false, erro: 'Você já enviou um pedido de remoção nas últimas 24 horas.' }),
  };
  s.els['lgpd-abrir'].dispatch('click');
  await flush();
  s.els['lgpd-confirmar'].dispatch('click');
  await flush();
  assert.equal(s.els['lgpd-modal'].hidden, false);
  assert.equal(s.els['lgpd-modal-status'].hidden, false);
  assert.match(s.els['lgpd-modal-status'].textContent, /24 horas/);

  lgpdResp = {
    ok: false,
    status: 502,
    json: async () => ({ ok: false, erro: 'Não foi possível enviar seu pedido agora.' }),
  };
  s.els['lgpd-confirmar'].dispatch('click');
  await flush();
  assert.equal(s.els['lgpd-modal'].hidden, false);
  assert.match(s.els['lgpd-modal-status'].textContent, /Não foi possível/);

  lgpdResp = {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, mensagem: 'Pedido recebido. Você receberá a confirmação por email em até 15 dias.' }),
  };
  s.els['lgpd-confirmar'].dispatch('click');
  await flush();
  assert.equal(s.els['lgpd-modal'].hidden, true);
  assert.equal(s.els['conta-page'].inert, false);
  assert.equal(s.els['conta-page'].getAttribute('aria-hidden'), null);
  assert.equal(s.activeElement(), s.els['lgpd-abrir']);
  assert.equal(s.els['conta-toast'].hidden, false);
  assert.match(s.els['conta-toast-msg'].textContent, /15 dias/);
});

test('modal LGPD durante envio pendente: aria-busy, foco preso no modal em Tab/Shift+Tab e Escape bloqueado', async () => {
  let resolvePost!: (v: FetchResp) => void;
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#perfil',
    fetchFn: async (url, init) => {
      if (url === PERFIL_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ email: 'ana@horizonte.com.br', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }),
        };
      }
      if (url === VINCULOS_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, principal: 'ana@horizonte.com.br', login: 'ana@horizonte.com.br', adicionais: [] }),
        };
      }
      if (url === LGPD_URL && init?.method === 'POST') {
        return new Promise((r) => { resolvePost = r; });
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  s.els['lgpd-abrir'].focus();
  s.els['lgpd-abrir'].dispatch('click');
  await flush();
  s.els['lgpd-confirmar'].dispatch('click');
  await flush();

  assert.equal(s.els['lgpd-modal'].getAttribute('aria-busy'), 'true');
  assert.equal(s.els['lgpd-cancelar'].disabled, true);
  assert.equal(s.els['lgpd-confirmar'].disabled, true);
  assert.equal(s.activeElement(), s.els['lgpd-modal-box']);

  assert.equal(s.keydown('Tab', { shiftKey: false }), true);
  assert.equal(s.activeElement(), s.els['lgpd-modal-box']);
  assert.equal(s.keydown('Tab', { shiftKey: true }), true);
  assert.equal(s.activeElement(), s.els['lgpd-modal-box']);

  assert.equal(s.keydown('Escape'), true);
  assert.equal(s.els['lgpd-modal'].hidden, false);

  resolvePost({ ok: true, status: 200, json: async () => ({ ok: true, mensagem: 'Pedido recebido.' }) });
  await flush();
  assert.equal(s.els['lgpd-modal'].hidden, true);
  assert.equal(s.els['lgpd-modal'].getAttribute('aria-busy'), null);
  assert.equal(s.els['conta-page'].inert, false);
  assert.equal(s.activeElement(), s.els['lgpd-abrir']);
});

test('fallback do botão Sair sem gate.signOut (cache antigo de auth.js): aciona menu do cabeçalho ou avisa o usuário', async () => {
  const menuBtn = new El('button', { role: 'menuitem' });
  const s1 = setupConta({ logged: true, uid: 'Uid1', hash: '#perfil', omitSignOut: true, menuSignOutBtn: menuBtn });
  await flush();
  s1.els['conta-sair'].dispatch('click');
  assert.equal(menuBtn.clicked, 1);

  const s2 = setupConta({ logged: true, uid: 'Uid1', hash: '#perfil', omitSignOut: true, menuSignOutBtn: null });
  await flush();
  s2.els['conta-sair'].dispatch('click');
  assert.equal(s2.els['conta-toast'].hidden, false);
  assert.match(s2.els['conta-toast-msg'].textContent, /menu da conta/);
});

test('aba Início (padrão sem hash): faixa de perfil incompleto + Agora não em sessionStorage + progresso Sutskever 30 + Radar RSS + 3 últimos salvos', async () => {
  const session = new Storage();
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    session,
    profile: { role: '', company: '' },
    cursoProgresso: { inscrito: true, aulas: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
    initialSalvos: [
      { slug: 'mcp-ou-aplicacao-dados-da-empresa-na-ia', read: false, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:00:00.000Z' },
      { slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa', read: false, saved_at: '2026-12-05T10:00:00.000Z', updated_at: '2026-12-05T10:00:00.000Z' },
      { slug: 'rag-contexto-longo-ou-text-to-sql-teste-80-contratos', read: false, saved_at: '2026-12-03T10:00:00.000Z', updated_at: '2026-12-03T10:00:00.000Z' },
      { slug: 'post-quarto-mais-antigo', read: false, saved_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z' },
    ],
  });
  await flush();

  // Sem hash abre #inicio por padrão.
  assert.equal(s.els['p-inicio'].hidden, false);
  assert.equal(s.els['p-salvos'].hidden, true);
  assert.equal(s.els['p-cursos'].hidden, true);
  assert.equal(s.els['p-materiais'].hidden, true);
  assert.equal(s.els['p-perfil'].hidden, true);
  assert.equal(s.tabs.inicio.getAttribute('aria-current'), 'page');

  // Faixa de perfil incompleto: faltam cargo e empresa.
  assert.equal(s.els['inicio-perfil-nota'].hidden, false);
  assert.equal(s.els['inicio-perfil-nota-msg'].textContent, 'Seu perfil está incompleto: falta cargo e empresa.');

  // Clicar "Agora não" com foco nele move o foco para fora do banner ANTES de ocultar e grava chave vinculada ao UID.
  s.els['inicio-perfil-agora-nao'].focus();
  assert.equal(s.activeElement(), s.els['inicio-perfil-agora-nao']);
  s.els['inicio-perfil-agora-nao'].dispatch('click');
  assert.equal(s.els['inicio-perfil-nota'].hidden, true);
  assert.equal(s.activeElement(), s.tabs.inicio, 'foco deve sair do banner oculto para um controle visível');
  assert.equal(s.els['inicio-perfil-nota'].contains(s.activeElement()), false);
  assert.equal(session.getItem('guifav_conta_perfil_nota_dispensada:UidAna'), '1');

  // Nova carga da página com outra conta (UidBruno) na mesma sessão: faixa aparece normalmente para B!
  const sAccountB = setupConta({ logged: true, uid: 'UidBruno', session, profile: { role: '', company: '' } });
  await flush();
  assert.equal(sAccountB.els['inicio-perfil-nota'].hidden, false, 'dispensa da conta A nunca pode esconder faixa da conta B');

  // Se conta A voltar na mesma sessão, faixa continua oculta para A.
  const sSameSession = setupConta({ logged: true, uid: 'UidAna', session, profile: { role: '', company: '' } });
  await flush();
  assert.equal(sSameSession.els['inicio-perfil-nota'].hidden, true);

  // Só cargo faltando / só empresa faltando / completo.
  const sOnlyRole = setupConta({ logged: true, uid: 'UidAna', profile: { role: '', company: 'Horizonte' } });
  await flush();
  assert.equal(sOnlyRole.els['inicio-perfil-nota-msg'].textContent, 'Seu perfil está incompleto: falta cargo.');

  const sOnlyComp = setupConta({ logged: true, uid: 'UidAna', profile: { role: 'CTO', company: '' } });
  await flush();
  assert.equal(sOnlyComp.els['inicio-perfil-nota-msg'].textContent, 'Seu perfil está incompleto: falta empresa.');

  // Salvar perfil completo esconde a faixa automaticamente.
  sOnlyComp.els['f-emp'].value = 'Horizonte';
  sOnlyComp.els['perfil-form'].dispatch('submit');
  await flush();
  assert.equal(sOnlyComp.els['inicio-perfil-nota'].hidden, true);

  // Bloco Continuar estudando: 11 de 30 -> próxima Aula 12, Order Matters.
  assert.equal(s.els['inicio-curso-lista'].hidden, false);
  assert.equal(s.els['inicio-curso-vazio'].hidden, true);
  const cursoRow = s.els['inicio-curso-lista'].children[0];
  assert.match(cursoRow.textContent, /Sutskever 30/);
  assert.match(cursoRow.textContent, /Próxima: Aula 12, Order Matters · 11 de 30 aulas/);
  const cursoBar = cursoRow.findAll((e) => e.tag === 'i')[0];
  assert.equal(cursoBar.getAttribute('style'), 'width:37%');
  const cursoCta = cursoRow.findAll((e) => e.tag === 'a')[0];
  assert.equal(cursoCta.getAttribute('href'), '/cursos/sutskever-30/12-order-matters/');
  assert.equal(cursoCta.textContent, 'Continuar');

  // Bloco Radar: primeiro item do RSS com data PT-BR, título, link validado e description; ignora content:encoded e segundo item.
  assert.equal(s.els['inicio-radar-lista'].hidden, false);
  assert.equal(s.els['inicio-radar-erro'].hidden, true);
  const radarRow = s.els['inicio-radar-lista'].children[0];
  assert.match(radarRow.textContent, /9 de dezembro de 2026/);
  assert.match(radarRow.textContent, /Resumo da edição de hoje\./);
  assert.ok(!radarRow.textContent.includes('Conteúdo longo ignorado'), 'nunca deve ler content:encoded');
  assert.ok(!radarRow.textContent.includes('Edição anterior'));
  const radarLink = radarRow.findAll((e) => e.tag === 'a')[0];
  assert.equal(radarLink.getAttribute('href'), 'https://guifav.dev/radar/2026-12-09/');

  // Bloco Salvos recentemente: mostra exatamente os 3 últimos de 4 salvos.
  assert.equal(s.els['inicio-salvos-lista'].hidden, false);
  assert.equal(s.els['inicio-salvos-lista'].children.length, 3);
  assert.deepEqual(
    s.els['inicio-salvos-lista'].children.map((li) => li.getAttribute('data-slug')),
    [
      'mcp-ou-aplicacao-dados-da-empresa-na-ia',
      'quanto-custa-rodar-ia-sobre-dados-da-empresa',
      'rag-contexto-longo-ou-text-to-sql-teste-80-contratos',
    ],
  );

  // Trocar de #inicio para #salvos e #cursos reaproveita cache sem repetir GET.
  const cursoGetsBefore = s.fetchCalls.filter((c) => c.url === CURSO_URL).length;
  const salvosGetsBefore = s.fetchCalls.filter((c) => c.url === SALVOS_URL).length;
  s.location.hash = '#salvos';
  s.emitWin('hashchange');
  s.location.hash = '#cursos';
  s.emitWin('hashchange');
  await flush();
  assert.equal(s.fetchCalls.filter((c) => c.url === CURSO_URL).length, cursoGetsBefore);
  assert.equal(s.fetchCalls.filter((c) => c.url === SALVOS_URL).length, salvosGetsBefore);
});

test('aba Início: Radar rejeita link malicioso / traversal, mantém HTML como texto e faz fallback em erro ou XML inválido', async () => {
  for (const badLink of [
    'javascript:alert(1)',
    'https://evil.example/radar/2026-12-09/',
    'http://guifav.dev/radar/2026-12-09/',
    '//evil.example/radar/2026-12-09/',
    'https://guifav.dev/radar/../../admin/',
  ]) {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><item>
      <title>Edição &lt;b&gt;Segura&lt;/b&gt;</title>
      <link>${badLink}</link>
      <pubDate>Wed, 09 Dec 2026 10:00:00 +0000</pubDate>
      <description>&lt;img src=x onerror=alert(1)&gt;</description>
      <content:encoded>&lt;script&gt;evil()&lt;/script&gt;</content:encoded>
    </item></channel></rss>`;
    const s = setupConta({ logged: true, uid: 'UidAna', radarXml: xml });
    await flush();
    const link = s.els['inicio-radar-lista'].findAll((e) => e.tag === 'a')[0];
    assert.equal(link.getAttribute('href'), '/radar/', `deve rejeitar ${badLink}`);
    assert.equal(link.textContent, 'Edição <b>Segura</b>');
    assert.match(s.els['inicio-radar-lista'].textContent, /<img src=x onerror=alert\(1\)>/);
    assert.ok(!s.els['inicio-radar-lista'].textContent.includes('evil()'));
  }

  // XML inválido -> fallback discreto.
  const sInvalid = setupConta({ logged: true, uid: 'UidAna', radarXml: '<html>nao e xml</html>' });
  await flush();
  assert.equal(sInvalid.els['inicio-radar-lista'].hidden, true);
  assert.equal(sInvalid.els['inicio-radar-erro'].hidden, false);

  // Erro de rede no RSS -> fallback discreto sem quebrar o resto da aba.
  const sFail = setupConta({
    logged: true,
    uid: 'UidAna',
    fetchFn: async (url) => {
      if (url === PERFIL_URL) {
        return { ok: true, status: 200, json: async () => ({ email: 'ana@x.com', name: 'Ana', role: 'CTO', company: 'X', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL) {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'ana@x.com', login: 'ana@x.com', adicionais: [] }) };
      }
      if (url === RADAR_RSS_URL) throw new Error('offline');
      if (url === CURSO_URL || url === CHAT_URL) return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
      if (url === SALVOS_URL) return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      if (url === CATALOGO_URL) return { ok: true, status: 200, json: async () => ({ posts: [] }) };
      return { ok: false, status: 500 };
    },
  });
  await flush();
  assert.equal(sFail.els['inicio-radar-erro'].hidden, false);
  assert.equal(sFail.els['inicio-curso-vazio'].hidden, false);
  assert.equal(sFail.els['inicio-salvos-vazio'].hidden, false);
});

test('aba Cursos (#cursos): 0 aulas mostra Começar sem barra; 11 aulas mostra Continuar + barra 37%; 30 aulas mostra Rever curso', async () => {
  // 0 aulas
  const s0 = setupConta({ logged: true, uid: 'UidAna', hash: '#cursos', cursoProgresso: { inscrito: false, aulas: [] } });
  await flush();
  assert.equal(s0.els['p-cursos'].hidden, false);
  assert.equal(s0.els['curso-sutskever-carregando'].hidden, true);
  assert.equal(s0.els['curso-sutskever-erro'].hidden, true);
  assert.equal(s0.els['curso-sutskever-recarregar'].hidden, true);
  assert.equal(s0.els['curso-sutskever-prog'].hidden, true);
  assert.equal(s0.els['curso-sutskever-cta'].hidden, false);
  assert.equal(s0.els['curso-sutskever-cta'].textContent, 'Começar');
  assert.equal(s0.els['curso-sutskever-cta'].getAttribute('href'), '/cursos/sutskever-30/');
  assert.equal(s0.els['curso-sutskever-cta'].getAttribute('class'), 'conta-btn');

  // 11 aulas
  const s11 = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#cursos',
    cursoProgresso: { inscrito: true, aulas: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
  });
  await flush();
  assert.equal(s11.els['curso-sutskever-carregando'].hidden, true);
  assert.equal(s11.els['curso-sutskever-erro'].hidden, true);
  assert.equal(s11.els['curso-sutskever-recarregar'].hidden, true);
  assert.equal(s11.els['curso-sutskever-prog'].hidden, false);
  assert.equal(s11.els['curso-sutskever-cta'].hidden, false);
  assert.equal(s11.els['curso-sutskever-bar'].getAttribute('style'), 'width:37%');
  assert.equal(s11.els['curso-sutskever-texto'].textContent, '11 de 30 aulas');
  assert.equal(s11.els['curso-sutskever-cta'].textContent, 'Continuar');
  assert.equal(s11.els['curso-sutskever-cta'].getAttribute('href'), '/cursos/sutskever-30/12-order-matters/');
  assert.equal(s11.els['curso-sutskever-cta'].getAttribute('class'), 'conta-btn btn-primary');

  // 30 aulas (concluído)
  const all30 = Array.from({ length: 30 }, (_, i) => i + 1);
  const s30 = setupConta({ logged: true, uid: 'UidAna', hash: '#cursos', cursoProgresso: { inscrito: true, aulas: all30 } });
  await flush();
  assert.equal(s30.els['curso-sutskever-bar'].getAttribute('style'), 'width:100%');
  assert.match(s30.els['curso-sutskever-texto'].textContent, /Curso concluído · 30 de 30 aulas/);
  assert.equal(s30.els['curso-sutskever-cta'].textContent, 'Rever curso');
  assert.equal(s30.els['curso-sutskever-cta'].getAttribute('href'), '/cursos/sutskever-30/');
});

test('aba Cursos (#cursos): loading e erro 500 ocultam Começar; Tentar novamente recupera o progresso', async () => {
  let cursoCall = 0;
  let resolveFirst!: (v: FetchResp) => void;
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#cursos',
    fetchFn: async (url) => {
      if (url === PERFIL_URL) {
        return { ok: true, status: 200, json: async () => ({ email: 'ana@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL) {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'ana@x.com', login: 'ana@x.com', adicionais: [] }) };
      }
      if (url === CURSO_URL) {
        cursoCall += 1;
        if (cursoCall === 1) return new Promise<FetchResp>((r) => { resolveFirst = r; });
        return { ok: true, status: 200, json: async () => ({ inscrito: true, aulas: [1, 2, 3, 4] }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  await flush();

  // Estado loading: mostra aviso de carregamento e NÃO exibe "Começar".
  assert.ok(resolveFirst);
  assert.equal(s.els['curso-sutskever-carregando'].hidden, false);
  assert.equal(s.els['curso-sutskever-erro'].hidden, true);
  assert.equal(s.els['curso-sutskever-recarregar'].hidden, true);
  assert.equal(s.els['curso-sutskever-cta'].hidden, true, 'nunca mostra Começar durante loading');

  // Erro 500: mostra aviso de erro + botão Tentar novamente e NÃO exibe "Começar".
  resolveFirst({ ok: false, status: 500, json: async () => ({ ok: false }) });
  await flush();
  assert.equal(s.els['curso-sutskever-carregando'].hidden, true);
  assert.equal(s.els['curso-sutskever-erro'].hidden, false);
  assert.equal(s.els['curso-sutskever-recarregar'].hidden, false);
  assert.equal(s.els['curso-sutskever-cta'].hidden, true, 'nunca mostra Começar em caso de erro 500');

  // Clique em Tentar novamente recupera o progresso real (4 de 30 aulas).
  s.els['curso-sutskever-recarregar'].dispatch('click');
  await flush();
  assert.equal(s.els['curso-sutskever-carregando'].hidden, true);
  assert.equal(s.els['curso-sutskever-erro'].hidden, true);
  assert.equal(s.els['curso-sutskever-recarregar'].hidden, true);
  assert.equal(s.els['curso-sutskever-prog'].hidden, false);
  assert.equal(s.els['curso-sutskever-texto'].textContent, '4 de 30 aulas');
  assert.equal(s.els['curso-sutskever-cta'].hidden, false);
  assert.equal(s.els['curso-sutskever-cta'].textContent, 'Continuar');
});

test('aba Materiais (#materiais): erro 500 em GET /conta/materiais mostra aviso discreto sem bloquear envio e Tentar novamente recupera badges', async () => {
  let matCalls = 0;
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#materiais',
    fetchFn: async (url, init) => {
      if (url === PERFIL_URL) {
        return { ok: true, status: 200, json: async () => ({ email: 'ana@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL) {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'ana@x.com', login: 'ana@x.com', adicionais: [] }) };
      }
      if (url === MATERIAIS_URL) {
        matCalls += 1;
        if (matCalls === 1) return { ok: false, status: 500, json: async () => ({ ok: false }) };
        return { ok: true, status: 200, json: async () => ({ downloads: { 'planilha-custos-ia': `${ANO}-12-04T10:00:00.000Z` } }) };
      }
      if (url === MATERIAL_URL && init?.method === 'POST') {
        return { ok: true, status: 200, json: async () => ({ ok: true, mensagem: 'Enviamos o link para ana@x.com. Ele vale por 7 dias.' }) };
      }
      return { ok: false, status: 500 };
    },
  });
  await flush();

  // 500 exibe aviso discreto com Tentar novamente, sem bloquear os botões de envio.
  assert.equal(s.els['materiais-erro-load'].hidden, false);
  assert.equal(s.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].disabled, false);
  assert.equal(s.els['mat-badge-planilha-custos-ia'].hidden, true);

  // Envio de material continua funcionando normalmente mesmo com falha de histórico.
  s.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].dispatch('click');
  await flush();
  assert.equal(s.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].hidden, true);
  assert.match(s.els['mat-status-livro-desbloqueando-a-inteligencia-artificial'].textContent, /Enviamos o link/);

  // Clique em Tentar novamente oculta o aviso e exibe o selo de download.
  s.els['materiais-recarregar'].dispatch('click');
  await flush();
  assert.equal(s.els['materiais-erro-load'].hidden, true);
  assert.equal(s.els['mat-badge-planilha-custos-ia'].hidden, false);
  assert.equal(s.els['mat-badge-planilha-custos-ia'].textContent, ' · baixado em 4 dez');
});

test('aba Materiais e ferramentas (#materiais): exibe selos de download, envia ga_cid/ga_sid só com consentimento, move foco para status e trata erro', async () => {
  // 1) Com consentimento granted + cookies GA4 + origem em sessionStorage.
  const localGranted = new Storage();
  localGranted.setItem('consent-v1', JSON.stringify({ v: 'granted', t: Date.now() - 1000 }));
  const sessionOrig = new Storage();
  sessionOrig.setItem('site_origin_v1', JSON.stringify({
    canal: 'social',
    fonte: 'linkedin',
    utm_source: 'linkedin',
    utm_medium: 'social',
    utm_campaign: 'c4',
    entrada: '/blog/post-1/',
  }));

  const s1 = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#materiais',
    local: localGranted,
    session: sessionOrig,
    cookie: '_ga=GA1.1.1234567890.1700000000; _ga_K7Y87QNCX8=GS2.1.s1765000123$o1',
    downloads: {
      'livro-desbloqueando-a-inteligencia-artificial': `${ANO - 1}-11-26T10:00:00.000Z`,
      'mapa-decisao-ia': `${ANO}-12-02T14:00:00.000Z`,
    },
  });
  await flush();

  assert.equal(s1.els['p-materiais'].hidden, false);
  assert.equal(s1.els['materiais-email'].textContent, 'ana@horizonte.com.br');
  assert.equal(s1.els['mat-badge-livro-desbloqueando-a-inteligencia-artificial'].hidden, false);
  assert.equal(s1.els['mat-badge-livro-desbloqueando-a-inteligencia-artificial'].textContent, ` · baixado em 26 nov ${ANO - 1}`);
  assert.equal(s1.els['mat-badge-planilha-custos-ia'].hidden, true);
  assert.equal(s1.els['mat-badge-mapa-decisao-ia'].hidden, false);
  assert.equal(s1.els['mat-badge-mapa-decisao-ia'].textContent, ' · baixado em 2 dez');

  // Clique em Receber link por email (Planilha) com foco no botão.
  s1.els['mat-btn-planilha-custos-ia'].focus();
  assert.equal(s1.activeElement(), s1.els['mat-btn-planilha-custos-ia']);
  s1.els['mat-btn-planilha-custos-ia'].dispatch('click');
  await flush();

  const postCall = s1.fetchCalls.find((c) => c.url === MATERIAL_URL && c.init?.method === 'POST');
  assert.ok(postCall);
  assert.deepEqual(JSON.parse(postCall!.init?.body ?? '{}'), {
    material: 'planilha-custos-ia',
    ga_cid: '1234567890.1700000000',
    ga_sid: '1765000123',
    canal: 'social',
    fonte: 'linkedin',
    utm_source: 'linkedin',
    utm_medium: 'social',
    utm_campaign: 'c4',
    entrada: '/blog/post-1/',
  });
  assert.equal(s1.els['mat-btn-planilha-custos-ia'].hidden, true);
  assert.equal(s1.els['mat-status-planilha-custos-ia'].hidden, false);
  assert.equal(s1.els['mat-status-planilha-custos-ia'].getAttribute('tabindex'), '-1');
  assert.equal(s1.activeElement(), s1.els['mat-status-planilha-custos-ia'], 'foco deve migrar do botão oculto para o status visível');
  assert.match(s1.els['mat-status-planilha-custos-ia'].attrs.class, /is-ok/);
  assert.equal(s1.els['mat-status-planilha-custos-ia'].textContent, 'Enviamos o link para ana@horizonte.com.br. Ele vale por 7 dias.');

  // 2) Sem consentimento: NÃO envia ga_cid nem ga_sid mesmo com cookies presentes!
  const s2 = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#materiais',
    cookie: '_ga=GA1.1.1234567890.1700000000; _ga_K7Y87QNCX8=GS2.1.s1765000123$o1',
  });
  await flush();
  s2.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].dispatch('click');
  await flush();
  const postNoConsent = s2.fetchCalls.find((c) => c.url === MATERIAL_URL && c.init?.method === 'POST');
  assert.deepEqual(JSON.parse(postNoConsent!.init?.body ?? '{}'), {
    material: 'livro-desbloqueando-a-inteligencia-artificial',
  });

  // 3) Erro 429 em POST /conta/material: reabilita botão, mostra erro e recupera foco perdido ao desabilitar.
  const sErr = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#materiais',
    fetchFn: async (url, init) => {
      if (url === PERFIL_URL) {
        return { ok: true, status: 200, json: async () => ({ email: 'ana@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL) {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'ana@x.com', login: 'ana@x.com', adicionais: [] }) };
      }
      if (url === MATERIAIS_URL) return { ok: true, status: 200, json: async () => ({ downloads: {} }) };
      if (url === MATERIAL_URL && init?.method === 'POST') {
        return { ok: false, status: 429, json: async () => ({ ok: false, erro: 'Muitas requisições. Tente novamente em instantes.' }) };
      }
      return { ok: false, status: 500 };
    },
  });
  await flush();
  sErr.els['mat-btn-mapa-decisao-ia'].focus();
  sErr.els['mat-btn-mapa-decisao-ia'].dispatch('click');
  assert.notEqual(sErr.activeElement(), sErr.els['mat-btn-mapa-decisao-ia'], 'desabilitar botão simula perda de foco para document.body');
  await flush();
  assert.equal(sErr.els['mat-btn-mapa-decisao-ia'].hidden, false);
  assert.equal(sErr.els['mat-btn-mapa-decisao-ia'].disabled, false);
  assert.equal(sErr.els['mat-btn-mapa-decisao-ia'].textContent, 'Receber links por email');
  assert.equal(sErr.els['mat-status-mapa-decisao-ia'].hidden, false);
  assert.match(sErr.els['mat-status-mapa-decisao-ia'].attrs.class, /is-err/);
  assert.match(sErr.els['mat-status-mapa-decisao-ia'].textContent, /Muitas requisições/);
  assert.equal(sErr.activeElement(), sErr.els['mat-btn-mapa-decisao-ia'], 'erro HTTP 429 deve devolver foco ao botão reabilitado');

  // 4) Erro por token ausente e erro de rede: também recuperam o foco quando o botão tinha foco antes do clique.
  let tokCall = 0;
  const sNoTok = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#materiais',
    idTokenFn: async () => {
      tokCall += 1;
      return tokCall <= 2 ? 'jwt-valido' : null;
    },
  });
  await flush();
  sNoTok.els['mat-btn-planilha-custos-ia'].focus();
  sNoTok.els['mat-btn-planilha-custos-ia'].dispatch('click');
  assert.notEqual(sNoTok.activeElement(), sNoTok.els['mat-btn-planilha-custos-ia']);
  await flush();
  assert.equal(sNoTok.els['mat-btn-planilha-custos-ia'].disabled, false);
  assert.match(sNoTok.els['mat-status-planilha-custos-ia'].textContent, /sessão expirou/);
  assert.equal(sNoTok.activeElement(), sNoTok.els['mat-btn-planilha-custos-ia'], 'erro por token ausente deve devolver foco ao botão');

  const sNet = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#materiais',
    fetchFn: async (url, init) => {
      if (url === PERFIL_URL) {
        return { ok: true, status: 200, json: async () => ({ email: 'ana@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL) {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'ana@x.com', login: 'ana@x.com', adicionais: [] }) };
      }
      if (url === MATERIAIS_URL) return { ok: true, status: 200, json: async () => ({ downloads: {} }) };
      if (url === MATERIAL_URL && init?.method === 'POST') throw new Error('offline');
      return { ok: false, status: 500 };
    },
  });
  await flush();
  sNet.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].focus();
  sNet.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].dispatch('click');
  assert.notEqual(sNet.activeElement(), sNet.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial']);
  await flush();
  assert.equal(sNet.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].disabled, false);
  assert.match(sNet.els['mat-status-livro-desbloqueando-a-inteligencia-artificial'].textContent, /Confira sua conexão/);
  assert.equal(sNet.activeElement(), sNet.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'], 'erro de rede deve devolver foco ao botão');

  // 5) Se o usuário moveu o foco manualmente para outro elemento durante o envio, o erro NÃO rouba o foco.
  let resolveErrPending!: (v: FetchResp) => void;
  const sMoved = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#materiais',
    fetchFn: async (url, init) => {
      if (url === PERFIL_URL) {
        return { ok: true, status: 200, json: async () => ({ email: 'ana@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL) {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'ana@x.com', login: 'ana@x.com', adicionais: [] }) };
      }
      if (url === MATERIAIS_URL) return { ok: true, status: 200, json: async () => ({ downloads: {} }) };
      if (url === MATERIAL_URL && init?.method === 'POST') {
        return new Promise<FetchResp>((r) => { resolveErrPending = r; });
      }
      return { ok: false, status: 500 };
    },
  });
  await flush();
  sMoved.els['mat-btn-mapa-decisao-ia'].focus();
  sMoved.els['mat-btn-mapa-decisao-ia'].dispatch('click');
  await flush();
  assert.ok(resolveErrPending);
  // Usuário navega para outro botão enquanto a requisição está pendente.
  sMoved.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].focus();
  assert.equal(sMoved.activeElement(), sMoved.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial']);
  resolveErrPending({ ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha temporária.' }) });
  await flush();
  assert.equal(sMoved.els['mat-btn-mapa-decisao-ia'].disabled, false);
  assert.equal(sMoved.activeElement(), sMoved.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'], 'erro não pode roubar o foco de outro elemento');
});

test('POST /conta/material: corrida de revogação de consent-v1 durante idToken() pendente não envia ga_cid nem ga_sid', async () => {
  const local = new Storage();
  local.setItem('consent-v1', JSON.stringify({ v: 'granted', t: Date.now() - 1000 }));
  let tokenCalls = 0;
  let resolveMaterialToken!: (t: string | null) => void;

  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#materiais',
    local,
    cookie: '_ga=GA1.1.1234567890.1700000000; _ga_K7Y87QNCX8=GS2.1.s1765000123$o1',
    idTokenFn: () => {
      tokenCalls += 1;
      // Chamadas 1 (GET /conta/perfil) e 2 (GET /conta/materiais) resolvem na hora; chamada 3 (POST /conta/material) fica pendente.
      if (tokenCalls <= 2) return Promise.resolve('jwt-valido');
      return new Promise((resolve) => { resolveMaterialToken = resolve; });
    },
  });
  await flush();

  // Clique com consent-v1 granted; idToken() fica pendente.
  s.els['mat-btn-planilha-custos-ia'].focus();
  s.els['mat-btn-planilha-custos-ia'].dispatch('click');
  await flush();
  assert.ok(resolveMaterialToken, 'idToken() do POST /conta/material deve estar pendente');
  assert.equal(s.fetchCalls.filter((c) => c.url === MATERIAL_URL).length, 0);

  // Usuário revoga consent-v1 antes de idToken() resolver.
  local.setItem('consent-v1', JSON.stringify({ v: 'denied', t: Date.now() }));
  resolveMaterialToken('jwt-valido');
  await flush();

  const postCall = s.fetchCalls.find((c) => c.url === MATERIAL_URL && c.init?.method === 'POST');
  assert.ok(postCall);
  const sentBody = JSON.parse(postCall!.init?.body ?? '{}') as Record<string, unknown>;
  assert.equal(sentBody.material, 'planilha-custos-ia');
  assert.equal('ga_cid' in sentBody, false, 'ga_cid não pode ser enviado após revogação de consent-v1');
  assert.equal('ga_sid' in sentBody, false, 'ga_sid não pode ser enviado após revogação de consent-v1');
  assert.equal(s.activeElement(), s.els['mat-status-planilha-custos-ia']);
});

test('aba Materiais (corrida A -> B com mesmo material): .finally atrasado de A não limpa materiaisBusy de B nem altera UI de B', async () => {
  let resolvePostA!: (v: FetchResp) => void;
  let resolvePostB!: (v: FetchResp) => void;

  const s = setupConta({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    hash: '#materiais',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      const auth = init?.headers?.Authorization ?? '';
      if (url === PERFIL_URL && m === 'GET') {
        const isA = auth === 'Bearer tok-A';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            email: isA ? 'a@x.com' : 'b@x.com',
            name: isA ? 'Ana' : 'Bruno',
            role: '',
            company: '',
            company_website: '',
            updated_at: null,
          }),
        };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        const isA = auth === 'Bearer tok-A';
        const em = isA ? 'a@x.com' : 'b@x.com';
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: em, login: em, adicionais: [] }) };
      }
      if (url === MATERIAIS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ downloads: {} }) };
      }
      if (url === MATERIAL_URL && m === 'POST') {
        if (auth === 'Bearer tok-A') return new Promise<FetchResp>((r) => { resolvePostA = r; });
        return new Promise<FetchResp>((r) => { resolvePostB = r; });
      }
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    },
  });
  await flush();

  // Conta A dispara envio pendente da planilha.
  s.els['mat-btn-planilha-custos-ia'].dispatch('click');
  await flush();
  assert.ok(resolvePostA, 'POST /conta/material de A em andamento');

  // Troca para Conta B e dispara envio pendente do mesmo material.
  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();
  assert.equal(s.els['materiais-email'].textContent, 'b@x.com');
  assert.equal(s.els['mat-btn-planilha-custos-ia'].disabled, false);

  s.els['mat-btn-planilha-custos-ia'].dispatch('click');
  await flush();
  assert.ok(resolvePostB, 'POST /conta/material de B em andamento');

  // Resposta tardia de A conclui e roda o .finally de A: NÃO pode liberar materiaisBusy de B nem ocultar botão de B.
  resolvePostA({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, mensagem: 'Enviamos o link para a@x.com. Ele vale por 7 dias.' }),
  });
  await flush();
  assert.equal(s.els['mat-btn-planilha-custos-ia'].hidden, false);
  assert.equal(s.els['mat-status-planilha-custos-ia'].hidden, true);

  // Segundo clique enquanto B ainda está em andamento deve continuar bloqueado por materiaisBusy de B.
  s.els['mat-btn-planilha-custos-ia'].dispatch('click');
  await flush();
  assert.equal(
    s.fetchCalls.filter((c) => c.url === MATERIAL_URL && c.init?.method === 'POST' && c.init?.headers?.Authorization === 'Bearer tok-B').length,
    1,
    'materiaisBusy de B não pode ter sido limpo pelo .finally atrasado de A',
  );

  // Conclui o POST de B: agora exibe confirmação com email de B.
  resolvePostB({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, mensagem: 'Enviamos o link para b@x.com. Ele vale por 7 dias.' }),
  });
  await flush();
  assert.equal(s.els['mat-btn-planilha-custos-ia'].hidden, true);
  assert.equal(s.els['mat-status-planilha-custos-ia'].textContent, 'Enviamos o link para b@x.com. Ele vale por 7 dias.');
});

test('retry de loadProfile() não invalida loadCursoProgresso(), loadMateriais() nem POST /conta/material; troca A -> B descarta cargas tardias de A', async () => {
  let perfilCall = 0;
  let resolveCursoA!: (v: FetchResp) => void;
  let resolveMatA!: (v: FetchResp) => void;
  let resolvePostMatA!: (v: FetchResp) => void;

  const s = setupConta({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    hash: '#cursos',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      const auth = init?.headers?.Authorization ?? '';
      if (url === PERFIL_URL && m === 'GET') {
        if (auth === 'Bearer tok-B') {
          return { ok: true, status: 200, json: async () => ({ email: 'b@x.com', name: 'Bruno', role: '', company: '', company_website: '', updated_at: null }) };
        }
        perfilCall += 1;
        if (perfilCall === 1) return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha perfil.' }) };
        return { ok: true, status: 200, json: async () => ({ email: 'a@x.com', name: 'Ana', role: 'CTO', company: 'X', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        const em = auth === 'Bearer tok-B' ? 'b@x.com' : 'a@x.com';
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: em, login: em, adicionais: [] }) };
      }
      if (url === CURSO_URL && m === 'GET') {
        if (auth === 'Bearer tok-B') {
          return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
        }
        return new Promise<FetchResp>((r) => { resolveCursoA = r; });
      }
      if (url === MATERIAIS_URL && m === 'GET') {
        if (auth === 'Bearer tok-B') {
          return { ok: true, status: 200, json: async () => ({ downloads: {} }) };
        }
        return new Promise<FetchResp>((r) => { resolveMatA = r; });
      }
      if (url === MATERIAL_URL && m === 'POST') {
        return new Promise<FetchResp>((r) => { resolvePostMatA = r; });
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  await flush();

  // Perfil inicial falhou, mas loadCursoProgresso() foi disparado na aba #cursos.
  assert.equal(s.els['perfil-erro-load'].hidden, false);
  assert.ok(resolveCursoA, 'GET /curso/progresso pendente');

  // Retry de loadProfile() enquanto GET /curso/progresso ainda está pendente.
  s.els['perfil-recarregar'].dispatch('click');
  await flush();
  assert.equal(s.els['perfil-erro-load'].hidden, true);
  assert.equal(s.els['conta-email'].textContent, 'a@x.com');

  // GET /curso/progresso resolve após retry de perfil: não pode ser descartado.
  resolveCursoA({ ok: true, status: 200, json: async () => ({ inscrito: true, aulas: [1, 2, 3] }) });
  await flush();
  assert.equal(s.els['curso-sutskever-prog'].hidden, false);
  assert.equal(s.els['curso-sutskever-texto'].textContent, '3 de 30 aulas');

  // Muda para #materiais (GET /conta/materiais pendente), inicia POST /conta/material pendente e dispara retry de perfil.
  s.location.hash = '#materiais';
  s.emitWin('hashchange');
  await flush();
  assert.ok(resolveMatA, 'GET /conta/materiais pendente');

  s.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].dispatch('click');
  await flush();
  assert.ok(resolvePostMatA, 'POST /conta/material pendente');

  s.els['perfil-recarregar'].dispatch('click');
  await flush();

  // GET /conta/materiais e POST /conta/material resolvem após retry de perfil: ambos são aplicados.
  resolveMatA({ ok: true, status: 200, json: async () => ({ downloads: { 'planilha-custos-ia': `${ANO}-12-03T10:00:00.000Z` } }) });
  resolvePostMatA({ ok: true, status: 200, json: async () => ({ ok: true, mensagem: 'Enviamos o link para a@x.com. Ele vale por 7 dias.' }) });
  await flush();
  assert.equal(s.els['mat-badge-planilha-custos-ia'].hidden, false);
  assert.equal(s.els['mat-badge-planilha-custos-ia'].textContent, ' · baixado em 3 dez');
  assert.equal(s.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].hidden, true);
  assert.equal(s.els['mat-status-livro-desbloqueando-a-inteligencia-artificial'].textContent, 'Enviamos o link para a@x.com. Ele vale por 7 dias.');

  // Segunda cena: troca A -> B com GET /curso/progresso e GET /conta/materiais pendentes de A -> respostas tardias de A são descartadas.
  let resolveSlowCursoA!: (v: FetchResp) => void;
  let resolveSlowMatA!: (v: FetchResp) => void;
  const sRace = setupConta({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    hash: '#cursos',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      const auth = init?.headers?.Authorization ?? '';
      if (url === PERFIL_URL && m === 'GET') {
        const isA = auth === 'Bearer tok-A';
        return { ok: true, status: 200, json: async () => ({ email: isA ? 'a@x.com' : 'b@x.com', name: isA ? 'Ana' : 'Bruno', role: '', company: '', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        const em = auth === 'Bearer tok-A' ? 'a@x.com' : 'b@x.com';
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: em, login: em, adicionais: [] }) };
      }
      if (url === CURSO_URL && m === 'GET') {
        if (auth === 'Bearer tok-A') return new Promise<FetchResp>((r) => { resolveSlowCursoA = r; });
        return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
      }
      if (url === MATERIAIS_URL && m === 'GET') {
        if (auth === 'Bearer tok-A') return new Promise<FetchResp>((r) => { resolveSlowMatA = r; });
        return { ok: true, status: 200, json: async () => ({ downloads: {} }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  await flush();
  assert.ok(resolveSlowCursoA, 'GET /curso/progresso de A pendente');
  sRace.location.hash = '#materiais';
  sRace.emitWin('hashchange');
  await flush();
  assert.ok(resolveSlowMatA, 'GET /conta/materiais de A pendente');

  sRace.state.uid = 'UidB';
  sRace.state.token = 'tok-B';
  sRace.emitWin('guifav-auth-change');
  await flush();
  assert.equal(sRace.els['conta-email'].textContent, 'b@x.com');

  resolveSlowCursoA({ ok: true, status: 200, json: async () => ({ inscrito: true, aulas: [1, 2, 3, 4, 5] }) });
  resolveSlowMatA({ ok: true, status: 200, json: async () => ({ downloads: { 'planilha-custos-ia': '2026-12-03T10:00:00.000Z' } }) });
  await flush();

  assert.equal(sRace.els['curso-sutskever-prog'].hidden, true, 'progresso atrasado de A não pode aparecer em B');
  assert.equal(sRace.els['mat-badge-planilha-custos-ia'].hidden, true, 'histórico atrasado de A não pode aparecer em B');
});

test('aba Artigos salvos: carrega salvos + catálogo, filtra por busca/tema/status e usa fallback para slug fora do catálogo', async () => {
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#salvos',
    initialSalvos: [
      { slug: 'mcp-ou-aplicacao-dados-da-empresa-na-ia', read: false, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:00:00.000Z' },
      { slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa', read: true, saved_at: '2026-12-05T10:00:00.000Z', updated_at: '2026-12-06T10:00:00.000Z' },
      { slug: 'rag-contexto-longo-ou-text-to-sql-teste-80-contratos', read: false, saved_at: '2026-12-03T10:00:00.000Z', updated_at: '2026-12-03T10:00:00.000Z' },
      { slug: 'post-antigo-sem-catalogo', read: false, saved_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z' },
    ],
  });
  await flush();

  assert.equal(s.els['p-salvos'].hidden, false);
  assert.equal(s.els['p-perfil'].hidden, true);
  assert.equal(s.tabs.salvos.getAttribute('aria-current'), 'page');
  assert.equal(s.els['salvos-filtros'].hidden, false);
  assert.equal(s.els['salvos-vazio'].hidden, true);
  assert.equal(s.els['salvos-vazio-filtro'].hidden, true);
  assert.equal(s.els['salvos-lista'].hidden, false);
  assert.equal(s.els['salvos-lista'].children.length, 4);

  const firstRow = s.els['salvos-lista'].children[0];
  const firstLink = firstRow.findAll((e) => e.tag === 'a')[0];
  assert.equal(firstLink.getAttribute('href'), '/blog/mcp-ou-aplicacao-dados-da-empresa-na-ia/');
  assert.match(firstLink.textContent, /MCP aberto ou aplicação/);
  const firstMeta = firstRow.findAll((e) => e.attrs.class === 'conta-row-m')[0];
  assert.match(firstMeta.textContent, /IA sobre os dados da empresa · 12 min · salvo em 8 dez/);

  const secondMeta = s.els['salvos-lista'].children[1].findAll((e) => e.attrs.class === 'conta-row-m')[0];
  assert.match(secondMeta.textContent, /Custos, ROI e escolha de modelo · 15 min · lido/);

  const fallbackRow = s.els['salvos-lista'].children[3];
  const fallbackLink = fallbackRow.findAll((e) => e.tag === 'a')[0];
  assert.equal(fallbackLink.getAttribute('href'), '/blog/post-antigo-sem-catalogo/');
  assert.equal(fallbackLink.textContent, 'Post antigo sem catalogo');

  s.els['salvos-busca'].value = 'aplicacao';
  s.els['salvos-busca'].dispatch('input');
  assert.deepEqual(
    s.els['salvos-lista'].children.map((li) => li.getAttribute('data-slug')),
    ['mcp-ou-aplicacao-dados-da-empresa-na-ia'],
  );

  s.els['salvos-busca'].value = 'termo-inexistente-xyz';
  s.els['salvos-busca'].dispatch('input');
  assert.equal(s.els['salvos-lista'].hidden, true);
  assert.equal(s.els['salvos-vazio-filtro'].hidden, false);

  s.els['salvos-busca'].value = '';
  s.els['salvos-tema'].value = 'agentes-de-ia';
  s.els['salvos-tema'].dispatch('change');
  assert.deepEqual(
    s.els['salvos-lista'].children.map((li) => li.getAttribute('data-slug')),
    ['mcp-ou-aplicacao-dados-da-empresa-na-ia'],
  );

  s.els['salvos-tema'].value = 'outros';
  s.els['salvos-tema'].dispatch('change');
  assert.deepEqual(
    s.els['salvos-lista'].children.map((li) => li.getAttribute('data-slug')),
    ['rag-contexto-longo-ou-text-to-sql-teste-80-contratos', 'post-antigo-sem-catalogo'],
  );

  s.els['salvos-tema'].value = '';
  s.els['salvos-status'].value = '1';
  s.els['salvos-status'].dispatch('change');
  assert.deepEqual(
    s.els['salvos-lista'].children.map((li) => li.getAttribute('data-slug')),
    ['quanto-custa-rodar-ia-sobre-dados-da-empresa'],
  );

  s.els['salvos-status'].value = '0';
  s.els['salvos-status'].dispatch('change');
  assert.equal(s.els['salvos-lista'].children.length, 3);
});

test('aba Artigos salvos: alternar lido/não lido, remover com Desfazer (preservando read) e estado vazio', async () => {
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#salvos',
    initialSalvos: [
      { slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa', read: false, saved_at: '2026-12-05T10:00:00.000Z', updated_at: '2026-12-05T10:00:00.000Z' },
    ],
  });
  await flush();

  let toggleBtn = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  assert.equal(toggleBtn.textContent, 'Marcar como lido');
  toggleBtn.dispatch('click');
  await flush();

  const putCall = s.fetchCalls.find((c) => c.url === SALVOS_URL && c.init?.method === 'PUT');
  assert.ok(putCall);
  assert.deepEqual(JSON.parse(putCall!.init?.body ?? '{}'), {
    slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa',
    read: true,
    only_existing: true,
  });
  toggleBtn = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  assert.equal(toggleBtn.textContent, 'Marcar como não lido');
  assert.equal(s.els['salvos-lista'].children[0].getAttribute('data-read'), '1');

  const rmBtn = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'remove')[0];
  rmBtn.dispatch('click');
  await flush();

  const delCall = s.fetchCalls.find((c) => c.url.startsWith(SALVOS_URL + '?slug=') && c.init?.method === 'DELETE');
  assert.ok(delCall);
  assert.equal(s.els['salvos-lista'].hidden, true);
  assert.equal(s.els['salvos-filtros'].hidden, true);
  assert.equal(s.els['salvos-vazio'].hidden, false);
  assert.equal(s.els['conta-toast'].hidden, false);
  assert.equal(s.els['conta-toast-msg'].textContent, 'Artigo removido.');
  assert.equal(s.els['conta-toast-undo'].hidden, false);

  s.els['conta-toast-undo'].dispatch('click');
  await flush();

  const undoCalls = s.fetchCalls.filter((c) => c.url === SALVOS_URL && c.init?.method === 'PUT');
  assert.equal(undoCalls.length, 2);
  assert.deepEqual(JSON.parse(undoCalls[1].init?.body ?? '{}'), {
    slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa',
    read: true,
    saved_at: '2026-12-05T10:00:00.000Z',
  });
  assert.equal(s.els['salvos-vazio'].hidden, true);
  assert.equal(s.els['salvos-lista'].hidden, false);
  assert.equal(s.els['salvos-lista'].children.length, 1);
  assert.equal(s.els['salvos-lista'].children[0].getAttribute('data-read'), '1');
  assert.equal(s.els['conta-toast-msg'].textContent, 'Artigo restaurado.');
});

test('aba Artigos salvos: estado vazio inicial e recuperação de erro via Tentar novamente; catálogo é cacheado em memória', async () => {
  let failSalvos = true;
  let catCalls = 0;
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#salvos',
    fetchFn: async (url, init) => {
      if (url === PERFIL_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ email: 'ana@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }),
        };
      }
      if (url === CATALOGO_URL) {
        catCalls += 1;
        return { ok: true, status: 200, json: async () => ({ posts: SAMPLE_CATALOGO }) };
      }
      if (url === SALVOS_URL && (init?.method ?? 'GET') === 'GET') {
        if (failSalvos) return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha ao ler salvos.' }) };
        return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  await flush();

  assert.equal(s.els['salvos-erro-load'].hidden, false);
  assert.equal(s.els['salvos-erro-msg'].textContent, 'Falha ao ler salvos.');
  assert.equal(catCalls, 1);

  failSalvos = false;
  s.els['salvos-recarregar'].dispatch('click');
  await flush();

  assert.equal(s.els['salvos-erro-load'].hidden, true);
  assert.equal(s.els['salvos-vazio'].hidden, false);
  assert.equal(s.els['salvos-filtros'].hidden, true);
  assert.equal(catCalls, 1, 'catálogo permanece cacheado em memória na página');

  const salvosGetsBefore = s.fetchCalls.filter((c) => c.url === SALVOS_URL && (c.init?.method ?? 'GET') === 'GET').length;
  s.location.hash = '#perfil';
  s.emitWin('hashchange');
  assert.equal(s.els['p-perfil'].hidden, false);
  s.location.hash = '#salvos';
  s.emitWin('hashchange');
  assert.equal(s.els['p-salvos'].hidden, false);
  const salvosGetsAfter = s.fetchCalls.filter((c) => c.url === SALVOS_URL && (c.init?.method ?? 'GET') === 'GET').length;
  assert.equal(salvosGetsAfter, salvosGetsBefore);
});

test('aba Artigos salvos (teclado/foco): alternar lido/não lido preserva o foco no botão do artigo', async () => {
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#salvos',
    initialSalvos: [
      { slug: 'mcp-ou-aplicacao-dados-da-empresa-na-ia', read: false, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:00:00.000Z' },
      { slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa', read: false, saved_at: '2026-12-05T10:00:00.000Z', updated_at: '2026-12-05T10:00:00.000Z' },
    ],
  });
  await flush();

  // Foca e aciona "Marcar como lido" no segundo artigo.
  const secondToggle = s.els['salvos-lista'].children[1].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  secondToggle.focus();
  assert.equal(s.activeElement(), secondToggle);
  secondToggle.dispatch('click');
  await flush();

  // Após re-renderização, o foco deve estar no novo botão "Marcar como não lido" daquele mesmo slug.
  const updatedSecondToggle = s.els['salvos-lista'].children[1].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  assert.equal(updatedSecondToggle.textContent, 'Marcar como não lido');
  assert.equal(s.activeElement(), updatedSecondToggle, 'foco preservado no botão toggle-read do mesmo artigo');

  // Com filtro "Para ler" ativo: marcar o primeiro artigo como lido o oculta da lista filtrada; foco vai para #salvos-busca.
  s.els['salvos-status'].value = '0';
  s.els['salvos-status'].dispatch('change');
  assert.equal(s.els['salvos-lista'].children.length, 1);
  const onlyToggle = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  onlyToggle.focus();
  onlyToggle.dispatch('click');
  await flush();
  assert.equal(s.els['salvos-lista'].hidden, true);
  assert.equal(s.activeElement(), s.els['salvos-busca'], 'quando item sai da lista filtrada, foco vai para a busca');
});

test('aba Artigos salvos (teclado/foco): Remover foca Desfazer, pausa timer sob foco e Desfazer devolve foco ao artigo', async () => {
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#salvos',
    initialSalvos: [
      { slug: 'mcp-ou-aplicacao-dados-da-empresa-na-ia', read: false, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:00:00.000Z' },
      { slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa', read: true, saved_at: '2026-12-05T10:00:00.000Z', updated_at: '2026-12-05T10:00:00.000Z' },
    ],
  });
  await flush();

  // Remove o primeiro artigo pelo teclado.
  const firstRm = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'remove')[0];
  firstRm.focus();
  firstRm.dispatch('click');
  await flush();

  // Toast visível e foco movido para o botão "Desfazer".
  assert.equal(s.els['conta-toast'].hidden, false);
  assert.equal(s.els['conta-toast-undo'].hidden, false);
  assert.equal(s.activeElement(), s.els['conta-toast-undo'], 'Remover move foco para o botão Desfazer');

  // Timer de 6 s deve estar pausado (nenhum timer ativo de 6000 ms pendente enquanto Desfazer está focado).
  const activeUndoTimers = s.timers.filter((t) => t.ms === 6000 && !t.cleared);
  assert.equal(activeUndoTimers.length, 0, 'timer de auto-fechamento pausado enquanto Desfazer está focado');

  // Ao perder foco (Tab para fora), timer de 6 s é armado; ao focar Desfazer de novo, pausa novamente.
  s.els['salvos-busca'].focus();
  const resumedTimers = s.timers.filter((t) => t.ms === 6000 && !t.cleared);
  assert.equal(resumedTimers.length, 1, 'timer retomado ao perder foco do toast');
  s.els['conta-toast-undo'].focus();
  assert.equal(resumedTimers[0].cleared, true, 'timer pausado novamente ao focar Desfazer');

  // Clicar Desfazer restaura o artigo e devolve o foco ao botão do artigo restaurado.
  s.els['conta-toast-undo'].dispatch('click');
  await flush();
  assert.equal(s.els['salvos-lista'].children.length, 2);
  const restoredToggle = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  assert.equal(s.els['salvos-lista'].children[0].getAttribute('data-slug'), 'mcp-ou-aplicacao-dados-da-empresa-na-ia');
  assert.equal(s.activeElement(), restoredToggle, 'Desfazer devolve o foco ao botão do artigo restaurado');

  // Remover de novo e fechar o toast via Escape devolve foco para a próxima linha da lista.
  const rmAgain = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'remove')[0];
  rmAgain.focus();
  rmAgain.dispatch('click');
  await flush();
  assert.equal(s.activeElement(), s.els['conta-toast-undo']);
  assert.equal(s.keydown('Escape'), true);
  assert.equal(s.els['conta-toast'].hidden, true);
  const nextRowToggle = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  assert.equal(s.activeElement(), nextRowToggle, 'fechar toast sem desfazer move foco para a próxima linha da lista');
});

test('aba Artigos salvos (Desfazer): envia saved_at original, preserva data e posição cronológica sem jogar para hoje', async () => {
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#salvos',
    initialSalvos: [
      { slug: 'mcp-ou-aplicacao-dados-da-empresa-na-ia', read: false, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:00:00.000Z' },
      { slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa', read: true, saved_at: '2026-12-05T10:00:00.000Z', updated_at: '2026-12-05T10:00:00.000Z' },
      { slug: 'rag-contexto-longo-ou-text-to-sql-teste-80-contratos', read: false, saved_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z' },
    ],
  });
  await flush();

  // Remove o artigo mais antigo (posição 2, salvo em 1 dez).
  const oldestRow = s.els['salvos-lista'].children[2];
  assert.equal(oldestRow.getAttribute('data-slug'), 'rag-contexto-longo-ou-text-to-sql-teste-80-contratos');
  const rmBtn = oldestRow.findAll((e) => e.getAttribute('data-action') === 'remove')[0];
  rmBtn.focus();
  rmBtn.dispatch('click');
  await flush();
  assert.equal(s.els['salvos-lista'].children.length, 2);

  // Clica em Desfazer: envia saved_at original e devolve o item à posição 2 com a data original.
  s.els['conta-toast-undo'].dispatch('click');
  await flush();

  const undoPut = s.fetchCalls.find((c) => c.url === SALVOS_URL && c.init?.method === 'PUT');
  assert.ok(undoPut);
  assert.deepEqual(JSON.parse(undoPut!.init?.body ?? '{}'), {
    slug: 'rag-contexto-longo-ou-text-to-sql-teste-80-contratos',
    read: false,
    saved_at: '2026-12-01T10:00:00.000Z',
  });

  assert.deepEqual(
    s.els['salvos-lista'].children.map((li) => li.getAttribute('data-slug')),
    [
      'mcp-ou-aplicacao-dados-da-empresa-na-ia',
      'quanto-custa-rodar-ia-sobre-dados-da-empresa',
      'rag-contexto-longo-ou-text-to-sql-teste-80-contratos',
    ],
    'artigo restaurado volta para sua posição cronológica original, não para o topo',
  );
  const restoredRow = s.els['salvos-lista'].children[2];
  const restoredMeta = restoredRow.findAll((e) => e.getAttribute('class') === 'conta-row-m')[0];
  assert.match(restoredMeta.textContent, /salvo em 1 dez/, 'data original preservada nos metadados');
  const restoredToggle = restoredRow.findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  assert.equal(s.activeElement(), restoredToggle, 'foco volta ao controle do artigo restaurado');
  assert.deepEqual(
    s.els['inicio-salvos-lista'].children.map((li) => li.getAttribute('data-slug')),
    [
      'mcp-ou-aplicacao-dados-da-empresa-na-ia',
      'quanto-custa-rodar-ia-sobre-dados-da-empresa',
      'rag-contexto-longo-ou-text-to-sql-teste-80-contratos',
    ],
  );
});

test('aba Artigos salvos (only_existing 404): alternar lido de artigo removido em outra aba remove da lista, exibe toast sem Desfazer e move foco', async () => {
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#salvos',
    initialSalvos: [
      { slug: 'mcp-ou-aplicacao-dados-da-empresa-na-ia', read: false, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:00:00.000Z' },
      { slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa', read: false, saved_at: '2026-12-05T10:00:00.000Z', updated_at: '2026-12-05T10:00:00.000Z' },
    ],
  });
  await flush();

  // Simula remoção do primeiro artigo em outra aba (saiu do servidor antes do clique nesta aba).
  s.state.salvos = s.state.salvos.filter((x) => x.slug !== 'mcp-ou-aplicacao-dados-da-empresa-na-ia');

  const firstToggle = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  firstToggle.focus();
  firstToggle.dispatch('click');
  await flush();

  // Enviou only_existing: true e NÃO reinseriu o artigo no servidor.
  const putCalls = s.fetchCalls.filter((c) => c.url === SALVOS_URL && c.init?.method === 'PUT');
  assert.equal(putCalls.length, 1);
  assert.deepEqual(JSON.parse(putCalls[0].init?.body ?? '{}'), {
    slug: 'mcp-ou-aplicacao-dados-da-empresa-na-ia',
    read: true,
    only_existing: true,
  });
  assert.deepEqual(s.state.salvos.map((x) => x.slug), ['quanto-custa-rodar-ia-sobre-dados-da-empresa']);

  // Lista e bloco recente atualizados sem o artigo removido; toast sem botão Desfazer.
  assert.deepEqual(
    s.els['salvos-lista'].children.map((li) => li.getAttribute('data-slug')),
    ['quanto-custa-rodar-ia-sobre-dados-da-empresa'],
  );
  assert.deepEqual(
    s.els['inicio-salvos-lista'].children.map((li) => li.getAttribute('data-slug')),
    ['quanto-custa-rodar-ia-sobre-dados-da-empresa'],
  );
  assert.equal(s.els['conta-toast'].hidden, false);
  assert.equal(s.els['conta-toast-msg'].textContent, 'Este artigo já havia sido removido dos salvos.');
  assert.equal(s.els['conta-toast-undo'].hidden, true, 'toast de 404 não exibe botão Desfazer');

  // Foco movido para o controle da linha seguinte visível (não fica perdido no body).
  const remainingToggle = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  assert.equal(s.activeElement(), remainingToggle, 'focusAfterRemoval move foco para a linha restante');

  // Agora o último artigo restante também é removido em outra aba -> 404 leva ao estado vazio e foca o link visível de #salvos-vazio.
  s.state.salvos = [];
  remainingToggle.focus();
  remainingToggle.dispatch('click');
  await flush();

  assert.equal(s.els['salvos-lista'].hidden, true);
  assert.equal(s.els['salvos-filtros'].hidden, true);
  assert.equal(s.els['salvos-vazio'].hidden, false);
  assert.equal(s.els['conta-toast'].hidden, false);
  assert.equal(s.els['conta-toast-msg'].textContent, 'Este artigo já havia sido removido dos salvos.');
  assert.equal(s.els['conta-toast-undo'].hidden, true);
  const emptyLink = s.els['salvos-vazio'].findAll((e) => e.getAttribute('href') === '/blog/')[0];
  assert.equal(s.activeElement(), emptyLink, 'quando o último artigo recebe 404, foco vai para o link visível do estado vazio');
});

test('aba Artigos salvos (corrida A -> B com mesmo slug): .finally atrasado de A não limpa salvosBusy de B', async () => {
  const SLUG = 'quanto-custa-rodar-ia-sobre-dados-da-empresa';
  let resolvePutA!: (v: FetchResp) => void;
  let resolvePutB!: (v: FetchResp) => void;
  let resolveDelA!: (v: FetchResp) => void;
  let resolveDelB!: (v: FetchResp) => void;

  const s = setupConta({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    hash: '#salvos',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      const auth = init?.headers?.Authorization ?? '';
      if (url === PERFIL_URL && m === 'GET') {
        const isA = auth === 'Bearer tok-A';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            email: isA ? 'a@x.com' : 'b@x.com',
            name: isA ? 'Ana' : 'Bruno',
            role: '',
            company: '',
            company_website: '',
            updated_at: null,
          }),
        };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        const isA = auth === 'Bearer tok-A';
        const em = isA ? 'a@x.com' : 'b@x.com';
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: em, login: em, adicionais: [] }) };
      }
      if (url === CATALOGO_URL) {
        return { ok: true, status: 200, json: async () => ({ posts: SAMPLE_CATALOGO }) };
      }
      if (url === SALVOS_URL && m === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            salvos: [{ slug: SLUG, read: false, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:00:00.000Z' }],
          }),
        };
      }
      if (url === SALVOS_URL && m === 'PUT') {
        if (auth === 'Bearer tok-A') return new Promise<FetchResp>((r) => { resolvePutA = r; });
        return new Promise<FetchResp>((r) => { resolvePutB = r; });
      }
      if (url.startsWith(SALVOS_URL + '?slug=') && m === 'DELETE') {
        if (auth === 'Bearer tok-A') return new Promise<FetchResp>((r) => { resolveDelA = r; });
        return new Promise<FetchResp>((r) => { resolveDelB = r; });
      }
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    },
  });
  await flush();

  // 1) Conta A inicia PUT (toggle read) pendente para SLUG.
  const toggleA = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  toggleA.dispatch('click');
  await flush();
  assert.ok(resolvePutA, 'PUT de A em andamento');

  // Troca para Conta B (mesmo SLUG) e Conta B inicia seu próprio PUT pendente.
  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();

  const toggleB = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  toggleB.dispatch('click');
  await flush();
  assert.ok(resolvePutB, 'PUT de B em andamento');

  // PUT atrasado de A conclui e roda o .finally de A: NÃO pode liberar salvosBusy[SLUG] de B!
  resolvePutA({ ok: true, status: 200, json: async () => ({ ok: true, salvo: { slug: SLUG, read: true, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-10T04:10:00.000Z' } }) });
  await flush();

  // Tentativa de segundo PUT ou DELETE concorrente em B enquanto B ainda está em andamento deve ser bloqueada.
  const rmB = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'remove')[0];
  toggleB.dispatch('click');
  rmB.dispatch('click');
  await flush();
  assert.equal(s.fetchCalls.filter((c) => c.url === SALVOS_URL && c.init?.method === 'PUT' && c.init?.headers?.Authorization === 'Bearer tok-B').length, 1);
  assert.equal(s.fetchCalls.filter((c) => c.init?.method === 'DELETE' && c.init?.headers?.Authorization === 'Bearer tok-B').length, 0);

  // Conclui o PUT de B: agora B fica livre novamente e reflete read=true.
  resolvePutB({ ok: true, status: 200, json: async () => ({ ok: true, salvo: { slug: SLUG, read: true, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-10T04:11:00.000Z' } }) });
  await flush();
  assert.equal(s.els['salvos-lista'].children[0].getAttribute('data-read'), '1');

  // 2) Mesmo cenário para DELETE: volta para A, inicia DELETE pendente, troca para B, inicia DELETE pendente em B.
  s.state.uid = 'UidA';
  s.state.token = 'tok-A';
  s.emitWin('guifav-auth-change');
  await flush();
  const rmA = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'remove')[0];
  rmA.dispatch('click');
  await flush();
  assert.ok(resolveDelA, 'DELETE de A em andamento');

  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();
  const rmB2 = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'remove')[0];
  rmB2.dispatch('click');
  await flush();
  assert.ok(resolveDelB, 'DELETE de B em andamento');

  // DELETE atrasado de A conclui: .finally de A não libera salvosBusy[SLUG] de B.
  resolveDelA({ ok: true, status: 200, json: async () => ({ ok: true, slug: SLUG }) });
  await flush();
  rmB2.dispatch('click');
  await flush();
  assert.equal(s.fetchCalls.filter((c) => c.init?.method === 'DELETE' && c.init?.headers?.Authorization === 'Bearer tok-B').length, 1);

  resolveDelB({ ok: true, status: 200, json: async () => ({ ok: true, slug: SLUG }) });
  await flush();
  assert.equal(s.els['salvos-vazio'].hidden, false);
});

test('retry de loadProfile() não invalida loadSalvos() nem mutação de salvos em andamento (sequências independentes)', async () => {
  const SLUG = 'quanto-custa-rodar-ia-sobre-dados-da-empresa';
  let perfilCall = 0;
  let resolveSalvosGet!: (v: FetchResp) => void;
  let resolveSalvosPut!: (v: FetchResp) => void;

  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    token: 'tok-ana',
    hash: '#salvos',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL && m === 'GET') {
        perfilCall += 1;
        if (perfilCall === 1) {
          return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha inicial do perfil.' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            email: 'ana@horizonte.com.br',
            name: 'Ana Mendes',
            role: 'Head de Dados',
            company: 'Horizonte',
            company_website: 'horizonte.com.br',
            updated_at: '2026-12-10T03:00:00.000Z',
          }),
        };
      }
      if (url === CATALOGO_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ posts: SAMPLE_CATALOGO }) };
      }
      if (url === SALVOS_URL && m === 'GET') {
        return new Promise<FetchResp>((r) => { resolveSalvosGet = r; });
      }
      if (url === SALVOS_URL && m === 'PUT') {
        return new Promise<FetchResp>((r) => { resolveSalvosPut = r; });
      }
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    },
  });
  await flush();

  // Perfil inicial falhou, showProfileError() exibiu #conta-logado e disparou loadSalvos() na aba #salvos.
  assert.equal(s.els['perfil-erro-load'].hidden, false);
  assert.equal(s.els['salvos-carregando'].hidden, false);
  assert.ok(resolveSalvosGet, 'GET /conta/salvos em andamento');

  // Usuário clica em recarregar perfil enquanto GET /conta/salvos ainda está pendente.
  s.els['perfil-recarregar'].dispatch('click');
  await flush();
  assert.equal(s.els['perfil-erro-load'].hidden, true);
  assert.equal(s.els['conta-email'].textContent, 'ana@horizonte.com.br');
  assert.equal(s.els['perfil-salvar'].disabled, false);

  // GET /conta/salvos resolve depois do retry do perfil: não pode ser descartado nem deixar salvosLoading preso.
  resolveSalvosGet({
    ok: true,
    status: 200,
    json: async () => ({
      salvos: [
        { slug: SLUG, read: false, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:00:00.000Z' },
      ],
    }),
  });
  await flush();

  assert.equal(s.els['salvos-carregando'].hidden, true, 'indicador de carregamento limpo após resolução');
  assert.equal(s.els['salvos-lista'].hidden, false);
  assert.equal(s.els['salvos-lista'].children.length, 1);
  assert.equal(s.els['salvos-lista'].children[0].getAttribute('data-slug'), SLUG);

  // Mutação PUT /conta/salvos em andamento durante novo retry de perfil também conclui e libera salvosBusy.
  const toggleBtn = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  toggleBtn.dispatch('click');
  await flush();
  assert.ok(resolveSalvosPut, 'PUT /conta/salvos em andamento');

  s.els['perfil-recarregar'].dispatch('click');
  await flush();

  resolveSalvosPut({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      salvo: { slug: SLUG, read: true, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-10T04:15:00.000Z' },
    }),
  });
  await flush();
  assert.equal(s.els['salvos-lista'].children[0].getAttribute('data-read'), '1');

  // Novo clique no toggle dispara segundo PUT (prova que salvosBusy não ficou preso).
  const toggleBtnAfter = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  assert.equal(toggleBtnAfter.disabled, false);
  toggleBtnAfter.dispatch('click');
  await flush();
  assert.equal(s.fetchCalls.filter((c) => c.url === SALVOS_URL && c.init?.method === 'PUT').length, 2);
});

test('retry de loadSalvos() não invalida loadProfile() pendente; troca de conta A -> B continua descartando A', async () => {
  const SLUG_A = 'mcp-ou-aplicacao-dados-da-empresa-na-ia';
  const SLUG_B = 'quanto-custa-rodar-ia-sobre-dados-da-empresa';
  let perfilCalls = 0;
  let salvosCalls = 0;
  let resolvePerfilRetry!: (v: FetchResp) => void;
  let resolveSalvosSlowA!: (v: FetchResp) => void;

  const s = setupConta({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    hash: '#salvos',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      const auth = init?.headers?.Authorization ?? '';
      if (url === PERFIL_URL && m === 'GET') {
        if (auth === 'Bearer tok-B') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ email: 'b@x.com', name: 'Bruno', role: '', company: '', company_website: '', updated_at: null }),
          };
        }
        perfilCalls += 1;
        if (perfilCalls === 1) {
          return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha perfil.' }) };
        }
        return new Promise<FetchResp>((r) => { resolvePerfilRetry = r; });
      }
      if (url === CATALOGO_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ posts: SAMPLE_CATALOGO }) };
      }
      if (url === SALVOS_URL && m === 'GET') {
        if (auth === 'Bearer tok-B') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              salvos: [{ slug: SLUG_B, read: false, saved_at: '2026-12-09T10:00:00.000Z', updated_at: '2026-12-09T10:00:00.000Z' }],
            }),
          };
        }
        salvosCalls += 1;
        if (salvosCalls === 1) {
          return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha salvos.' }) };
        }
        if (salvosCalls === 2) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              salvos: [{ slug: SLUG_A, read: false, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:00:00.000Z' }],
            }),
          };
        }
        return new Promise<FetchResp>((r) => { resolveSalvosSlowA = r; });
      }
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    },
  });
  await flush();

  // Ambas as cargas iniciais falharam.
  assert.equal(s.els['perfil-erro-load'].hidden, false);
  assert.equal(s.els['salvos-erro-load'].hidden, false);

  // Usuário inicia retry do perfil (pendente) e logo clica em recarregar salvos.
  s.els['perfil-recarregar'].dispatch('click');
  await flush();
  assert.ok(resolvePerfilRetry, 'retry de GET /conta/perfil pendente');

  s.els['salvos-recarregar'].dispatch('click');
  await flush();
  assert.equal(s.els['salvos-erro-load'].hidden, true);
  assert.equal(s.els['salvos-lista'].children.length, 1);
  assert.equal(s.els['salvos-lista'].children[0].getAttribute('data-slug'), SLUG_A);

  // GET /conta/perfil pendente resolve e não foi invalidado pelo retry de salvos.
  resolvePerfilRetry({
    ok: true,
    status: 200,
    json: async () => ({ email: 'a@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }),
  });
  await flush();
  assert.equal(s.els['perfil-erro-load'].hidden, true);
  assert.equal(s.els['conta-email'].textContent, 'a@x.com');
  assert.equal(s.els['perfil-salvar'].disabled, false);

  // Agora dispara um 3o loadSalvos pendente em A e troca para B antes de resolver.
  s.els['salvos-recarregar'].dispatch('click');
  await flush();
  assert.ok(resolveSalvosSlowA, '3o GET /conta/salvos de A pendente');

  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();
  assert.equal(s.els['conta-email'].textContent, 'b@x.com');
  assert.equal(s.els['salvos-lista'].children.length, 1);
  assert.equal(s.els['salvos-lista'].children[0].getAttribute('data-slug'), SLUG_B);

  // Resposta tardia de A é descartada sem sobrescrever a lista de B nem reabrir carregamento.
  resolveSalvosSlowA({
    ok: true,
    status: 200,
    json: async () => ({
      salvos: [{ slug: SLUG_A, read: true, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:00:00.000Z' }],
    }),
  });
  await flush();
  assert.equal(s.els['salvos-carregando'].hidden, true);
  assert.equal(s.els['salvos-lista'].children.length, 1);
  assert.equal(s.els['salvos-lista'].children[0].getAttribute('data-slug'), SLUG_B);
});

test('aba Emails e Radar: carga sob demanda única entre trocas de aba, sem repetir chamadas ao Resend, e limpeza no logout/troca de conta', async () => {
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#perfil',
    initialEmails: { expert_insights: true, radar: false },
  });
  await flush();

  // Abrir #perfil NÃO chama GET /conta/emails.
  assert.equal(s.fetchCalls.filter((c) => c.url === EMAILS_URL).length, 0);
  assert.equal(s.els['emails-email'].textContent, 'ana@horizonte.com.br');

  // Ir para #emails dispara exatamente 1 GET /conta/emails.
  s.location.hash = '#emails';
  s.emitWin('hashchange');
  await flush();
  assert.equal(s.els['p-emails'].hidden, false);
  assert.equal(s.tabs.emails.getAttribute('aria-current'), 'page');
  assert.equal(s.fetchCalls.filter((c) => c.url === EMAILS_URL && (c.init?.method ?? 'GET') === 'GET').length, 1);
  assert.equal(s.els['emails-lista'].hidden, false);
  assert.equal(s.els['sw-ei'].getAttribute('aria-checked'), 'true');
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'false');
  assert.equal(s.els['sw-ei'].disabled, false);
  assert.equal(s.els['sw-radar'].disabled, false);

  // Trocar para #inicio, #salvos, #emails e #inicio novamente NÃO repete GET /conta/emails.
  for (const h of ['#inicio', '#salvos', '#emails', '#inicio']) {
    s.location.hash = h;
    s.emitWin('hashchange');
    await flush();
  }
  assert.equal(s.fetchCalls.filter((c) => c.url === EMAILS_URL && (c.init?.method ?? 'GET') === 'GET').length, 1);

  // Troca de conta (UidAna -> UidBruno) limpa o cache e recarrega para a nova conta.
  s.state.emails = { expert_insights: false, radar: true, bloqueado: false, eiOptedOut: true };
  s.state.uid = 'UidBruno';
  s.state.token = 'tok-bruno';
  s.emitWin('guifav-auth-change');
  await flush();
  assert.equal(s.fetchCalls.filter((c) => c.url === EMAILS_URL && (c.init?.method ?? 'GET') === 'GET').length, 2);
  assert.equal(s.els['sw-ei'].getAttribute('aria-checked'), 'false');
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'true');

  // Logout limpa estado, oculta switches e desabilita controles.
  s.els['conta-sair'].dispatch('click');
  await flush();
  assert.equal(s.els['emails-email'].textContent, '');
  assert.equal(s.els['emails-lista'].hidden, true);
  assert.equal(s.els['sw-radar'].disabled, true);
  assert.equal(s.els['sw-ei'].disabled, true);
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'false');
  assert.equal(s.els['sw-ei'].getAttribute('aria-checked'), 'false');
});

test('aba Emails e Radar e Início: loading e erro ocultam switches (nunca exibem desligado falso), exibem Tentar novamente e tratam bloqueio', async () => {
  let resolveEmails!: (v: FetchResp) => void;
  let mode: 'pending' | 'error' | 'blocked' | 'ok' = 'pending';
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#inicio',
    fetchFn: async (url, init) => {
      if (url === PERFIL_URL) {
        return { ok: true, status: 200, json: async () => ({ email: 'ana@x.com', name: 'Ana', role: 'CTO', company: 'X', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL) {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'ana@x.com', login: 'ana@x.com', adicionais: [] }) };
      }
      if (url === RADAR_RSS_URL) return { ok: true, status: 200, text: async () => SAMPLE_RADAR_XML };
      if (url === CURSO_URL || url === CHAT_URL) return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
      if (url === SALVOS_URL) return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      if (url === CATALOGO_URL) return { ok: true, status: 200, json: async () => ({ posts: [] }) };
      if (url === EMAILS_URL && (init?.method ?? 'GET') === 'GET') {
        if (mode === 'pending') return new Promise((r) => { resolveEmails = r; });
        if (mode === 'error') return { ok: false, status: 503, json: async () => ({ ok: false, erro: 'Serviço ocupado.' }) };
        if (mode === 'blocked') return { ok: true, status: 200, json: async () => ({ expert_insights: false, radar: false, bloqueado: true }) };
        return { ok: true, status: 200, json: async () => ({ expert_insights: true, radar: true, bloqueado: false }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  // Enquanto carrega: #emails-lista e sw-radar-inicio ocultos e desabilitados (nunca mostra switch como desligado).
  const swInicio = s.els['sw-radar-inicio'];
  const labelInicio = s.els['inicio-radar-sw-label'];
  const retryInicio = s.els['inicio-radar-sw-retry'];
  assert.ok(swInicio);
  assert.equal(s.els['emails-carregando'].hidden, false);
  assert.equal(s.els['emails-lista'].hidden, true);
  assert.equal(swInicio.hidden, true);
  assert.equal(s.els['sw-radar'].disabled, true);
  assert.equal(s.els['sw-ei'].disabled, true);
  assert.equal(swInicio.disabled, true);
  assert.equal(labelInicio.textContent, 'Verificando email...');
  swInicio.dispatch('click');
  assert.equal(s.fetchCalls.filter((c) => c.url === EMAILS_URL && c.init?.method === 'PUT').length, 0);

  // Responde 503 -> erro explícito + botão Tentar novamente (em #emails e #inicio), switches ocultos e desabilitados.
  resolveEmails({ ok: false, status: 503, json: async () => ({ ok: false, erro: 'Serviço ocupado.' }) });
  await flush();
  assert.equal(s.els['emails-carregando'].hidden, true);
  assert.equal(s.els['emails-erro-load'].hidden, false);
  assert.equal(s.els['emails-erro-msg'].textContent, 'Serviço ocupado.');
  assert.equal(s.els['emails-lista'].hidden, true);
  assert.equal(swInicio.hidden, true);
  assert.equal(s.els['sw-radar'].disabled, true);
  assert.equal(swInicio.disabled, true);
  assert.equal(labelInicio.textContent, 'Email indisponível');
  assert.equal(labelInicio.getAttribute('role'), 'alert');
  assert.equal(retryInicio.hidden, false);

  // Trocar para #emails sem clicar em Tentar novamente não martela GET /conta/emails automaticamente.
  const getsBefore = s.fetchCalls.filter((c) => c.url === EMAILS_URL).length;
  s.location.hash = '#emails';
  s.emitWin('hashchange');
  await flush();
  assert.equal(s.fetchCalls.filter((c) => c.url === EMAILS_URL).length, getsBefore);

  // Clicar em Tentar novamente no Início ou em Emails refaz GET; se conta bloqueada, mostra aviso transparente e bloqueia switches.
  mode = 'blocked';
  retryInicio.dispatch('click');
  await flush();
  assert.equal(s.els['emails-erro-load'].hidden, true);
  assert.equal(s.els['emails-bloqueado'].hidden, false);
  assert.equal(s.els['emails-lista'].hidden, false);
  assert.equal(s.els['sw-radar'].disabled, true);
  assert.equal(s.els['sw-ei'].disabled, true);
  assert.equal(swInicio.hidden, true);
  assert.equal(labelInicio.textContent, 'Email bloqueado');

  // Recarregando desbloqueada -> switches visíveis, habilitados e refletindo estado real.
  mode = 'ok';
  s.els['emails-recarregar'].dispatch('click');
  await flush();
  assert.equal(s.els['emails-bloqueado'].hidden, true);
  assert.equal(s.els['emails-lista'].hidden, false);
  assert.equal(swInicio.hidden, false);
  assert.equal(s.els['sw-radar'].disabled, false);
  assert.equal(s.els['sw-ei'].disabled, false);
  assert.equal(swInicio.disabled, false);
  assert.equal(labelInicio.textContent, 'Receber às 7h por email');
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'true');
  assert.equal(swInicio.getAttribute('aria-checked'), 'true');
  assert.equal(s.els['sw-ei'].getAttribute('aria-checked'), 'true');
});

test('aba Emails e Radar e Início: ligar Radar liga Expert Insights junto com toast, sincroniza os dois interruptores e desliga individualmente', async () => {
  const sessionOrig = new Storage();
  sessionOrig.setItem('site_origin_v1', JSON.stringify({ canal: 'social', fonte: 'linkedin', entrada: '/conta/' }));
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#inicio',
    session: sessionOrig,
    initialEmails: { expert_insights: false, radar: false },
  });
  await flush();

  const swInicio = s.els['sw-radar-inicio'];
  assert.ok(swInicio);
  assert.equal(swInicio.hidden, false);
  assert.equal(swInicio.disabled, false);
  assert.equal(swInicio.getAttribute('aria-checked'), 'false');
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'false');
  assert.equal(s.els['sw-ei'].getAttribute('aria-checked'), 'false');

  // 1) Ligar Radar pelo interruptor rápido da aba Início -> liga Radar e Expert Insights juntos + toast específico.
  swInicio.dispatch('click');
  await flush();
  const puts = s.fetchCalls.filter((c) => c.url === EMAILS_URL && c.init?.method === 'PUT');
  assert.equal(puts.length, 1);
  const put1 = JSON.parse(puts[0].init?.body ?? '{}');
  assert.equal(put1.lista, 'radar');
  assert.equal(put1.ativo, true);
  assert.equal(put1.canal, 'social');
  assert.equal(put1.fonte, 'linkedin');
  assert.equal(swInicio.getAttribute('aria-checked'), 'true');
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'true');
  assert.equal(s.els['sw-ei'].getAttribute('aria-checked'), 'true');
  assert.equal(s.els['conta-toast-msg'].textContent, 'Radar ligado. Expert Insights também.');

  // 2) Desligar apenas Expert Insights na aba Emails e Radar -> Radar continua ligado nos dois lugares.
  s.els['sw-ei'].dispatch('click');
  await flush();
  assert.equal(s.els['sw-ei'].getAttribute('aria-checked'), 'false');
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'true');
  assert.equal(swInicio.getAttribute('aria-checked'), 'true');
  assert.equal(s.els['conta-toast-msg'].textContent, 'Expert Insights desligado.');

  // 3) Desligar e religar Radar -> agora Expert Insights permanece desligado e toast diz apenas "Radar ligado.".
  s.els['sw-radar'].dispatch('click');
  await flush();
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'false');
  assert.equal(swInicio.getAttribute('aria-checked'), 'false');
  assert.equal(s.els['conta-toast-msg'].textContent, 'Radar desligado.');

  s.els['sw-radar'].dispatch('click');
  await flush();
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'true');
  assert.equal(swInicio.getAttribute('aria-checked'), 'true');
  assert.equal(s.els['sw-ei'].getAttribute('aria-checked'), 'false');
  assert.equal(s.els['conta-toast-msg'].textContent, 'Radar ligado.');
});

test('aba Emails e Radar: falha 502 ou erro de rede no PUT invalida cache, oculta switches e exige nova leitura ao vivo', async () => {
  let putMode: '502' | 'network' | '429' = '502';
  let serverState = { expert_insights: true, radar: false, bloqueado: false };
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#emails',
    fetchFn: async (url, init) => {
      const method = init?.method ?? 'GET';
      if (url === PERFIL_URL) {
        return { ok: true, status: 200, json: async () => ({ email: 'ana@x.com', name: 'Ana', role: 'CTO', company: 'X', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL) {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'ana@x.com', login: 'ana@x.com', adicionais: [] }) };
      }
      if (url === RADAR_RSS_URL) return { ok: true, status: 200, text: async () => SAMPLE_RADAR_XML };
      if (url === CURSO_URL || url === CHAT_URL) return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
      if (url === SALVOS_URL) return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      if (url === CATALOGO_URL) return { ok: true, status: 200, json: async () => ({ posts: [] }) };
      if (url === EMAILS_URL && method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ...serverState }) };
      }
      if (url === EMAILS_URL && method === 'PUT') {
        if (putMode === '502') {
          serverState = { expert_insights: true, radar: true, bloqueado: false };
          return { ok: false, status: 502, json: async () => ({ ok: false, erro: 'Falha temporária no servidor.' }) };
        }
        if (putMode === 'network') {
          serverState = { expert_insights: true, radar: false, bloqueado: false };
          throw new TypeError('Failed to fetch');
        }
        return { ok: false, status: 429, json: async () => ({ ok: false, erro: 'Muitas requisições.' }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  const countGets = () => s.fetchCalls.filter((c) => c.url === EMAILS_URL && (c.init?.method ?? 'GET') === 'GET').length;
  assert.equal(countGets(), 1);
  assert.equal(s.els['sw-radar'].disabled, false);

  // 1) PUT retorna 502 -> invalida cache, oculta #emails-lista e exibe erro com Tentar novamente.
  s.els['sw-radar'].dispatch('click');
  await flush();
  assert.equal(s.els['emails-erro-load'].hidden, false);
  assert.equal(s.els['emails-erro-msg'].textContent, 'Falha temporária no servidor.');
  assert.equal(s.els['emails-lista'].hidden, true);
  assert.equal(s.els['sw-radar'].disabled, true);
  assert.equal(s.els['sw-ei'].disabled, true);

  // Clicar em Tentar novamente refaz GET /conta/emails e recupera estado real.
  s.els['emails-recarregar'].dispatch('click');
  await flush();
  assert.equal(countGets(), 2);
  assert.equal(s.els['emails-erro-load'].hidden, true);
  assert.equal(s.els['emails-lista'].hidden, false);
  assert.equal(s.els['sw-radar'].disabled, false);
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'true');

  // 2) Erro de rede no PUT também invalida cache; trocar para #inicio dispara novo GET ao vivo.
  putMode = 'network';
  s.els['sw-radar'].dispatch('click');
  await flush();
  assert.equal(s.els['emails-erro-load'].hidden, false);
  assert.equal(s.els['emails-lista'].hidden, true);
  assert.equal(s.els['sw-radar'].disabled, true);

  s.location.hash = '#inicio';
  s.emitWin('hashchange');
  await flush();
  assert.equal(countGets(), 3, 'trocar de aba após falha indeterminada no PUT deve refazer GET /conta/emails');
  const swInicio = s.els['sw-radar-inicio'];
  assert.equal(swInicio.hidden, false);
  assert.equal(swInicio.disabled, false);
  assert.equal(swInicio.getAttribute('aria-checked'), 'false');
  assert.equal(s.els['sw-ei'].getAttribute('aria-checked'), 'true');

  // 3) 429 mantém cache e switches visíveis/habilitados.
  putMode = '429';
  s.location.hash = '#emails';
  s.emitWin('hashchange');
  await flush();
  s.els['sw-radar'].dispatch('click');
  await flush();
  assert.equal(s.els['emails-erro-load'].hidden, true);
  assert.equal(s.els['emails-lista'].hidden, false);
  assert.equal(s.els['sw-radar'].disabled, false);
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'false');
});

test('aba Emails e Radar (isolamento de emailsReqSeq): retry em outra aba não cancela GET /conta/emails e troca A -> B descarta resposta tardia', async () => {
  let resolveEmailsSlowA: ((v: FetchResp) => void) | null = null;
  let resolveEmailsRetryA: ((v: FetchResp) => void) | null = null;
  let perfilCalls = 0;
  let emailsCallsA = 0;

  const s = setupConta({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    hash: '#inicio',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      const auth = init?.headers?.Authorization ?? '';
      if (url === PERFIL_URL && m === 'GET') {
        if (auth === 'Bearer tok-B') {
          return { ok: true, status: 200, json: async () => ({ email: 'b@x.com', name: 'Bruno', role: 'CTO', company: 'B', company_website: '', updated_at: null }) };
        }
        perfilCalls += 1;
        if (perfilCalls === 1) return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha perfil.' }) };
        return { ok: true, status: 200, json: async () => ({ email: 'a@x.com', name: 'Ana', role: 'CTO', company: 'A', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        const em = auth === 'Bearer tok-B' ? 'b@x.com' : 'a@x.com';
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: em, login: em, adicionais: [] }) };
      }
      if (url === RADAR_RSS_URL) return { ok: true, status: 200, text: async () => SAMPLE_RADAR_XML };
      if (url === CURSO_URL || url === CHAT_URL) return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
      if (url === SALVOS_URL) return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      if (url === CATALOGO_URL) return { ok: true, status: 200, json: async () => ({ posts: [] }) };
      if (url === EMAILS_URL && m === 'GET') {
        if (auth === 'Bearer tok-B') {
          return { ok: true, status: 200, json: async () => ({ expert_insights: false, radar: true, bloqueado: false }) };
        }
        emailsCallsA += 1;
        if (emailsCallsA === 1) return new Promise<FetchResp>((r) => { resolveEmailsSlowA = r; });
        return new Promise<FetchResp>((r) => { resolveEmailsRetryA = r; });
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  // Perfil falhou na 1a tentativa e GET /conta/emails de A está pendente.
  assert.equal(s.els['perfil-erro-load'].hidden, false);
  assert.equal(s.els['emails-carregando'].hidden, false);
  assert.ok(resolveEmailsSlowA, 'GET /conta/emails pendente');

  // Usuário clica em Tentar novamente no perfil: NÃO pode cancelar nem travar GET /conta/emails!
  s.els['perfil-recarregar'].dispatch('click');
  await flush();
  assert.equal(s.els['perfil-erro-load'].hidden, true);
  assert.equal(s.els['conta-email'].textContent, 'a@x.com');

  resolveEmailsSlowA!({ ok: true, status: 200, json: async () => ({ expert_insights: true, radar: false, bloqueado: false }) });
  await flush();
  assert.equal(s.els['emails-carregando'].hidden, true);
  assert.equal(s.els['emails-lista'].hidden, false);
  assert.equal(s.els['sw-ei'].getAttribute('aria-checked'), 'true');
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'false');

  // Agora dispara um 2o GET /conta/emails pendente em A e troca para B antes de resolver.
  s.els['emails-recarregar'].dispatch('click');
  await flush();
  assert.ok(resolveEmailsRetryA, '2o GET /conta/emails de A pendente');

  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();
  assert.equal(s.els['conta-email'].textContent, 'b@x.com');
  assert.equal(s.els['sw-ei'].getAttribute('aria-checked'), 'false');
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'true');

  // Resposta tardia de A é descartada sem sobrescrever o estado de B nem reabrir loading.
  resolveEmailsRetryA!({ ok: true, status: 200, json: async () => ({ expert_insights: true, radar: false, bloqueado: false }) });
  await flush();
  assert.equal(s.els['emails-carregando'].hidden, true);
  assert.equal(s.els['sw-ei'].getAttribute('aria-checked'), 'false');
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'true');
});

test('aba Emails e Radar (posse de mutação A -> B): .finally atrasado de PUT de A não limpa emailsMutOp de B', async () => {
  let resolvePutA!: (v: FetchResp) => void;
  let resolvePutB!: (v: FetchResp) => void;

  const s = setupConta({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    hash: '#emails',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      const auth = init?.headers?.Authorization ?? '';
      if (url === PERFIL_URL) {
        const isA = auth === 'Bearer tok-A';
        return {
          ok: true,
          status: 200,
          json: async () => ({ email: isA ? 'a@x.com' : 'b@x.com', name: isA ? 'Ana' : 'Bruno', role: 'CTO', company: 'X', company_website: '', updated_at: null }),
        };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        const em = auth === 'Bearer tok-A' ? 'a@x.com' : 'b@x.com';
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: em, login: em, adicionais: [] }) };
      }
      if (url === EMAILS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ expert_insights: false, radar: false, bloqueado: false }) };
      }
      if (url === EMAILS_URL && m === 'PUT') {
        if (auth === 'Bearer tok-A') return new Promise<FetchResp>((r) => { resolvePutA = r; });
        return new Promise<FetchResp>((r) => { resolvePutB = r; });
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  // Conta A inicia PUT pendente.
  s.els['sw-radar'].dispatch('click');
  await flush();
  assert.ok(resolvePutA, 'PUT de A pendente');
  assert.equal(s.els['sw-radar'].disabled, true);

  // Troca para conta B e conta B inicia seu próprio PUT pendente.
  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();
  assert.equal(s.els['sw-radar'].disabled, false);

  s.els['sw-radar'].dispatch('click');
  await flush();
  assert.ok(resolvePutB, 'PUT de B pendente');
  assert.equal(s.els['sw-radar'].disabled, true);

  // PUT atrasado de A resolve com erro: NÃO pode limpar emailsMutOp de B nem reabilitar switch de B!
  resolvePutA({ ok: false, status: 502, json: async () => ({ ok: false, erro: 'Falha A.' }) });
  await flush();
  assert.equal(s.els['sw-radar'].disabled, true, 'switch de B permanece desabilitado enquanto PUT de B está em curso');
  assert.equal(s.els['emails-erro-load'].hidden, true, 'erro tardio de A não invalida cache de B');

  // Clique duplicado em B ainda é ignorado porque emailsMutOp de B continua ativo.
  const putsB = () => s.fetchCalls.filter((c) => c.url === EMAILS_URL && c.init?.method === 'PUT' && c.init?.headers?.Authorization === 'Bearer tok-B').length;
  s.els['sw-radar'].dispatch('click');
  assert.equal(putsB(), 1);

  // PUT de B conclui normalmente.
  resolvePutB({ ok: true, status: 200, json: async () => ({ ok: true, expert_insights: true, radar: true, expert_insights_ligado_junto: true }) });
  await flush();
  assert.equal(s.els['sw-radar'].disabled, false);
  assert.equal(s.els['sw-radar'].getAttribute('aria-checked'), 'true');
  assert.equal(s.els['sw-ei'].getAttribute('aria-checked'), 'true');
});

test('aba Emails e Radar e Início (teclado/foco): restaura foco no switch após PUT, move foco para Tentar novamente em 502 e não rouba foco manual', async () => {
  let putMode: 'ok' | '502' = 'ok';
  let resolveSlowPut: ((v: FetchResp) => void) | null = null;
  let holdPut = false;

  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#inicio',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL) {
        return { ok: true, status: 200, json: async () => ({ email: 'ana@x.com', name: 'Ana', role: 'CTO', company: 'X', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL) {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'ana@x.com', login: 'ana@x.com', adicionais: [] }) };
      }
      if (url === RADAR_RSS_URL) return { ok: true, status: 200, text: async () => SAMPLE_RADAR_XML };
      if (url === CURSO_URL || url === CHAT_URL) return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
      if (url === SALVOS_URL) return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      if (url === CATALOGO_URL) return { ok: true, status: 200, json: async () => ({ posts: [] }) };
      if (url === EMAILS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ expert_insights: false, radar: false, bloqueado: false }) };
      }
      if (url === EMAILS_URL && m === 'PUT') {
        if (holdPut) return new Promise<FetchResp>((r) => { resolveSlowPut = r; });
        if (putMode === '502') return { ok: false, status: 502, json: async () => ({ ok: false, erro: 'Falha temporária.' }) };
        const b = JSON.parse(init?.body ?? '{}') as { lista?: string; ativo?: boolean };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            expert_insights: b.lista === 'expert_insights' ? Boolean(b.ativo) : true,
            radar: b.lista === 'radar' ? Boolean(b.ativo) : false,
            expert_insights_ligado_junto: b.lista === 'radar' && Boolean(b.ativo),
          }),
        };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  // 1) Foco no switch do Início: ao desabilitar durante PUT o foco cai para body; ao reabilitar, volta para sw-radar-inicio!
  const swInicio = s.els['sw-radar-inicio'];
  const retryInicio = s.els['inicio-radar-sw-retry'];
  swInicio.focus();
  assert.equal(s.activeElement(), swInicio);
  swInicio.dispatch('click');
  await flush();
  assert.equal(swInicio.disabled, false);
  assert.equal(s.activeElement(), swInicio, 'foco restaurado no interruptor rápido do Início após PUT bem-sucedido');

  // 2) Se o usuário moveu o foco manualmente para outro controle durante um PUT lento, não rouba o foco ao finalizar.
  holdPut = true;
  s.location.hash = '#emails';
  s.emitWin('hashchange');
  await flush();
  s.els['sw-ei'].focus();
  s.els['sw-ei'].dispatch('click');
  await flush();
  assert.ok(resolveSlowPut);
  s.tabs.emails.focus();
  assert.equal(s.activeElement(), s.tabs.emails);
  resolveSlowPut!({ ok: true, status: 200, json: async () => ({ ok: true, expert_insights: false, radar: true, expert_insights_ligado_junto: false }) });
  await flush();
  assert.equal(s.activeElement(), s.tabs.emails, 'não rouba foco movido manualmente pelo usuário');

  // 3) Foco em #sw-radar quando PUT retorna 502 (switch fica oculto/desabilitado): foco vai para #emails-recarregar!
  holdPut = false;
  putMode = '502';
  s.els['sw-radar'].focus();
  s.els['sw-radar'].dispatch('click');
  await flush();
  assert.equal(s.els['emails-erro-load'].hidden, false);
  assert.equal(s.activeElement(), s.els['emails-recarregar'], 'em erro 502 no PUT em #emails, foco vai para Tentar novamente');

  // 4) Mesmo comportamento no Início: foco em sw-radar-inicio + 502 -> foco vai para inicio-radar-sw-retry!
  s.els['emails-recarregar'].dispatch('click');
  await flush();
  s.location.hash = '#inicio';
  s.emitWin('hashchange');
  await flush();
  swInicio.focus();
  swInicio.dispatch('click');
  await flush();
  assert.equal(retryInicio.hidden, false);
  assert.equal(s.activeElement(), retryInicio, 'em erro 502 no PUT no Início, foco vai para Tentar novamente do Início');
});

test('Item 1: ready() e guifav-auth-change juntos não duplicam GET /conta/perfil nem descartam a primeira resposta; erro + Tentar novamente dispara novo GET', async () => {
  // Cena A: ready() resolve -> GET /conta/perfil em andamento -> guifav-auth-change dispara duas vezes -> apenas 1 GET.
  let resolveFirstPerfil!: (v: FetchResp) => void;
  let perfilGetsA = 0;
  const sA = setupConta({
    logged: true,
    uid: 'UidAna',
    token: 'tok-ana',
    hash: '#perfil',
    fetchFn: async (url, init) => {
      if (url === PERFIL_URL && (init?.method ?? 'GET') === 'GET') {
        perfilGetsA += 1;
        return new Promise<FetchResp>((r) => { resolveFirstPerfil = r; });
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  await flush();
  assert.equal(perfilGetsA, 1);
  assert.ok(resolveFirstPerfil, 'primeiro GET /conta/perfil pendente');

  sA.emitWin('guifav-auth-change');
  sA.emitWin('guifav-auth-change');
  await flush();
  assert.equal(perfilGetsA, 1, 'guifav-auth-change durante GET em voo não pode disparar 2o GET /conta/perfil');

  resolveFirstPerfil({
    ok: true,
    status: 200,
    json: async () => ({
      email: 'ana@horizonte.com.br',
      name: 'Ana Mendes',
      role: 'CTO',
      company: 'Horizonte',
      company_website: 'horizonte.com.br',
      updated_at: '2026-12-10T03:00:00.000Z',
    }),
  });
  await flush();
  assert.equal(sA.els['conta-logado'].hidden, false);
  assert.equal(sA.els['conta-email'].textContent, 'ana@horizonte.com.br');
  assert.equal(sA.els['f-nome'].value, 'Ana Mendes');
  assert.equal(sA.els['perfil-salvar'].disabled, false);

  // Cena B: guifav-auth-change dispara ANTES de ready() resolver -> ready() não pode duplicar GET nem descartar o 1o.
  let resolveReady!: (v: boolean) => void;
  let resolvePerfilB!: (v: FetchResp) => void;
  let perfilGetsB = 0;
  const sB = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#perfil',
    readyFn: () => new Promise<boolean>((r) => { resolveReady = r; }),
    fetchFn: async (url, init) => {
      if (url === PERFIL_URL && (init?.method ?? 'GET') === 'GET') {
        perfilGetsB += 1;
        return new Promise<FetchResp>((r) => { resolvePerfilB = r; });
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  sB.emitWin('guifav-auth-change');
  await flush();
  assert.equal(perfilGetsB, 1);
  assert.ok(resolvePerfilB);

  resolveReady(true);
  await flush();
  assert.equal(perfilGetsB, 1, 'ready() após guifav-auth-change não pode disparar 2o GET /conta/perfil');

  resolvePerfilB({
    ok: true,
    status: 200,
    json: async () => ({
      email: 'ana@horizonte.com.br',
      name: 'Ana Mendes',
      role: 'CTO',
      company: 'Horizonte',
      company_website: '',
      updated_at: null,
    }),
  });
  await flush();
  assert.equal(sB.els['conta-email'].textContent, 'ana@horizonte.com.br');

  // Cena C: após erro 500, Tentar novamente dispara novo GET; duplo clique enquanto retry está em voo não duplica.
  let perfilGetsC = 0;
  let resolveRetryC!: (v: FetchResp) => void;
  const sC = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#perfil',
    fetchFn: async (url, init) => {
      if (url === PERFIL_URL && (init?.method ?? 'GET') === 'GET') {
        perfilGetsC += 1;
        if (perfilGetsC === 1) return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha temporária.' }) };
        return new Promise<FetchResp>((r) => { resolveRetryC = r; });
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  await flush();
  assert.equal(perfilGetsC, 1);
  assert.equal(sC.els['perfil-erro-load'].hidden, false);

  sC.els['perfil-recarregar'].dispatch('click');
  sC.els['perfil-recarregar'].dispatch('click');
  await flush();
  assert.equal(perfilGetsC, 2, 'Tentar novamente dispara exatamente 1 novo GET /conta/perfil');
  assert.ok(resolveRetryC);

  resolveRetryC({
    ok: true,
    status: 200,
    json: async () => ({ email: 'ana@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }),
  });
  await flush();
  assert.equal(sC.els['perfil-erro-load'].hidden, true);
  assert.equal(sC.els['conta-email'].textContent, 'ana@x.com');
  assert.equal(sC.els['perfil-salvar'].disabled, false);

  // Cena D: troca A -> B com GET de A pendente -> .finally atrasado de A não limpa profileLoading de B.
  let resolveA!: (v: FetchResp) => void;
  let resolveB!: (v: FetchResp) => void;
  let getsB = 0;
  const sD = setupConta({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    hash: '#perfil',
    fetchFn: async (url, init) => {
      if (url === PERFIL_URL && (init?.method ?? 'GET') === 'GET') {
        if (init?.headers?.Authorization === 'Bearer tok-A') {
          return new Promise<FetchResp>((r) => { resolveA = r; });
        }
        getsB += 1;
        return new Promise<FetchResp>((r) => { resolveB = r; });
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  await flush();
  assert.ok(resolveA);

  sD.state.uid = 'UidB';
  sD.state.token = 'tok-B';
  sD.emitWin('guifav-auth-change');
  await flush();
  assert.equal(getsB, 1);
  assert.ok(resolveB);

  // GET atrasado de A finaliza enquanto B ainda está em voo.
  resolveA({
    ok: true,
    status: 200,
    json: async () => ({ email: 'a@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }),
  });
  await flush();

  // Evento duplicado para B ainda vê profileLoading=true de B e não duplica o GET de B.
  sD.emitWin('guifav-auth-change');
  await flush();
  assert.equal(getsB, 1, '.finally atrasado de A não pode limpar profileLoading de B');

  resolveB({
    ok: true,
    status: 200,
    json: async () => ({ email: 'b@x.com', name: 'Bruno', role: '', company: '', company_website: '', updated_at: null }),
  });
  await flush();
  assert.equal(sD.els['conta-email'].textContent, 'b@x.com');
});

test('Item 4: falha no RSS (/radar/rss.xml 500 ou erro de rede) mantém interruptor do Radar visível, sincronizado e funcional no Início', async () => {
  // 1) RSS retorna 500, GET /conta/emails responde OK: fallback do RSS aparece e o interruptor continua funcional.
  let serverEmails = { expert_insights: false, radar: false, bloqueado: false };
  const s1 = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#inicio',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL) {
        return { ok: true, status: 200, json: async () => ({ email: 'ana@horizonte.com.br', name: 'Ana', role: 'CTO', company: 'Horizonte', company_website: '', updated_at: null }) };
      }
      if (url === RADAR_RSS_URL) {
        return { ok: false, status: 500, text: async () => 'Internal Server Error' };
      }
      if (url === CURSO_URL || url === CHAT_URL) return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
      if (url === SALVOS_URL) return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      if (url === CATALOGO_URL) return { ok: true, status: 200, json: async () => ({ posts: [] }) };
      if (url === EMAILS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ...serverEmails }) };
      }
      if (url === EMAILS_URL && m === 'PUT') {
        const b = JSON.parse(init?.body ?? '{}') as { lista?: string; ativo?: boolean };
        if (b.lista === 'radar' && b.ativo) {
          serverEmails = { expert_insights: true, radar: true, bloqueado: false };
          return { ok: true, status: 200, json: async () => ({ ok: true, ...serverEmails, expert_insights_ligado_junto: true }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, ...serverEmails, expert_insights_ligado_junto: false }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  assert.equal(s1.els['inicio-radar-lista'].hidden, true);
  assert.equal(s1.els['inicio-radar-lista'].children.length, 0);
  assert.equal(s1.els['inicio-radar-erro'].hidden, false, 'mensagem de fallback do RSS deve aparecer');
  assert.equal(s1.els['sw-radar-inicio'].hidden, false, 'interruptor do Radar continua visível mesmo com RSS 500');
  assert.equal(s1.els['sw-radar-inicio'].disabled, false);
  assert.equal(s1.els['sw-radar-inicio'].getAttribute('aria-checked'), 'false');
  assert.equal(s1.els['inicio-radar-sw-label'].textContent, 'Receber às 7h por email');
  assert.equal(s1.els['inicio-radar-sw-retry'].hidden, true);

  s1.els['sw-radar-inicio'].focus();
  s1.els['sw-radar-inicio'].dispatch('click');
  await flush();

  const putCalls = s1.fetchCalls.filter((c) => c.url === EMAILS_URL && c.init?.method === 'PUT');
  assert.equal(putCalls.length, 1);
  assert.deepEqual(JSON.parse(putCalls[0].init?.body ?? '{}'), { lista: 'radar', ativo: true });
  assert.equal(s1.els['sw-radar-inicio'].getAttribute('aria-checked'), 'true');
  assert.equal(s1.els['sw-radar'].getAttribute('aria-checked'), 'true');
  assert.equal(s1.els['sw-ei'].getAttribute('aria-checked'), 'true');
  assert.equal(s1.els['conta-toast-msg'].textContent, 'Radar ligado. Expert Insights também.');
  assert.equal(s1.activeElement(), s1.els['sw-radar-inicio'], 'foco restaurado no interruptor após PUT com RSS falhando');

  // 2) RSS com erro de rede E GET /conta/emails retornando 503 -> #inicio-radar-sw-retry aparece e recarrega preferências.
  let emailsCall = 0;
  const s2 = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#inicio',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL) {
        return { ok: true, status: 200, json: async () => ({ email: 'ana@horizonte.com.br', name: 'Ana', role: 'CTO', company: 'Horizonte', company_website: '', updated_at: null }) };
      }
      if (url === RADAR_RSS_URL) throw new TypeError('Failed to fetch');
      if (url === CURSO_URL || url === CHAT_URL) return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
      if (url === SALVOS_URL) return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      if (url === CATALOGO_URL) return { ok: true, status: 200, json: async () => ({ posts: [] }) };
      if (url === EMAILS_URL && m === 'GET') {
        emailsCall += 1;
        if (emailsCall === 1) return { ok: false, status: 503, json: async () => ({ ok: false, erro: 'Serviço ocupado.' }) };
        return { ok: true, status: 200, json: async () => ({ expert_insights: true, radar: true, bloqueado: false }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  assert.equal(s2.els['inicio-radar-erro'].hidden, false);
  assert.equal(s2.els['sw-radar-inicio'].hidden, true);
  assert.equal(s2.els['sw-radar-inicio'].disabled, true);
  assert.equal(s2.els['inicio-radar-sw-label'].textContent, 'Email indisponível');
  assert.equal(s2.els['inicio-radar-sw-label'].getAttribute('role'), 'alert');
  assert.equal(s2.els['inicio-radar-sw-retry'].hidden, false, 'botão Tentar novamente deve aparecer mesmo com RSS falhando');

  s2.els['inicio-radar-sw-retry'].dispatch('click');
  await flush();
  assert.equal(emailsCall, 2);
  assert.equal(s2.els['inicio-radar-sw-retry'].hidden, true);
  assert.equal(s2.els['sw-radar-inicio'].hidden, false);
  assert.equal(s2.els['sw-radar-inicio'].disabled, false);
  assert.equal(s2.els['sw-radar-inicio'].getAttribute('aria-checked'), 'true');
  assert.equal(s2.els['inicio-radar-sw-label'].textContent, 'Receber às 7h por email');
});

test('Item 5 (Materiais): falha 500 em GET /conta/perfil oculta introdução com email vazio, exibe aviso e bloqueia envios até Tentar novamente', async () => {
  let failPerfil = true;
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#materiais',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL && m === 'GET') {
        if (failPerfil) return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha perfil.' }) };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            email: 'ana@horizonte.com.br',
            name: 'Ana Mendes',
            role: 'CTO',
            company: 'Horizonte',
            company_website: '',
            updated_at: '2026-12-10T03:00:00.000Z',
          }),
        };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'ana@horizonte.com.br', login: 'ana@horizonte.com.br', adicionais: [] }) };
      }
      if (url === MATERIAIS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ downloads: { 'planilha-custos-ia': `${ANO}-12-04T10:00:00.000Z` } }) };
      }
      if (url === MATERIAL_URL && m === 'POST') {
        return { ok: true, status: 200, json: async () => ({ ok: true, mensagem: 'Enviamos o link para ana@horizonte.com.br. Ele vale por 7 dias.' }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  // Sem perfil carregado: introdução oculta (nunca exibe "para ."), alerta visível e todos os botões desabilitados.
  assert.equal(s.els['p-materiais'].hidden, false);
  assert.equal(s.els['materiais-intro'].hidden, true, '#materiais-intro deve ficar oculto quando perfil falha');
  assert.equal(s.els['materiais-email'].textContent, '');
  assert.equal(s.els['materiais-perfil-erro'].hidden, false);
  assert.equal(s.els['materiais-erro-load'].hidden, true);
  assert.equal(s.fetchCalls.filter((c) => c.url === MATERIAIS_URL).length, 0);

  const matBtns = [
    s.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'],
    s.els['mat-btn-planilha-custos-ia'],
    s.els['mat-btn-mapa-decisao-ia'],
  ];
  for (const btn of matBtns) {
    assert.equal(btn.disabled, true, `${btn.getAttribute('id')} deve ficar desabilitado sem perfil carregado`);
    btn.dispatch('click');
  }
  await flush();
  assert.equal(s.fetchCalls.filter((c) => c.url === MATERIAL_URL).length, 0, 'clicar sem perfil não pode disparar POST /conta/material');

  // Clicar em Tentar novamente recarrega perfil -> oculta alerta, mostra intro com email real, reabilita botões e carrega histórico.
  failPerfil = false;
  s.els['materiais-perfil-recarregar'].dispatch('click');
  await flush();
  assert.equal(s.els['materiais-perfil-erro'].hidden, true);
  assert.equal(s.els['materiais-intro'].hidden, false);
  assert.equal(s.els['materiais-email'].textContent, 'ana@horizonte.com.br');
  for (const btn of matBtns) {
    assert.equal(btn.disabled, false);
  }
  assert.equal(s.fetchCalls.filter((c) => c.url === MATERIAIS_URL).length, 1);
  assert.equal(s.els['mat-badge-planilha-custos-ia'].hidden, false);
  assert.equal(s.els['mat-badge-planilha-custos-ia'].textContent, ' · baixado em 4 dez');

  // Envio funciona normalmente após recuperação; recarregar perfil não reexibe nem reabilita material já enviado.
  s.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].dispatch('click');
  await flush();
  assert.equal(s.fetchCalls.filter((c) => c.url === MATERIAL_URL).length, 1);
  assert.equal(s.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].hidden, true);

  s.els['perfil-recarregar'].dispatch('click');
  await flush();
  assert.equal(s.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].hidden, true);
  assert.equal(s.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].disabled, true);
  assert.equal(s.els['mat-btn-planilha-custos-ia'].disabled, false);
});

test('Item 5 (Emails): falha 500 em GET /conta/perfil oculta introdução e controles de #emails até Tentar novamente; inclui troca #inicio -> #emails e logout', async () => {
  // 1) Abertura direta em #emails com perfil falhando (500).
  let failPerfil = true;
  const s1 = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#emails',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL && m === 'GET') {
        if (failPerfil) return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha perfil.' }) };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            email: 'ana@horizonte.com.br',
            name: 'Ana Mendes',
            role: 'CTO',
            company: 'Horizonte',
            company_website: '',
            updated_at: '2026-12-10T03:00:00.000Z',
          }),
        };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'ana@horizonte.com.br', login: 'ana@horizonte.com.br', adicionais: [] }) };
      }
      if (url === EMAILS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ expert_insights: true, radar: false, bloqueado: false }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  assert.equal(s1.els['p-emails'].hidden, false);
  assert.equal(s1.els['emails-intro'].hidden, true, '#emails-intro deve ficar oculto quando perfil falha');
  assert.equal(s1.els['emails-email'].textContent, '');
  assert.equal(s1.els['emails-perfil-erro'].hidden, false);
  assert.equal(s1.els['emails-lista'].hidden, true);
  assert.equal(s1.els['emails-foot'].hidden, true);
  assert.equal(s1.els['emails-carregando'].hidden, true);
  assert.equal(s1.els['emails-erro-load'].hidden, true);
  assert.equal(s1.els['emails-bloqueado'].hidden, true);
  assert.equal(s1.els['sw-radar'].disabled, true);
  assert.equal(s1.els['sw-ei'].disabled, true);
  assert.equal(s1.fetchCalls.filter((c) => c.url === EMAILS_URL).length, 0);

  s1.els['sw-radar'].dispatch('click');
  await flush();
  assert.equal(s1.fetchCalls.filter((c) => c.url === EMAILS_URL && c.init?.method === 'PUT').length, 0);

  // Clicar em Tentar novamente recupera perfil -> exibe intro com email real e carrega preferências normalmente.
  failPerfil = false;
  s1.els['emails-perfil-recarregar'].dispatch('click');
  await flush();
  assert.equal(s1.els['emails-perfil-erro'].hidden, true);
  assert.equal(s1.els['emails-intro'].hidden, false);
  assert.equal(s1.els['emails-email'].textContent, 'ana@horizonte.com.br');
  assert.equal(s1.els['emails-foot'].hidden, false);
  assert.equal(s1.fetchCalls.filter((c) => c.url === EMAILS_URL && (c.init?.method ?? 'GET') === 'GET').length, 1);
  assert.equal(s1.els['emails-lista'].hidden, false);
  assert.equal(s1.els['sw-ei'].getAttribute('aria-checked'), 'true');
  assert.equal(s1.els['sw-radar'].getAttribute('aria-checked'), 'false');
  assert.equal(s1.els['sw-radar'].disabled, false);
  assert.equal(s1.els['sw-ei'].disabled, false);

  // 2) Abrir #inicio com perfil 500 (GET /conta/emails já resolveu no Início) e mudar para #emails ainda sem perfil.
  let failPerfil2 = true;
  const s2 = setupConta({
    logged: true,
    uid: 'UidAna',
    hash: '#inicio',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL && m === 'GET') {
        if (failPerfil2) return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha perfil.' }) };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            email: 'ana@horizonte.com.br',
            name: 'Ana Mendes',
            role: 'CTO',
            company: 'Horizonte',
            company_website: '',
            updated_at: null,
          }),
        };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'ana@horizonte.com.br', login: 'ana@horizonte.com.br', adicionais: [] }) };
      }
      if (url === RADAR_RSS_URL) return { ok: true, status: 200, text: async () => SAMPLE_RADAR_XML };
      if (url === CURSO_URL || url === CHAT_URL) return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
      if (url === SALVOS_URL) return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      if (url === CATALOGO_URL) return { ok: true, status: 200, json: async () => ({ posts: [] }) };
      if (url === EMAILS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ expert_insights: false, radar: true, bloqueado: false }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();
  assert.equal(s2.fetchCalls.filter((c) => c.url === EMAILS_URL && (c.init?.method ?? 'GET') === 'GET').length, 1);

  s2.location.hash = '#emails';
  s2.emitWin('hashchange');
  await flush();
  assert.equal(s2.els['emails-perfil-erro'].hidden, false);
  assert.equal(s2.els['emails-intro'].hidden, true);
  assert.equal(s2.els['emails-lista'].hidden, true);
  assert.equal(s2.els['emails-foot'].hidden, true);
  assert.equal(s2.els['sw-radar'].disabled, true);
  s2.els['sw-radar'].dispatch('click');
  await flush();
  assert.equal(s2.fetchCalls.filter((c) => c.url === EMAILS_URL && c.init?.method === 'PUT').length, 0);

  // Recuperar perfil em #emails exibe intro e reaproveita o cache de GET /conta/emails sem repetir a chamada.
  failPerfil2 = false;
  s2.els['emails-perfil-recarregar'].dispatch('click');
  await flush();
  assert.equal(s2.els['emails-perfil-erro'].hidden, true);
  assert.equal(s2.els['emails-intro'].hidden, false);
  assert.equal(s2.els['emails-email'].textContent, 'ana@horizonte.com.br');
  assert.equal(s2.els['emails-lista'].hidden, false);
  assert.equal(s2.els['sw-radar'].getAttribute('aria-checked'), 'true');
  assert.equal(s2.els['sw-radar'].disabled, false);
  assert.equal(s2.fetchCalls.filter((c) => c.url === EMAILS_URL && (c.init?.method ?? 'GET') === 'GET').length, 1);

  // Logout limpa erros de perfil, oculta intros e desabilita botões de material e switches.
  s2.els['conta-sair'].dispatch('click');
  await flush();
  assert.equal(s2.els['emails-perfil-erro'].hidden, true);
  assert.equal(s2.els['materiais-perfil-erro'].hidden, true);
  assert.equal(s2.els['emails-intro'].hidden, true);
  assert.equal(s2.els['materiais-intro'].hidden, true);
  assert.equal(s2.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].disabled, true);
  assert.equal(s2.els['sw-radar'].disabled, true);
});

test('ChatGPT na conta segue os 31 endereços do programa e abre a primeira pendência', async () => {
  const program = JSON.parse(readFileSync(new URL('../../dados/chatgpt-no-dia-a-dia.json', import.meta.url), 'utf8'));
  const dias = program.weeks.flatMap((w: { days: { id: string; aula: number }[] }) => w.days);
  assert.equal(dias.length, 31);
  const all = dias.map((d: {aula: number}) => d.aula);
  for (const day of dias) {
    const s = setupConta({ logged: true, uid: 'UidA', chatProgresso: { inscrito: true, aulas: all.filter((a: number) => a !== day.aula) } });
    await flush();
    assert.equal(s.els['curso-chatgpt-cta'].getAttribute('href'), '/cursos/chatgpt-no-dia-a-dia/dia/' + day.id + '/');
    assert.equal(s.els['curso-chatgpt-texto'].textContent, '30 de 31 aulas');
    assert.match(s.els['inicio-curso-lista'].textContent, /ChatGPT no dia a dia/);
    assert.equal(s.els['curso-sutskever-cta'].textContent, 'Começar');
  }
  const s = setupConta({ logged: true, uid: 'UidA', hash: '#cursos', chatProgresso: { inscrito: true, aulas: all } });
  await flush();
  assert.equal(s.els['curso-chatgpt-cta'].textContent, 'Rever curso');
  assert.equal(s.els['curso-chatgpt-cta'].getAttribute('href'), '/cursos/chatgpt-no-dia-a-dia/');
  assert.equal(s.els['curso-chatgpt-bar'].getAttribute('style'), 'width:100%');
});

const aulasAte = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const rotulos = (el: El) => el.findAll((e) => e.tag === 'button' || e.tag === 'a').map((e) => e.textContent);

test('certificado (#305): cada curso mostra no próprio bloco quanto falta, e só quem concluiu pode emitir', async () => {
  const s = setupConta({ logged: true, uid: 'UidA', hash: '#cursos',
    chatProgresso: { inscrito: true, aulas: aulasAte(30) }, cursoProgresso: { inscrito: false, aulas: [] } });
  await flush();
  const chat = s.els['curso-chatgpt-cert'];
  const sut = s.els['curso-sutskever-cert'];
  assert.equal(chat.hidden, false);
  assert.equal(chat.textContent, 'Falta 1 aula para emitir o certificado.');
  assert.equal(sut.textContent, 'Conclua as 30 aulas para emitir o certificado.');
  assert.deepEqual([...rotulos(chat), ...rotulos(sut)], []);

  const b = setupConta({ logged: true, uid: 'UidA', chatProgresso: { inscrito: true, aulas: aulasAte(31) } });
  await flush();
  assert.deepEqual(rotulos(b.els['curso-chatgpt-cert']), ['Emitir certificado']);
  assert.match(b.els['curso-chatgpt-cert'].textContent, /concluiu as 31 aulas/);
  const atalho = b.els['inicio-curso-lista'].findAll((e) => e.tag === 'a')[0];
  assert.deepEqual([atalho.textContent, atalho.getAttribute('href')], ['Emitir certificado', '#cursos']);
});

test('certificado (#305): emitir no bloco do ChatGPT envia o curso e o nome, libera baixar e compartilhar e leva o foco ao novo botão', async () => {
  const s = setupConta({ logged: true, uid: 'UidA', hash: '#cursos', chatProgresso: { inscrito: true, aulas: aulasAte(31) } });
  await flush();
  s.els['curso-chatgpt-cert'].querySelector('button')!.click();
  assert.equal(s.els['cert-modal'].hidden, false);
  assert.match(s.els['cert-modal-sub'].textContent, /ChatGPT no dia a dia/);
  assert.equal(s.els['cert-nome-input'].value, 'Ana Mendes');
  s.els['cert-nome-input'].value = ' Ana M. Mendes ';
  s.els['cert-modal-form'].dispatch('submit');
  await flush();

  const post = s.fetchCalls.find((c) => c.url === CERT_URL && c.init?.method === 'POST')!;
  assert.deepEqual(JSON.parse(post.init!.body!), { curso: 'chatgpt-no-dia-a-dia', nome: 'Ana M. Mendes' });
  assert.equal(s.els['cert-modal'].hidden, true);
  const slot = s.els['curso-chatgpt-cert'];
  assert.deepEqual(rotulos(slot), ['Baixar certificado', 'Salvar em PDF', 'Compartilhar no LinkedIn',
    'Adicionar ao perfil do LinkedIn', 'Abrir página pública', 'Editar nome', 'Tirar do ar (despublicar)']);
  assert.equal(s.activeElement(), slot.querySelector('button'));
  const perfil = new URL(slot.findAll((e) => e.textContent === 'Adicionar ao perfil do LinkedIn' && e.tag === 'a')[0].getAttribute('href')!);
  assert.equal(perfil.searchParams.get('name'), 'ChatGPT no dia a dia');
  assert.doesNotMatch(s.els['curso-sutskever-cert'].textContent, /Ana M/);
});

test('certificado (#305): fora do ar não compartilha, mas continua disponível para baixar; com o app configurado a publicação é direta', async () => {
  const base = { logged: true, uid: 'UidA', hash: '#cursos', cursoProgresso: { inscrito: true, aulas: aulasAte(30) } };
  const fora = setupConta({ ...base, certificados: [certMock('sutskever-30', { publico: false })] });
  await flush();
  assert.deepEqual(rotulos(fora.els['curso-sutskever-cert']), ['Baixar certificado', 'Salvar em PDF', 'Editar nome', 'Publicar página novamente']);
  const direto = setupConta({ ...base, linkedinAtivo: true, certificados: [certMock('sutskever-30')] });
  await flush();
  assert.ok(rotulos(direto.els['curso-sutskever-cert']).includes('Publicar no LinkedIn'));
  assert.equal(direto.els['inicio-curso-lista'].findAll((e) => e.tag === 'a')[0].textContent, 'Ver certificado');
});

test('certificado (#305): falha ao carregar oferece nova tentativa e sair da conta apaga o nome da tela', async () => {
  let falha = true;
  const s = setupConta({ logged: true, uid: 'UidA', hash: '#cursos', fetchFn: async (url) => {
    if (url === CERT_URL) {
      return falha ? { ok: false, status: 500, json: async () => ({ ok: false }) }
        : { ok: true, status: 200, json: async () => ({ certificados: [certMock('chatgpt-no-dia-a-dia')], elegiveis: [] }) };
    }
    if (url === CHAT_URL) return { ok: true, status: 200, json: async () => ({ inscrito: true, aulas: aulasAte(31) }) };
    return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
  } });
  await flush();
  const slot = s.els['curso-chatgpt-cert'];
  assert.match(slot.textContent, /Não foi possível carregar seu certificado agora/);
  falha = false;
  slot.querySelector('button')!.click();
  await flush();
  assert.match(slot.textContent, /Ana Mendes/);
  s.els['conta-sair'].click();
  await flush();
  assert.equal(slot.textContent, '');
  assert.equal(slot.hidden, true);
});

test('certificado (#305): as janelas prendem o Tab, deixam o fundo inerte e devolvem o foco', async () => {
  const emitir = setupConta({ logged: true, uid: 'UidA', hash: '#cursos', chatProgresso: { inscrito: true, aulas: aulasAte(31) } });
  await flush();
  const botao = emitir.els['curso-chatgpt-cert'].querySelector('button')!;
  botao.focus();
  botao.click();
  assert.equal(emitir.els['cert-modal'].hidden, false);
  assert.equal(emitir.els['conta-page'].inert, true);
  assert.equal(emitir.activeElement(), emitir.els['cert-nome-input']);
  assert.equal(emitir.keydown('Tab', { shiftKey: true }), true);
  assert.equal(emitir.activeElement(), emitir.els['cert-modal-confirmar']);
  assert.equal(emitir.keydown('Tab'), true);
  assert.equal(emitir.activeElement(), emitir.els['cert-nome-input']);
  assert.equal(emitir.keydown('Tab'), false, 'no meio da janela o navegador segue a ordem normal');
  // Durante o envio os botões ficam desabilitados, e o Tab continua na janela.
  emitir.els['cert-modal-cancelar'].disabled = true;
  emitir.els['cert-modal-confirmar'].disabled = true;
  assert.equal(emitir.keydown('Tab'), true);
  assert.equal(emitir.activeElement(), emitir.els['cert-nome-input']);
  assert.equal(emitir.keydown('Escape'), true);
  assert.equal(emitir.els['cert-modal'].hidden, true);
  assert.equal(emitir.els['conta-page'].inert, false);
  assert.equal(emitir.activeElement(), botao);

  const pub = setupConta({ logged: true, uid: 'UidA', hash: '#cursos', linkedinAtivo: true,
    chatProgresso: { inscrito: true, aulas: aulasAte(31) }, certificados: [certMock('chatgpt-no-dia-a-dia')] });
  await flush();
  pub.els['curso-chatgpt-cert'].findAll((e) => e.textContent === 'Publicar no LinkedIn')[0].click();
  assert.equal(pub.els['linkedin-modal'].hidden, false);
  assert.equal(pub.els['conta-page'].inert, true);
  // Sem a imagem pronta, "Confirmar" está desabilitado: o último controle é o link comum.
  assert.equal(pub.keydown('Tab', { shiftKey: true }), true);
  assert.equal(pub.activeElement(), pub.els['linkedin-modal-fallback']);
  assert.equal(pub.keydown('Tab'), true);
  assert.equal(pub.activeElement(), pub.els['linkedin-post-texto']);
  pub.els['conta-sair'].click();
  await flush();
  assert.equal(pub.els['linkedin-modal'].hidden, true);
  assert.equal(pub.els['conta-page'].inert, false, 'sair com a janela aberta libera a página');
});

test('certificado (#305): sair da conta esvazia a folha de impressão, e a folha vazia não esconde a página', async () => {
  const s = setupConta({ logged: true, uid: 'UidA', hash: '#cursos', chatProgresso: { inscrito: true, aulas: aulasAte(31) },
    certificados: [certMock('chatgpt-no-dia-a-dia')] });
  await flush();
  s.els['curso-chatgpt-cert'].findAll((e) => e.textContent === 'Salvar em PDF')[0].click();
  assert.match(s.els['cert-print-sheet'].textContent, /Ana Mendes/);
  s.els['conta-sair'].click();
  await flush();
  assert.equal(s.els['cert-print-sheet'].children.length, 0);
  const css = readFileSync(new URL('../../assets/conta.css', import.meta.url), 'utf8');
  const impressao = css.slice(css.indexOf('@media print'));
  assert.match(impressao, /body:has\(\.cert-print-card\) :is\(#conta-page,/);
  assert.doesNotMatch(impressao, /^\s*#conta-page/m);
});

test('certificado (#305): tirar do ar e republicar devolve o foco ao botão, sem tomar o foco de quem já saiu dali', async () => {
  let publico = true;
  let irPara: El | null = null;
  const s = setupConta({ logged: true, uid: 'UidA', hash: '#cursos', fetchFn: async (url, init) => {
    if (init?.method === 'PATCH') {
      publico = JSON.parse(init.body!).publico;
      // O botão clicado saiu da página ao ser refeito: o navegador manda o foco para o body.
      if (irPara) irPara.focus(); else s.blur();
      return { ok: true, status: 200, json: async () => ({ ok: true, certificado: certMock('chatgpt-no-dia-a-dia', { publico }) }) };
    }
    if (url === CERT_URL) return { ok: true, status: 200, json: async () => ({ certificados: [certMock('chatgpt-no-dia-a-dia', { publico })] }) };
    if (url === CHAT_URL) return { ok: true, status: 200, json: async () => ({ inscrito: true, aulas: aulasAte(31) }) };
    return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
  } });
  await flush();
  const botao = (nome: string) => s.els['curso-chatgpt-cert'].findAll((e) => e.tag === 'button' && e.textContent === nome)[0];
  botao('Tirar do ar (despublicar)').click();
  await flush();
  assert.equal(s.activeElement(), botao('Publicar página novamente'));
  botao('Publicar página novamente').click();
  await flush();
  assert.equal(s.activeElement(), botao('Tirar do ar (despublicar)'));
  irPara = s.els['conta-sair'];
  botao('Tirar do ar (despublicar)').click();
  await flush();
  assert.equal(s.activeElement(), s.els['conta-sair']);
});

test('certificado (#305): na publicação dá para cancelar a espera, mas não o envio; sair da conta cancela e limpa os campos', async () => {
  const pubs: Array<{ o: { aoAguardar: (c: () => void) => void; aoEnviar: () => void }; cancelou: number; fim: (x: unknown) => void }> = [];
  const s = setupConta({ logged: true, uid: 'UidA', hash: '#cursos', linkedinAtivo: true,
    chatProgresso: { inscrito: true, aulas: aulasAte(31) }, certificados: [certMock('chatgpt-no-dia-a-dia')],
    certStub: {
      renderCertificadoPng: async () => new Blob(['x']),
      publicarNoLinkedin: (o: (typeof pubs)[number]['o']) => new Promise((fim) => {
        const p = { o, cancelou: 0, fim };
        pubs.push(p);
        o.aoAguardar(() => { p.cancelou += 1; fim({ ok: false, motivo: 'cancelado', erro: 'Publicação cancelada. Nada foi enviado ao LinkedIn.' }); });
      }),
    } });
  await flush();
  const travado = () => (s.els['linkedin-post-texto'] as El & { readOnly?: boolean }).readOnly === true;
  const { 'linkedin-modal': modal, 'linkedin-modal-fechar': fechar, 'linkedin-modal-status': status, 'linkedin-modal-confirmar': confirmar } = s.els;
  const abrir = () => s.els['curso-chatgpt-cert'].findAll((e) => e.textContent === 'Publicar no LinkedIn')[0].click();
  abrir();
  await flush();

  for (const desistir of [() => fechar.click(), () => void s.keydown('Escape')]) {
    s.els['linkedin-modal-form'].dispatch('submit');
    assert.deepEqual([fechar.textContent, fechar.disabled, confirmar.disabled], ['Cancelar', false, true]);
    assert.equal(s.activeElement(), fechar);
    assert.equal(travado(), true, 'o texto enviado é o do clique, então não dá para editar na espera');
    assert.match(status.textContent, /clique em Cancelar/);
    desistir();
    await flush();
    assert.equal(modal.hidden, false, 'cancelar a espera mantém o texto do post na tela');
    assert.deepEqual([pubs.at(-1)!.cancelou, fechar.textContent, confirmar.disabled], [1, 'Fechar', false]);
    assert.match(status.textContent, /Nada foi enviado/);
    assert.equal(travado(), false);
  }

  s.els['linkedin-modal-form'].dispatch('submit');
  pubs.at(-1)!.o.aoEnviar();
  assert.equal(fechar.disabled, true);
  s.keydown('Escape');
  assert.deepEqual([pubs.at(-1)!.cancelou, modal.hidden], [0, false]);
  pubs.at(-1)!.fim({ ok: false, possivelmente_publicado: true, erro: 'Confira seu perfil.' });
  await flush();
  assert.equal(status.textContent, 'Confira seu perfil.');
  assert.equal(travado(), false);
  assert.equal(fechar.disabled, false);

  s.els['linkedin-modal-form'].dispatch('submit');
  s.els['conta-sair'].click();
  await flush();
  assert.deepEqual([pubs.at(-1)!.cancelou, modal.hidden, s.els['linkedin-post-texto'].value, travado()], [1, true, '', false]);
  assert.equal(s.els['linkedin-modal-fallback'].getAttribute('href'), 'https://www.linkedin.com/sharing/share-offsite/');
});

test('certificado (#305): sair da conta com a janela do nome aberta apaga o nome do campo', async () => {
  const s = setupConta({ logged: true, uid: 'UidA', hash: '#cursos', chatProgresso: { inscrito: true, aulas: aulasAte(31) } });
  await flush();
  s.els['curso-chatgpt-cert'].querySelector('button')!.click();
  assert.equal(s.els['cert-nome-input'].value, 'Ana Mendes');
  s.els['conta-sair'].click();
  await flush();
  assert.equal(s.els['cert-nome-input'].value, '');
});

test('certificado (#305): lista e emissão que respondem depois da troca de conta não aparecem na conta seguinte', async () => {
  for (const atrasada of ['GET', 'POST'] as const) {
    let responder!: (v: FetchResp) => void;
    let segurar = true;
    const s = setupConta({ logged: true, uid: 'UidA', hash: '#cursos', fetchFn: async (url, init) => {
      const method = init?.method ?? 'GET';
      if (url === CERT_URL && method === atrasada && segurar) {
        segurar = false;
        return new Promise<FetchResp>((ok) => { responder = ok; });
      }
      if (url === CERT_URL) return { ok: true, status: 200, json: async () => ({ certificados: [] }) };
      if (url === CHAT_URL) return { ok: true, status: 200, json: async () => ({ inscrito: true, aulas: aulasAte(31) }) };
      return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
    } });
    await flush();
    const slot = s.els['curso-chatgpt-cert'];
    if (atrasada === 'POST') {
      slot.querySelector('button')!.click();
      s.els['cert-nome-input'].value = 'Pessoa Da Conta A';
      s.els['cert-modal-form'].dispatch('submit');
      await flush();
    }
    s.state.uid = 'UidB';
    s.state.token = 'tok-B';
    s.emitWin('guifav-auth-change');
    await flush();
    const cert = certMock('chatgpt-no-dia-a-dia', { nome: 'Pessoa Da Conta A' });
    responder({ ok: true, status: 200, json: async () => ({ ok: true, certificado: cert, certificados: [cert] }) });
    await flush();
    assert.deepEqual(rotulos(slot), ['Emitir certificado'], atrasada);
    assert.doesNotMatch(slot.textContent, /Conta A/, atrasada);
  }
});

test('uma falha no ChatGPT preserva Sutskever e a resposta atrasada não muda a conta seguinte', async () => {
  let attempts = 0;
  let resolve!: (v: FetchResp) => void;
  const s = setupConta({ logged: true, uid: 'UidA', hash: '#cursos', fetchFn: async (url) => {
    if (url === CHAT_URL) {
      attempts++;
      if (attempts === 1) return { ok: false, status: 503 };
      if (attempts === 2) return new Promise<FetchResp>((r) => { resolve = r; });
      return { ok: true, status: 200, json: async () => ({ inscrito: false, aulas: [] }) };
    }
    if (url === CURSO_URL) return { ok: true, status: 200, json: async () => ({ inscrito: true, aulas: [1] }) };
    return { ok: true, status: 200, json: async () => ({}) };
  } });
  await flush();
  assert.equal(s.els['curso-chatgpt-erro'].hidden, false);
  assert.equal(s.els['curso-sutskever-texto'].textContent, '1 de 30 aulas');
  s.els['curso-chatgpt-recarregar'].dispatch('click');
  await flush();
  assert.equal(s.fetchCalls.filter((c) => c.url === CURSO_URL).length, 1);
  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();
  resolve({ ok: true, status: 200, json: async () => ({ inscrito: true, aulas: [1, 2, 3] }) });
  await flush();
  assert.equal(s.els['curso-chatgpt-cta'].textContent, 'Começar');
  assert.equal(s.els['curso-chatgpt-texto'].textContent, '');
});

test('PR 2B (#304): estrutura estática de vínculos em /conta/index.html com mascaramento e avisos', () => {
  assert.ok(!CONTA_SRC.includes('innerHTML'), 'conta.js nunca deve usar innerHTML');
  assert.ok(CONTA_HTML.includes('<label for="f-email">Email principal <span>(não editável)</span></label>'));
  assert.ok(CONTA_HTML.includes('id="vinculos-bloco"'));
  assert.ok(CONTA_HTML.includes('id="vinculos-form" data-clarity-mask="true"'));
  assert.ok(CONTA_HTML.includes('id="vinculo-remover-modal" hidden role="dialog" aria-modal="true" aria-labelledby="vinculo-remover-titulo" data-clarity-mask="true"'));
  assert.ok(CONTA_HTML.includes('Os dados unidos permanecem no email principal'));
  assert.ok(CONTA_HTML.includes('abrirá uma conta separada, sem esses dados.'));
});

test('PR 2B (#304): logado por adicional separa principal (perfil) de login (Materiais e Emails) e lista emails no LGPD', async () => {
  const s = setupConta({
    logged: true,
    uid: 'UidAdic',
    hash: '#perfil',
    profile: { email: 'principal@x.com', name: 'Ana Mendes' },
    vinculos: {
      principal: 'principal@x.com',
      login: 'adicional@y.com',
      adicionais: [
        { email: 'adicional@y.com', confirmado_em: '2026-12-10T10:00:00.000Z' },
        { email: 'terceiro@z.com', confirmado_em: '2026-12-11T10:00:00.000Z' },
      ],
    },
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL && m === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            email: 'principal@x.com',
            name: 'Ana Mendes',
            role: 'CTO',
            company: 'X',
            company_website: 'x.com',
            updated_at: '2026-12-10T03:00:00.000Z',
          }),
        };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            principal: 'principal@x.com',
            login: 'adicional@y.com',
            adicionais: [
              { email: 'adicional@y.com', confirmado_em: '2026-12-10T10:00:00.000Z' },
              { email: 'terceiro@z.com', confirmado_em: '2026-12-11T10:00:00.000Z' },
            ],
          }),
        };
      }
      if (url === MATERIAIS_URL && m === 'GET') return { ok: true, status: 200, json: async () => ({ downloads: {} }) };
      if (url === MATERIAL_URL && m === 'POST') return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url === EMAILS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ expert_insights: true, radar: false, bloqueado: false }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  // Perfil exibe principal; Materiais e Emails exibem login.
  assert.equal(s.els['conta-email'].textContent, 'principal@x.com');
  assert.equal(s.els['f-email'].value, 'principal@x.com');
  assert.equal(s.els['conta-login'].textContent, 'Você entrou com adicional@y.com');
  assert.equal(s.els['conta-login'].hidden, false);
  assert.equal(s.els['materiais-email'].textContent, 'adicional@y.com');
  assert.equal(s.els['emails-email'].textContent, 'adicional@y.com');

  // LGPD com 3 emails: "a, b e c" + "esses emails".
  assert.equal(s.els['lgpd-modal-email'].textContent, 'principal@x.com, adicional@y.com e terceiro@z.com');
  assert.equal(s.els['lgpd-modal-listas'].textContent, 'esses emails');

  // Fallback de sendMaterial usa login (adicional@y.com), nunca principal.
  s.location.hash = '#materiais';
  s.emitWin('hashchange');
  await flush();
  s.els['mat-btn-planilha-custos-ia'].dispatch('click');
  await flush();
  assert.equal(
    s.els['mat-status-planilha-custos-ia'].textContent,
    'Enviamos o link para adicional@y.com. Ele vale por 7 dias.',
  );

  // Conta com 2 emails formata "a e b"; conta com 1 email formata "a" + "o email".
  const s2 = setupConta({
    logged: true,
    uid: 'Uid2',
    profile: { email: 'p@x.com' },
    vinculos: {
      principal: 'p@x.com',
      login: 'p@x.com',
      adicionais: [{ email: 'a@y.com', confirmado_em: '2026-12-10T10:00:00.000Z' }],
    },
  });
  await flush();
  // Entrou pelo principal: a linha do login não aparece, mesmo com email adicional.
  assert.equal(s2.els['conta-login'].hidden, true);
  assert.equal(s2.els['conta-login'].textContent, '');
  assert.equal(s2.els['lgpd-modal-email'].textContent, 'p@x.com e a@y.com');
  assert.equal(s2.els['lgpd-modal-listas'].textContent, 'esses emails');

  const s1 = setupConta({
    logged: true,
    uid: 'Uid1',
    profile: { email: 'so@x.com' },
    vinculos: { principal: 'so@x.com', login: 'so@x.com', adicionais: [] },
  });
  await flush();
  assert.equal(s1.els['lgpd-modal-email'].textContent, 'so@x.com');
  assert.equal(s1.els['lgpd-modal-listas'].textContent, 'o email');
});

test('PR 2B (#304): falha em GET /conta/vinculos nunca exibe principal em Materiais/Emails e permite recuperação', async () => {
  let failVinculos = true;
  const s = setupConta({
    logged: true,
    uid: 'UidV',
    hash: '#materiais',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL && m === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            email: 'principal@x.com',
            name: 'Ana',
            role: '',
            company: '',
            company_website: '',
            updated_at: null,
          }),
        };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        if (failVinculos) return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha vínculos.' }) };
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, principal: 'principal@x.com', login: 'login@y.com', adicionais: [] }),
        };
      }
      if (url === MATERIAIS_URL && m === 'GET') return { ok: true, status: 200, json: async () => ({ downloads: {} }) };
      if (url === EMAILS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ expert_insights: true, radar: false, bloqueado: false }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  // Sem os vínculos não se sabe com qual email a pessoa entrou: a linha fica fora.
  assert.equal(s.els['conta-login'].hidden, true);
  assert.equal(s.els['conta-login'].textContent, '');

  // Mesmo com perfil carregado, falha em /conta/vinculos mantém Materiais bloqueado (nunca mostra principal).
  assert.equal(s.els['materiais-email'].textContent, '');
  assert.equal(s.els['materiais-intro'].hidden, true);
  assert.equal(s.els['materiais-perfil-erro'].hidden, false);
  assert.equal(s.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].disabled, true);
  assert.equal(s.fetchCalls.filter((c) => c.url === MATERIAIS_URL).length, 0);

  // Mesmo bloqueio em #emails.
  s.location.hash = '#emails';
  s.emitWin('hashchange');
  await flush();
  assert.equal(s.els['emails-email'].textContent, '');
  assert.equal(s.els['emails-intro'].hidden, true);
  assert.equal(s.els['emails-perfil-erro'].hidden, false);
  assert.equal(s.els['sw-radar'].disabled, true);
  assert.equal(s.fetchCalls.filter((c) => c.url === EMAILS_URL).length, 0);

  // Tentar novamente recupera vínculos e libera as abas com login@y.com.
  failVinculos = false;
  s.els['emails-perfil-recarregar'].dispatch('click');
  await flush();
  assert.equal(s.els['emails-perfil-erro'].hidden, true);
  assert.equal(s.els['emails-intro'].hidden, false);
  assert.equal(s.els['emails-email'].textContent, 'login@y.com');
  assert.equal(s.els['materiais-email'].textContent, 'login@y.com');
  assert.equal(s.els['mat-btn-livro-desbloqueando-a-inteligencia-artificial'].disabled, false);
  assert.equal(s.els['sw-radar'].disabled, false);
  assert.equal(s.els['conta-login'].textContent, 'Você entrou com login@y.com');
  assert.equal(s.els['conta-login'].hidden, false);

  // Sair apaga a linha junto com o resto dos dados pessoais.
  s.els['conta-sair'].dispatch('click');
  await flush();
  assert.equal(s.els['conta-fora'].hidden, false);
  assert.equal(s.els['conta-login'].hidden, true);
  assert.equal(s.els['conta-login'].textContent, '');
});

test('#304: a linha "Você entrou com" nasce escondida logo abaixo do email principal', () => {
  assert.ok(CONTA_HTML.includes('<p id="conta-email" class="conta-email"></p>\n          <p id="conta-login" class="conta-email" hidden></p>'));
});

test('PR 2B (#304): POST /conta/vinculos valida cliente, exibe 202 neutro, trata cada erro e respeita limite de 3', async () => {
  let postMode: '202' | 'email_invalido' | 'ja_na_conta' | 'limite' | 'muitos_pedidos' | 'envio' | '401' | '429' | 'rede' = '202';
  const s = setupConta({
    logged: true,
    uid: 'UidAdd',
    hash: '#perfil',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ email: 'ana@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'ana@x.com', login: 'ana@x.com', adicionais: [] }) };
      }
      if (url === VINCULOS_URL && m === 'POST') {
        if (postMode === '202') return { ok: true, status: 202, json: async () => ({ ok: true }) };
        if (postMode === '401') return { ok: false, status: 401, json: async () => ({ ok: false }) };
        if (postMode === '429') return { ok: false, status: 429, json: async () => ({ ok: false }) };
        if (postMode === 'rede') throw new TypeError('Failed to fetch');
        const statusByCode: Record<string, number> = {
          email_invalido: 400,
          ja_na_conta: 409,
          limite: 409,
          muitos_pedidos: 429,
          envio: 502,
        };
        return {
          ok: false,
          status: statusByCode[postMode] ?? 500,
          json: async () => ({ ok: false, codigo: postMode }),
        };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  // Validação local rejeita email vazio/malformado sem chamar fetch.
  s.els['vinculos-novo-email'].value = 'invalido';
  s.els['vinculos-form'].dispatch('submit');
  await flush();
  assert.equal(s.els['vinculos-status'].textContent, 'Informe um endereço de email válido.');
  assert.equal(s.els['vinculos-status'].hidden, false);
  assert.equal(s.fetchCalls.filter((c) => c.url === VINCULOS_URL && c.init?.method === 'POST').length, 0);

  // 202 neutro e limpa o campo.
  s.els['vinculos-novo-email'].value = 'outro@y.com';
  s.els['vinculos-form'].dispatch('submit');
  await flush();
  assert.equal(s.els['vinculos-novo-email'].value, '');
  assert.equal(
    s.els['vinculos-status'].textContent,
    'Se o endereço puder ser unido, enviamos um link de confirmação para ele. O link é de uso único e vale por 1 hora.',
  );

  const cases: Array<[typeof postMode, RegExp]> = [
    ['email_invalido', /válido/],
    ['ja_na_conta', /já faz parte desta conta/],
    ['limite', /limite de 3 emails adicionais/],
    ['muitos_pedidos', /Muitos pedidos nas últimas 24 horas/],
    ['envio', /enviar o email de confirmação agora/],
    ['401', /sessão expirou/],
    ['429', /Muitas requisições/],
    ['rede', /Confira sua conexão/],
  ];
  for (const [mode, pat] of cases) {
    postMode = mode;
    s.els['vinculos-novo-email'].value = 'outro@y.com';
    s.els['vinculos-form'].dispatch('submit');
    await flush();
    assert.match(s.els['vinculos-status'].textContent, pat);
  }

  // Com 3 adicionais, formulário some e aviso de limite aparece.
  const sMax = setupConta({
    logged: true,
    uid: 'UidMax',
    hash: '#perfil',
    vinculos: {
      principal: 'p@x.com',
      login: 'p@x.com',
      adicionais: [
        { email: 'a1@y.com', confirmado_em: '2026-12-10T10:00:00.000Z' },
        { email: 'a2@y.com', confirmado_em: '2026-12-11T10:00:00.000Z' },
        { email: 'a3@y.com', confirmado_em: '2026-12-12T10:00:00.000Z' },
      ],
    },
  });
  await flush();
  assert.equal(sMax.els['vinculos-form'].hidden, true);
  assert.equal(sMax.els['vinculos-limite'].hidden, false);
  assert.equal(sMax.els['vinculos-lista'].children.length, 4);
});

test('PR 2B (#304): DELETE /conta/vinculos confirma no modal, cancela sem API e recarrega ao remover o próprio login', async () => {
  let principalSrv = 'p@x.com';
  let loginSrv = 'adic@y.com';
  let adicionaisSrv = [
    { email: 'adic@y.com', confirmado_em: '2026-12-10T10:00:00.000Z' },
    { email: 'outro@z.com', confirmado_em: '2026-12-11T10:00:00.000Z' },
  ];

  const s = setupConta({
    logged: true,
    uid: 'UidDel',
    hash: '#perfil',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL && m === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ email: principalSrv, name: 'Ana', role: '', company: '', company_website: '', updated_at: null }),
        };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, principal: principalSrv, login: loginSrv, adicionais: adicionaisSrv.map((x) => ({ ...x })) }),
        };
      }
      if (url === VINCULOS_URL && m === 'DELETE') {
        const b = JSON.parse(init?.body ?? '{}') as { email?: string };
        adicionaisSrv = adicionaisSrv.filter((x) => x.email !== b.email);
        if (b.email === loginSrv) {
          principalSrv = loginSrv;
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url === SALVOS_URL && m === 'GET') return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      if (url === MATERIAIS_URL && m === 'GET') return { ok: true, status: 200, json: async () => ({ downloads: {} }) };
      if (url === EMAILS_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ expert_insights: false, radar: false, bloqueado: false }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  const removeBtns = () => s.els['vinculos-lista'].findAll((el) => el.getAttribute('data-action') === 'remover-vinculo');
  assert.equal(removeBtns().length, 2);

  // Abrir modal para outro@z.com e cancelar sem chamar DELETE; foco volta ao botão da linha.
  const btnOutro = removeBtns()[1];
  btnOutro.focus();
  btnOutro.dispatch('click');
  assert.equal(s.els['vinculo-remover-modal'].hidden, false);
  assert.equal(s.els['vinculo-remover-email'].textContent, 'outro@z.com');
  assert.equal(s.els['vinculo-remover-principal'].textContent, 'p@x.com');
  assert.equal(s.els['vinculo-remover-email-2'].textContent, 'outro@z.com');
  assert.equal(s.activeElement(), s.els['vinculo-remover-cancelar']);

  s.els['vinculo-remover-cancelar'].dispatch('click');
  await flush();
  assert.equal(s.els['vinculo-remover-modal'].hidden, true);
  assert.equal(s.activeElement(), btnOutro);
  assert.equal(s.fetchCalls.filter((c) => c.url === VINCULOS_URL && c.init?.method === 'DELETE').length, 0);

  // Confirmar remoção de outro@z.com -> chama DELETE, atualiza lista e move foco para o input (botão da linha sumiu).
  btnOutro.dispatch('click');
  s.els['vinculo-remover-confirmar'].dispatch('click');
  await flush();
  const dels = s.fetchCalls.filter((c) => c.url === VINCULOS_URL && c.init?.method === 'DELETE');
  assert.equal(dels.length, 1);
  assert.deepEqual(JSON.parse(dels[0].init?.body ?? '{}'), { email: 'outro@z.com' });
  assert.equal(s.els['vinculo-remover-modal'].hidden, true);
  assert.equal(s.els['conta-toast-msg'].textContent, 'Email adicional removido.');
  assert.equal(s.activeElement(), s.els['vinculos-novo-email']);
  assert.equal(removeBtns().length, 1);
  assert.equal(s.els['lgpd-modal-email'].textContent, 'p@x.com e adic@y.com');

  // Remover o próprio email de login (adic@y.com) -> recarrega perfil/vínculos e avisa sobre a conta separada.
  const perfilAntes = s.fetchCalls.filter((c) => c.url === PERFIL_URL && c.init?.method === 'GET').length;
  removeBtns()[0].dispatch('click');
  s.els['vinculo-remover-confirmar'].dispatch('click');
  await flush();
  assert.equal(s.els['conta-toast-msg'].textContent, 'Email removido. Você está agora na conta separada de adic@y.com, sem os dados unidos.');
  const perfilDepois = s.fetchCalls.filter((c) => c.url === PERFIL_URL && c.init?.method === 'GET').length;
  assert.equal(perfilDepois, perfilAntes + 1);
  assert.equal(s.els['conta-email'].textContent, 'adic@y.com');
  assert.equal(s.els['f-email'].value, 'adic@y.com');
  assert.equal(s.els['lgpd-modal-email'].textContent, 'adic@y.com');
  assert.equal(s.els['lgpd-modal-listas'].textContent, 'o email');
});

test('PR 2B (#304): modal LGPD bloqueia confirmação se GET /conta/vinculos falhou ou ainda carrega, e libera ao recuperar', async () => {
  let resolveVinculos: ((v: FetchResp) => void) | null = null;
  let vinculosMode: 'pending' | '500' | 'ok' = 'pending';

  const s = setupConta({
    logged: true,
    uid: 'UidLgpd',
    hash: '#perfil',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ email: 'p@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        if (vinculosMode === 'pending') return new Promise((r) => { resolveVinculos = r; });
        if (vinculosMode === '500') return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha.' }) };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            principal: 'p@x.com',
            login: 'p@x.com',
            adicionais: [{ email: 'extra@y.com', confirmado_em: '2026-12-10T10:00:00.000Z' }],
          }),
        };
      }
      if (url === LGPD_URL && m === 'POST') {
        return { ok: true, status: 200, json: async () => ({ ok: true, mensagem: 'Pedido recebido.' }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  // Enquanto vínculos carrega, abrir o modal não exibe lista incompleta nem libera confirmação.
  assert.ok(resolveVinculos, 'GET /conta/vinculos pendente');
  s.els['lgpd-abrir'].dispatch('click');
  assert.equal(s.els['lgpd-modal'].hidden, false);
  assert.equal(s.els['lgpd-confirmar'].disabled, true);
  assert.equal(s.els['lgpd-modal-email'].textContent, '');
  assert.match(s.els['lgpd-modal-status'].textContent, /Carregando todos os emails/);

  s.els['lgpd-confirmar'].dispatch('click');
  await flush();
  assert.equal(s.fetchCalls.filter((c) => c.url === LGPD_URL).length, 0);

  // Se essa tentativa falhar (500), modal mostra erro explícito e mantém confirmação bloqueada.
  resolveVinculos!({ ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha.' }) });
  await flush();
  assert.equal(s.els['lgpd-confirmar'].disabled, true);
  assert.equal(s.els['lgpd-modal-email'].textContent, '');
  assert.match(s.els['lgpd-modal-status'].textContent, /Não foi possível carregar todos os emails/);

  // Fecha e abre novamente com rede recuperada: openModal() retenta GET /conta/vinculos, lista os 2 emails e libera envio.
  s.els['lgpd-cancelar'].dispatch('click');
  assert.equal(s.els['lgpd-modal'].hidden, true);
  vinculosMode = 'ok';
  s.els['lgpd-abrir'].dispatch('click');
  await flush();
  assert.equal(s.els['lgpd-modal-email'].textContent, 'p@x.com e extra@y.com');
  assert.equal(s.els['lgpd-modal-listas'].textContent, 'esses emails');
  assert.equal(s.els['lgpd-confirmar'].disabled, false);
  assert.equal(s.els['lgpd-modal-status'].hidden, true);

  s.els['lgpd-confirmar'].dispatch('click');
  await flush();
  assert.equal(s.fetchCalls.filter((c) => c.url === LGPD_URL).length, 1);
});

test('PR 2B (#304): acessibilidade do #vinculo-remover-modal (Tab/Shift+Tab/Escape/backdrop) e bloqueio durante DELETE pendente', async () => {
  let resolveDelete: ((v: FetchResp) => void) | null = null;
  const s = setupConta({
    logged: true,
    uid: 'UidModal',
    hash: '#perfil',
    vinculos: {
      principal: 'p@x.com',
      login: 'p@x.com',
      adicionais: [{ email: 'extra@y.com', confirmado_em: '2026-12-10T10:00:00.000Z' }],
    },
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL && m === 'GET') {
        return { ok: true, status: 200, json: async () => ({ email: 'p@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }) };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            principal: 'p@x.com',
            login: 'p@x.com',
            adicionais: [{ email: 'extra@y.com', confirmado_em: '2026-12-10T10:00:00.000Z' }],
          }),
        };
      }
      if (url === VINCULOS_URL && m === 'DELETE') {
        return new Promise((r) => { resolveDelete = r; });
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  const remBtn = s.els['vinculos-lista'].findAll((el) => el.getAttribute('data-action') === 'remover-vinculo')[0];
  remBtn.focus();
  remBtn.dispatch('click');
  assert.equal(s.els['vinculo-remover-modal'].hidden, false);
  assert.equal(s.els['conta-page'].inert, true);
  assert.equal(s.activeElement(), s.els['vinculo-remover-cancelar']);

  // Tab e Shift+Tab prendem o foco entre Cancelar e Remover email.
  assert.equal(s.keydown('Tab', { shiftKey: true }), true);
  assert.equal(s.activeElement(), s.els['vinculo-remover-confirmar']);
  assert.equal(s.keydown('Tab', { shiftKey: false }), true);
  assert.equal(s.activeElement(), s.els['vinculo-remover-cancelar']);

  // Escape fecha e devolve o foco ao botão da linha.
  assert.equal(s.keydown('Escape'), true);
  assert.equal(s.els['vinculo-remover-modal'].hidden, true);
  assert.equal(s.els['conta-page'].inert, false);
  assert.equal(s.activeElement(), remBtn);

  // Clique no backdrop também fecha.
  remBtn.dispatch('click');
  assert.equal(s.els['vinculo-remover-modal'].hidden, false);
  s.els['vinculo-remover-modal'].dispatch('click', { target: s.els['vinculo-remover-modal'] });
  assert.equal(s.els['vinculo-remover-modal'].hidden, true);

  // Durante DELETE pendente: aria-busy, botões desabilitados, Escape/Tab/backdrop bloqueados.
  remBtn.dispatch('click');
  s.els['vinculo-remover-confirmar'].dispatch('click');
  await flush();
  assert.ok(resolveDelete, 'DELETE pendente');
  assert.equal(s.els['vinculo-remover-modal'].getAttribute('aria-busy'), 'true');
  assert.equal(s.els['vinculo-remover-cancelar'].disabled, true);
  assert.equal(s.els['vinculo-remover-confirmar'].disabled, true);
  assert.equal(s.keydown('Escape'), true);
  assert.equal(s.els['vinculo-remover-modal'].hidden, false);
  s.els['vinculo-remover-modal'].dispatch('click', { target: s.els['vinculo-remover-modal'] });
  assert.equal(s.els['vinculo-remover-modal'].hidden, false);
  assert.equal(s.keydown('Tab', { shiftKey: false }), true);
  assert.equal(s.activeElement(), s.els['vinculo-remover-box']);

  resolveDelete!({ ok: true, status: 200, json: async () => ({ ok: true }) });
  await flush();
  assert.equal(s.els['vinculo-remover-modal'].hidden, true);
  assert.equal(s.els['vinculo-remover-modal'].getAttribute('aria-busy'), null);
  assert.equal(s.els['conta-page'].inert, false);
});

test('PR 2B (#304): remover o próprio login invalida sessionSeq, descarta PUT atrasado e limpa tela se novo GET falhar', async () => {
  let resolveSlowPut: ((v: FetchResp) => void) | null = null;
  let failReloadPerfil = false;
  let principalSrv = 'p@x.com';
  let loginSrv = 'adic@y.com';
  let adicionaisSrv = [{ email: 'adic@y.com', confirmado_em: '2026-12-10T10:00:00.000Z' }];

  const s = setupConta({
    logged: true,
    uid: 'UidSep',
    hash: '#perfil',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL && m === 'GET') {
        if (failReloadPerfil) return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha.' }) };
        return {
          ok: true,
          status: 200,
          json: async () => ({ email: principalSrv, name: principalSrv === 'p@x.com' ? 'Conta Antiga' : '', role: '', company: '', company_website: '', updated_at: null }),
        };
      }
      if (url === PERFIL_URL && m === 'PUT') {
        return new Promise((r) => { resolveSlowPut = r; });
      }
      if (url === VINCULOS_URL && m === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, principal: principalSrv, login: loginSrv, adicionais: adicionaisSrv.map((x) => ({ ...x })) }),
        };
      }
      if (url === VINCULOS_URL && m === 'DELETE') {
        principalSrv = loginSrv;
        adicionaisSrv = [];
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();
  assert.equal(s.els['f-nome'].value, 'Conta Antiga');

  // Dispara PUT /conta/perfil lento antes de remover o próprio login.
  s.els['f-nome'].value = 'Nome Que Nao Pode Vazar';
  s.els['perfil-form'].dispatch('submit');
  await flush();
  assert.ok(resolveSlowPut, 'PUT lento em andamento');

  // Remove o próprio login enquanto o novo GET /conta/perfil retorna 500 -> campos antigos precisam estar limpos.
  failReloadPerfil = true;
  const remBtn = s.els['vinculos-lista'].findAll((el) => el.getAttribute('data-action') === 'remover-vinculo')[0];
  remBtn.dispatch('click');
  s.els['vinculo-remover-confirmar'].dispatch('click');
  await flush();
  const deletes = () => s.fetchCalls.filter((c) => c.url === VINCULOS_URL && c.init?.method === 'DELETE').length;
  assert.equal(deletes(), 0, 'a remoção espera a gravação que já saiu');
  assert.equal(s.els['vinculo-remover-modal'].getAttribute('aria-busy'), 'true');

  // A resposta do PUT libera a remoção e não pode repovoar a tela.
  resolveSlowPut!({
    ok: true,
    status: 200,
    json: async () => ({
      email: 'p@x.com',
      name: 'Nome Que Nao Pode Vazar',
      role: 'CEO',
      company: 'Antiga',
      company_website: 'antiga.com',
    }),
  });
  await flush();
  assert.equal(deletes(), 1);
  assert.equal(s.els['conta-email'].textContent, '');
  assert.equal(s.els['f-email'].value, '');
  assert.equal(s.els['perfil-erro-load'].hidden, false);
  assert.equal(s.els['f-nome'].value, '', 'PUT anterior não pode repovoar a conta recém-separada');
  assert.equal(s.els['f-cargo'].value, '');
  assert.equal(s.els['f-emp'].value, '');
});

const CONTA_MUDOU: FetchResp = { ok: false, status: 409, json: async () => ({
  ok: false, codigo: 'conta_mudou', erro: 'A conta deste login mudou. Recarregue a página e confira os dados antes de tentar de novo.',
}) };
const AVISO_RECUSA = 'A conta deste login mudou e a alteração não foi salva. Confira os dados antes de tentar de novo.';
const AVISO_RELEITURA = 'A conta deste login mudou. Os dados na tela foram atualizados.';

// Servidor com estado: a gravação só vale se trouxer a conta que o login resolve no momento em que ela chega (#350).
function contaSeparavel(opts: { del?: 'ok' | 'perde-resposta' | 'falha-antes' } = {}) {
  const srv = {
    unida: true,
    perfis: { 'p@x.com': 'Conta Antiga', 'adic@y.com': '' } as Record<string, string>,
    pedidos: [] as string[],
    recusas: 0,
    perfilFora: false,
    segurarToken: false,
    soltarToken: [] as Array<() => void>,
    putPreso: false,
    segurarResposta: false,
    soltarResposta: () => {},
  };
  const principal = () => (srv.unida ? 'p@x.com' : 'adic@y.com');
  const ok = (corpo: unknown): FetchResp => ({ ok: true, status: 200, json: async () => corpo });
  const s = setupConta({
    logged: true,
    uid: 'UidSep2',
    hash: '#perfil',
    idTokenFn: () => (srv.segurarToken
      ? new Promise<string>((r) => { srv.soltarToken.push(() => r('tok')); })
      : Promise.resolve('tok')),
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (m !== 'GET' && init?.headers?.['x-conta-esperada'] !== 'h:' + principal()) {
        srv.recusas += 1;
        return CONTA_MUDOU;
      }
      if (url === PERFIL_URL && m === 'GET') {
        if (srv.perfilFora) return { ok: false, status: 500, json: async () => ({}) };
        return ok({ conta: 'h:' + principal(), email: principal(), name: srv.perfis[principal()], role: '', company: '', company_website: '', updated_at: '2026-12-10' });
      }
      if (url === PERFIL_URL && m === 'PUT') {
        if (srv.putPreso) return new Promise<FetchResp>(() => {});
        srv.perfis[principal()] = (JSON.parse(init?.body ?? '{}') as { name: string }).name;
        return ok({ name: srv.perfis[principal()] });
      }
      if (url === VINCULOS_URL && m === 'GET') {
        return ok({
          ok: true,
          conta: 'h:' + principal(),
          principal: principal(),
          login: 'adic@y.com',
          adicionais: srv.unida ? [{ email: 'adic@y.com', confirmado_em: '2026-12-10T10:00:00.000Z' }] : [],
        });
      }
      if (url === VINCULOS_URL && m === 'POST') {
        srv.pedidos.push(principal());
        return ok({ ok: true });
      }
      if (url === VINCULOS_URL && m === 'DELETE') {
        if (opts.del === 'falha-antes') throw new Error('rede');
        srv.unida = false;
        if (opts.del === 'perde-resposta') throw new Error('rede');
        if (srv.segurarResposta) await new Promise<void>((r) => { srv.soltarResposta = r; });
        return ok({ ok: true });
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  const removerProprioLogin = () => {
    s.els['vinculos-lista'].findAll((el) => el.getAttribute('data-action') === 'remover-vinculo')[0].dispatch('click');
    s.els['vinculo-remover-confirmar'].dispatch('click');
  };
  const deletes = () => s.fetchCalls.filter((c) => c.url === VINCULOS_URL && c.init?.method === 'DELETE').length;
  return { s, srv, removerProprioLogin, deletes };
}

test('remover o próprio login: gravação que ainda espera o token não cai na conta separada', async () => {
  const { s, srv, removerProprioLogin } = contaSeparavel();
  await flush();
  srv.segurarToken = true;
  s.els['f-nome'].value = 'Nome Da Conta Antiga';
  s.els['perfil-form'].dispatch('submit');
  s.els['vinculos-novo-email'].value = 'mais@z.com';
  s.els['vinculos-form'].dispatch('submit');
  await flush();
  assert.equal(srv.soltarToken.length, 2, 'as duas gravações esperam o token');
  srv.segurarToken = false;
  srv.segurarResposta = true;
  removerProprioLogin();
  await flush();
  // O servidor já separou a conta, a resposta ainda está a caminho e só agora os tokens chegam.
  assert.equal(srv.unida, false);
  for (const soltar of srv.soltarToken) soltar();
  await flush();
  assert.equal(srv.perfis['adic@y.com'], '');
  assert.deepEqual(srv.pedidos, []);
  srv.soltarResposta();
  await flush();
  assert.deepEqual(srv.perfis, { 'p@x.com': 'Conta Antiga', 'adic@y.com': '' });
  assert.deepEqual(srv.pedidos, []);
  assert.equal(s.els['f-nome'].value, '');
  assert.equal(s.els['perfil-salvar'].disabled, false);
});

test('remover o próprio login: remoção feita com a resposta perdida relê a conta antes de liberar o Salvar', async () => {
  const { s, srv, removerProprioLogin } = contaSeparavel({ del: 'perde-resposta' });
  await flush();
  removerProprioLogin();
  await flush();
  assert.equal(srv.unida, false);
  assert.equal(s.els['vinculo-remover-modal'].hidden, true);
  assert.equal(s.els['conta-page'].inert, false);
  assert.equal(s.els['conta-email'].textContent, 'adic@y.com');
  assert.equal(s.els['f-nome'].value, '');
  assert.equal(s.els['conta-toast-msg'].textContent, 'Email removido. Você está agora na conta separada de adic@y.com, sem os dados unidos.');
});

test('remover o próprio login: o email citado no aviso sai do DOM ao encerrar a sessão', async () => {
  const { s, removerProprioLogin } = contaSeparavel();
  await flush();
  removerProprioLogin();
  await flush();
  assert.match(s.els['conta-toast-msg'].textContent, /adic@y\.com/);
  s.state.logged = false;
  s.emitWin('guifav-auth-change');
  await flush();
  assert.equal(s.els['conta-toast'].hidden, true);
  assert.equal(s.els['conta-toast-msg'].textContent, '');
});

test('remover o próprio login: sem resposta e sem conseguir reler, a tela fica vazia e não grava', async () => {
  const { s, srv, removerProprioLogin } = contaSeparavel({ del: 'perde-resposta' });
  await flush();
  srv.perfilFora = true;
  removerProprioLogin();
  await flush();
  assert.equal(s.els['f-nome'].value, '');
  assert.equal(s.els['f-email'].value, '');
  assert.equal(s.els['perfil-salvar'].disabled, true);
  s.els['perfil-form'].dispatch('submit');
  await flush();
  assert.equal(s.fetchCalls.filter((c) => c.init?.method === 'PUT').length, 0);
});

test('remover o próprio login: remoção que não aconteceu mostra o erro e devolve a conta como estava', async () => {
  const { s, srv, removerProprioLogin } = contaSeparavel({ del: 'falha-antes' });
  await flush();
  removerProprioLogin();
  await flush();
  assert.equal(srv.unida, true);
  assert.equal(s.els['vinculo-remover-modal'].hidden, true);
  assert.equal(s.els['vinculos-status'].textContent, 'Não foi possível remover o email agora. Confira sua conexão e tente novamente.');
  assert.equal(s.els['conta-email'].textContent, 'p@x.com');
  assert.equal(s.els['f-nome'].value, 'Conta Antiga');
  assert.equal(s.els['perfil-salvar'].disabled, false);
});

test('remover o próprio login: toda gravação da página passa pela lista que a remoção espera', () => {
  // Um envio direto por w.fetch escaparia da espera e poderia cair na conta separada.
  const diretos = [...CONTA_SRC.matchAll(/w\.fetch\(/g)].map((m) => CONTA_SRC.slice(m.index, m.index + 160));
  const foraDaLista = diretos.filter((t) => !/^w\.fetch\(url, init\)/.test(t) && !/^w\.fetch\([^{]*\{\s*method: 'GET'/.test(t));
  assert.deepEqual(foraDaLista, []);
  assert.equal([...CONTA_SRC.matchAll(/return enviarGravacao\(/g)].length, 11);
});

test('remover o próprio login: gravação sem resposta no prazo impede a remoção', async () => {
  const { s, srv, removerProprioLogin, deletes } = contaSeparavel();
  await flush();
  srv.putPreso = true;
  s.els['perfil-form'].dispatch('submit');
  await flush();
  removerProprioLogin();
  await flush();
  const prazo = s.timers.find((t) => t.ms === 15000 && !t.cleared);
  assert.ok(prazo, 'há prazo para a espera');
  prazo.fn();
  await flush();
  assert.equal(deletes(), 0);
  assert.equal(srv.unida, true);
  assert.equal(s.els['vinculo-remover-modal'].hidden, true);
  assert.match(s.els['vinculos-status'].textContent, /^Não foi possível remover o email agora\./);
});

test('LGPD revalida GET /conta/vinculos a cada abertura e bloqueia confirmação até atualizar lista', async () => {
  let vinculosCalls = 0;
  let resolveRevalid!: (v: FetchResp) => void;
  const s = setupConta({
    logged: true,
    uid: 'UidReval',
    hash: '#perfil',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL && m === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ email: 'ana@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }),
        };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        vinculosCalls += 1;
        if (vinculosCalls === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, principal: 'ana@x.com', login: 'ana@x.com', adicionais: [] }),
          };
        }
        return new Promise((r) => { resolveRevalid = r; });
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();
  assert.equal(vinculosCalls, 1);

  // Simula novo email unido em outra aba após o carregamento inicial.
  s.els['lgpd-abrir'].dispatch('click');
  await flush();
  assert.equal(vinculosCalls, 2);
  assert.equal(s.els['lgpd-modal'].hidden, false);
  assert.equal(s.els['lgpd-confirmar'].disabled, true);
  assert.match(s.els['lgpd-modal-status'].textContent, /Carregando todos os emails/);

  resolveRevalid({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      principal: 'ana@x.com',
      login: 'ana@x.com',
      adicionais: [{ email: 'ana.trab@emp.com', confirmado_em: '2026-12-17T12:00:00Z' }],
    }),
  });
  await flush();
  assert.equal(s.els['lgpd-confirmar'].disabled, false);
  assert.equal(s.els['lgpd-modal-email'].textContent, 'ana@x.com e ana.trab@emp.com');
  assert.equal(s.els['lgpd-modal-listas'].textContent, 'esses emails');
  assert.equal(s.els['lgpd-modal-status'].hidden, true);
});

test('troca direta de UID (A -> B) durante DELETE /conta/vinculos pendente fecha modal e limpa inert', async () => {
  let resolveSlowDelete!: (v: FetchResp) => void;
  const s = setupConta({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    hash: '#perfil',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      const auth = (init?.headers as Record<string, string>)?.Authorization ?? '';
      if (url === PERFIL_URL && m === 'GET') {
        const isA = auth === 'Bearer tok-A';
        return {
          ok: true,
          status: 200,
          json: async () => ({
            email: isA ? 'a@x.com' : 'b@x.com',
            name: isA ? 'Ana A' : 'Bruno B',
            role: '',
            company: '',
            company_website: '',
            updated_at: null,
          }),
        };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        const isA = auth === 'Bearer tok-A';
        return {
          ok: true,
          status: 200,
          json: async () => (isA
            ? { ok: true, principal: 'a@x.com', login: 'a@x.com', adicionais: [{ email: 'a2@x.com', confirmado_em: '2026-12-17T10:00:00Z' }] }
            : { ok: true, principal: 'b@x.com', login: 'b@x.com', adicionais: [] }),
        };
      }
      if (url === VINCULOS_URL && m === 'DELETE') {
        return new Promise((r) => { resolveSlowDelete = r; });
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  const remBtn = s.els['vinculos-lista'].findAll((el) => el.getAttribute('data-action') === 'remover-vinculo')[0];
  remBtn.dispatch('click');
  assert.equal(s.els['vinculo-remover-modal'].hidden, false);
  assert.equal(s.els['conta-page'].inert, true);

  s.els['vinculo-remover-confirmar'].dispatch('click');
  await flush();
  assert.equal(s.els['vinculo-remover-modal'].getAttribute('aria-busy'), 'true');
  assert.equal(s.els['vinculo-remover-confirmar'].disabled, true);
  assert.equal(s.els['vinculo-remover-cancelar'].disabled, true);

  // Troca direta de UID A -> B enquanto DELETE de A ainda pende.
  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();

  assert.equal(s.els['vinculo-remover-modal'].hidden, true);
  assert.equal(s.els['vinculo-remover-modal'].getAttribute('aria-busy'), null);
  assert.equal(s.els['vinculo-remover-confirmar'].disabled, false);
  assert.equal(s.els['vinculo-remover-cancelar'].disabled, false);
  assert.equal(s.els['conta-page'].inert, false);
  assert.equal(s.els['conta-page'].getAttribute('aria-hidden'), null);
  assert.equal(s.els['conta-email'].textContent, 'b@x.com');

  // Resposta tardia de A é ignorada e não corrompe B.
  resolveSlowDelete({ ok: true, status: 200, json: async () => ({ ok: true }) });
  await flush();
  assert.equal(s.els['conta-email'].textContent, 'b@x.com');
  assert.equal(s.els['conta-toast'].hidden, true);
  assert.equal(s.els['vinculo-remover-email'].textContent, '');
  assert.equal(s.els['vinculo-remover-email-2'].textContent, '');
  assert.equal(s.els['vinculo-remover-principal'].textContent, '');
});

test('abrir modal de remoção de vínculo e depois sair ou trocar de conta limpa emails do modal no DOM oculto', async () => {
  const s = setupConta({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    hash: '#perfil',
    fetchFn: async (url) => {
      if (url === PERFIL_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ email: 'a@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }),
        };
      }
      if (url === VINCULOS_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            principal: 'a@x.com',
            login: 'a@x.com',
            adicionais: [{ email: 'extra-a@y.com', confirmado_em: '2026-12-17T10:00:00Z' }],
          }),
        };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  const remBtn = s.els['vinculos-lista'].findAll((el) => el.getAttribute('data-action') === 'remover-vinculo')[0];
  remBtn.dispatch('click');
  assert.equal(s.els['vinculo-remover-modal'].hidden, false);
  assert.equal(s.els['vinculo-remover-email'].textContent, 'extra-a@y.com');
  assert.equal(s.els['vinculo-remover-email-2'].textContent, 'extra-a@y.com');
  assert.equal(s.els['vinculo-remover-principal'].textContent, 'a@x.com');

  s.els['vinculo-remover-cancelar'].dispatch('click');
  assert.equal(s.els['vinculo-remover-modal'].hidden, true);
  assert.equal(s.els['vinculo-remover-email'].textContent, '');
  assert.equal(s.els['vinculo-remover-email-2'].textContent, '');
  assert.equal(s.els['vinculo-remover-principal'].textContent, '');

  // Reabre e faz logout via Sair enquanto o modal esteve populado.
  remBtn.dispatch('click');
  assert.equal(s.els['vinculo-remover-email'].textContent, 'extra-a@y.com');
  s.els['conta-sair'].dispatch('click');
  await flush();
  assert.equal(s.els['vinculo-remover-modal'].hidden, true);
  assert.equal(s.els['vinculo-remover-email'].textContent, '');
  assert.equal(s.els['vinculo-remover-email-2'].textContent, '');
  assert.equal(s.els['vinculo-remover-principal'].textContent, '');
});

test('POST /conta/vinculos concluído com modal de remoção aberto não apaga emails nem alvo do modal', async () => {
  let resolveAdd!: (v: FetchResp) => void;
  let deleteEmail: string | null = null;
  const s = setupConta({
    logged: true,
    uid: 'UidConc',
    hash: '#perfil',
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (url === PERFIL_URL && m === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ email: 'a@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }),
        };
      }
      if (url === VINCULOS_URL && m === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            principal: 'a@x.com',
            login: 'a@x.com',
            adicionais: [{ email: 'extra@y.com', confirmado_em: '2026-12-17T10:00:00Z' }],
          }),
        };
      }
      if (url === VINCULOS_URL && m === 'POST') {
        return new Promise((r) => { resolveAdd = r; });
      }
      if (url === VINCULOS_URL && m === 'DELETE') {
        deleteEmail = JSON.parse(String(init?.body ?? '{}')).email ?? null;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  s.els['vinculos-novo-email'].value = 'outro@z.com';
  s.els['vinculos-form'].dispatch('submit');
  await flush();
  assert.ok(resolveAdd, 'POST /conta/vinculos em andamento');

  const remBtn = s.els['vinculos-lista'].findAll((el) => el.getAttribute('data-action') === 'remover-vinculo')[0];
  remBtn.dispatch('click');
  assert.equal(s.els['vinculo-remover-modal'].hidden, false);
  assert.equal(s.els['vinculo-remover-email'].textContent, 'extra@y.com');

  resolveAdd({ ok: true, status: 200, json: async () => ({ ok: true }) });
  await flush();

  assert.equal(s.els['vinculos-novo-email'].value, '');
  assert.equal(s.els['vinculo-remover-modal'].hidden, false);
  assert.equal(s.els['vinculo-remover-email'].textContent, 'extra@y.com');
  assert.equal(s.els['vinculo-remover-email-2'].textContent, 'extra@y.com');
  assert.equal(s.els['vinculo-remover-principal'].textContent, 'a@x.com');

  s.els['vinculo-remover-confirmar'].dispatch('click');
  await flush();
  assert.equal(deleteEmail, 'extra@y.com');
});

test('#350: toda gravação leva a conta mostrada na tela; as rotas fora da trava não levam', async () => {
  const s = setupConta({
    logged: true, uid: 'UidAna', hash: '#perfil',
    vinculos: { adicionais: [{ email: 'b@y.com', confirmado_em: '2026-12-10T10:00:00.000Z' }] },
    initialSalvos: [{ slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa', read: false, saved_at: '2026-12-05T10:00:00.000Z', updated_at: '2026-12-05T10:00:00.000Z' }],
    chatProgresso: { inscrito: true, aulas: aulasAte(31) },
  });
  const ir = async (aba: string) => { s.location.hash = aba; s.emitWin('hashchange'); await flush(); };
  const acao = (id: string, nome: string) => s.els[id].findAll((e) => e.getAttribute('data-action') === nome)[0];
  await flush();
  s.els['perfil-form'].dispatch('submit');
  s.els['vinculos-novo-email'].value = 'mais@z.com';
  s.els['vinculos-form'].dispatch('submit');
  await flush();
  acao('vinculos-lista', 'remover-vinculo').dispatch('click');
  s.els['vinculo-remover-confirmar'].dispatch('click');
  await flush();
  s.els['lgpd-abrir'].dispatch('click');
  await flush();
  s.els['lgpd-confirmar'].dispatch('click');
  await flush();
  await ir('#salvos');
  acao('salvos-lista', 'toggle-read').dispatch('click');
  await flush();
  acao('salvos-lista', 'remove').dispatch('click');
  await flush();
  s.els['conta-toast-undo'].dispatch('click');
  await ir('#cursos');
  const chat = s.els['curso-chatgpt-cert'];
  chat.querySelector('button')!.click();
  s.els['cert-modal-form'].dispatch('submit');
  await flush();
  for (const rotulo of ['Tirar do ar (despublicar)', 'Editar nome']) {
    chat.findAll((e) => e.textContent === rotulo)[0].click();
    await flush();
  }
  s.els['cert-modal-form'].dispatch('submit');
  await ir('#materiais');
  s.els['mat-btn-planilha-custos-ia'].dispatch('click');
  await ir('#emails');
  s.els['sw-ei'].dispatch('click');
  await flush();

  const gravacoes = s.fetchCalls.filter((c) => (c.init?.method ?? 'GET') !== 'GET');
  const rota = (c: (typeof gravacoes)[number]) => `${c.init!.method} ${c.url.slice('https://insights.guifav.dev'.length).split('?')[0]}`;
  const semTrava = ['POST /conta/material', 'PUT /conta/emails'];
  assert.deepEqual(gravacoes.map(rota), [
    'PUT /conta/perfil', 'POST /conta/vinculos', 'DELETE /conta/vinculos', 'POST /conta/lgpd-remocao',
    'PUT /conta/salvos', 'DELETE /conta/salvos', 'PUT /conta/salvos',
    'POST /conta/certificados', 'PATCH /conta/certificados/AbcDef1234567890AbcDe1', 'PATCH /conta/certificados/AbcDef1234567890AbcDe1',
    ...semTrava,
  ]);
  for (const g of gravacoes) {
    assert.equal(g.init!.headers!['x-conta-esperada'], semTrava.includes(rota(g)) ? undefined : CONTA_TESTE, rota(g));
  }
  // O valor fica só na memória e no cabeçalho.
  assert.ok(s.fetchCalls.every((c) => !c.url.includes(CONTA_TESTE) && !(c.init?.body ?? '').includes(CONTA_TESTE)));
  assert.ok(![...s.session.m.values(), ...s.local.m.values()].some((v) => v.includes(CONTA_TESTE)));
  assert.doesNotMatch(CONTA_SRC, /console\.|clarity\(/);
});

test('#350: leitura sem a conta não libera a seção nem a gravação', async () => {
  for (const [hash, url, erro] of [['#perfil', PERFIL_URL, 'perfil-erro-load'], ['#perfil', VINCULOS_URL, 'vinculos-erro-load'],
    ['#salvos', SALVOS_URL, 'salvos-erro-load'], ['#cursos', CURSO_URL, 'curso-sutskever-erro']] as const) {
    for (const conta of [undefined, '', 7]) {
      const corpos: Record<string, object> = {
        [PERFIL_URL]: { email: 'ana@horizonte.com.br', name: 'Ana', role: '', company: '', company_website: '', updated_at: '2026-12-10' },
        [VINCULOS_URL]: { ok: true, principal: 'ana@horizonte.com.br', login: 'ana@horizonte.com.br', adicionais: [] },
        [SALVOS_URL]: { salvos: [] }, [CURSO_URL]: { inscrito: false, aulas: [] }, [CHAT_URL]: { inscrito: false, aulas: [] },
        [CERT_URL]: { certificados: [], elegiveis: [] }, [CATALOGO_URL]: { posts: [] },
      };
      const s = setupConta({ logged: true, uid: 'UidAna', hash, fetchFn: async (u) => ({
        ok: true, status: 200, json: async () => (u === url ? { ...corpos[u], conta } : corpos[u]),
      }) });
      await flush();
      assert.equal(s.els[erro].hidden, false, `${url} com conta ${String(conta)}`);
      if (url === PERFIL_URL) assert.equal(s.els['perfil-salvar'].disabled, true);
    }
  }
});

test('#350: remoção concluída depois da releitura da tela: o Salvar é recusado, a conta é relida e nada é reenviado', async () => {
  const { s, srv, removerProprioLogin } = contaSeparavel({ del: 'falha-antes' });
  await flush();
  removerProprioLogin();
  await flush();
  assert.equal(s.els['conta-email'].textContent, 'p@x.com', 'a tela releu a conta ainda unida');
  assert.equal(s.els['conta-login'].textContent, 'Você entrou com adic@y.com');
  // Só agora o servidor conclui a remoção que ficou sem resposta.
  srv.unida = false;
  s.els['f-nome'].value = 'Nome Digitado';
  s.els['perfil-form'].dispatch('submit');
  await flush();
  assert.deepEqual(srv.perfis, { 'p@x.com': 'Conta Antiga', 'adic@y.com': '' });
  assert.equal(srv.recusas, 1, 'a alteração não é reenviada');
  assert.equal(s.els['conta-email'].textContent, 'adic@y.com');
  assert.equal(s.els['conta-login'].hidden, true, 'separada, a conta é a do próprio login');
  assert.equal(s.els['f-nome'].value, '');
  assert.equal(s.els['perfil-salvar'].disabled, false);
  assert.equal(s.els['conta-toast-msg'].textContent, AVISO_RECUSA);
  assert.equal(s.els['perfil-status'].textContent, '');
  assert.equal(s.activeElement(), s.tabs.perfil);

  // Quem confere e tenta de novo grava na conta que está vendo.
  s.els['f-nome'].value = 'Conta Separada';
  s.els['perfil-form'].dispatch('submit');
  await flush();
  assert.equal(srv.perfis['adic@y.com'], 'Conta Separada');
  assert.equal(srv.recusas, 1);
});

test('#350: remover o próprio login de novo, com a remoção já feita, mostra o desfecho da remoção', async () => {
  const { s, srv, removerProprioLogin } = contaSeparavel();
  await flush();
  srv.unida = false;
  removerProprioLogin();
  await flush();
  assert.equal(srv.recusas, 1);
  assert.equal(s.els['vinculo-remover-modal'].hidden, true);
  assert.equal(s.els['conta-page'].inert, false);
  assert.equal(s.els['conta-email'].textContent, 'adic@y.com');
  assert.equal(s.els['conta-toast-msg'].textContent, 'Email removido. Você está agora na conta separada de adic@y.com, sem os dados unidos.');
});

test('#350: leitura da conta anterior que chega tarde não troca a conta da sessão atual', async () => {
  let soltar!: () => void;
  const s = setupConta({ logged: true, uid: 'UidA', token: 'tok-a', hash: '#perfil', fetchFn: async (url, init) => {
    const de = init?.headers?.Authorization === 'Bearer tok-a' ? 'a' : 'b';
    if (de === 'a') await new Promise<void>((r) => { const antes = soltar; soltar = () => { antes?.(); r(); }; });
    const corpo = url === VINCULOS_URL
      ? { ok: true, principal: `${de}@x.com`, login: `${de}@x.com`, adicionais: [] }
      : { email: `${de}@x.com`, name: de, role: '', company: '', company_website: '', updated_at: '2026-12-10' };
    return { ok: true, status: 200, json: async () => ({ ...corpo, conta: 'conta-' + de }) };
  } });
  await flush();
  s.state.uid = 'UidB';
  s.state.token = 'tok-b';
  s.emitWin('guifav-auth-change');
  await flush();
  soltar();
  await flush();
  const leituras = s.fetchCalls.length;
  s.els['perfil-form'].dispatch('submit');
  await flush();
  assert.equal(s.fetchCalls[leituras].init?.method, 'PUT');
  assert.equal(s.fetchCalls[leituras].init?.headers?.['x-conta-esperada'], 'conta-b');
  assert.equal(leituras, 4, 'a resposta atrasada também não provoca releitura');
});

test('#350: leitura que já vem de outra conta relê tudo em vez de misturar os dados', async () => {
  let conta = 'conta-a';
  const s = setupConta({ logged: true, uid: 'UidA', hash: '#perfil', fetchFn: async (url) => {
    const agora = conta;
    const nome = agora === 'conta-a' ? 'a' : 'b';
    const corpos: Record<string, object> = {
      [PERFIL_URL]: { email: `${nome}@x.com`, name: nome, role: '', company: '', company_website: '', updated_at: '2026-12-10' },
      [VINCULOS_URL]: { ok: true, principal: `${nome}@x.com`, login: 'b@x.com', adicionais: [] },
      [SALVOS_URL]: { salvos: [{ slug: `artigo-${nome}`, read: false, saved_at: '2026-12-05', updated_at: '2026-12-05' }] },
      [CATALOGO_URL]: { posts: [] },
    };
    return { ok: true, status: 200, json: async () => ({ ...corpos[url], conta: agora }) };
  } });
  await flush();
  assert.equal(s.els['conta-email'].textContent, 'a@x.com');
  conta = 'conta-b';
  s.location.hash = '#salvos';
  s.emitWin('hashchange');
  await flush();
  assert.equal(s.els['conta-email'].textContent, 'b@x.com');
  assert.equal(s.els['f-nome'].value, 'b');
  assert.deepEqual(s.els['salvos-lista'].children.map((r) => r.getAttribute('data-slug')), ['artigo-b']);
  assert.equal(s.els['conta-toast-msg'].textContent, AVISO_RELEITURA);
});

test('#350: outro 409 mostra a mensagem do servidor, sem reler a conta', async () => {
  const s = setupConta({ logged: true, uid: 'UidA', hash: '#perfil', fetchFn: async (url, init) => {
    if (init?.method === 'PUT') return { ok: false, status: 409, json: async () => ({ ok: false, erro: 'Limite atingido.' }) };
    const corpo = url === VINCULOS_URL ? { ok: true, principal: 'a@x.com', login: 'a@x.com', adicionais: [] }
      : { email: 'a@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: '2026-12-10' };
    return { ok: true, status: 200, json: async () => corpo };
  } });
  await flush();
  s.els['f-nome'].value = 'Nome Digitado';
  s.els['perfil-form'].dispatch('submit');
  await flush();
  assert.equal(s.els['perfil-status'].textContent, 'Limite atingido.');
  assert.equal(s.els['f-nome'].value, 'Nome Digitado');
  assert.equal(s.fetchCalls.length, 3);
});

test('#350: publicar no LinkedIn leva a conta da tela; recusada, fecha a janela e relê sem publicar de novo', async () => {
  const contas: unknown[] = [];
  const s = setupConta({ logged: true, uid: 'UidA', hash: '#cursos', linkedinAtivo: true,
    chatProgresso: { inscrito: true, aulas: aulasAte(31) }, certificados: [certMock('chatgpt-no-dia-a-dia')],
    certStub: {
      renderCertificadoPng: async () => new Blob(['x']),
      publicarNoLinkedin: async (o: { conta: unknown }) => { contas.push(o.conta); return { ok: false, motivo: 'conta_mudou', erro: 'do servidor' }; },
    } });
  await flush();
  s.els['curso-chatgpt-cert'].findAll((e) => e.textContent === 'Publicar no LinkedIn')[0].click();
  await flush();
  const perfis = () => s.fetchCalls.filter((c) => c.url === PERFIL_URL).length;
  assert.equal(perfis(), 1);
  s.els['linkedin-modal-form'].dispatch('submit');
  await flush();
  assert.deepEqual(contas, [CONTA_TESTE]);
  assert.equal(s.els['linkedin-modal'].hidden, true);
  assert.equal(s.els['conta-page'].inert, false);
  assert.equal(perfis(), 2);
  assert.equal(s.els['conta-toast-msg'].textContent, AVISO_RECUSA);
});

test('#350: recusa que chega depois da troca de sessão não mexe na tela da conta nova', async () => {
  let soltar!: () => void;
  const s = setupConta({ logged: true, uid: 'UidA', token: 'tok-A', hash: '#perfil', fetchFn: async (url, init) => {
    if (init?.method === 'PUT') {
      await new Promise<void>((r) => { soltar = r; });
      return CONTA_MUDOU;
    }
    const email = init?.headers?.Authorization === 'Bearer tok-A' ? 'a@x.com' : 'b@x.com';
    const corpo = url === VINCULOS_URL ? { ok: true, principal: email, login: email, adicionais: [] }
      : { email, name: email, role: '', company: '', company_website: '', updated_at: '2026-12-10' };
    return { ok: true, status: 200, json: async () => ({ conta: email, ...corpo }) };
  } });
  await flush();
  s.els['perfil-form'].dispatch('submit');
  await flush();
  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();
  const lidas = s.fetchCalls.length;
  soltar();
  await flush();
  assert.equal(s.fetchCalls.length, lidas);
  assert.equal(s.els['f-nome'].value, 'b@x.com');
  assert.notEqual(s.els['conta-toast-msg'].textContent, AVISO_RECUSA);
});
