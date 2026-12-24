// Testes do /assets/curso.js (página de aula dos cursos em vídeo, issue #221).
// O script roda num contexto vm com um DOM falso mínimo, relógio e temporizadores controlados e um gatilho de login falso.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../../assets/curso.js', import.meta.url), 'utf8');
const NOW = Date.UTC(2026, 10, 29, 15, 0, 0);
const VIDEO = 'vAB59XLDCe0';
const PDF = 'https://arxiv.org/pdf/1706.03762';

type Handler = (e: FakeEvent) => void;
interface FakeEvent { type: string; preventDefault: () => void; defaultPrevented: boolean }

class El {
  tag: string;
  attrs: Record<string, string> = {};
  children: El[] = [];
  parent: El | null = null;
  hidden = false;
  textContent = '';
  handlers: Record<string, Handler[]> = {};
  scrolled = 0;
  contentWindow: { postMessage: (m: string, o: string) => void } | null = null;
  constructor(tag: string) { this.tag = tag; }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v); }
  getAttribute(k: string) { return k in this.attrs ? this.attrs[k] : null; }
  removeAttribute(k: string) { delete this.attrs[k]; }
  hasAttribute(k: string) { return k in this.attrs; }
  appendChild(c: El) { c.parent = this; this.children.push(c); return c; }
  removeChild(c: El) { this.children = this.children.filter((x) => x !== c); c.parent = null; return c; }
  get firstChild() { return this.children[0] ?? null; }
  addEventListener(t: string, fn: Handler) { (this.handlers[t] ??= []).push(fn); }
  scrollIntoView() { this.scrolled += 1; }
  all(): El[] { return [this, ...this.children.flatMap((c) => c.all())]; }
  querySelector(sel: string) { return this.all().slice(1).find((e) => matches(e, sel)) ?? null; }
  fire(type: string, extra: Record<string, unknown> = {}): FakeEvent {
    const ev: FakeEvent = { type, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
    for (const fn of this.handlers[type] ?? []) fn(ev);
    return ev;
  }
}

function matches(e: El, sel: string): boolean {
  if (sel === 'button') return e.tag === 'button';
  if (sel === 'iframe') return e.tag === 'iframe';
  if (sel === '[data-aula-capitulo]') return 'data-aula-capitulo' in e.attrs;
  if (sel === 'a[data-aula-material]') return e.tag === 'a' && 'data-aula-material' in e.attrs;
  if (sel === 'a[data-aula-num]') return e.tag === 'a' && 'data-aula-num' in e.attrs;
  if (sel === '.sr-assistida') return (e.attrs.class ?? '').split(' ').includes('sr-assistida');
  if (sel === 'details.aula-lista') return e.tag === 'details' && (e.attrs.class ?? '').split(' ').includes('aula-lista');
  throw new Error(`seletor não suportado no teste: ${sel}`);
}

class Storage {
  m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
}

