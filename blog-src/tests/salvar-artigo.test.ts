// Testes do /assets/salvar-artigo.js (issue #284, corte 3): botão "Salvar artigo" / "Salvo" nos posts do blog.
// Roda num contexto vm com DOM mínimo, window.guifavAuthGate falso e fetch interceptado, como conta.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SAVE_SRC = readFileSync(new URL('../../assets/salvar-artigo.js', import.meta.url), 'utf8');
const SALVOS_URL = 'https://insights.guifav.dev/conta/salvos';

class El {
  tag: string;
  attrs: Record<string, string> = {};
  hidden = false;
  disabled = false;
  textContent = '';
  handlers: Record<string, Array<(e: unknown) => void>> = {};
  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tag = tag;
    this.attrs = { ...attrs };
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
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise<void>((r) => setTimeout(r, 0));
};

type FetchCall = { url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } };
type FetchResp = { ok: boolean; status: number; json: () => Promise<unknown> };

interface SetupOpts {
  slug?: string;
  hasGate?: boolean;
  logged?: boolean;
  uid?: string | null;
  token?: string | null;
  savedSlugs?: string[];
  requireFn?: () => Promise<boolean>;
  fetchFn?: (url: string, init?: FetchCall['init']) => Promise<FetchResp>;
}

function setupSave(opts: SetupOpts = {}) {
  const slug = opts.slug ?? 'memoria-agentes-solucao-definitiva';
  const btn = new El('button', {
    id: 'guifav-save-article',
    'data-save-article': slug,
    'aria-pressed': 'false',
  });
  btn.textContent = 'Salvar artigo';
  const msg = new El('span', { id: 'guifav-save-status', class: 'post-save-msg' });
  msg.hidden = true;

  const els: Record<string, El> = {
    'guifav-save-article': btn,
    'guifav-save-status': msg,
  };

  const winHandlers: Record<string, Array<(e: unknown) => void>> = {};
  const timers: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
  let nextTimerId = 1;

  const state = {
    logged: opts.logged ?? false,
    uid: opts.uid ?? (opts.logged ? 'Uid1' : null),
    token: opts.token ?? 'jwt-valido',
    requireCalls: 0,
    saved: new Set<string>(opts.savedSlugs ?? []),
  };

  const fetchCalls: FetchCall[] = [];
  const defaultFetch = async (url: string, init?: FetchCall['init']): Promise<FetchResp> => {
    const method = init?.method ?? 'GET';
    if (url === SALVOS_URL && method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          salvos: [...state.saved].map((s) => ({
            slug: s,
            read: false,
            saved_at: '2026-12-10T04:00:00.000Z',
            updated_at: '2026-12-10T04:00:00.000Z',
          })),
        }),
      };
    }
    if (url === SALVOS_URL && method === 'PUT') {
      const b = JSON.parse(init?.body ?? '{}') as { slug?: string };
      if (b.slug) state.saved.add(b.slug);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          salvo: {
            slug: b.slug,
            read: false,
            saved_at: '2026-12-10T04:00:00.000Z',
            updated_at: '2026-12-10T04:00:00.000Z',
          },
        }),
      };
    }
    if (url.startsWith(SALVOS_URL + '?slug=') && method === 'DELETE') {
      const delSlug = decodeURIComponent(url.slice((SALVOS_URL + '?slug=').length));
      state.saved.delete(delSlug);
      return { ok: true, status: 200, json: async () => ({ ok: true, slug: delSlug }) };
    }
    return { ok: false, status: 500, json: async () => ({ ok: false, erro: 'erro' }) };
  };

  const makeGate = () => ({
    logged: () => state.logged,
    uid: () => (state.logged ? state.uid : null),
    idToken: async () => (state.logged ? state.token : null),
    ready: async () => state.logged,
    require: async () => {
      state.requireCalls += 1;
      if (opts.requireFn) return opts.requireFn();
      state.logged = true;
      state.uid = state.uid ?? 'Uid1';
      return true;
    },
  });

  const ctx: Record<string, unknown> = {
    document: {
      getElementById: (id: string) => els[id] ?? null,
    },
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      (winHandlers[type] ??= []).push(fn);
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => {
      const arr = winHandlers[type];
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    fetch: async (url: string, init?: FetchCall['init']) => {
      fetchCalls.push({ url, init });
      const res = await (opts.fetchFn ?? defaultFetch)(url, init);
      if ((init?.method ?? 'GET') !== 'GET' || !res.ok) return res;
      // O servidor devolve `conta` na leitura (#350); o teste que quer outro valor põe a chave na resposta.
      return { ...res, json: async () => ({ conta: 'conta-teste', ...(await res.json() as object) }) };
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
    JSON,
    Promise,
  };
  if (opts.hasGate !== false) ctx.guifavAuthGate = makeGate();
  ctx.window = ctx;

  vm.runInContext(SAVE_SRC, vm.createContext(ctx));

  return {
    btn,
    msg,
    state,
    fetchCalls,
    timers,
    emitWin: (type: string) => {
      for (const fn of [...(winHandlers[type] ?? [])]) fn({});
    },
    attachGateLater: () => {
      ctx.guifavAuthGate = makeGate();
      for (const fn of [...(winHandlers['guifav-auth-gate'] ?? [])]) fn({});
    },
  };
}

test('deslogado: não consulta API ao abrir; fechar popup mantém "Salvar artigo"; concluir login salva imediatamente', async () => {
  let ok = false;
  const s = setupSave({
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
  assert.equal(s.fetchCalls.length, 0);
  assert.equal(s.btn.textContent, 'Salvar artigo');
  assert.equal(s.btn.getAttribute('aria-pressed'), 'false');

  // Usuário fecha o popup de login: não chama API e mantém "Salvar artigo".
  s.btn.dispatch('click');
  await flush();
  assert.equal(s.state.requireCalls, 1);
  assert.equal(s.fetchCalls.length, 0);
  assert.equal(s.btn.disabled, false);
  assert.equal(s.btn.textContent, 'Salvar artigo');
  assert.equal(s.btn.getAttribute('aria-pressed'), 'false');
  assert.equal(s.msg.hidden, false);
  assert.match(s.msg.textContent, /não foi concluído/);

  // Usuário conclui o login: lê a conta, salva em seguida via PUT /conta/salvos e marca "Salvo".
  ok = true;
  s.btn.dispatch('click');
  await flush();
  assert.equal(s.state.requireCalls, 2);
  assert.deepEqual(s.fetchCalls.map((c) => c.init?.method), ['GET', 'PUT']);
  assert.equal(s.fetchCalls[1].url, SALVOS_URL);
  assert.deepEqual(JSON.parse(s.fetchCalls[1].init?.body ?? '{}'), { slug: 'memoria-agentes-solucao-definitiva' });
  assert.equal(s.fetchCalls[1].init?.headers?.['x-conta-esperada'], 'conta-teste');
  assert.equal(s.btn.textContent, 'Salvo');
  assert.equal(s.btn.getAttribute('aria-pressed'), 'true');
  assert.equal(s.btn.disabled, false);
  assert.equal(s.msg.hidden, true);
});

test('logado: carrega estado via GET uma vez, marca "Salvo" e alterna DELETE/PUT com loading desabilitado', async () => {
  let resolveMut!: (r: FetchResp) => void;
  let holdNext = false;
  const s = setupSave({
    logged: true,
    uid: 'UidAna',
    token: 'tok-ana',
    savedSlugs: ['memoria-agentes-solucao-definitiva'],
    fetchFn: async (url, init) => {
      const m = init?.method ?? 'GET';
      if (m === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            salvos: [{ slug: 'memoria-agentes-solucao-definitiva', read: false, saved_at: '2026-12-10T04:00:00.000Z', updated_at: '2026-12-10T04:00:00.000Z' }],
          }),
        };
      }
      if (holdNext) {
        holdNext = false;
        return new Promise<FetchResp>((r) => { resolveMut = r; });
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  await flush();
  assert.equal(s.fetchCalls.length, 1);
  assert.equal(s.fetchCalls[0].init?.method, 'GET');
  assert.equal(s.fetchCalls[0].init?.headers?.Authorization, 'Bearer tok-ana');
  assert.equal(s.btn.textContent, 'Salvo');
  assert.equal(s.btn.getAttribute('aria-pressed'), 'true');

  // Novo evento auth-change com mesmo uid não repete GET.
  s.emitWin('guifav-auth-change');
  await flush();
  assert.equal(s.fetchCalls.length, 1);

  // Clique para remover: trava o botão durante o DELETE e volta para "Salvar artigo".
  holdNext = true;
  s.btn.dispatch('click');
  await flush();
  assert.equal(s.btn.disabled, true);
  assert.equal(s.fetchCalls.length, 2);
  assert.equal(s.fetchCalls[1].init?.method, 'DELETE');
  assert.equal(s.fetchCalls[1].url, `${SALVOS_URL}?slug=memoria-agentes-solucao-definitiva`);

  // Segundo clique enquanto busy é ignorado.
  s.btn.dispatch('click');
  await flush();
  assert.equal(s.fetchCalls.length, 2);

  resolveMut({ ok: true, status: 200, json: async () => ({ ok: true, slug: 'memoria-agentes-solucao-definitiva' }) });
  await flush();
  assert.equal(s.btn.disabled, false);
  assert.equal(s.btn.textContent, 'Salvar artigo');
  assert.equal(s.btn.getAttribute('aria-pressed'), 'false');

  // Clique novamente salva via PUT.
  s.btn.dispatch('click');
  await flush();
  assert.equal(s.fetchCalls.length, 3);
  assert.equal(s.fetchCalls[2].init?.method, 'PUT');
  assert.equal(s.btn.textContent, 'Salvo');
  assert.equal(s.btn.getAttribute('aria-pressed'), 'true');
});

test('erro 409 (limite de 500 artigos) exibe mensagem da API sem marcar como Salvo', async () => {
  const s = setupSave({
    logged: true,
    uid: 'UidCheio',
    fetchFn: async (_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      }
      return {
        ok: false,
        status: 409,
        json: async () => ({ ok: false, erro: 'Limite de 500 artigos salvos atingido.' }),
      };
    },
  });
  await flush();
  assert.equal(s.btn.textContent, 'Salvar artigo');

  s.btn.dispatch('click');
  await flush();
  assert.equal(s.btn.textContent, 'Salvar artigo');
  assert.equal(s.btn.getAttribute('aria-pressed'), 'false');
  assert.equal(s.btn.disabled, false);
  assert.equal(s.msg.hidden, false);
  assert.equal(s.msg.textContent, 'Limite de 500 artigos salvos atingido.');
  assert.match(s.msg.attrs.class, /is-err/);
});

test('clique antes de auth.js chegar espera guifav-auth-gate; timeout sem gate avisa guifav.dev', async () => {
  // 1) Gate chega depois do clique: completa login e salva.
  const s1 = setupSave({ hasGate: false, logged: false });
  s1.btn.dispatch('click');
  assert.equal(s1.btn.disabled, true);
  s1.attachGateLater();
  await flush();
  assert.equal(s1.state.requireCalls, 1);
  assert.equal(s1.btn.textContent, 'Salvo');
  assert.equal(s1.btn.disabled, false);

  // 2) Gate nunca chega (ex.: prévia local): timeout avisa e reabilita botão.
  const s2 = setupSave({ hasGate: false });
  s2.btn.dispatch('click');
  const gateTimer = s2.timers.find((t) => t.ms === 10000);
  assert.ok(gateTimer);
  gateTimer!.fn();
  await flush();
  assert.equal(s2.btn.disabled, false);
  assert.equal(s2.msg.hidden, false);
  assert.match(s2.msg.textContent, /guifav\.dev/);
});

test('logout reseta botão para "Salvar artigo" e resposta atrasada de conta anterior é ignorada', async () => {
  let resolveSlowGet!: (r: FetchResp) => void;
  let calls = 0;
  const s = setupSave({
    logged: true,
    uid: 'UidA',
    fetchFn: async () => {
      calls += 1;
      if (calls === 1) return new Promise<FetchResp>((r) => { resolveSlowGet = r; });
      return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
    },
  });
  await flush();

  // Troca para UidB (que não tem o artigo salvo) antes do GET de UidA voltar.
  s.state.uid = 'UidB';
  s.emitWin('guifav-auth-change');
  await flush();
  assert.equal(s.btn.textContent, 'Salvar artigo');

  // Resposta atrasada de UidA dizia que estava salvo: deve ser descartada.
  resolveSlowGet({
    ok: true,
    status: 200,
    json: async () => ({
      salvos: [{ slug: 'memoria-agentes-solucao-definitiva', read: false, saved_at: '2026-12-10T04:00:00.000Z', updated_at: '2026-12-10T04:00:00.000Z' }],
    }),
  });
  await flush();
  assert.equal(s.btn.textContent, 'Salvar artigo');
  assert.equal(s.btn.getAttribute('aria-pressed'), 'false');

  // Salva em UidB e depois desloga -> volta para "Salvar artigo".
  s.btn.dispatch('click');
  await flush();
  assert.equal(s.btn.textContent, 'Salvo');

  s.state.logged = false;
  s.state.uid = null;
  s.emitWin('guifav-auth-change');
  await flush();
  assert.equal(s.btn.textContent, 'Salvar artigo');
  assert.equal(s.btn.getAttribute('aria-pressed'), 'false');
});

test('troca de conta A -> B durante DELETE ou PUT pendente descarta resposta de A e dispara GET de B', async () => {
  // 1) Troca A -> B durante DELETE pendente (A tinha salvo; B também tem salvo).
  let resolveDelA!: (r: FetchResp) => void;
  let bSaved = true;
  const s1 = setupSave({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    fetchFn: async (_url, init) => {
      const m = init?.method ?? 'GET';
      const auth = init?.headers?.Authorization ?? '';
      if (m === 'GET' && auth === 'Bearer tok-A') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            salvos: [{ slug: 'memoria-agentes-solucao-definitiva', read: false, saved_at: '2026-12-10T04:00:00.000Z', updated_at: '2026-12-10T04:00:00.000Z' }],
          }),
        };
      }
      if (m === 'DELETE' && auth === 'Bearer tok-A') {
        return new Promise<FetchResp>((r) => { resolveDelA = r; });
      }
      if (m === 'GET' && auth === 'Bearer tok-B') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            salvos: bSaved
              ? [{ slug: 'memoria-agentes-solucao-definitiva', read: false, saved_at: '2026-12-10T04:00:00.000Z', updated_at: '2026-12-10T04:00:00.000Z' }]
              : [],
          }),
        };
      }
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    },
  });
  await flush();
  assert.equal(s1.btn.textContent, 'Salvo');

  // Inicia DELETE na conta A.
  s1.btn.dispatch('click');
  await flush();
  assert.equal(s1.btn.disabled, true);
  assert.equal(s1.fetchCalls.filter((c) => c.init?.method === 'DELETE').length, 1);

  // Troca para conta B enquanto DELETE de A ainda está em andamento.
  s1.state.uid = 'UidB';
  s1.state.token = 'tok-B';
  s1.emitWin('guifav-auth-change');
  // Estado da conta A já é limpo imediatamente.
  assert.equal(s1.btn.textContent, 'Salvar artigo');
  assert.equal(s1.btn.getAttribute('aria-pressed'), 'false');

  // DELETE atrasado de A conclui: deve ser descartado e disparar GET para B imediatamente.
  resolveDelA({ ok: true, status: 200, json: async () => ({ ok: true, slug: 'memoria-agentes-solucao-definitiva' }) });
  await flush();
  assert.equal(s1.btn.disabled, false);
  const getB = s1.fetchCalls.filter((c) => (c.init?.method ?? 'GET') === 'GET' && c.init?.headers?.Authorization === 'Bearer tok-B');
  assert.equal(getB.length, 1, 'deve disparar GET /conta/salvos para conta B após reconciliação');
  assert.equal(s1.btn.textContent, 'Salvo', 'botão reflete o estado real da conta B');
  assert.equal(s1.btn.getAttribute('aria-pressed'), 'true');

  // 2) Troca A -> B durante PUT pendente (A estava salvando; B NÃO tem o artigo salvo).
  let resolvePutA!: (r: FetchResp) => void;
  bSaved = false;
  const s2 = setupSave({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    fetchFn: async (_url, init) => {
      const m = init?.method ?? 'GET';
      const auth = init?.headers?.Authorization ?? '';
      if (m === 'GET' && auth === 'Bearer tok-A') {
        return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      }
      if (m === 'PUT' && auth === 'Bearer tok-A') {
        return new Promise<FetchResp>((r) => { resolvePutA = r; });
      }
      if (m === 'GET' && auth === 'Bearer tok-B') {
        return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      }
      return { ok: false, status: 500, json: async () => ({ ok: false }) };
    },
  });
  await flush();
  assert.equal(s2.btn.textContent, 'Salvar artigo');

  s2.btn.dispatch('click');
  await flush();
  assert.equal(s2.btn.disabled, true);

  s2.state.uid = 'UidB';
  s2.state.token = 'tok-B';
  s2.emitWin('guifav-auth-change');

  // PUT atrasado de A retorna 200: NÃO pode marcar "Salvo" na conta B!
  resolvePutA({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, salvo: { slug: 'memoria-agentes-solucao-definitiva', read: false } }),
  });
  await flush();
  assert.equal(s2.btn.disabled, false);
  const getB2 = s2.fetchCalls.filter((c) => (c.init?.method ?? 'GET') === 'GET' && c.init?.headers?.Authorization === 'Bearer tok-B');
  assert.equal(getB2.length, 1);
  assert.equal(s2.btn.textContent, 'Salvar artigo');
  assert.equal(s2.btn.getAttribute('aria-pressed'), 'false');
});

