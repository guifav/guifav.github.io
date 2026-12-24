// Testes do /assets/conta-unir.js e /conta/unir/index.html (#304, PR 2B).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const UNIR_SRC = readFileSync(new URL('../../assets/conta-unir.js', import.meta.url), 'utf8');
const UNIR_HTML = readFileSync(new URL('../../conta/unir/index.html', import.meta.url), 'utf8');
const PEDIDO_URL = 'https://insights.guifav.dev/conta/vinculos/pedido';
const CONFIRMAR_URL = 'https://insights.guifav.dev/conta/vinculos/confirmar';
const VINCULOS_URL = 'https://insights.guifav.dev/conta/vinculos';

class El {
  tag: string;
  attrs: Record<string, string> = {};
  hidden = false;
  disabled = false;
  _text = '';
  children: El[] = [];
  handlers: Record<string, Array<(e: unknown) => void>> = {};
  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tag = tag;
    this.attrs = { ...attrs };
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
    this.children.push(child);
    return child;
  }
  removeChild(child: El): El {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    return child;
  }
  getAttribute(k: string) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = String(v);
  }
  dispatch(type: string, ev: Record<string, unknown> = {}) {
    for (const fn of this.handlers[type] ?? []) fn({ target: this, preventDefault: () => {}, ...ev });
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    (this.handlers[type] ??= []).push(fn);
  }
}

interface FetchResp {
  ok: boolean;
  status: number;
  json?: () => Promise<unknown>;
}

interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

interface SetupOpts {
  hash?: string;
  omitReplaceState?: boolean;
  hasGate?: boolean;
  logged?: boolean;
  uid?: string | null;
  token?: string | null;
  requireFn?: () => Promise<boolean>;
  signOutFn?: () => Promise<void>;
  fetchFn?: (url: string, init?: FetchInit) => Promise<FetchResp>;
  /** GET /conta/vinculos, de onde a página tira a conta que vai no cabeçalho (#350). */
  contaFn?: (init?: FetchInit) => Promise<FetchResp>;
}

function flush(rounds = 8) {
  let p = Promise.resolve();
  for (let i = 0; i < rounds; i++) p = p.then(() => new Promise((r) => setTimeout(r, 0)));
  return p;
}

