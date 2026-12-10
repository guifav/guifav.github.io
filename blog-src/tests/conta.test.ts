// Testes do /assets/conta.js (issue #284, corte 1): restauração de sessão, GET|PUT /conta/perfil e modal LGPD.
// Roda num contexto vm com DOM mínimo, window.guifavAuthGate falso e fetch interceptado, como auth.test.ts e curso.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const CONTA_SRC = readFileSync(new URL('../../assets/conta.js', import.meta.url), 'utf8');
const PERFIL_URL = 'https://insights.guifav.dev/conta/perfil';
const LGPD_URL = 'https://insights.guifav.dev/conta/lgpd-remocao';

class El {
  tag: string;
  attrs: Record<string, string> = {};
  hidden = false;
  disabled = false;
  inert = false;
  value = '';
  textContent = '';
  clicked = 0;
  handlers: Record<string, Array<(e: unknown) => void>> = {};
  onFocus?: (el: El) => void;
  constructor(tag: string, attrs: Record<string, string> = {}, onFocus?: (el: El) => void) {
    this.tag = tag;
    this.attrs = { ...attrs };
    this.onFocus = onFocus;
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
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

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
  fetchFn?: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
  hash?: string;
}

function setupConta(opts: SetupOpts = {}) {
  let activeEl: El | null = null;
  const onFocus = (el: El) => { activeEl = el; };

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
  };

  els['conta-fora'].hidden = true;
  els['conta-logado'].hidden = true;
  els['conta-entrar-status'].hidden = true;
  els['perfil-erro-load'].hidden = true;
  els['perfil-salvar'].disabled = true;
  els['lgpd-modal'].hidden = true;
  els['lgpd-modal-status'].hidden = true;
  els['conta-toast'].hidden = true;

  const tabPerfil = new El('a', { href: '#perfil', 'data-tab': 'perfil', 'aria-current': 'page' }, onFocus);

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
  };

  const fetchCalls: Array<{ url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }> = [];
  const defaultFetch = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    if (url === PERFIL_URL && (init?.method ?? 'GET') === 'GET') {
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
    if (url === PERFIL_URL && init?.method === 'PUT') {
      const b = JSON.parse(init.body ?? '{}') as Record<string, string>;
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
    if (url === LGPD_URL && init?.method === 'POST') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          mensagem: 'Pedido recebido. Você receberá a confirmação por email em até 15 dias.',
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

  const ctx: Record<string, unknown> = {
    document: {
      getElementById: (id: string) => els[id] ?? null,
      querySelector: (sel: string) => {
        if (sel === '#guifav-auth-menu button[role="menuitem"]') return opts.menuSignOutBtn ?? null;
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel === '.conta-panel') return [els['p-perfil']];
        if (sel === '.conta-tabs a[data-tab]') return [tabPerfil];
        return [];
      },
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        (docHandlers[type] ??= []).push(fn);
      },
      get activeElement() {
        return activeEl;
      },
    },
    location: { hash: opts.hash ?? '' },
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      (winHandlers[type] ??= []).push(fn);
    },
    fetch: async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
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
    JSON,
    Promise,
  };
  if (opts.hasGate !== false) ctx.guifavAuthGate = makeGate();
  ctx.window = ctx;

  vm.runInContext(CONTA_SRC, vm.createContext(ctx));

  return {
    els,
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
  await flush();
  assert.equal(s.els['conta-logado'].hidden, false);
  assert.equal(s.els['conta-fora'].hidden, true);
  assert.equal(s.els['conta-email'].textContent, 'ana@horizonte.com.br');
});

test('estado logado: GET /conta/perfil preenche campos e saudação; PUT /conta/perfil salva e normaliza', async () => {
  const s = setupConta({ logged: true, uid: 'UidAna', token: 'tok-ana' });
  await flush();
  await flush();

  assert.equal(s.fetchCalls.length, 1);
  assert.equal(s.fetchCalls[0].url, PERFIL_URL);
  assert.equal(s.fetchCalls[0].init?.method, 'GET');
  assert.equal(s.fetchCalls[0].init?.headers?.Authorization, 'Bearer tok-ana');

  assert.equal(s.els['conta-carregando'].hidden, true);
  assert.equal(s.els['conta-logado'].hidden, false);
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
  await flush();

  assert.equal(s.fetchCalls.length, 2);
  assert.equal(s.fetchCalls[1].init?.method, 'PUT');
  assert.equal(s.fetchCalls[1].init?.headers?.['Content-Type'], 'application/json');
  assert.equal(s.els['f-site'].value, 'novatech.com.br');
  assert.equal(s.els['conta-saudacao'].textContent, 'Olá, Beatriz');
  assert.equal(s.els['perfil-status'].textContent, 'Perfil salvo.');
  assert.equal(s.els['conta-toast'].hidden, false);
  assert.equal(s.els['conta-toast'].textContent, 'Perfil salvo.');
});