test('logout durante PUT ou DELETE pendente reseta botão imediatamente e descarta resposta atrasada', async () => {
  // 1) Logout durante PUT pendente.
  let resolvePut!: (r: FetchResp) => void;
  const sPut = setupSave({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    fetchFn: async (_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') return { ok: true, status: 200, json: async () => ({ salvos: [] }) };
      return new Promise<FetchResp>((r) => { resolvePut = r; });
    },
  });
  await flush();

  sPut.btn.dispatch('click');
  await flush();
  assert.equal(sPut.btn.disabled, true);

  // Logout acontece antes do PUT responder.
  sPut.state.logged = false;
  sPut.state.uid = null;
  sPut.emitWin('guifav-auth-change');
  assert.equal(sPut.btn.textContent, 'Salvar artigo');
  assert.equal(sPut.btn.getAttribute('aria-pressed'), 'false');

  // Resposta atrasada 200 do PUT não pode marcar "Salvo" para visitante deslogado.
  resolvePut({ ok: true, status: 200, json: async () => ({ ok: true }) });
  await flush();
  assert.equal(sPut.btn.disabled, false);
  assert.equal(sPut.btn.textContent, 'Salvar artigo');
  assert.equal(sPut.btn.getAttribute('aria-pressed'), 'false');

  // 2) Logout durante DELETE pendente (com erro atrasado 500 que não pode sujar tela deslogada).
  let resolveDel!: (r: FetchResp) => void;
  const sDel = setupSave({
    logged: true,
    uid: 'UidA',
    token: 'tok-A',
    fetchFn: async (_url, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            salvos: [{ slug: 'memoria-agentes-solucao-definitiva', read: false, saved_at: '2026-12-10T04:00:00.000Z', updated_at: '2026-12-10T04:00:00.000Z' }],
          }),
        };
      }
      return new Promise<FetchResp>((r) => { resolveDel = r; });
    },
  });
  await flush();
  assert.equal(sDel.btn.textContent, 'Salvo');

  sDel.btn.dispatch('click');
  await flush();
  assert.equal(sDel.btn.disabled, true);

  sDel.state.logged = false;
  sDel.state.uid = null;
  sDel.emitWin('guifav-auth-change');
  assert.equal(sDel.btn.textContent, 'Salvar artigo');
  assert.equal(sDel.btn.getAttribute('aria-pressed'), 'false');

  resolveDel({ ok: false, status: 500, json: async () => ({ ok: false, erro: 'Falha' }) });
  await flush();
  assert.equal(sDel.btn.disabled, false);
  assert.equal(sDel.btn.textContent, 'Salvar artigo');
  assert.equal(sDel.btn.getAttribute('aria-pressed'), 'false');
  assert.equal(sDel.msg.hidden, true, 'erro atrasado após logout não deve aparecer na tela deslogada');
});