function setupUnir(opts: SetupOpts = {}) {
  const els: Record<string, El> = {
    'unir-main': new El('main', { id: 'unir-main' }),
    'unir-carregando': new El('div', { id: 'unir-carregando' }),
    'unir-entrar': new El('section', { id: 'unir-entrar' }),
    'unir-btn-entrar': new El('button', { id: 'unir-btn-entrar' }),
    'unir-entrar-status': new El('p', { id: 'unir-entrar-status' }),
    'unir-outra-conta': new El('section', { id: 'unir-outra-conta' }),
    'unir-outra-conta-msg': new El('p', { id: 'unir-outra-conta-msg' }),
    'unir-btn-trocar': new El('button', { id: 'unir-btn-trocar' }),
    'unir-outra-conta-status': new El('p', { id: 'unir-outra-conta-status' }),
    'unir-revisar': new El('section', { id: 'unir-revisar' }),
    'unir-email-adicional': new El('strong', { id: 'unir-email-adicional' }),
    'unir-email-principal': new El('strong', { id: 'unir-email-principal' }),
    'unir-outros-wrap': new El('div', { id: 'unir-outros-wrap' }),
    'unir-outros-origem': new El('strong', { id: 'unir-outros-origem' }),
    'unir-outros-lista': new El('ul', { id: 'unir-outros-lista' }),
    'unir-resumo-lista': new El('ul', { id: 'unir-resumo-lista' }),
    'unir-confirmar-erro': new El('p', { id: 'unir-confirmar-erro' }),
    'unir-btn-confirmar': new El('button', { id: 'unir-btn-confirmar' }),
    'unir-sucesso': new El('section', { id: 'unir-sucesso' }),
    'unir-sucesso-msg': new El('p', { id: 'unir-sucesso-msg' }),
    'unir-erro': new El('section', { id: 'unir-erro' }),
    'unir-erro-titulo': new El('h1', { id: 'unir-erro-titulo' }),
    'unir-erro-msg': new El('p', { id: 'unir-erro-msg' }),
    'unir-btn-tentar': new El('button', { id: 'unir-btn-tentar' }),
  };

  for (const id of [
    'unir-entrar', 'unir-entrar-status', 'unir-outra-conta', 'unir-outra-conta-status',
    'unir-revisar', 'unir-outros-wrap', 'unir-confirmar-erro', 'unir-sucesso', 'unir-erro', 'unir-btn-tentar',
  ]) {
    els[id].hidden = true;
  }
  els['unir-btn-confirmar'].textContent = 'Unir contas';

  const events: string[] = [];
  const winHandlers: Record<string, Array<(e: unknown) => void>> = {};
  const locationObj = { pathname: '/conta/unir/', search: '', hash: opts.hash ?? '' };
  const replaceCalls: string[] = [];

  const state = {
    logged: opts.logged ?? false,
    uid: opts.uid ?? (opts.logged ? 'UidP' : null),
    token: opts.token ?? 'jwt-p',
    requireCalls: 0,
    signOutCalls: 0,
  };

  const fetchCalls: Array<{ url: string; init?: FetchInit }> = [];
  // As leituras da conta ficam à parte: `fetchCalls` são só o pedido e a confirmação.
  const leituras: FetchInit[] = [];
  const defaultFetch = async (url: string): Promise<FetchResp> => {
    if (url === PEDIDO_URL) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          principal: 'p@x.com',
          email: 'a@y.com',
          outros: ['a2@y.com'],
          resumo: { aulas: 2, salvos: 1, perfil: true },
        }),
      };
    }
    if (url === CONFIRMAR_URL) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          principal: 'p@x.com',
          adicionais: [
            { email: 'a@y.com', confirmado_em: '2026-12-17T10:00:00.000Z' },
            { email: 'a2@y.com', confirmado_em: '2026-12-11T10:00:00.000Z' },
          ],
        }),
      };
    }
    return { ok: false, status: 500, json: async () => ({ ok: false, codigo: 'erro_interno' }) };
  };

  const gate = {
    logged: () => state.logged,
    uid: () => (state.logged ? state.uid : null),
    idToken: async () => (state.logged ? state.token : null),
    ready: async () => state.logged,
    require: async () => {
      state.requireCalls += 1;
      if (opts.requireFn) return opts.requireFn();
      state.logged = true;
      state.uid = 'UidP';
      return true;
    },
    signOut: async () => {
      state.signOutCalls += 1;
      if (opts.signOutFn) return opts.signOutFn();
      state.logged = false;
      state.uid = null;
      for (const fn of winHandlers['guifav-auth-change'] ?? []) fn({});
    },
  };

  const ctx: Record<string, unknown> = {
    document: {
      getElementById: (id: string) => els[id] ?? null,
      createElement: (tag: string) => new El(tag),
    },
    location: locationObj,
    history: opts.omitReplaceState
      ? {}
      : {
          replaceState: (_s: unknown, _t: string, url: string) => {
            events.push('replaceState');
            replaceCalls.push(url);
            locationObj.hash = '';
          },
        },
    fetch: async (url: string, init?: FetchInit) => {
      events.push(`fetch:${url}`);
      if (url === VINCULOS_URL) {
        leituras.push(init ?? {});
        return opts.contaFn ? opts.contaFn(init) : { ok: true, status: 200, json: async () => ({ ok: true, conta: 'conta-p' }) };
      }
      fetchCalls.push({ url, init });
      return (opts.fetchFn ?? defaultFetch)(url, init);
    },
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      (winHandlers[type] ??= []).push(fn);
    },
    URLSearchParams,
    Promise,
    setTimeout,
    clearTimeout,
    decodeURIComponent,
  };
  if (opts.hasGate !== false) ctx.guifavAuthGate = gate;
  ctx.window = ctx;

  vm.runInContext(UNIR_SRC, vm.createContext(ctx));

  return {
    els,
    state,
    location: locationObj,
    replaceCalls,
    events,
    fetchCalls,
    leituras,
    ctx,
    emitWin: (type: string) => {
      for (const fn of winHandlers[type] ?? []) fn({});
    },
    installGate: () => {
      ctx.guifavAuthGate = gate;
      for (const fn of winHandlers['guifav-auth-gate'] ?? []) fn({});
    },
  };
}

test('segurança estática de /conta/unir/: sem innerHTML, sem storage e conta-unir.js antes de auth.js', () => {
  assert.ok(!UNIR_SRC.includes('innerHTML'), 'conta-unir.js nunca deve usar innerHTML');
  assert.ok(!UNIR_SRC.includes('localStorage'), 'nunca persistir token em localStorage');
  assert.ok(!UNIR_SRC.includes('sessionStorage'), 'nunca persistir token em sessionStorage');
  assert.ok(UNIR_HTML.includes('content="noindex, nofollow"'));
  assert.ok(UNIR_HTML.includes('content="no-referrer"'));
  assert.ok(!UNIR_HTML.includes('googletagmanager.com'));
  assert.ok(!UNIR_HTML.includes('clarity.ms'));
  assert.ok(!UNIR_HTML.includes('/assets/track.js'));
  assert.ok(!UNIR_HTML.includes('/assets/consent.js'));
  assert.ok(!UNIR_HTML.includes('accounts.google.com/gsi/client'));
  assert.ok(UNIR_HTML.includes('>Unir contas</button>'));
  assert.ok(UNIR_HTML.includes('os artigos salvos, o progresso e os certificados dos cursos passam para o email principal'));

  const unirIdx = UNIR_HTML.indexOf('/assets/conta-unir.js');
  const authIdx = UNIR_HTML.indexOf('/assets/auth.js');
  assert.ok(unirIdx > 0 && authIdx > unirIdx, 'conta-unir.js deve vir antes de auth.js');
});