async function flush() {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

interface Opts {
  gate?: 'present' | 'late' | 'none';
  logged?: boolean;
  requireResult?: boolean | 'pending' | 'throw';
  video?: string;
  mobile?: boolean;
  loginMark?: unknown;
  noPlayer?: boolean;
  /** Abertura do curso (30/11): capa estática #curso-capa no lugar do player (use com noPlayer). */
  capa?: { curso?: string };
  materialHref?: string;
  /** Progresso (#221, parte 2): data-curso e data-aula no player, 30 aulas na lista, badge e contador. */
  progress?: { curso?: string; aula?: string };
  /** Aviso de certificado (#305) na abertura do curso. */
  certificado?: boolean;
  uid?: string | null;
  /** Respostas do fetch por método (padrão: GET 200 {inscrito:false, aulas:[]}, POST 204). */
  responses?: Partial<Record<'GET' | 'POST', Array<FakeRes | 'reject' | 'pending'>>>;
  token?: string | null;
  tokenFn?: () => Promise<string>;
}

interface FakeRes { status: number; body?: unknown; jsonPending?: boolean }
interface FetchCall { url: string; method: string; auth: string | null; body: string | null; ctype: string | null; conta: string | null }

const PAGE = '/cursos/sutskever-30/14-transformer/';

function setup(opts: Opts = {}) {
  const posts: Array<[string, string]> = [];
  const body = new El('body');
  const player = new El('div');
  if (!opts.noPlayer) body.appendChild(player);
  if (opts.capa) {
    const capa = body.appendChild(new El('div'));
    capa.setAttribute('id', 'curso-capa');
    capa.setAttribute('data-curso', opts.capa.curso ?? 'sutskever-30');
  }
  const vid = opts.video ?? VIDEO;
  player.setAttribute('id', 'aula-player');
  player.setAttribute('data-video', vid);
  player.setAttribute('data-titulo', 'Aula 14: Transformer');
  const initialIframe = player.appendChild(new El('iframe'));
  initialIframe.setAttribute('src', `https://www.youtube-nocookie.com/embed/${vid}?rel=0&enablejsapi=1&origin=https%3A%2F%2Fguifav.dev`);
  initialIframe.setAttribute('title', 'Aula 14: Transformer');
  initialIframe.contentWindow = { postMessage: (m: string, o: string) => void posts.push([m, o]) };
  const status = body.appendChild(new El('p'));
  status.setAttribute('id', 'aula-status');
  status.hidden = true;
  const hint = body.appendChild(new El('p'));
  hint.setAttribute('id', 'aula-login');
  const cap = body.appendChild(new El('button'));
  cap.setAttribute('data-aula-capitulo', '');
  cap.setAttribute('data-t', '754');
  const cap0 = body.appendChild(new El('button'));
  cap0.setAttribute('data-aula-capitulo', '');
  cap0.setAttribute('data-t', '0');
  const mat = body.appendChild(new El('a'));
  mat.setAttribute('data-aula-material', '');
  mat.setAttribute('href', opts.materialHref ?? PDF);
  mat.setAttribute('target', '_blank');
  const list = body.appendChild(new El('details'));
  list.setAttribute('class', 'aula-lista');
  list.setAttribute('open', '');
  const eps: El[] = [];
  let badge: El | null = null;
  let counter: El | null = null;
  if (opts.progress) {
    player.setAttribute('data-curso', opts.progress.curso ?? 'sutskever-30');
    player.setAttribute('data-aula', opts.progress.aula ?? '14');
    for (let n = 1; n <= 30; n++) {
      const a = list.appendChild(new El('a'));
      a.setAttribute('class', 'ep');
      a.setAttribute('data-aula-num', String(n));
      eps.push(a);
    }
    badge = body.appendChild(new El('span'));
    badge.setAttribute('id', 'aula-assistida');
    badge.hidden = true;
    counter = body.appendChild(new El('p'));
    counter.setAttribute('id', 'curso-progresso');
    counter.hidden = true;
  }
  const cert = new El('div');
  cert.setAttribute('id', 'curso-certificado');
  cert.hidden = true;
  if (opts.certificado) body.appendChild(cert);
  const fetches: FetchCall[] = [];
  const queues: Record<string, Array<FakeRes | 'reject' | 'pending'>> = { GET: [...(opts.responses?.GET ?? [])], POST: [...(opts.responses?.POST ?? [])] };
  let currentUid: string | null = opts.uid === undefined ? 'UidCurso123' : opts.uid;
  const pendingFetch: Array<(r: FakeRes) => void> = [];
  const pendingJson: Array<() => void> = [];

  const byId = (id: string) => body.all().find((e) => e.attrs.id === id) ?? null;
  const winHandlers: Record<string, Array<() => void>> = {};
  const assigns: string[] = [];
  const requireCalls: number[] = [];
  let resolvePending: (v: boolean) => void = () => {};
  let isLogged = Boolean(opts.logged);
  let currentNow = NOW;
  const timers: Array<{ fn: () => void; at: number; id: number }> = [];
  let timerSeq = 0;
  const local = new Storage();
  if (opts.loginMark !== undefined) local.setItem('heating-login-v1', JSON.stringify(opts.loginMark));

  const gate = {
    uid: () => (isLogged ? currentUid : null),
    idToken: () => opts.tokenFn?.() ?? Promise.resolve(isLogged ? (opts.token === undefined ? 'jwt.token' : opts.token) : null),
    logged: () => isLogged,
    require: () => {
      requireCalls.push(1);
      if (opts.requireResult === 'pending') return new Promise<boolean>((r) => { resolvePending = r; });
      if (opts.requireResult === 'throw') return Promise.reject(new Error('x'));
      const ok = opts.requireResult ?? true;
      if (ok) isLogged = true;
      return Promise.resolve(ok);
    },
  };

  const ctx: Record<string, unknown> = {
    document: {
      getElementById: byId,
      querySelectorAll: (sel: string) => body.all().filter((e) => matches(e, sel)),
      querySelector: (sel: string) => body.all().find((e) => matches(e, sel)) ?? null,
      createElement: (t: string) => {
        const e = new El(t);
        if (t === 'iframe') e.contentWindow = { postMessage: (m: string, o: string) => void posts.push([m, o]) };
        return e;
      },
    },
    fetch: (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      fetches.push({ url, method: init.method, auth: init.headers.Authorization ?? null, body: init.body ?? null, ctype: init.headers['Content-Type'] ?? null, conta: init.headers['x-conta-esperada'] ?? null });
      const q = queues[init.method] ?? [];
      const r = q.length ? q.shift()! : (init.method === 'GET' ? { status: 200, body: { inscrito: false, aulas: [] } } : { status: 204 });
      if (r === 'reject') return Promise.reject(new Error('rede'));
      // O servidor devolve `conta` nas leituras (#350); o teste que quer outro valor põe a chave no corpo.
      const corpo = (x: FakeRes) => (init.method === 'GET' && x.status === 200 && x.body && typeof x.body === 'object' ? { conta: 'conta-teste', ...x.body } : x.body);
      const toRes = (x: FakeRes) => ({ status: x.status, ok: x.status >= 200 && x.status < 300,
        json: () => (x.jsonPending ? new Promise((res) => pendingJson.push(() => res(corpo(x)))) : Promise.resolve(corpo(x))) });
      if (r === 'pending') return new Promise((res) => pendingFetch.push((x) => res(toRes(x))));
      return Promise.resolve(toRes(r));
    },
    localStorage: local,
    location: { assign: (u: string) => assigns.push(u), pathname: PAGE, origin: 'https://guifav.dev' },
    matchMedia: (q: string) => ({ matches: Boolean(opts.mobile) && q === '(max-width: 900px)' }),
    addEventListener: (t: string, fn: () => void) => { (winHandlers[t] ??= []).push(fn); },
    removeEventListener: (t: string, fn: () => void) => { winHandlers[t] = (winHandlers[t] ?? []).filter((h) => h !== fn); },
    setTimeout: (fn: () => void, ms: number) => { timerSeq += 1; timers.push({ fn, at: currentNow + ms, id: timerSeq }); return timerSeq; },
    clearTimeout: (id: number) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    Date: { now: () => currentNow },
    JSON,
    Promise,
    Math,
    Number,
    Boolean,
    Array,
    isFinite,
    encodeURIComponent,
  };
  ctx.window = ctx;
  if ((opts.gate ?? 'present') === 'present') ctx.guifavAuthGate = gate;
  vm.runInContext(SRC, vm.createContext(ctx));

  return {
    player, initialIframe, status, hint, cap, cap0, mat, list, assigns, requireCalls,
    setLogged: (v: boolean) => { isLogged = v; },
    resolvePending: (v: boolean) => resolvePending(v),
    arriveGate: () => {
      ctx.guifavAuthGate = gate;
      for (const fn of [...(winHandlers['guifav-auth-gate'] ?? [])]) fn();
    },
    authChange: () => { for (const fn of [...(winHandlers['guifav-auth-change'] ?? [])]) fn(); },
    gateListeners: () => (winHandlers['guifav-auth-gate'] ?? []).length,
    pendingTimers: () => timers.length,
    advance: (ms: number) => {
      currentNow += ms;
      for (const t of timers.splice(0)) {
        if (t.at <= currentNow) t.fn(); else timers.push(t);
      }
    },
    iframe: () => player.children.find((c) => c.tag === 'iframe') ?? null,
    eps, fetches, posts,
    cert,
    badge: () => badge!,
    counter: () => counter!,
    setUid: (u: string | null) => { currentUid = u; },
    resolveFetch: (r: FakeRes) => pendingFetch.shift()!(r),
    resolveJson: () => pendingJson.shift()!(),
    messageListeners: () => (winHandlers.message ?? []).length,
    /** Mensagem do player (por padrão, do iframe atual e da origem do youtube-nocookie). */
    msg: (data: unknown, o: { origin?: string; source?: unknown } = {}) => {
      const f = player.children.find((c) => c.tag === 'iframe');
      const ev = { origin: o.origin ?? 'https://www.youtube-nocookie.com', source: 'source' in o ? o.source : f?.contentWindow, data };
      for (const fn of [...(winHandlers.message ?? [])]) (fn as unknown as (e: unknown) => void)(ev);
    },
  };
}

test('player aberto (3A): iframe youtube-nocookie já vem na página; capítulos trocam o tempo sem pedir login', async () => {
  const s = setup({ logged: false });
  assert.ok(s.iframe());
  assert.equal(s.iframe()!.attrs.src, `https://www.youtube-nocookie.com/embed/${VIDEO}?rel=0&enablejsapi=1&origin=https%3A%2F%2Fguifav.dev`);
  assert.equal(s.hint.hidden, false);

  s.cap.fire('click');
  assert.equal(s.iframe()!.attrs.src, `https://www.youtube-nocookie.com/embed/${VIDEO}?autoplay=1&rel=0&start=754`);
  assert.equal(s.iframe()!.attrs.title, 'Aula 14: Transformer');
  assert.equal(s.iframe()!.attrs.referrerpolicy, 'strict-origin-when-cross-origin');
  assert.ok('allowfullscreen' in s.iframe()!.attrs);
  assert.equal(s.player.scrolled, 1);
  assert.deepEqual(s.requireCalls, [], 'capítulo não pede login');

  s.cap0.fire('click');
  assert.equal(s.iframe()!.attrs.src, `https://www.youtube-nocookie.com/embed/${VIDEO}?autoplay=1&rel=0`);
  assert.equal(s.player.children.length, 1, 'troca o iframe, não empilha');

  const on = setup({ logged: true });
  assert.equal(on.hint.hidden, true, 'logado não vê a dica do login');
});

test('material: logado abre como link normal (sem preventDefault); sem conta, segura o clique e abre nesta aba só depois do login', async () => {
  const s = setup({ logged: true });
  const ev = s.mat.fire('click');
  assert.equal(ev.defaultPrevented, false);
  assert.deepEqual(s.assigns, []);

  const out = setup({ requireResult: true });
  const ev2 = out.mat.fire('click');
  assert.equal(ev2.defaultPrevented, true);
  assert.equal(out.status.hidden, false);
  assert.equal(out.status.textContent, 'Abrindo o login...');
  assert.deepEqual(out.assigns, []);
  await flush();
  assert.deepEqual(out.assigns, [PDF]);
  assert.equal(out.status.hidden, true);
  assert.equal(out.hint.hidden, true);

  for (const r of [false, 'throw'] as const) {
    const no = setup({ requireResult: r });
    const ev3 = no.mat.fire('click');
    assert.equal(ev3.defaultPrevented, true);
    await flush();
    assert.deepEqual(no.assigns, [], String(r));
    assert.equal(no.status.textContent, 'O login não foi concluído. Tente de novo.');
    assert.equal(no.status.hidden, false);
  }
});

test('material com href fora de https não navega', async () => {
  const s = setup({ requireResult: true, materialHref: 'javascript:alert(1)' });
  assert.equal(s.mat.getAttribute('data-aula-href'), null, 'endereço fora de https não vira endereço real');
  const ev = s.mat.fire('click');
  assert.equal(ev.defaultPrevented, true);
  await flush();
  assert.deepEqual(s.assigns, []);
  assert.deepEqual(s.requireCalls, []);
  const meio = s.mat.fire('auxclick', { button: 1 });
  assert.equal(meio.defaultPrevented, true);
  await flush();
  assert.deepEqual(s.assigns, [], 'clique do meio também não navega');
  assert.deepEqual(s.requireCalls, [], 'nem pede login para um link inválido');
});

test('cliques repetidos no material com o login aberto não abrem outro pedido', async () => {
  const s = setup({ requireResult: 'pending' });
  s.mat.fire('click');
  s.mat.fire('click');
  assert.equal(s.requireCalls.length, 1);
  s.resolvePending(true);
  await flush();
  assert.deepEqual(s.assigns, [PDF]);
});

test('link do material: sem conta o href é esta página (clique do meio, menu e copiar link não levam ao arquivo); com conta, o arquivo', () => {
  const out = setup();
  assert.equal(out.mat.getAttribute('href'), PAGE);
  assert.equal(out.mat.getAttribute('data-aula-href'), PDF);
  const on = setup({ logged: true });
  assert.equal(on.mat.getAttribute('href'), PDF);
});

test('clique do meio no material: sem conta, segura e pede o login (abre nesta aba depois); logado ou outro botão, não interfere', async () => {
  const out = setup({ requireResult: true });
  const ev = out.mat.fire('auxclick', { button: 1 });
  assert.equal(ev.defaultPrevented, true);
  assert.equal(out.requireCalls.length, 1);
  await flush();
  assert.deepEqual(out.assigns, [PDF]);

  const right = setup({ requireResult: true });
  const ev2 = right.mat.fire('auxclick', { button: 2 });
  assert.equal(ev2.defaultPrevented, false);
  assert.equal(right.requireCalls.length, 0);

  const on = setup({ logged: true });
  const ev3 = on.mat.fire('auxclick', { button: 1 });
  assert.equal(ev3.defaultPrevented, false);
  assert.equal(on.requireCalls.length, 0);
});

test('login por outro caminho depois de uma tentativa que falhou: o aviso de falha some', async () => {
  const s = setup({ requireResult: false });
  s.mat.fire('click');
  await flush();
  assert.equal(s.status.textContent, 'O login não foi concluído. Tente de novo.');
  s.setLogged(true);
  s.authChange();
  assert.equal(s.status.textContent, '');
  assert.equal(s.status.hidden, true);
});

test('login e saída nesta aba (guifav-auth-change): a dica e o link do material acompanham', () => {
  const s = setup();
  assert.equal(s.hint.hidden, false);
  s.setLogged(true);
  s.authChange();
  assert.equal(s.hint.hidden, true);
  assert.equal(s.mat.getAttribute('href'), PDF);
  s.setLogged(false);
  s.authChange();
  assert.equal(s.hint.hidden, false);
  assert.equal(s.mat.getAttribute('href'), PAGE);
});

test('gatilho tardio: o prazo de 10 s vale só para ele chegar; o popup pode levar mais e o ouvinte sai', async () => {
  const s = setup({ gate: 'late', requireResult: 'pending' });
  s.mat.fire('click');
  await flush();
  s.advance(2000);
  s.arriveGate();
  assert.equal(s.gateListeners(), 1, 'sobra só o ouvinte permanente da dica e do link');
  assert.equal(s.pendingTimers(), 0, 'prazo cancelado');
  s.advance(10000);
  await flush();
  assert.equal(s.status.textContent, 'Abrindo o login...');
  s.setLogged(true);
  s.resolvePending(true);
  await flush();
  assert.deepEqual(s.assigns, [PDF], 'login demorado ainda abre o material');
});

test('gatilho que chega depois (auth.js tardio): o clique no material espera guifav-auth-gate; sem ele em 10 s, nada abre', async () => {
  const late = setup({ gate: 'late', requireResult: true });
  late.mat.fire('click');
  await flush();
  assert.deepEqual(late.assigns, []);
  late.arriveGate();
  await flush();
  assert.deepEqual(late.assigns, [PDF]);
  assert.equal(late.requireCalls.length, 1);

  const none = setup({ gate: 'none' });
  none.mat.fire('click');
  none.advance(9999);
  await flush();
  assert.equal(none.status.textContent, 'Abrindo o login...');
  none.advance(1);
  await flush();
  assert.deepEqual(none.assigns, []);
  assert.equal(none.status.textContent, 'O login não foi concluído. Tente de novo.');
});

test('id de vídeo inválido ou página sem player: o script não faz nada', async () => {
  const bad = setup({ video: 'x"><script>', logged: true });
  bad.cap.fire('click');
  assert.equal(bad.iframe(), bad.initialIframe, 'id inválido não troca o iframe');
  const none = setup({ noPlayer: true, logged: true });
  assert.equal(none.list.hasAttribute('open'), true);
});

test('abertura com capa: logado, lê o progresso e marca a lista e o contador; sem vídeo, inscrição, ouvinte nem reescrita de material', async () => {
  const s = setup({ noPlayer: true, capa: {}, logged: true, progress: {}, responses: { GET: [{ status: 200, body: { inscrito: true, aulas: [1, 2, 5] } }] } });
  await flush();
  assert.deepEqual(s.fetches.map((f) => [f.method, f.url, f.auth]), [['GET', `${PURL}?curso=sutskever-30`, 'Bearer jwt.token']]);
  assert.deepEqual(s.eps.filter((e) => e.attrs.class.split(' ').includes('assistida')).map((e) => e.attrs['data-aula-num']), ['1', '2', '5']);
  assert.equal(s.counter().hidden, false);
  assert.equal(s.counter().textContent, '3 de 30 aulas assistidas');
  assert.equal(s.badge().hidden, true, 'a abertura não tem aula aberta');
  assert.equal(s.messageListeners(), 0, 'sem player, nada de ouvir o YouTube');
  s.cap.fire('click');
  await flush();
  assert.equal(s.fetches.filter((f) => f.method === 'POST').length, 0, 'a abertura não inscreve');
  assert.deepEqual(s.requireCalls, []);

  // Guarda P3 (#238): sem player na abertura, nenhum link com data-aula-material é reescrito nem interceptado.
  const out = setup({ noPlayer: true, capa: {}, logged: false, progress: {} });
  assert.equal(out.mat.getAttribute('href'), PDF);
  assert.equal(out.mat.getAttribute('data-aula-href'), null);
});

test('abertura com capa: sem conta nada é lido, o login lê; data-curso inválido não lê nada', async () => {
  const s = setup({ noPlayer: true, capa: {}, progress: {}, responses: { GET: [{ status: 200, body: { inscrito: true, aulas: [4] } }] } });
  await flush();
  assert.equal(s.fetches.length, 0);
  s.setLogged(true);
  s.authChange();
  await flush();
  assert.equal(s.fetches.length, 1);
  assert.equal(s.counter().textContent, '1 de 30 aulas assistidas');
  for (const curso of ['Sutskever 30', '', '-x']) {
    const bad = setup({ noPlayer: true, capa: { curso }, logged: true, progress: {} });
    await flush();
    assert.equal(bad.fetches.length, 0, curso);
  }
});

test('dica do login: some com a marca de login válida do auth.js; marca vencida, futura ou quebrada mantém a dica', () => {
  assert.equal(setup({ loginMark: { t: NOW - 1000 } }).hint.hidden, true);
  for (const m of [{ t: NOW - 366 * 24 * 3600 * 1000 }, { t: NOW + 60000 }, { t: 'x' }, null]) {
    assert.equal(setup({ loginMark: m }).hint.hidden, false, JSON.stringify(m));
  }
});

test('lista das aulas: fica aberta no desktop e fecha no celular', () => {
  assert.equal(setup({ logged: true }).list.hasAttribute('open'), true);
  assert.equal(setup({ logged: true, mobile: true }).list.hasAttribute('open'), false);
});


// ---- Progresso (#221, parte 2: decisões 1A, 2A e 4B) ----

const PURL = 'https://insights.guifav.dev/curso/progresso';
const info = (i: Record<string, unknown>, ev = 'infoDelivery') => JSON.stringify({ event: ev, info: i });
type S = ReturnType<typeof setup>;
/** Vídeo tocando de `from` até `to` segundos, uma mensagem por segundo de relógio, na velocidade `rate`. */
function tocar(s: S, from: number, to: number, rate = 1, wallMs = 1000) {
  const step = (rate * wallMs) / 1000;
  for (let t = from; t <= to; t += step) {
    s.msg(info({ currentTime: t, playerState: 1, playbackRate: rate }));
    s.advance(wallMs);
  }
}
async function abrirVideo(s: S, dur = 100) {
  s.iframe()!.fire('load');
  s.msg(info({ duration: dur, currentTime: 0, playerState: -1, playbackRate: 1 }, 'initialDelivery'));
  await flush();
}
const postsDe = (s: S) => s.fetches.filter((f) => f.method === 'POST').map((f) => f.body);
const gets = (s: S) => s.fetches.filter((f) => f.method === 'GET');

test('progresso: sem data-curso/data-aula válidos, nada muda (sem fetch, sem ouvinte de mensagens, src igual)', async () => {
  for (const progress of [undefined, { curso: 'Sutskever 30' }, { aula: '0' }, { aula: '01' }, { aula: 'x' }, { curso: '' }]) {
    const s = setup({ logged: true, progress });
    s.cap0.fire('click');
    await flush();
    assert.equal(s.fetches.length, 0, JSON.stringify(progress));
    assert.equal(s.messageListeners(), 0, JSON.stringify(progress));
    assert.equal(s.iframe()!.attrs.src, `https://www.youtube-nocookie.com/embed/${VIDEO}?autoplay=1&rel=0`);
  }
});

test('progresso: logado, a página lê o GET com o token e marca as aulas, a aula aberta e o contador', async () => {
  const s = setup({ logged: true, progress: {}, responses: { GET: [{ status: 200, body: { inscrito: true, aulas: [3, 14, 3, 0, -1, 2.5, '7', 31] } }] } });
  await flush();
  assert.deepEqual(gets(s).map((f) => [f.url, f.auth]), [[`${PURL}?curso=sutskever-30`, 'Bearer jwt.token']]);
  const marcadas = s.eps.filter((e) => e.attrs.class.split(' ').includes('assistida')).map((e) => e.attrs['data-aula-num']);
  assert.deepEqual(marcadas, ['3', '14', '31'].filter((n) => Number(n) <= 30));
  assert.equal(s.eps[2].children.find((c) => c.attrs.class === 'sr-assistida')!.textContent, ' (assistida)');
  assert.equal(s.eps[2].attrs.class, 'ep assistida');
  assert.equal(s.badge().hidden, false);
  // 31 não existe na lista, mas conta como número válido do servidor; o contador mostra só o que veio dentro do curso.
  assert.equal(s.counter().hidden, false);
  assert.match(s.counter().textContent, /^\d+ de 30 aulas assistidas$/);
});

test('progresso: o contador conta só aulas distintas e inteiras; sem nenhuma, fica escondido', async () => {
  const s = setup({ logged: true, progress: {}, responses: { GET: [{ status: 200, body: { inscrito: true, aulas: [3, 14, 3] } }] } });
  await flush();
  assert.equal(s.counter().textContent, '2 de 30 aulas assistidas');
  const z = setup({ logged: true, progress: {}, responses: { GET: [{ status: 200, body: { inscrito: true, aulas: [] } }] } });
  await flush();
  assert.equal(z.counter().hidden, true);
  assert.equal(z.badge().hidden, true);
  const outra = setup({ logged: true, progress: { aula: '5' }, responses: { GET: [{ status: 200, body: { inscrito: true, aulas: [3] } }] } });
  await flush();
  assert.equal(outra.badge().hidden, true, 'a aula aberta (5) não foi assistida');
});

test('progresso: resposta fora do formato, erro ou falha de rede não marcam nada', async () => {
  for (const r of [{ status: 500 }, { status: 200, body: null }, { status: 200, body: { aulas: '3' } }, { status: 401 }, 'reject'] as const) {
    const s = setup({ logged: true, progress: {}, responses: { GET: [r as FakeRes] } });
    await flush();
    assert.equal(s.eps.some((e) => e.attrs.class.includes('assistida')), false, JSON.stringify(r));
    assert.equal(s.counter().hidden, true);
  }
});

test('progresso: sem conta nada é lido; o login lê; sair limpa; trocar de conta lê de novo e ignora a resposta antiga', async () => {
  const s = setup({ progress: {}, responses: { GET: ['pending', { status: 200, body: { inscrito: true, aulas: [9] } }] } });
  await flush();
  assert.equal(s.fetches.length, 0);
  s.setLogged(true);
  s.authChange();
  await flush();
  assert.equal(gets(s).length, 1);
  s.setUid('OutraConta');
  s.authChange();
  await flush();
  assert.equal(gets(s).length, 2);
  assert.deepEqual(s.eps.filter((e) => e.attrs.class.includes('assistida')).map((e) => e.attrs['data-aula-num']), ['9']);
  s.resolveFetch({ status: 200, body: { inscrito: true, aulas: [1, 2, 14] } }); // resposta da conta anterior chega tarde
  await flush();
  assert.deepEqual(s.eps.filter((e) => e.attrs.class.includes('assistida')).map((e) => e.attrs['data-aula-num']), ['9']);
  assert.equal(s.badge().hidden, true);
  s.authChange(); // mesmo uid: não lê de novo
  await flush();
  assert.equal(gets(s).length, 2);
  s.setLogged(false);
  s.authChange();
  assert.equal(s.eps.some((e) => e.attrs.class.includes('assistida')), false);
  assert.equal(s.eps[8].children.length, 0, 'o texto para leitor de tela sai junto');
  assert.equal(s.counter().hidden, true);
});

test('1A: logado, a primeira reprodução, capítulo ou material inscreve (aula=0) uma vez; sem conta não inscreve', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100);
  tocar(s, 0, 2);
  s.cap.fire('click');
  s.mat.fire('click');
  await flush();
  assert.deepEqual(s.fetches.filter((f) => f.method === 'POST').map((f) => [f.url, f.body, f.auth, f.ctype]),
    [[PURL, 'curso=sutskever-30&aula=0', 'Bearer jwt.token', 'application/x-www-form-urlencoded']]);

  const cap = setup({ logged: true, progress: {} });
  cap.cap.fire('click');
  await flush();
  assert.deepEqual(postsDe(cap), ['curso=sutskever-30&aula=0'], 'capítulo logado inscreve');

  const mat = setup({ logged: true, progress: {} });
  mat.mat.fire('click');
  await flush();
  assert.deepEqual(postsDe(mat), ['curso=sutskever-30&aula=0'], 'material logado também inscreve');

  const login = setup({ progress: {}, requireResult: true });
  login.mat.fire('click');
  assert.deepEqual(postsDe(login), []);
  await flush();
  assert.deepEqual(postsDe(login), ['curso=sutskever-30&aula=0']);

  const out = setup({ logged: false, progress: {} });
  await abrirVideo(out, 100);
  tocar(out, 0, 10);
  out.cap.fire('click');
  await flush();
  assert.deepEqual(out.fetches, [], 'sem conta, assistir e trocar capítulo não inscreve');

  const no = setup({ progress: {}, requireResult: false });
  no.mat.fire('click');
  await flush();
  assert.deepEqual(no.fetches, []);
});