const SLUG = 'memoria-agentes-solucao-definitiva';
const lista = (conta: unknown, salvo: boolean): FetchResp => ({ ok: true, status: 200, json: async () => ({ conta, salvos: salvo ? [{ slug: SLUG }] : [] }) });
const CONTA_MUDOU: FetchResp = { ok: false, status: 409, json: async () => ({ ok: false, codigo: 'conta_mudou', erro: 'do servidor' }) };

test('#350: salvar e remover levam a conta lida; clique com a leitura pendente espera por ela', async () => {
  let soltar!: () => void;
  const s = setupSave({ logged: true, fetchFn: async (_url, init) => {
    if (init?.method !== 'GET') return { ok: true, status: 200, json: async () => ({ ok: true }) };
    await new Promise<void>((r) => { const antes = soltar; soltar = () => { antes?.(); r(); }; });
    return lista('conta-1', false);
  } });
  await flush();
  s.btn.dispatch('click');
  await flush();
  assert.ok(s.fetchCalls.every((c) => c.init?.method === 'GET'), 'sem a conta, nada é gravado');
  soltar();
  await flush();
  s.btn.dispatch('click');
  await flush();
  const gravacoes = s.fetchCalls.filter((c) => c.init?.method !== 'GET');
  assert.deepEqual(gravacoes.map((c) => [c.init?.method, c.init?.headers?.['x-conta-esperada']]), [['PUT', 'conta-1'], ['DELETE', 'conta-1']]);
  assert.ok(s.fetchCalls.every((c) => !c.url.includes('conta-1') && !(c.init?.body ?? '').includes('conta-1')));
});