test('limpa fragmento #t=... sincronamente antes de fetch/auth, não expõe em window e cai para location.hash sem replaceState', async () => {
  const secretToken = 'TokSegredo1234567890_abcdefghijklmnopqrstuv';
  const s = setupUnir({ hash: `#t=${secretToken}`, logged: true });
  assert.equal(s.location.hash, '');
  assert.deepEqual(s.replaceCalls, ['/conta/unir/']);
  assert.equal(s.events[0], 'replaceState');

  // Mesmo sem replaceState, zera location.hash antes de continuar.
  const sFallback = setupUnir({ hash: `#t=${secretToken}`, omitReplaceState: true, logged: false });
  assert.equal(sFallback.location.hash, '');
  await flush();

  // Token não fica gravado no DOM nem em valores/propriedades expostos em window.
  const collectStrings = (root: unknown): string[] => {
    const out: string[] = [];
    const seen = new Set<unknown>();
    const walk = (val: unknown, depth: number) => {
      if (depth > 4 || val === null || val === undefined) return;
      if (typeof val === 'string') {
        out.push(val);
        return;
      }
      if (typeof val !== 'object' && typeof val !== 'function') return;
      if (seen.has(val)) return;
      seen.add(val);
      if (Array.isArray(val)) {
        for (const item of val) walk(item, depth + 1);
        return;
      }
      for (const prop of Object.getOwnPropertyNames(val)) {
        out.push(prop);
        try {
          walk((val as Record<string, unknown>)[prop], depth + 1);
        } catch {
          /* getter protegido */
        }
      }
    };
    walk(root, 0);
    return out;
  };
  const windowStrings = collectStrings(s.ctx);
  assert.ok(windowStrings.every((str) => !str.includes(secretToken)), 'token não pode aparecer em nenhuma propriedade/valor de window');
  // Auto-teste: se alguém gravar em window.vazou = secretToken, a inspeção realmente detecta.
  s.ctx.vazou = secretToken;
  assert.ok(collectStrings(s.ctx).some((str) => str.includes(secretToken)));
  delete s.ctx.vazou;
  for (const el of Object.values(s.els)) {
    assert.ok(!el.textContent.includes(secretToken));
  }
});

test('sem token exibe erro pedido_invalido imediato sem rede nem login', async () => {
  const s = setupUnir({ hash: '', logged: false });
  await flush();
  assert.equal(s.els['unir-erro'].hidden, false);
  assert.equal(s.els['unir-erro-titulo'].textContent, 'Pedido não encontrado');
  assert.equal(s.els['unir-btn-tentar'].hidden, true);
  assert.equal(s.fetchCalls.length, 0);
  assert.equal(s.state.requireCalls, 0);
});

test('deslogado pede login via require(), carrega /pedido sem confirmar e só confirma no clique em Unir contas', async () => {
  const secretToken = 'TokSegredo1234567890_abcdefghijklmnopqrstuv';
  const s = setupUnir({ hash: `#t=${secretToken}`, logged: false });
  await flush();

  assert.equal(s.els['unir-entrar'].hidden, false);
  assert.equal(s.fetchCalls.length, 0);

  s.els['unir-btn-entrar'].dispatch('click');
  await flush();

  assert.equal(s.state.requireCalls, 1);
  assert.equal(s.fetchCalls.length, 1);
  assert.equal(s.fetchCalls[0].url, PEDIDO_URL);
  assert.deepEqual(JSON.parse(s.fetchCalls[0].init?.body ?? '{}'), { token: secretToken });

  // Nenhuma confirmação automática aconteceu; tela mostra emails, outros e resumo.
  assert.equal(s.fetchCalls.filter((c) => c.url === CONFIRMAR_URL).length, 0);
  assert.equal(s.els['unir-revisar'].hidden, false);
  assert.equal(s.els['unir-email-adicional'].textContent, 'a@y.com');
  assert.equal(s.els['unir-email-principal'].textContent, 'p@x.com');
  assert.equal(s.els['unir-outros-wrap'].hidden, false);
  assert.equal(s.els['unir-outros-lista'].children.length, 1);
  assert.equal(s.els['unir-resumo-lista'].children.length, 3);
  assert.equal(s.els['unir-resumo-lista'].children[0].textContent, '2 aulas concluídas nos cursos');
  assert.equal(s.els['unir-resumo-lista'].children[1].textContent, '1 artigo salvo');

  // Clique explícito em Unir contas chama /confirmar e limpa o token da memória.
  s.els['unir-btn-confirmar'].dispatch('click');
  await flush();
  const confirms = s.fetchCalls.filter((c) => c.url === CONFIRMAR_URL);
  assert.equal(confirms.length, 1);
  assert.deepEqual(JSON.parse(confirms[0].init?.body ?? '{}'), { token: secretToken });
  assert.equal(s.els['unir-sucesso'].hidden, false);
  assert.match(s.els['unir-sucesso-msg'].textContent, /p@x\.com/);

  // Novo clique ou mudança de auth após conclusão não dispara novas chamadas.
  s.els['unir-btn-confirmar'].dispatch('click');
  s.emitWin('guifav-auth-change');
  await flush();
  assert.equal(s.fetchCalls.length, 2);
});