test('2A: o iframe inicial e o de capítulo se apresentam ao player só no youtube-nocookie e param após resposta', async () => {
  const init = setup({ logged: true, progress: {} });
  assert.deepEqual(init.posts, [[JSON.stringify({ event: 'listening', id: 'aula-14', channel: 'widget' }), 'https://www.youtube-nocookie.com']]);
  init.initialIframe.fire('load');
  assert.equal(init.posts.length, 2, 'reapresenta no load sem duplicar temporizador');
  assert.equal(init.pendingTimers(), 1);
  init.msg(info({ duration: 100 }, 'initialDelivery'));
  assert.equal(init.pendingTimers(), 0, 'cancela temporizador ao ouvir o player');
  init.advance(5000);
  assert.equal(init.posts.length, 2, 'parou depois da resposta');

  const s = setup({ logged: true, progress: {} });
  s.posts.length = 0;
  s.cap.fire('click');
  assert.equal(s.iframe()!.attrs.src, `https://www.youtube-nocookie.com/embed/${VIDEO}?autoplay=1&rel=0&start=754&enablejsapi=1&origin=https%3A%2F%2Fguifav.dev`);
  s.iframe()!.fire('load');
  assert.deepEqual(s.posts, [[JSON.stringify({ event: 'listening', id: 'aula-14', channel: 'widget' }), 'https://www.youtube-nocookie.com']]);
  s.advance(1000);
  assert.equal(s.posts.length, 2, 'repete enquanto o player não responde');
  s.msg(info({ duration: 100 }, 'initialDelivery'));
  s.advance(5000);
  assert.equal(s.posts.length, 2, 'parou depois da resposta');
});