test('#350: conta mudou: não repete a gravação, mostra o estado da conta atual e só então libera o botão', async () => {
  for (const [antes, depois, metodo] of [[false, true, 'PUT'], [true, false, 'DELETE']] as const) {
    let atual = 'conta-1';
    let segurar = false;
    let soltar!: () => void;
    const s = setupSave({ logged: true, fetchFn: async (_url, init) => {
      if (init?.method !== 'GET') return init?.headers?.['x-conta-esperada'] === atual ? { ok: true, status: 200, json: async () => ({ ok: true }) } : CONTA_MUDOU;
      if (segurar) await new Promise<void>((r) => { soltar = r; });
      return lista(atual, atual === 'conta-1' ? antes : depois);
    } });
    await flush();
    atual = 'conta-2';
    segurar = true;
    s.btn.dispatch('click');
    await flush();
    assert.equal(s.btn.disabled, true);
    soltar();
    await flush();
    assert.deepEqual(s.fetchCalls.map((c) => c.init?.method), ['GET', metodo, 'GET']);
    assert.equal(s.btn.textContent, depois ? 'Salvo' : 'Salvar artigo');
    assert.equal(s.btn.disabled, false);
    assert.equal(s.msg.textContent, 'A conta deste login mudou e a alteração não foi salva. Confira os dados antes de tentar de novo.');
    s.btn.dispatch('click');
    await flush();
    assert.equal(s.fetchCalls.at(-1)?.init?.headers?.['x-conta-esperada'], 'conta-2');
    assert.equal(s.btn.textContent, depois ? 'Salvar artigo' : 'Salvo');
  }
});