test('403 outra_conta_logada: trocar de conta faz signOut -> require e recarrega pedido; cancelar pós-signOut vai para #unir-entrar', async () => {
  const secretToken = 'TokTroca1234567890_abcdefghijklmnopqrstuvwx';
  let account: 'errada' | 'certa' = 'errada';
  let allowRequire = true;

  const s = setupUnir({
    hash: `#t=${secretToken}`,
    logged: true,
    uid: 'UidErrada',
    requireFn: async () => {
      if (!allowRequire) return false;
      account = 'certa';
      s.state.logged = true;
      s.state.uid = 'UidCerta';
      s.state.token = 'jwt-certa';
      return true;
    },
    fetchFn: async (url) => {
      if (url === PEDIDO_URL) {
        if (account === 'errada') {
          return {
            ok: false,
            status: 403,
            json: async () => ({
              ok: false,
              codigo: 'outra_conta_logada',
              erro: 'Você está logado em outra conta. Saia e entre com a conta que fez o pedido para continuar.',
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, principal: 'certa@x.com', email: 'a@y.com', outros: [], resumo: { aulas: 0, salvos: 0, perfil: false } }),
        };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  await flush();

  assert.equal(s.els['unir-outra-conta'].hidden, false);

  // 1) Se usuário cancela o novo login após signOut(), vai para #unir-entrar (não fica preso em Outra conta aberta).
  allowRequire = false;
  s.els['unir-btn-trocar'].dispatch('click');
  await flush();
  assert.equal(s.state.signOutCalls, 1);
  assert.equal(s.state.requireCalls, 1);
  assert.equal(s.els['unir-outra-conta'].hidden, true);
  assert.equal(s.els['unir-entrar'].hidden, false);

  // 2) Ao clicar Entrar com a conta certa, recarrega /pedido mantendo o token em memória.
  allowRequire = true;
  s.els['unir-btn-entrar'].dispatch('click');
  await flush();
  assert.equal(s.els['unir-revisar'].hidden, false);
  assert.equal(s.els['unir-email-principal'].textContent, 'certa@x.com');
  assert.equal(s.els['unir-outros-wrap'].hidden, true);
});

test('mensagens por código de erro do Worker (pedido_invalido, ja_na_conta, pedido_expirado, outra_conta, limite, restricao, erro_interno, 401, 429, rede)', async () => {
  const token = 'TokErros1234567890_abcdefghijklmnopqrstuvwx';
  const terminalCases: Array<[string, number, string]> = [
    ['pedido_invalido', 404, 'Pedido não encontrado'],
    ['ja_na_conta', 409, 'Email já unido'],
    ['pedido_expirado', 410, 'Link expirado ou já usado'],
    ['outra_conta', 409, 'Email em outra conta'],
    ['limite', 409, 'Limite de emails atingido'],
    ['restricao', 409, 'Não foi possível unir'],
  ];
  for (const [codigo, status, titulo] of terminalCases) {
    const s = setupUnir({
      hash: `#t=${token}`,
      logged: true,
      fetchFn: async () => ({ ok: false, status, json: async () => ({ ok: false, codigo }) }),
    });
    await flush();
    assert.equal(s.els['unir-erro'].hidden, false);
    assert.equal(s.els['unir-erro-titulo'].textContent, titulo);
    assert.equal(s.els['unir-btn-tentar'].hidden, true, `${codigo} não deve oferecer Tentar novamente`);
  }

  // erro_interno, 429 e erro de rede habilitam Tentar novamente e recuperam no clique.
  let retryMode: 'erro_interno' | '429' | 'rede' | 'ok' = 'erro_interno';
  const sRetry = setupUnir({
    hash: `#t=${token}`,
    logged: true,
    fetchFn: async () => {
      if (retryMode === 'erro_interno') return { ok: false, status: 500, json: async () => ({ ok: false, codigo: 'erro_interno' }) };
      if (retryMode === '429') return { ok: false, status: 429, json: async () => ({ ok: false }) };
      if (retryMode === 'rede') throw new TypeError('Failed to fetch');
      return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'p@x.com', email: 'a@y.com', outros: [], resumo: { aulas: 1, salvos: 0, perfil: false } }) };
    },
  });
  await flush();
  assert.equal(sRetry.els['unir-erro'].hidden, false);
  assert.equal(sRetry.els['unir-erro-titulo'].textContent, 'Erro temporário');
  assert.equal(sRetry.els['unir-btn-tentar'].hidden, false);

  retryMode = '429';
  sRetry.els['unir-btn-tentar'].dispatch('click');
  await flush();
  assert.equal(sRetry.els['unir-erro-titulo'].textContent, 'Muitas tentativas');
  assert.equal(sRetry.els['unir-btn-tentar'].hidden, false);

  retryMode = 'rede';
  sRetry.els['unir-btn-tentar'].dispatch('click');
  await flush();
  assert.equal(sRetry.els['unir-erro-titulo'].textContent, 'Falha de conexão');
  assert.equal(sRetry.els['unir-btn-tentar'].hidden, false);

  retryMode = 'ok';
  sRetry.els['unir-btn-tentar'].dispatch('click');
  await flush();
  assert.equal(sRetry.els['unir-revisar'].hidden, false);

  // 401 no pedido volta para #unir-entrar com aviso de sessão expirada.
  const s401 = setupUnir({
    hash: `#t=${token}`,
    logged: true,
    fetchFn: async () => ({ ok: false, status: 401, json: async () => ({ ok: false }) }),
  });
  await flush();
  assert.equal(s401.els['unir-entrar'].hidden, false);
  assert.match(s401.els['unir-entrar-status'].textContent, /sessão expirou/);
});

test('erros e retry em POST /conta/vinculos/confirmar (terminais, 401, 403, erro_interno, 429 e rede)', async () => {
  const token = 'TokConfirmErros1234567890_abcdefghijklmnop';

  // 1) Cada erro terminal no /confirmar fecha #unir-revisar e abre #unir-erro sem botão de retry.
  const terminalCases: Array<[string, number, string]> = [
    ['pedido_invalido', 404, 'Pedido não encontrado'],
    ['ja_na_conta', 409, 'Email já unido'],
    ['pedido_expirado', 410, 'Link expirado ou já usado'],
    ['outra_conta', 409, 'Email em outra conta'],
    ['limite', 409, 'Limite de emails atingido'],
    ['restricao', 409, 'Não foi possível unir'],
  ];
  for (const [codigo, status, titulo] of terminalCases) {
    const s = setupUnir({
      hash: `#t=${token}`,
      logged: true,
      fetchFn: async (url) => {
        if (url === PEDIDO_URL) {
          return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'p@x.com', email: 'a@y.com', outros: [], resumo: { aulas: 0, salvos: 0, perfil: false } }) };
        }
        return { ok: false, status, json: async () => ({ ok: false, codigo }) };
      },
    });
    await flush();
    s.els['unir-btn-confirmar'].dispatch('click');
    await flush();
    assert.equal(s.els['unir-revisar'].hidden, true);
    assert.equal(s.els['unir-erro'].hidden, false);
    assert.equal(s.els['unir-erro-titulo'].textContent, titulo);
    assert.equal(s.els['unir-btn-tentar'].hidden, true);
  }

  // 2) 403 outra_conta_logada no /confirmar abre #unir-outra-conta.
  const s403 = setupUnir({
    hash: `#t=${token}`,
    logged: true,
    fetchFn: async (url) => {
      if (url === PEDIDO_URL) {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'p@x.com', email: 'a@y.com', outros: [], resumo: { aulas: 0, salvos: 0, perfil: false } }) };
      }
      return { ok: false, status: 403, json: async () => ({ ok: false, codigo: 'outra_conta_logada' }) };
    },
  });
  await flush();
  s403.els['unir-btn-confirmar'].dispatch('click');
  await flush();
  assert.equal(s403.els['unir-outra-conta'].hidden, false);

  // 3) 401 no /confirmar volta para #unir-entrar.
  const s401 = setupUnir({
    hash: `#t=${token}`,
    logged: true,
    fetchFn: async (url) => {
      if (url === PEDIDO_URL) {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'p@x.com', email: 'a@y.com', outros: [], resumo: { aulas: 0, salvos: 0, perfil: false } }) };
      }
      return { ok: false, status: 401, json: async () => ({ ok: false }) };
    },
  });
  await flush();
  s401.els['unir-btn-confirmar'].dispatch('click');
  await flush();
  assert.equal(s401.els['unir-entrar'].hidden, false);
  assert.match(s401.els['unir-entrar-status'].textContent, /sessão expirou/);

  // 4) Falhas transitórias (erro_interno, 429, rede) mantêm #unir-revisar aberto, mostram erro inline e permitem retry idempotente.
  let confirmMode: 'erro_interno' | '429' | 'rede' | 'ok' = 'erro_interno';
  const sRetry = setupUnir({
    hash: `#t=${token}`,
    logged: true,
    fetchFn: async (url) => {
      if (url === PEDIDO_URL) {
        return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'p@x.com', email: 'a@y.com', outros: [], resumo: { aulas: 0, salvos: 0, perfil: false } }) };
      }
      if (confirmMode === 'erro_interno') return { ok: false, status: 500, json: async () => ({ ok: false, codigo: 'erro_interno' }) };
      if (confirmMode === '429') return { ok: false, status: 429, json: async () => ({ ok: false }) };
      if (confirmMode === 'rede') throw new TypeError('Failed to fetch');
      return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'p@x.com', adicionais: [{ email: 'a@y.com', confirmado_em: '2026-12-17T10:00:00.000Z' }] }) };
    },
  });
  await flush();

  for (const [mode, pat] of [['erro_interno', /verificar o pedido/], ['429', /Muitas requisições/], ['rede', /Confira sua conexão/]] as const) {
    confirmMode = mode;
    sRetry.els['unir-btn-confirmar'].dispatch('click');
    await flush();
    assert.equal(sRetry.els['unir-revisar'].hidden, false);
    assert.equal(sRetry.els['unir-confirmar-erro'].hidden, false);
    assert.match(sRetry.els['unir-confirmar-erro'].textContent, pat);
    assert.equal(sRetry.els['unir-btn-confirmar'].disabled, false);
    assert.equal(sRetry.els['unir-btn-confirmar'].textContent, 'Unir contas');
  }

  confirmMode = 'ok';
  sRetry.els['unir-btn-confirmar'].dispatch('click');
  await flush();
  assert.equal(sRetry.els['unir-sucesso'].hidden, false);
});