test('2A: 80% dos segundos vistos manda a aula uma vez; 79% não manda', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100);
  tocar(s, 0, 79);
  await flush();
  assert.deepEqual(postsDe(s), ['curso=sutskever-30&aula=0']);
  tocar(s, 80, 81);
  await flush();
  assert.deepEqual(postsDe(s), ['curso=sutskever-30&aula=0', 'curso=sutskever-30&aula=14']);
  tocar(s, 82, 99);
  await flush();
  assert.equal(postsDe(s).length, 2, 'uma vez só');
});

test('2A: pular, rever o mesmo trecho, tempo andando com o vídeo pausado ou rápido demais não somam', async () => {
  const pulo = setup({ logged: true, progress: {} });
  await abrirVideo(pulo, 100);
  tocar(pulo, 0, 10);
  tocar(pulo, 95, 99); // arrastou do 10 ao 95
  tocar(pulo, 0, 10);
  await flush();
  assert.equal(postsDe(pulo).length, 1, 'só a inscrição');

  const rever = setup({ logged: true, progress: {} });
  await abrirVideo(rever, 100);
  for (let i = 0; i < 4; i++) tocar(rever, 0, 50); // 4 vezes o mesmo trecho
  await flush();
  assert.equal(postsDe(rever).length, 1);

  const pausado = setup({ logged: true, progress: {} });
  await abrirVideo(pausado, 100);
  for (let t = 0; t <= 99; t++) { pausado.msg(info({ currentTime: t, playerState: 2 })); pausado.advance(1000); }
  await flush();
  assert.equal(postsDe(pausado).length, 0);

  const rapido = setup({ logged: true, progress: {} });
  await abrirVideo(rapido, 100);
  for (let t = 0; t <= 99; t += 5) { rapido.msg(info({ currentTime: t, playerState: 1, playbackRate: 1 })); rapido.advance(1000); }
  await flush();
  assert.equal(postsDe(rapido).length, 1, '5 s de vídeo por segundo de relógio na velocidade 1 é pulo');
});