test('#350: leitura sem a conta ou sessão vencida não grava e avisa', async () => {
  for (const [leitura, aviso] of [
    [lista(undefined, true), 'Não foi possível salvar agora. Tente novamente.'],
    [{ ok: false, status: 401, json: async () => ({}) }, 'Sua sessão expirou. Entre novamente.'],
  ] as Array<[FetchResp, string]>) {
    const s = setupSave({ logged: true, fetchFn: async () => leitura });
    await flush();
    assert.equal(s.btn.textContent, 'Salvar artigo');
    s.btn.dispatch('click');
    await flush();
    assert.deepEqual(s.fetchCalls.map((c) => c.init?.method), ['GET', 'GET']);
    assert.equal(s.msg.textContent, aviso);
    assert.equal(s.btn.disabled, false);
  }
});

test('#350: leitura da conta anterior que chega tarde não vai na gravação da conta seguinte', async () => {
  let soltarA!: () => void;
  const s = setupSave({ logged: true, uid: 'UidA', token: 'tok-A', fetchFn: async (_url, init) => {
    if (init?.method !== 'GET') return { ok: true, status: 200, json: async () => ({ ok: true }) };
    if (init?.headers?.Authorization === 'Bearer tok-A') {
      await new Promise<void>((r) => { soltarA = r; });
      return lista('conta-a', false);
    }
    return lista('conta-b', false);
  } });
  await flush();
  s.state.uid = 'UidB';
  s.state.token = 'tok-B';
  s.emitWin('guifav-auth-change');
  await flush();
  soltarA();
  await flush();
  s.btn.dispatch('click');
  await flush();
  assert.equal(s.fetchCalls.at(-1)?.init?.method, 'PUT');
  assert.equal(s.fetchCalls.at(-1)?.init?.headers?.['x-conta-esperada'], 'conta-b');
});

test('#350: sair e voltar com o mesmo login durante a leitura descarta o salvamento pedido antes', async () => {
  const soltar: Array<() => void> = [];
  const s = setupSave({ logged: true, fetchFn: async (_url, init) => {
    if (init?.method !== 'GET') return { ok: true, status: 200, json: async () => ({ ok: true }) };
    await new Promise<void>((r) => { soltar.push(r); });
    return lista('conta-1', false);
  } });
  await flush();
  s.btn.dispatch('click');
  await flush();
  s.state.logged = false;
  s.emitWin('guifav-auth-change');
  s.state.logged = true;
  s.emitWin('guifav-auth-change');
  for (let i = 0; i < 3; i++) { soltar.splice(0).forEach((r) => r()); await flush(); }
  assert.ok(s.fetchCalls.every((c) => c.init?.method === 'GET'));
  assert.equal(s.btn.disabled, false);
  assert.equal(s.msg.textContent, '');
});