test('troca direta de UID (A -> B) durante POST /confirmar pendente libera B e descarta resposta e finally de A', async () => {
  const token = 'TokTrocaDiretaConfirma123';
  const resolvers: Record<string, (v: FetchResp) => void> = {};
  const confirmarTokens: string[] = [];

  const s = setupUnir({
    hash: `#t=${token}`,
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    fetchFn: async (url, init) => {
      const auth = init?.headers?.Authorization ?? '';
      if (url === PEDIDO_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            principal: auth === 'Bearer tok-A' ? 'a@x.com' : 'b@x.com',
            email: 'extra@y.com',
            outros: [],
            resumo: { aulas: 0, salvos: 0, perfil: false },
          }),
        };
      }
      if (url === CONFIRMAR_URL) {
        confirmarTokens.push(auth);
        return new Promise((r) => { resolvers[auth] = r; });
      }
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    },
  });
  await flush();
  assert.equal(s.els['unir-revisar'].hidden, false);

  // Dispara confirmação por A (fica pendente).
  s.els['unir-btn-confirmar'].dispatch('click');
  await flush();
  assert.deepEqual(confirmarTokens, ['Bearer tok-A']);
  assert.equal(s.els['unir-btn-confirmar'].disabled, true);

  // Troca direta para UidB enquanto o POST /confirmar de A ainda está pendente.
  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();
  assert.equal(s.els['unir-revisar'].hidden, false);
  assert.equal(s.els['unir-email-principal'].textContent, 'b@x.com');
  assert.equal(s.els['unir-btn-confirmar'].disabled, false);

  // B deve conseguir disparar sua própria confirmação imediatamente.
  s.els['unir-btn-confirmar'].dispatch('click');
  await flush();
  assert.deepEqual(confirmarTokens, ['Bearer tok-A', 'Bearer tok-B']);
  assert.equal(s.els['unir-btn-confirmar'].disabled, true);
  assert.equal(s.els['unir-btn-confirmar'].textContent, 'Unindo...');

  // Resposta tardia de A (mesmo ok ou erro) não altera o estado em andamento de B nem reabilita o botão de B.
  resolvers['Bearer tok-A']({ ok: false, status: 403, json: async () => ({ ok: false, codigo: 'outra_conta_logada' }) });
  await flush();
  assert.equal(s.els['unir-outra-conta'].hidden, true);
  assert.equal(s.els['unir-revisar'].hidden, false);
  assert.equal(s.els['unir-btn-confirmar'].disabled, true);
  assert.equal(s.els['unir-btn-confirmar'].textContent, 'Unindo...');

  // Confirmação de B conclui com sucesso.
  resolvers['Bearer tok-B']({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, principal: 'b@x.com', adicionais: [{ email: 'extra@y.com' }] }),
  });
  await flush();
  assert.equal(s.els['unir-sucesso'].hidden, false);
  assert.match(s.els['unir-sucesso-msg'].textContent, /b@x\.com/);
});