test('2A: na velocidade 2x o tempo do vídeo conta (o player informa a velocidade), mesmo com mensagens espaçadas', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100);
  tocar(s, 0, 84, 2);
  await flush();
  assert.deepEqual(postsDe(s), ['curso=sutskever-30&aula=0', 'curso=sutskever-30&aula=14']);
  // 4 s de vídeo a cada 2 s de relógio: só cabe na folga com a velocidade 2 informada pelo player.
  const esp = setup({ logged: true, progress: {} });
  await abrirVideo(esp, 100);
  tocar(esp, 0, 88, 2, 2000);
  await flush();
  assert.deepEqual(postsDe(esp), ['curso=sutskever-30&aula=0', 'curso=sutskever-30&aula=14']);
});

test('2A: mensagem de outra origem, de outra janela ou fora do formato é ignorada', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100);
  for (let t = 0; t <= 99; t++) {
    s.msg(info({ currentTime: t, playerState: 1, playbackRate: 1 }), { origin: 'https://www.youtube.com' });
    s.msg(info({ currentTime: t, playerState: 1, playbackRate: 1 }), { source: { outra: true } });
    s.msg('não é json');
    s.msg({ event: 'outro', info: { currentTime: t, playerState: 1 } });
    s.advance(1000);
  }
  await flush();
  assert.equal(postsDe(s).length, 0);
});

test('2A: sem a duração informada pelo player, nada é medido', async () => {
  const s = setup({ logged: true, progress: {} });
  tocar(s, 0, 99);
  await flush();
  assert.deepEqual(postsDe(s), ['curso=sutskever-30&aula=0']);
});

