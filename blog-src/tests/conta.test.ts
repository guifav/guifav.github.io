// Testes do /assets/conta.js (issue #284, cortes 1 e 3): restauração de sessão, GET|PUT /conta/perfil,
// modal LGPD e aba Artigos salvos (GET|PUT|DELETE /conta/salvos + /blog/catalogo.json, filtros, lido/não lido e Desfazer).
// Roda num contexto vm com DOM mínimo, window.guifavAuthGate falso e fetch interceptado, como auth.test.ts e curso.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const CONTA_SRC = readFileSync(new URL('../../assets/conta.js', import.meta.url), 'utf8');
const PERFIL_URL = 'https://insights.guifav.dev/conta/perfil';
const LGPD_URL = 'https://insights.guifav.dev/conta/lgpd-remocao';
const SALVOS_URL = 'https://insights.guifav.dev/conta/salvos';
const CATALOGO_URL = '/blog/catalogo.json';

class El {
  tag: string;
  attrs: Record<string, string> = {};
  hidden = false;
  disabled = false;
  inert = false;
  value = '';
  _text = '';
  children: El[] = [];
  parentNode: El | null = null;
  clicked = 0;
  handlers: Record<string, Array<(e: unknown) => void>> = {};
  onFocus?: (el: El) => void;
  constructor(tag: string, attrs: Record<string, string> = {}, onFocus?: (el: El) => void) {
    this.tag = tag;
    this.attrs = { ...attrs };
    this.onFocus = onFocus;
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
  contains(node: El | null): boolean {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise<void>((r) => setTimeout(r, 0));
};

type SavedEntry = { slug: string; read: boolean; saved_at: string; updated_at: string };
type CatEntry = { caminho: string; titulo: string; data: string; slug: string; resumo: string; temas: string[]; leituraMin: number };
type FetchInit = { method?: string; headers?: Record<string, string>; body?: string };
type FetchResp = { ok: boolean; status: number; json: () => Promise<unknown> };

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

interface SetupOpts {
  hasGate?: boolean;
  omitSignOut?: boolean;
  menuSignOutBtn?: El | null;
  logged?: boolean;
  uid?: string | null;
  firstName?: string | null;
  token?: string | null;
  readyFn?: () => Promise<boolean>;
  requireFn?: () => Promise<boolean>;
  signOutFn?: () => Promise<void>;
  fetchFn?: (url: string, init?: FetchInit) => Promise<FetchResp>;
  hash?: string;
  initialSalvos?: SavedEntry[];
  catalogo?: CatEntry[];
}

function setupConta(opts: SetupOpts = {}) {
  let activeEl: El | null = null;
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
    'lgpd-modal-status': new El('p', { id: 'lgpd-modal-status' }, onFocus),
    'lgpd-cancelar': new El('button', { id: 'lgpd-cancelar' }, onFocus),
    'lgpd-confirmar': new El('button', { id: 'lgpd-confirmar' }, onFocus),
    'conta-toast': new El('div', { id: 'conta-toast' }, onFocus),
    'conta-toast-msg': new El('span', { id: 'conta-toast-msg' }, onFocus),
    'conta-toast-undo': new El('button', { id: 'conta-toast-undo' }, onFocus),
  };

  els['conta-toast'].appendChild(els['conta-toast-msg']);
  els['conta-toast'].appendChild(els['conta-toast-undo']);

  els['conta-fora'].hidden = true;
  els['conta-logado'].hidden = true;
  els['conta-entrar-status'].hidden = true;
  els['p-perfil'].hidden = true;
  els['salvos-erro-load'].hidden = true;
  els['salvos-carregando'].hidden = true;
  els['salvos-filtros'].hidden = true;
  els['salvos-lista'].hidden = true;
  els['salvos-vazio-filtro'].hidden = true;
  els['salvos-vazio'].hidden = true;
  els['perfil-erro-load'].hidden = true;
  els['perfil-salvar'].disabled = true;
  els['lgpd-modal'].hidden = true;
  els['lgpd-modal-status'].hidden = true;
  els['conta-toast'].hidden = true;
  els['conta-toast-undo'].hidden = true;

  const tabSalvos = new El('a', { href: '#salvos', 'data-tab': 'salvos', 'aria-current': 'page' }, onFocus);
  const tabPerfil = new El('a', { href: '#perfil', 'data-tab': 'perfil' }, onFocus);

  const docHandlers: Record<string, Array<(e: unknown) => void>> = {};
  const winHandlers: Record<string, Array<(e: unknown) => void>> = {};
  const timers: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
  let nextTimerId = 1;

  const state = {
    logged: opts.logged ?? false,
    uid: opts.uid ?? (opts.logged ? 'Uid1' : null),
    firstName: opts.firstName ?? (opts.logged ? 'Ana' : null),
    token: opts.token ?? 'jwt-valido',
    signOutCalls: 0,
    requireCalls: 0,
    salvos: (opts.initialSalvos ?? []).map((x) => ({ ...x })),
  };

  const fetchCalls: Array<{ url: string; init?: FetchInit }> = [];
  const defaultFetch = async (url: string, init?: FetchInit): Promise<FetchResp> => {
    const method = init?.method ?? 'GET';
    if (url === PERFIL_URL && method === 'GET') {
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
    if (url === PERFIL_URL && method === 'PUT') {
      const b = JSON.parse(init?.body ?? '{}') as Record<string, string>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          email: 'ana@horizonte.com.br',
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
      return {
        ok: true,
        status: 200,
        json: async () => ({ posts: opts.catalogo ?? SAMPLE_CATALOGO }),
      };
    }
    if (url === SALVOS_URL && method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ salvos: state.salvos.map((x) => ({ ...x })) }),
      };
    }
    if (url === SALVOS_URL && method === 'PUT') {
      const b = JSON.parse(init?.body ?? '{}') as { slug: string; read?: boolean };
      const now = '2026-12-10T04:10:00.000Z';
      const existing = state.salvos.find((x) => x.slug === b.slug);
      if (existing) {
        if (typeof b.read === 'boolean') existing.read = b.read;
        existing.updated_at = now;
        return { ok: true, status: 200, json: async () => ({ ok: true, salvo: { ...existing } }) };
      }
      const created: SavedEntry = { slug: b.slug, read: Boolean(b.read), saved_at: now, updated_at: now };
      state.salvos.unshift(created);
      return { ok: true, status: 200, json: async () => ({ ok: true, salvo: { ...created } }) };
    }
    if (url.startsWith(SALVOS_URL + '?slug=') && method === 'DELETE') {
      const slug = decodeURIComponent(url.slice((SALVOS_URL + '?slug=').length));
      state.salvos = state.salvos.filter((x) => x.slug !== slug);
      return { ok: true, status: 200, json: async () => ({ ok: true, slug }) };
    }
    return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'erro' }) };
  };

  const makeGate = () => {
    const g: Record<string, unknown> = {
      logged: () => state.logged,
      uid: () => (state.logged ? state.uid : null),
      firstName: () => (state.logged ? state.firstName : null),
      idToken: async () => (state.logged ? state.token : null),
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
  const bodyEl = new El('body', {}, onFocus);
  const ctx: Record<string, unknown> = {
    document: {
      body: bodyEl,
      getElementById: (id: string) => els[id] ?? null,
      createElement: (tag: string) => new El(tag, {}, onFocus),
      querySelector: (sel: string) => {
        if (sel === '#guifav-auth-menu button[role="menuitem"]') return opts.menuSignOutBtn ?? null;
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel === '.conta-panel') return [els['p-salvos'], els['p-perfil']];
        if (sel === '.conta-tabs a[data-tab]') return [tabSalvos, tabPerfil];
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
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      (winHandlers[type] ??= []).push(fn);
    },
    fetch: async (url: string, init?: FetchInit) => {
      fetchCalls.push({ url, init });
      return (opts.fetchFn ?? defaultFetch)(url, init);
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
    Date,
    JSON,
    Promise,
  };
  if (opts.hasGate !== false) ctx.guifavAuthGate = makeGate();
  ctx.window = ctx;

  vm.runInContext(CONTA_SRC, vm.createContext(ctx));

  return {
    els,
    tabs: { salvos: tabSalvos, perfil: tabPerfil },
    location: locationObj,
    state,
    fetchCalls,
    timers,
    activeElement: () => activeEl,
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

test('estado deslogado: ready() false mostra Entrar com Google; clique chama require() e trata falha ou sucesso', async () => {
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

  // Popup fechado: mostra aviso e reabilita botão.
  s.els['conta-entrar'].dispatch('click');
  await flush();
  assert.equal(s.state.requireCalls, 1);
  assert.equal(s.els['conta-entrar'].disabled, false);
  assert.match(s.els['conta-entrar-status'].textContent, /não foi concluído/);

  // Login concluído: carrega perfil autenticado.
  ok = true;
  s.els['conta-entrar'].dispatch('click');
  await flush();
  assert.equal(s.els['conta-logado'].hidden, false);
  assert.equal(s.els['conta-fora'].hidden, true);
  assert.equal(s.els['conta-email'].textContent, 'ana@horizonte.com.br');
});

test('aba #perfil: GET /conta/perfil preenche campos e saudação sem chamar /conta/salvos; PUT salva e normaliza', async () => {
  const s = setupConta({ logged: true, uid: 'UidAna', token: 'tok-ana', hash: '#perfil' });
  await flush();

  assert.equal(s.fetchCalls.length, 1);
  assert.equal(s.fetchCalls[0].url, PERFIL_URL);
  assert.equal(s.fetchCalls[0].init?.method, 'GET');
  assert.equal(s.fetchCalls[0].init?.headers?.Authorization, 'Bearer tok-ana');

  assert.equal(s.els['conta-carregando'].hidden, true);
  assert.equal(s.els['conta-logado'].hidden, false);
  assert.equal(s.els['p-perfil'].hidden, false);
  assert.equal(s.els['p-salvos'].hidden, true);
  assert.equal(s.tabs.perfil.getAttribute('aria-current'), 'page');
  assert.equal(s.tabs.salvos.getAttribute('aria-current'), null);
  assert.equal(s.els['conta-saudacao'].textContent, 'Olá, Ana');
  assert.equal(s.els['conta-email'].textContent, 'ana@horizonte.com.br');
  assert.equal(s.els['f-email'].value, 'ana@horizonte.com.br');
  assert.equal(s.els['lgpd-modal-email'].textContent, 'ana@horizonte.com.br');
  assert.equal(s.els['f-nome'].value, 'Ana Mendes');
  assert.equal(s.els['f-cargo'].value, 'Head de Dados');
  assert.equal(s.els['f-emp'].value, 'Horizonte');
  assert.equal(s.els['f-site'].value, 'horizonte.com.br');
  assert.equal(s.els['perfil-salvar'].disabled, false);

  // Editar e salvar.
  s.els['f-nome'].value = 'Beatriz Lima';
  s.els['f-cargo'].value = 'CTO';
  s.els['f-emp'].value = 'Nova Tech';
  s.els['f-site'].value = 'https://www.NovaTech.com.br';
  s.els['perfil-form'].dispatch('submit');
  await flush();

  assert.equal(s.fetchCalls.length, 2);
  assert.equal(s.fetchCalls[1].init?.method, 'PUT');
  assert.equal(s.fetchCalls[1].init?.headers?.['Content-Type'], 'application/json');
  assert.equal(s.els['f-site'].value, 'novatech.com.br');
  assert.equal(s.els['conta-saudacao'].textContent, 'Olá, Beatriz');
  assert.equal(s.els['perfil-status'].textContent, 'Perfil salvo.');
  assert.equal(s.els['conta-toast'].hidden, false);
  assert.equal(s.els['conta-toast-msg'].textContent, 'Perfil salvo.');
  assert.equal(s.els['conta-toast-undo'].hidden, true);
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

  // Tentar novamente com sucesso destrava o form.
  failGet = false;
  s.els['perfil-recarregar'].dispatch('click');
  await flush();
  assert.equal(s.els['perfil-erro-load'].hidden, true);
  assert.equal(s.els['perfil-salvar'].disabled, false);

  // Erro 400 no PUT mostra mensagem em PT-BR vinda do servidor.
  failPut = true;
  s.els['f-site'].value = 'localhost';
  s.els['perfil-form'].dispatch('submit');
  await flush();
  assert.equal(s.els['perfil-status'].textContent, 'Informe um site público válido.');
  assert.match(s.els['perfil-status'].attrs.class, /is-err/);
});

test('Sair limpa dados pessoais e salvos do DOM; resposta atrasada de conta anterior é descartada', async () => {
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
      return { ok: true, status: 200, json: async () => ({ salvos: [], posts: [] }) };
    },
  });
  await flush();
  assert.ok(resolveSlowGet, 'GET de UidA em andamento');

  // Troca para UidB antes do GET de UidA voltar.
  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();
  assert.equal(s.els['conta-email'].textContent, 'conta-b@x.com');

  // Resposta tardia de UidA não sobrescreve UidB.
  resolveSlowGet!({
    ok: true,
    status: 200,
    json: async () => ({ email: 'conta-a@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }),
  });
  await flush();
  assert.equal(s.els['conta-email'].textContent, 'conta-b@x.com');

  // Clicar Sair chama gate.signOut() e limpa tudo do DOM.
  s.els['conta-sair'].dispatch('click');
  await flush();
  assert.equal(s.state.signOutCalls, 1);
  assert.equal(s.els['conta-fora'].hidden, false);
  assert.equal(s.els['conta-logado'].hidden, true);
  assert.equal(s.els['conta-email'].textContent, '');
  assert.equal(s.els['f-email'].value, '');
  assert.equal(s.els['f-nome'].value, '');
  assert.equal(s.els['lgpd-modal-email'].textContent, '');
  assert.equal(s.els['salvos-lista'].children.length, 0);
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
      if (url === LGPD_URL && init?.method === 'POST') return lgpdResp;
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  // Abrir foca Cancelar e aplica inert + aria-hidden ao fundo; Tab circula; Escape fecha e restaura fundo + foco.
  s.els['lgpd-abrir'].focus();
  s.els['lgpd-abrir'].dispatch('click');
  assert.equal(s.els['lgpd-modal'].hidden, false);
  assert.equal(s.els['conta-page'].inert, true);
  assert.equal(s.els['conta-page'].getAttribute('aria-hidden'), 'true');
  assert.equal(s.activeElement(), s.els['lgpd-cancelar']);

  assert.equal(s.keydown('Tab', { shiftKey: true }), true);
  assert.equal(s.activeElement(), s.els['lgpd-confirmar']);
  assert.equal(s.keydown('Tab', { shiftKey: false }), true);
  assert.equal(s.activeElement(), s.els['lgpd-cancelar']);

  assert.equal(s.keydown('Escape'), true);
  assert.equal(s.els['lgpd-modal'].hidden, true);
  assert.equal(s.els['conta-page'].inert, false);
  assert.equal(s.els['conta-page'].getAttribute('aria-hidden'), null);
  assert.equal(s.activeElement(), s.els['lgpd-abrir']);

  // Clique no backdrop fecha.
  s.els['lgpd-abrir'].dispatch('click');
  assert.equal(s.els['lgpd-modal'].hidden, false);
  s.els['lgpd-modal'].dispatch('click', { target: s.els['lgpd-modal'] });
  assert.equal(s.els['lgpd-modal'].hidden, true);

  // 429 (trava 24 h): mantém modal aberto com erro claro.
  lgpdResp = {
    ok: false,
    status: 429,
    json: async () => ({ ok: false, erro: 'Você já enviou um pedido de remoção nas últimas 24 horas.' }),
  };
  s.els['lgpd-abrir'].dispatch('click');
  s.els['lgpd-confirmar'].dispatch('click');
  await flush();
  assert.equal(s.els['lgpd-modal'].hidden, false);
  assert.equal(s.els['lgpd-modal-status'].hidden, false);
  assert.match(s.els['lgpd-modal-status'].textContent, /24 horas/);

  // 502: mantém modal aberto com erro.
  lgpdResp = {
    ok: false,
    status: 502,
    json: async () => ({ ok: false, erro: 'Não foi possível enviar seu pedido agora.' }),
  };
  s.els['lgpd-confirmar'].dispatch('click');
  await flush();
  assert.equal(s.els['lgpd-modal'].hidden, false);
  assert.match(s.els['lgpd-modal-status'].textContent, /Não foi possível/);

  // 200: fecha modal, restaura foco e mostra toast.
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
      if (url === LGPD_URL && init?.method === 'POST') {
        return new Promise((r) => { resolvePost = r; });
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  s.els['lgpd-abrir'].focus();
  s.els['lgpd-abrir'].dispatch('click');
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

test('aba Artigos salvos: carrega salvos + catálogo, filtra por busca/tema/status e usa fallback para slug fora do catálogo', async () => {
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
    initialSalvos: [
      { slug: 'mcp-ou-aplicacao-dados-da-empresa-na-ia', read: false, saved_at: '2026-12-08T10:00:00.000Z', updated_at: '2026-12-08T10:00:00.000Z' },
      { slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa', read: true, saved_at: '2026-12-05T10:00:00.000Z', updated_at: '2026-12-06T10:00:00.000Z' },
      { slug: 'rag-contexto-longo-ou-text-to-sql-teste-80-contratos', read: false, saved_at: '2026-12-03T10:00:00.000Z', updated_at: '2026-12-03T10:00:00.000Z' },
      { slug: 'post-antigo-sem-catalogo', read: false, saved_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z' },
    ],
  });
  await flush();

  // Sem hash, abre Artigos salvos por padrão.
  assert.equal(s.els['p-salvos'].hidden, false);
  assert.equal(s.els['p-perfil'].hidden, true);
  assert.equal(s.tabs.salvos.getAttribute('aria-current'), 'page');
  assert.equal(s.els['salvos-filtros'].hidden, false);
  assert.equal(s.els['salvos-vazio'].hidden, true);
  assert.equal(s.els['salvos-vazio-filtro'].hidden, true);
  assert.equal(s.els['salvos-lista'].hidden, false);
  assert.equal(s.els['salvos-lista'].children.length, 4);

  // Verifica link, metadados e fallback seguro do slug ausente do catálogo.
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

  // Busca sem acento casa com título e resumo.
  s.els['salvos-busca'].value = 'aplicacao';
  s.els['salvos-busca'].dispatch('input');
  assert.deepEqual(
    s.els['salvos-lista'].children.map((li) => li.getAttribute('data-slug')),
    ['mcp-ou-aplicacao-dados-da-empresa-na-ia'],
  );

  // Busca sem resultado exibe mensagem de filtro vazio.
  s.els['salvos-busca'].value = 'termo-inexistente-xyz';
  s.els['salvos-busca'].dispatch('input');
  assert.equal(s.els['salvos-lista'].hidden, true);
  assert.equal(s.els['salvos-vazio-filtro'].hidden, false);

  // Limpa busca e filtra por tema secundário (post com 2 temas aparece em ambos).
  s.els['salvos-busca'].value = '';
  s.els['salvos-tema'].value = 'agentes-de-ia';
  s.els['salvos-tema'].dispatch('change');
  assert.deepEqual(
    s.els['salvos-lista'].children.map((li) => li.getAttribute('data-slug')),
    ['mcp-ou-aplicacao-dados-da-empresa-na-ia'],
  );

  // Tema "Outros" pega posts sem tema publicado e slugs fora do catálogo.
  s.els['salvos-tema'].value = 'outros';
  s.els['salvos-tema'].dispatch('change');
  assert.deepEqual(
    s.els['salvos-lista'].children.map((li) => li.getAttribute('data-slug')),
    ['rag-contexto-longo-ou-text-to-sql-teste-80-contratos', 'post-antigo-sem-catalogo'],
  );

  // Filtro por status: Lidos ("1") e Para ler ("0").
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
    initialSalvos: [
      { slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa', read: false, saved_at: '2026-12-05T10:00:00.000Z', updated_at: '2026-12-05T10:00:00.000Z' },
    ],
  });
  await flush();

  // Marcar como lido -> PUT /conta/salvos com read: true.
  let toggleBtn = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  assert.equal(toggleBtn.textContent, 'Marcar como lido');
  toggleBtn.dispatch('click');
  await flush();

  const putCall = s.fetchCalls.find((c) => c.url === SALVOS_URL && c.init?.method === 'PUT');
  assert.ok(putCall);
  assert.deepEqual(JSON.parse(putCall!.init?.body ?? '{}'), {
    slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa',
    read: true,
  });
  toggleBtn = s.els['salvos-lista'].children[0].findAll((e) => e.getAttribute('data-action') === 'toggle-read')[0];
  assert.equal(toggleBtn.textContent, 'Marcar como não lido');
  assert.equal(s.els['salvos-lista'].children[0].getAttribute('data-read'), '1');

  // Remover o único artigo salvo -> DELETE + estado vazio + toast com botão Desfazer.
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

  // Clicar Desfazer -> refaz PUT /conta/salvos com read: true e restaura o artigo na lista!
  s.els['conta-toast-undo'].dispatch('click');
  await flush();

  const undoCalls = s.fetchCalls.filter((c) => c.url === SALVOS_URL && c.init?.method === 'PUT');
  assert.equal(undoCalls.length, 2);
  assert.deepEqual(JSON.parse(undoCalls[1].init?.body ?? '{}'), {
    slug: 'quanto-custa-rodar-ia-sobre-dados-da-empresa',
    read: true,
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

  // Recarregar recupera com estado vazio e reaproveita catálogo cacheado.
  failSalvos = false;
  s.els['salvos-recarregar'].dispatch('click');
  await flush();

  assert.equal(s.els['salvos-erro-load'].hidden, true);
  assert.equal(s.els['salvos-vazio'].hidden, false);
  assert.equal(s.els['salvos-filtros'].hidden, true);
  assert.equal(catCalls, 1, 'catálogo permanece cacheado em memória na página');

  // Trocar para #perfil e voltar para #salvos não repete GET /conta/salvos.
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

  // Perfil inicial falhou, showProfileError() exibiu #conta-logado e disparou loadSalvos() na aba padrão #salvos.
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