test('logout limpa emails e resumo no DOM de /conta/unir/', async () => {
  const s = setupUnir({ hash: '#t=TokLogoutClean123', logged: true, uid: 'UidL' });
  await flush();
  assert.equal(s.els['unir-email-principal'].textContent, 'p@x.com');
  assert.equal(s.els['unir-email-adicional'].textContent, 'a@y.com');

  s.state.logged = false;
  s.state.uid = null;
  s.emitWin('guifav-auth-change');
  await flush();

  assert.equal(s.els['unir-entrar'].hidden, false);
  assert.equal(s.els['unir-email-principal'].textContent, '');
  assert.equal(s.els['unir-email-adicional'].textContent, '');
  assert.equal(s.els['unir-outros-origem'].textContent, '');
  assert.equal(s.els['unir-outros-lista'].children.length, 0);
  assert.equal(s.els['unir-resumo-lista'].children.length, 0);
});

test('logout e troca de conta após sucesso ou erro terminal em /confirmar limpam emails e mensagem de sucesso', async () => {
  // 1) Sucesso -> refresh mesmo UID preserva sucesso -> logout limpa DOM e oculta sucesso.
  const sOk = setupUnir({ hash: '#t=TokOkLogout123', logged: true, uid: 'UidA' });
  await flush();
  sOk.els['unir-btn-confirmar'].dispatch('click');
  await flush();
  assert.equal(sOk.els['unir-sucesso'].hidden, false);
  assert.match(sOk.els['unir-sucesso-msg'].textContent, /p@x\.com/);

  // Mesmo UID não perde o painel de sucesso.
  sOk.emitWin('guifav-auth-change');
  await flush();
  assert.equal(sOk.els['unir-sucesso'].hidden, false);
  assert.match(sOk.els['unir-sucesso-msg'].textContent, /p@x\.com/);

  // Logout após sucesso limpa mensagem de sucesso e campos ocultos.
  sOk.state.logged = false;
  sOk.state.uid = null;
  sOk.emitWin('guifav-auth-change');
  await flush();
  assert.equal(sOk.els['unir-sucesso'].hidden, true);
  assert.equal(sOk.els['unir-erro'].hidden, false);
  assert.equal(sOk.els['unir-erro-titulo'].textContent, 'Sessão encerrada');
  assert.equal(sOk.els['unir-sucesso-msg'].textContent, '');
  assert.equal(sOk.els['unir-email-principal'].textContent, '');
  assert.equal(sOk.els['unir-email-adicional'].textContent, '');
  assert.equal(sOk.els['unir-outros-origem'].textContent, '');
  assert.equal(sOk.els['unir-outros-lista'].children.length, 0);
  assert.equal(sOk.els['unir-resumo-lista'].children.length, 0);

  // 2) Sucesso -> troca direta para UID B limpa sucesso e dados ocultos de A.
  const sSwitch = setupUnir({ hash: '#t=TokOkSwitch123', logged: true, uid: 'UidA' });
  await flush();
  sSwitch.els['unir-btn-confirmar'].dispatch('click');
  await flush();
  assert.equal(sSwitch.els['unir-sucesso'].hidden, false);

  sSwitch.state.uid = 'UidB';
  sSwitch.emitWin('guifav-auth-change');
  await flush();
  assert.equal(sSwitch.els['unir-sucesso'].hidden, true);
  assert.equal(sSwitch.els['unir-erro'].hidden, false);
  assert.equal(sSwitch.els['unir-erro-titulo'].textContent, 'Conta alterada');
  assert.equal(sSwitch.els['unir-sucesso-msg'].textContent, '');
  assert.equal(sSwitch.els['unir-email-principal'].textContent, '');
  assert.equal(sSwitch.els['unir-email-adicional'].textContent, '');

  // 3) Erro terminal em /confirmar -> logout limpa dados ocultos de revisão.
  const sTerm = setupUnir({
    hash: '#t=TokTermLogout123',
    logged: true,
    uid: 'UidA',
    fetchFn: async (url) => {
      if (url === PEDIDO_URL) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            principal: 'p@x.com',
            email: 'a@y.com',
            outros: ['a2@y.com'],
            resumo: { aulas: 1, salvos: 0, perfil: false },
          }),
        };
      }
      return { ok: false, status: 410, json: async () => ({ ok: false, codigo: 'pedido_expirado' }) };
    },
  });
  await flush();
  sTerm.els['unir-btn-confirmar'].dispatch('click');
  await flush();
  assert.equal(sTerm.els['unir-erro'].hidden, false);
  assert.equal(sTerm.els['unir-erro-titulo'].textContent, 'Link expirado ou já usado');

  sTerm.state.logged = false;
  sTerm.state.uid = null;
  sTerm.emitWin('guifav-auth-change');
  await flush();
  assert.equal(sTerm.els['unir-erro-titulo'].textContent, 'Sessão encerrada');
  assert.equal(sTerm.els['unir-email-principal'].textContent, '');
  assert.equal(sTerm.els['unir-email-adicional'].textContent, '');
  assert.equal(sTerm.els['unir-outros-origem'].textContent, '');
  assert.equal(sTerm.els['unir-outros-lista'].children.length, 0);
  assert.equal(sTerm.els['unir-resumo-lista'].children.length, 0);
});