test('2A: deslogado na hora dos 80%, a aula não vai; voltar com a mesma conta e seguir assistindo conta do zero', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100);
  tocar(s, 0, 70);
  await flush();
  s.setLogged(false);
  s.authChange();
  tocar(s, 71, 99);
  await flush();
  assert.deepEqual(postsDe(s), ['curso=sutskever-30&aula=0']);
  s.advance(200000);
  s.setLogged(true);
  s.authChange();
  await flush();
  tocar(s, 0, 85);
  await flush();
  assert.deepEqual(postsDe(s), ['curso=sutskever-30&aula=0', 'curso=sutskever-30&aula=0', 'curso=sutskever-30&aula=14']);
});

test('2A: o que outra conta assistiu nesta aba não vale para a conta nova', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100);
  tocar(s, 0, 70);
  s.setUid('OutraConta');
  s.authChange();
  tocar(s, 71, 99);
  await flush();
  assert.equal(postsDe(s).filter((b) => b!.endsWith('aula=14')).length, 0);
});

test('2A: depois de a conta A mandar a aula, a conta B que entra na mesma aba se inscreve e manda a aula dela', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100);
  tocar(s, 0, 85);
  await flush();
  assert.deepEqual(postsDe(s), ['curso=sutskever-30&aula=0', 'curso=sutskever-30&aula=14']);
  s.setUid('ContaB');
  s.authChange();
  await flush();
  tocar(s, 0, 85);
  await flush();
  assert.deepEqual(postsDe(s), ['curso=sutskever-30&aula=0', 'curso=sutskever-30&aula=14', 'curso=sutskever-30&aula=0', 'curso=sutskever-30&aula=14']);
});

test('progresso: auth.js antigo em cache (gatilho sem uid nem idToken) não envia nada nem agenda nada', async () => {
  const s = setup({ logged: true, progress: {}, uid: null, token: null });
  await abrirVideo(s, 100);
  const before = s.pendingTimers();
  tocar(s, 0, 10);
  s.cap.fire('click');
  await flush();
  assert.deepEqual(s.fetches, []);
  assert.equal(s.pendingTimers(), before);
});

test('2A: conta trocada entre o envio e o 204 não marca a aula na tela da conta nova', async () => {
  const s = setup({ logged: true, progress: {}, responses: { POST: [{ status: 204 }, 'pending'] } });
  await flush();
  await abrirVideo(s, 100);
  tocar(s, 0, 85);
  await flush();
  s.setUid('OutraConta');
  s.authChange();
  await flush();
  const lidas = gets(s).length;
  s.resolveFetch({ status: 204 });
  await flush();
  assert.equal(s.badge().hidden, true);
  assert.equal(gets(s).length, lidas, 'não relê para a conta nova por causa do envio da anterior');
});

test('progresso: conta trocada enquanto a resposta do GET ainda é lida não pinta o progresso da anterior', async () => {
  const s = setup({ logged: true, progress: {}, responses: { GET: [{ status: 200, body: { inscrito: true, aulas: [1, 2, 14] }, jsonPending: true }, { status: 200, body: { inscrito: true, aulas: [] } }] } });
  await flush();
  s.setUid('OutraConta');
  s.authChange();
  await flush();
  s.resolveJson();
  await flush();
  assert.equal(s.eps.some((e) => e.attrs.class.includes('assistida')), false);
  assert.equal(s.badge().hidden, true);
});

test('2A: o envio da aula é um só: falha ou 409 não repetem nem marcam; 204 marca e relê o progresso', async () => {
  for (const r of [{ status: 500 }, { status: 409 }, 'reject'] as const) {
    const f = setup({ logged: true, progress: {}, responses: { POST: [{ status: 204 }, r as FakeRes] } });
    await abrirVideo(f, 100);
    tocar(f, 0, 99);
    await flush();
    f.advance(120000); await flush();
    assert.equal(postsDe(f).length, 2, JSON.stringify(r));
    assert.equal(f.badge().hidden, true);
    assert.equal(f.pendingTimers(), 0, 'nada agendado');
  }

  const ok = setup({ logged: true, progress: {}, responses: { GET: [{ status: 200, body: { inscrito: false, aulas: [] } }, { status: 200, body: { inscrito: true, aulas: [14] } }] } });
  await flush();
  await abrirVideo(ok, 100);
  tocar(ok, 0, 85);
  await flush();
  assert.equal(ok.badge().hidden, false);
  assert.equal(gets(ok).length, 2, 'relê o progresso depois de gravar');
  assert.equal(ok.counter().textContent, '1 de 30 aulas assistidas');
});

test('progresso: sem token (conta sumiu entre o clique e o envio), nada vai ao servidor', async () => {
  const s = setup({ logged: true, progress: {}, token: null });
  s.cap.fire('click');
  await flush();
  assert.deepEqual(s.fetches, []);
});


// ---- Rodada 1 do #232 (Kimi + agy) ----

test('r1: sair com a leitura do progresso pendente: a resposta atrasada não volta à tela', async () => {
  const s = setup({ logged: true, progress: {}, responses: { GET: ['pending'] } });
  await flush();
  s.setLogged(false);
  s.authChange();
  s.resolveFetch({ status: 200, body: { inscrito: true, aulas: [1, 2, 14] } });
  await flush();
  assert.equal(s.counter().hidden, true);
  assert.equal(s.badge().hidden, true);
  assert.equal(s.eps.filter((e) => (e.attrs.class ?? '').includes('assistida')).length, 0);
});

test('r1: sem conta nada conta; quem entra depois começa do zero', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100);
  s.setLogged(false);
  s.authChange();
  tocar(s, 0, 90);
  s.setUid('OutraConta');
  s.setLogged(true);
  s.authChange();
  tocar(s, 90, 95);
  await flush();
  assert.ok(!postsDe(s).some((b) => b!.endsWith('aula=14')), JSON.stringify(postsDe(s)));
});

test('r1: pausa (ou carregamento) e depois pulo: os segundos pulados não contam', async () => {
  for (const pausa of [{ playerState: 2 }, { playerState: 2, currentTime: 2 }, { playerState: 3 }]) {
    const s = setup({ logged: true, progress: {} });
    await abrirVideo(s, 100);
    tocar(s, 0, 2);
    s.msg(info(pausa));
    s.advance(120000);
    s.msg(info({ playerState: 1 }));
    s.msg(info({ currentTime: 85 }));
    s.advance(1000);
    tocar(s, 86, 99);
    await flush();
    assert.ok(!postsDe(s).some((b) => b!.endsWith('aula=14')), JSON.stringify(pausa));
  }
  // Pausa curta sem pulo: continua contando depois de voltar (perde no máximo um segundo).
  const ok = setup({ logged: true, progress: {} });
  await abrirVideo(ok, 100);
  tocar(ok, 0, 40);
  ok.msg(info({ playerState: 2 }));
  ok.advance(30000);
  ok.msg(info({ playerState: 1 }));
  tocar(ok, 41, 90);
  await flush();
  assert.ok(postsDe(ok).some((b) => b!.endsWith('aula=14')));
});

test('r1: troca de conta com o vídeo tocando: a conta nova conta só o que vê, sem o player repetir o estado', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100);
  tocar(s, 0, 10);
  s.setUid('OutraConta');
  s.authChange();
  for (let t = 11; t <= 100; t++) { s.msg(info({ currentTime: t })); s.advance(1000); }
  await flush();
  assert.deepEqual(postsDe(s).filter((b) => b!.endsWith('aula=14')).length, 1);
});