test('falha em GET /conta/perfil bloqueia salvar até recarregar com sucesso; PUT 400 exibe erro da API', async () => {
  let failGet = true;
  let failPut = false;
  const s = setupConta({
    logged: true,
    uid: 'Uid1',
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
  await flush();

  assert.equal(s.els['perfil-erro-load'].hidden, false);
  assert.equal(s.els['perfil-salvar'].disabled, true, 'não pode sobrescrever perfil se GET falhou');

  // Tentar novamente com sucesso destrava o form.
  failGet = false;
  s.els['perfil-recarregar'].dispatch('click');
  await flush();
  await flush();
  assert.equal(s.els['perfil-erro-load'].hidden, true);
  assert.equal(s.els['perfil-salvar'].disabled, false);

  // Erro 400 no PUT mostra mensagem em PT-BR vinda do servidor.
  failPut = true;
  s.els['f-site'].value = 'localhost';
  s.els['perfil-form'].dispatch('submit');
  await flush();
  await flush();
  assert.equal(s.els['perfil-status'].textContent, 'Informe um site público válido.');
  assert.match(s.els['perfil-status'].attrs.class, /is-err/);
});

test('Sair limpa dados pessoais do DOM e volta ao estado deslogado; resposta atrasada de conta anterior é descartada', async () => {
  let resolveSlowGet: ((v: { ok: boolean; status: number; json: () => Promise<unknown> }) => void) | null = null;
  let callIdx = 0;
  const s = setupConta({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    fetchFn: async () => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise((r) => { resolveSlowGet = r; });
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ email: 'conta-b@x.com', name: 'Bruno', role: '', company: '', company_website: '', updated_at: null }),
      };
    },
  });
  await flush();
  assert.ok(resolveSlowGet, 'GET de UidA em andamento');

  // Troca para UidB antes do GET de UidA voltar.
  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();
  await flush();
  assert.equal(s.els['conta-email'].textContent, 'conta-b@x.com');

  // Resposta tardia de UidA não sobrescreve UidB.
  resolveSlowGet!({
    ok: true,
    status: 200,
    json: async () => ({ email: 'conta-a@x.com', name: 'Ana', role: '', company: '', company_website: '', updated_at: null }),
  });
  await flush();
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
});

test('modal LGPD acessível (foco, Tab, Escape, backdrop) e tratamento de 200, 429 (trava 24 h) e 502', async () => {
  let lgpdResp = { ok: true, status: 200, json: async () => ({ ok: true, mensagem: 'Pedido recebido. Em até 15 dias.' }) };
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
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
  await flush();
  assert.equal(s.els['lgpd-modal'].hidden, true);
  assert.equal(s.els['conta-page'].inert, false);
  assert.equal(s.els['conta-page'].getAttribute('aria-hidden'), null);
  assert.equal(s.activeElement(), s.els['lgpd-abrir']);
  assert.equal(s.els['conta-toast'].hidden, false);
  assert.match(s.els['conta-toast'].textContent, /15 dias/);
});

test('modal LGPD durante envio pendente: aria-busy, foco preso no modal em Tab/Shift+Tab e Escape bloqueado', async () => {
  let resolvePost!: (v: { ok: boolean; status: number; json: () => Promise<unknown> }) => void;
  const s = setupConta({
    logged: true,
    uid: 'UidAna',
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
  await flush();

  s.els['lgpd-abrir'].focus();
  s.els['lgpd-abrir'].dispatch('click');
  s.els['lgpd-confirmar'].dispatch('click');
  await flush();

  // Requisição pendente: botões desabilitados, aria-busy="true", foco na caixa do modal.
  assert.equal(s.els['lgpd-modal'].getAttribute('aria-busy'), 'true');
  assert.equal(s.els['lgpd-cancelar'].disabled, true);
  assert.equal(s.els['lgpd-confirmar'].disabled, true);
  assert.equal(s.activeElement(), s.els['lgpd-modal-box']);

  // Tab e Shift+Tab chamam preventDefault() e mantêm foco na caixa do modal.
  assert.equal(s.keydown('Tab', { shiftKey: false }), true);
  assert.equal(s.activeElement(), s.els['lgpd-modal-box']);
  assert.equal(s.keydown('Tab', { shiftKey: true }), true);
  assert.equal(s.activeElement(), s.els['lgpd-modal-box']);

  // Escape não fecha enquanto enviando.
  assert.equal(s.keydown('Escape'), true);
  assert.equal(s.els['lgpd-modal'].hidden, false);

  // Ao concluir com 200: limpa aria-busy e inert, fecha modal e restaura foco.
  resolvePost({ ok: true, status: 200, json: async () => ({ ok: true, mensagem: 'Pedido recebido.' }) });
  await flush();
  await flush();
  assert.equal(s.els['lgpd-modal'].hidden, true);
  assert.equal(s.els['lgpd-modal'].getAttribute('aria-busy'), null);
  assert.equal(s.els['conta-page'].inert, false);
  assert.equal(s.activeElement(), s.els['lgpd-abrir']);
});

test('fallback do botão Sair sem gate.signOut (cache antigo de auth.js): aciona menu do cabeçalho ou avisa o usuário', async () => {
  // 1. Sem gate.signOut, mas com botão Sair no menu do cabeçalho.
  const menuBtn = new El('button', { role: 'menuitem' });
  const s1 = setupConta({ logged: true, uid: 'Uid1', omitSignOut: true, menuSignOutBtn: menuBtn });
  await flush();
  await flush();
  s1.els['conta-sair'].dispatch('click');
  assert.equal(menuBtn.clicked, 1);

  // 2. Sem gate.signOut e sem botão no menu: exibe toast informativo, nunca falha em silêncio.
  const s2 = setupConta({ logged: true, uid: 'Uid1', omitSignOut: true, menuSignOutBtn: null });
  await flush();
  await flush();
  s2.els['conta-sair'].dispatch('click');
  assert.equal(s2.els['conta-toast'].hidden, false);
  assert.match(s2.els['conta-toast'].textContent, /menu da conta/);
});