const PEDIDO_OK = (principal: string): FetchResp => ({ ok: true, status: 200, json: async () => ({
  ok: true, principal, email: 'a@y.com', outros: [], resumo: { aulas: 0, salvos: 0, perfil: false },
}) });
const CONTA_MUDOU: FetchResp = { ok: false, status: 409, json: async () => ({
  ok: false, codigo: 'conta_mudou', erro: 'A conta deste login mudou. Recarregue a página e confira os dados antes de tentar de novo.',
}) };

test('#350: pedido e confirmação levam a conta lida antes do resumo', async () => {
  const s = setupUnir({ hash: '#t=TokConta1234567890', logged: true });
  await flush();
  s.els['unir-btn-confirmar'].dispatch('click');
  await flush();
  assert.equal(s.leituras.length, 1);
  assert.equal(s.leituras[0].method, 'GET');
  assert.equal(s.leituras[0].headers?.Authorization, 'Bearer jwt-p');
  assert.deepEqual(s.fetchCalls.map((c) => [c.url, c.init?.headers?.['x-conta-esperada']]), [[PEDIDO_URL, 'conta-p'], [CONFIRMAR_URL, 'conta-p']]);
  assert.ok(s.fetchCalls.every((c) => !c.init?.body?.includes('conta-p')));
});