test('r1: material depois do login nesta aba: a inscrição sai antes de sair da página, mesmo com a conta chegando depois do popup', async () => {
  const s = setup({ logged: false, uid: null, progress: {} });
  await flush();
  const ev = s.mat.fire('click');
  assert.equal(ev.defaultPrevented, true);
  await flush();
  assert.deepEqual(s.assigns, [], 'espera a conta e a inscrição');
  assert.deepEqual(postsDe(s), []);
  s.setUid('UidPopup');
  s.authChange();
  await flush();
  assert.deepEqual(postsDe(s), ['curso=sutskever-30&aula=0']);
  assert.deepEqual(s.assigns, [PDF]);
  s.advance(5000);
  assert.deepEqual(s.assigns, [PDF], 'uma navegação só');

  // A conta não chega (ou o POST pendura): sai em 2 s mesmo assim.
  const t = setup({ logged: false, uid: null, progress: {} });
  t.mat.fire('click');
  await flush();
  t.advance(1999);
  assert.deepEqual(t.assigns, []);
  t.advance(1);
  assert.deepEqual(t.assigns, [PDF]);
});

test('r1: clique do meio no material com a pessoa já logada inscreve', async () => {
  const s = setup({ logged: true, progress: {} });
  await flush();
  const ev = s.mat.fire('auxclick', { button: 1 });
  assert.equal(ev.defaultPrevented, false);
  await flush();
  assert.deepEqual(postsDe(s), ['curso=sutskever-30&aula=0']);
});

test('r3: microsaltos dentro da folga (1,5 s a cada 100 ms) não somam: o crédito não passa do tempo de relógio', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100);
  s.msg(info({ currentTime: 0, playerState: 1, playbackRate: 1 }));
  for (let t = 1.5; t <= 99; t += 1.5) { s.advance(100); s.msg(info({ currentTime: t })); }
  await flush();
  assert.ok(!postsDe(s).some((b) => b!.endsWith('aula=14')), JSON.stringify(postsDe(s)));
});

test('r4: pedaços de segundo que cruzam a fronteira (0,97; 1,97; ... a cada 100 ms) não viram segundos inteiros', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100);
  s.msg(info({ currentTime: 0.97, playerState: 1, playbackRate: 1 }));
  for (let k = 1; k <= 80; k++) { s.advance(100); s.msg(info({ currentTime: k + 0.97 })); }
  await flush();
  assert.ok(!postsDe(s).some((b) => b!.endsWith('aula=14')), JSON.stringify(postsDe(s)));
});

test('r4: reprodução contínua com mensagens fora de fase e relógio 1 ms atrasado ainda chega aos 80%', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100);
  s.msg(info({ currentTime: 0, playerState: 1, playbackRate: 1 }));
  for (let t = 0.25; t <= 82; t += 0.25) { s.advance(249); s.msg(info({ currentTime: t })); }
  await flush();
  assert.ok(postsDe(s).some((b) => b!.endsWith('aula=14')), JSON.stringify(postsDe(s)));
});

test('r5: rever o mesmo meio segundo duas vezes não soma (40 s distintos não chegam aos 80%)', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100);
  for (let n = 0; n < 80; n++) {
    for (let k = 0; k < 2; k++) {
      s.msg(info({ currentTime: n, playerState: 1, playbackRate: 1 }));
      s.advance(500);
      s.msg(info({ currentTime: n + 0.5, playerState: 2 }));
    }
  }
  await flush();
  assert.ok(!postsDe(s).some((b) => b!.endsWith('aula=14')), JSON.stringify(postsDe(s)));
});

test('r5: duração que chega só depois (primeira mensagem com 0) ainda mede a aula', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 0);
  s.msg(info({ duration: 100, currentTime: 0, playerState: 1, playbackRate: 1 }));
  for (let t = 1; t <= 81; t++) { s.advance(1000); s.msg(info({ currentTime: t })); }
  await flush();
  assert.ok(postsDe(s).some((b) => b!.endsWith('aula=14')), JSON.stringify(postsDe(s)));
});

test('r6: duração fracionada não é truncada (80 s vistos de 100,9 s não chegam aos 80%)', async () => {
  const s = setup({ logged: true, progress: {} });
  await abrirVideo(s, 100.9);
  s.msg(info({ currentTime: 0, playerState: 1, playbackRate: 1 }));
  for (let t = 1; t <= 80; t++) { s.advance(1000); s.msg(info({ currentTime: t })); }
  await flush();
  assert.ok(!postsDe(s).some((b) => b!.endsWith('aula=14')), JSON.stringify(postsDe(s)));
  for (let t = 81; t <= 82; t++) { s.advance(1000); s.msg(info({ currentTime: t })); }
  await flush();
  assert.ok(postsDe(s).some((b) => b!.endsWith('aula=14')), JSON.stringify(postsDe(s)));
});

test('aviso de certificado (#305): diz quanto falta, oferece emitir a quem concluiu e mostra o certificado emitido', async () => {
  const todas = Array.from({ length: 30 }, (_, i) => i + 1);
  const links = (s: S) => s.cert.all().filter((e) => e.tag === 'a').map((e) => [e.textContent, e.attrs.href]);
  const abrir = async (aulas: number[], certificados?: FakeRes | 'reject') => {
    const s = setup({ logged: true, certificado: true, progress: {},
      responses: { GET: [{ status: 200, body: { inscrito: true, aulas } }, ...(certificados ? [certificados] : [])] } });
    await flush();
    return s;
  };
  const texto = (s: S) => s.cert.all().filter((e) => e.tag === 'span').map((e) => e.textContent).join('');

  const falta = await abrir(todas.slice(1));
  assert.equal(texto(falta), 'Falta 1 aula para liberar o certificado.');
  assert.equal(gets(falta).length, 1, 'quem não concluiu não consulta certificados');

  const outro = { curso: 'chatgpt-no-dia-a-dia', publico: true, url: 'https://guifav.dev/certificados/outro' };
  const emitir = await abrir(todas, { status: 200, body: { certificados: [outro] } });
  assert.equal(gets(emitir)[1].url, 'https://insights.guifav.dev/conta/certificados');
  assert.equal(gets(emitir)[1].auth, 'Bearer jwt.token');
  assert.equal(emitir.cert.hidden, false);
  assert.deepEqual(links(emitir), [['Emitir certificado', '/conta/#cursos']]);

  const url = 'https://guifav.dev/certificados/abc';
  const emitido = await abrir(todas, { status: 200, body: { certificados: [{ curso: 'sutskever-30', publico: true, url }] } });
  assert.deepEqual(links(emitido), [['Ver e publicar certificado', '/conta/#cursos'], ['Abrir página pública', url]]);
  const foraDoAr = await abrir(todas, { status: 200, body: { certificados: [{ curso: 'sutskever-30', publico: false, url }] } });
  assert.deepEqual(links(foraDoAr), [['Ver e publicar certificado', '/conta/#cursos']]);
});

test('aviso de certificado (#305): sair ou trocar de conta apaga o aviso, e a resposta atrasada não volta', async () => {
  const todas = Array.from({ length: 30 }, (_, i) => i + 1);
  const s = setup({ logged: true, certificado: true, progress: {}, responses: { GET: [{ status: 200, body: { inscrito: true, aulas: todas } }, 'pending'] } });
  await flush();
  s.setLogged(false);
  s.authChange();
  await flush();
  s.resolveFetch({ status: 200, body: { certificados: [{ curso: 'sutskever-30', publico: true, url: 'https://guifav.dev/certificados/abc' }] } });
  await flush();
  assert.deepEqual([s.cert.hidden, s.cert.children.length], [true, 0]);
});

const leitura = (conta: unknown, aulas: number[] = []): FakeRes => ({ status: 200, body: { conta, inscrito: true, aulas } });
const CONTA_MUDOU: FakeRes = { status: 409, body: { ok: false, codigo: 'conta_mudou', erro: 'do servidor' } };
const enviados = (s: S) => s.fetches.filter((f) => f.method === 'POST').map((f) => [f.body, f.conta]);
const assistidas = (s: S) => s.eps.filter((e) => e.attrs.class.includes('assistida')).map((e) => e.attrs['data-aula-num']);

test('#350: inscrição e aula levam a conta do progresso lido e esperam a leitura', async () => {
  const s = setup({ logged: true, progress: {}, responses: { GET: ['pending'] } });
  await abrirVideo(s, 100);
  tocar(s, 0, 85);
  await flush();
  assert.deepEqual(enviados(s), [], 'sem a conta, nada é enviado');
  s.resolveFetch(leitura('conta-1'));
  await flush();
  assert.deepEqual(enviados(s), [['curso=sutskever-30&aula=0', 'conta-1'], ['curso=sutskever-30&aula=14', 'conta-1']]);
  assert.ok(s.fetches.every((f) => !f.url.includes('conta-1')));

  // Leitura que falhou ou veio sem a conta: tenta ler de novo antes de enviar, e sem ela não envia.
  for (const ruim of [{ status: 500 }, leitura(undefined, [9]), leitura('')]) {
    const volta = setup({ logged: true, progress: {}, responses: { GET: [ruim, leitura('conta-2')] } });
    await flush();
    assert.deepEqual(assistidas(volta), []);
    volta.cap.fire('click');
    await flush();
    assert.deepEqual(enviados(volta), [['curso=sutskever-30&aula=0', 'conta-2']]);
    const nunca = setup({ logged: true, progress: {}, responses: { GET: [ruim, ruim] } });
    await flush();
    nunca.cap.fire('click');
    await flush();
    assert.deepEqual(enviados(nunca), []);
  }
});

test('#350: conta mudou: relê o progresso, não reenvia a aula nem a inscrição e conta do zero o que vier depois', async () => {
  const s = setup({ logged: true, progress: {}, responses: {
    GET: [leitura('conta-1', [1, 2]), leitura('conta-2', [9])], POST: [{ status: 204 }, CONTA_MUDOU] } });
  await abrirVideo(s, 100);
  assert.deepEqual(assistidas(s), ['1', '2']);
  tocar(s, 0, 85);
  await flush();
  assert.equal(gets(s).length, 2);
  assert.deepEqual(assistidas(s), ['9']);
  assert.equal(s.badge().hidden, true);
  tocar(s, 86, 99);
  s.cap.fire('click');
  await flush();
  assert.deepEqual(enviados(s), [['curso=sutskever-30&aula=0', 'conta-1'], ['curso=sutskever-30&aula=14', 'conta-1']]);
});

test('#350: 409 sem conta_mudou (curso removido) não relê nada', async () => {
  const s = setup({ logged: true, progress: {}, responses: { GET: [leitura('conta-1', [1])], POST: [{ status: 409, body: null }] } });
  await flush();
  s.cap.fire('click');
  await flush();
  assert.equal(gets(s).length, 1);
  assert.deepEqual(assistidas(s), ['1']);
});

test('#350: leitura da conta anterior que chega tarde não vai no envio da conta seguinte', async () => {
  const s = setup({ logged: true, progress: {}, responses: { GET: ['pending', leitura('conta-b')] } });
  await flush();
  s.cap.fire('click');
  s.setUid('OutraConta');
  s.authChange();
  await flush();
  s.resolveFetch(leitura('conta-a', [1]));
  await flush();
  assert.deepEqual(enviados(s), [], 'a inscrição pedida pela conta anterior não sai');
  s.cap.fire('click');
  await flush();
  assert.deepEqual(enviados(s), [['curso=sutskever-30&aula=0', 'conta-b']]);
  assert.deepEqual(assistidas(s), []);
});

test('#350: aviso de certificado de outra conta não aparece ao lado do progresso da anterior', async () => {
  const todas = Array.from({ length: 30 }, (_, i) => i + 1);
  const url = 'https://guifav.dev/certificados/abc';
  const s = setup({ logged: true, certificado: true, progress: {}, responses: { GET: [
    leitura('conta-1', todas), { status: 200, body: { conta: 'conta-2', certificados: [{ curso: 'sutskever-30', publico: true, url }] } }, leitura('conta-2', [3]),
  ] } });
  await flush();
  assert.deepEqual(assistidas(s), ['3']);
  assert.equal(s.cert.all().map((e) => e.textContent).join(''), 'Faltam 29 aulas para liberar o certificado.');
});

test('#350: sair e voltar com o mesmo login durante a leitura descarta o envio pedido antes', async () => {
  const s = setup({ logged: true, progress: {}, responses: { GET: ['pending', leitura('conta-2')] } });
  await flush();
  s.cap.fire('click');
  s.setLogged(false);
  s.authChange();
  s.setLogged(true);
  s.authChange();
  await flush();
  s.resolveFetch(leitura('conta-1'));
  await flush();
  assert.deepEqual(enviados(s), []);
  s.cap.fire('click');
  await flush();
  assert.deepEqual(enviados(s), [['curso=sutskever-30&aula=0', 'conta-2']]);
});

test('#350: sucesso atrasado da conta anterior não marca a aula na conta atual', async () => {
  const s = setup({ logged: true, progress: {}, responses: {
    GET: [leitura('conta-1'), leitura('conta-2', [9]), { status: 503 }], POST: ['pending', 'pending'] } });
  await abrirVideo(s, 100);
  tocar(s, 0, 85);
  await flush();
  assert.equal(enviados(s).length, 2);
  s.resolveFetch(CONTA_MUDOU); // a inscrição
  await flush();
  s.resolveFetch({ status: 204 }); // a aula, gravada antes da mudança
  await flush();
  assert.equal(s.badge().hidden, true);
  assert.deepEqual(assistidas(s), ['9']);
  assert.equal(gets(s).length, 2);
});

test('#350: token que chega depois de sair e voltar, ou de a conta mudar, não envia o que foi pedido antes', async () => {
  for (const caso of ['mesmo login', 'conta mudou'] as const) {
    const tokens: Array<() => void> = [];
    let segurar = false;
    const s = setup({ logged: true, progress: {},
      tokenFn: () => (segurar ? new Promise((r) => { tokens.push(() => r('jwt.antigo')); }) : Promise.resolve('jwt.token')),
      responses: { GET: [leitura('conta-1'), leitura('conta-2')], POST: ['pending'] } });
    await abrirVideo(s, 100);
    if (caso === 'conta mudou') s.cap.fire('click');
    await flush();
    segurar = true;
    if (caso === 'conta mudou') tocar(s, 0, 85);
    else s.cap.fire('click');
    await flush();
    segurar = false;
    if (caso === 'conta mudou') s.resolveFetch(CONTA_MUDOU);
    else {
      s.setLogged(false);
      s.authChange();
      s.setLogged(true);
      s.authChange();
    }
    await flush();
    const antes = enviados(s).length;
    assert.equal(tokens.length, 1);
    tokens[0]();
    await flush();
    assert.equal(enviados(s).length, antes, caso);
  }
});