test('#350: confirmação recusada relê a conta e o pedido e espera um novo clique', async () => {
  let atual = 'conta-1';
  const s = setupUnir({
    hash: '#t=TokConta1234567890', logged: true,
    contaFn: async () => { const conta = atual; return { ok: true, status: 200, json: async () => ({ ok: true, conta }) }; },
    fetchFn: async (url, init) => {
      if (init?.headers?.['x-conta-esperada'] !== atual) return CONTA_MUDOU;
      if (url === PEDIDO_URL) return PEDIDO_OK(atual === 'conta-1' ? 'antes@x.com' : 'depois@x.com');
      return { ok: true, status: 200, json: async () => ({ ok: true, principal: 'depois@x.com', adicionais: [] }) };
    },
  });
  await flush();
  assert.equal(s.els['unir-email-principal'].textContent, 'antes@x.com');
  atual = 'conta-2';
  s.els['unir-btn-confirmar'].dispatch('click');
  await flush();
  const confirmacoes = () => s.fetchCalls.filter((c) => c.url === CONFIRMAR_URL).map((c) => c.init?.headers?.['x-conta-esperada']);
  assert.deepEqual(confirmacoes(), ['conta-1'], 'não confirma sozinho');
  assert.equal(s.els['unir-revisar'].hidden, false);
  assert.equal(s.els['unir-email-principal'].textContent, 'depois@x.com');
  assert.equal(s.els['unir-confirmar-erro'].textContent, 'A conta deste login mudou e a união não foi feita. Confira os dados antes de tentar de novo.');
  assert.equal(s.els['unir-btn-confirmar'].disabled, false);
  assert.equal(s.els['unir-btn-confirmar'].textContent, 'Unir contas');

  s.els['unir-btn-confirmar'].dispatch('click');
  await flush();
  assert.deepEqual(confirmacoes(), ['conta-1', 'conta-2']);
  assert.equal(s.els['unir-sucesso'].hidden, false);
});

test('#350: sem a conta, ou com ela mudando entre a leitura e o pedido, a página oferece nova tentativa e guarda o pedido', async () => {
  for (const caso of ['sem conta', 'erro na leitura', 'mudou no caminho'] as const) {
    let falha = true;
    const s = setupUnir({
      hash: '#t=TokConta1234567890', logged: true,
      contaFn: async () => {
        if (falha && caso === 'erro na leitura') return { ok: false, status: 404, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ ok: true, conta: falha && caso === 'sem conta' ? '' : 'conta-p' }) };
      },
      fetchFn: async () => (falha ? CONTA_MUDOU : PEDIDO_OK('p@x.com')),
    });
    await flush();
    // No conflito, uma releitura automática; se a recusa se repete, para e espera a pessoa.
    assert.equal(s.fetchCalls.length, caso === 'mudou no caminho' ? 2 : 0, caso);
    assert.equal(s.els['unir-erro'].hidden, false, caso);
    assert.equal(s.els['unir-btn-tentar'].hidden, false, caso);
    // O endereço já foi limpo: mandar recarregar a página perderia o pedido.
    assert.doesNotMatch(s.els['unir-erro-msg'].textContent, /[Rr]ecarregue/, caso);
    falha = false;
    s.els['unir-btn-tentar'].dispatch('click');
    await flush();
    assert.equal(s.els['unir-revisar'].hidden, false, caso);
    assert.equal(JSON.parse(s.fetchCalls.at(-1)!.init!.body!).token, 'TokConta1234567890');
  }
});

test('#350: leitura da conta anterior que chega tarde não vai no pedido da conta seguinte', async () => {
  const soltar: Array<() => void> = [];
  const s = setupUnir({
    hash: '#t=TokConta1234567890', logged: true, uid: 'UidA', token: 'tok-A',
    contaFn: async (init) => {
      const conta = init?.headers?.Authorization === 'Bearer tok-A' ? 'conta-a' : 'conta-b';
      if (conta === 'conta-a') await new Promise<void>((r) => { soltar.push(r); });
      return { ok: true, status: 200, json: async () => ({ ok: true, conta }) };
    },
  });
  await flush();
  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();
  soltar[0]();
  await flush();
  s.els['unir-btn-confirmar'].dispatch('click');
  await flush();
  assert.deepEqual(s.fetchCalls.map((c) => c.init?.headers?.['x-conta-esperada']), ['conta-b', 'conta-b']);
});

test('#350: conta que muda entre a leitura e o pedido é relida sem clique, inclusive depois da confirmação recusada', async () => {
  for (const confirmar of [false, true]) {
    let atual = 'conta-1';
    let mudar = !confirmar;
    const s = setupUnir({
      hash: '#t=TokConta1234567890', logged: true,
      contaFn: async () => {
        const conta = atual;
        if (mudar) { mudar = false; atual = 'conta-3'; }
        return { ok: true, status: 200, json: async () => ({ ok: true, conta }) };
      },
      fetchFn: async (_url, init) => (init?.headers?.['x-conta-esperada'] !== atual ? CONTA_MUDOU : PEDIDO_OK(atual + '@x.com')),
    });
    await flush();
    if (confirmar) {
      atual = 'conta-2';
      mudar = true;
      s.els['unir-btn-confirmar'].dispatch('click');
      await flush();
    }
    assert.equal(s.els['unir-revisar'].hidden, false);
    assert.equal(s.els['unir-email-principal'].textContent, 'conta-3@x.com');
    assert.equal(s.els['unir-confirmar-erro'].textContent, confirmar ? 'A conta deste login mudou e a união não foi feita. Confira os dados antes de tentar de novo.' : '');
    assert.equal(s.fetchCalls.filter((c) => c.url === CONFIRMAR_URL).length, confirmar ? 1 : 0);
  }
});
