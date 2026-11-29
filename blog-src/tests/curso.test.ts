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
  if (sel === '[data-aula-capitulo]') return 'data-aula-capitulo' in e.attrs;
  if (sel === 'a[data-aula-material]') return e.tag === 'a' && 'data-aula-material' in e.attrs;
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
  materialHref?: string;
}

const PAGE = '/cursos/sutskever-30/14-transformer/';

function setup(opts: Opts = {}) {
  const body = new El('body');
  const player = new El('div');
  if (!opts.noPlayer) body.appendChild(player);
  player.setAttribute('id', 'aula-player');
  player.setAttribute('data-video', opts.video ?? VIDEO);
  player.setAttribute('data-titulo', 'Aula 14: Transformer');
  const thumb = player.appendChild(new El('img'));
  const play = player.appendChild(new El('button'));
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
      createElement: (t: string) => new El(t),
    },
    localStorage: local,
    location: { assign: (u: string) => assigns.push(u), pathname: PAGE },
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
  };
  ctx.window = ctx;
  if ((opts.gate ?? 'present') === 'present') ctx.guifavAuthGate = gate;
  vm.runInContext(SRC, vm.createContext(ctx));

  return {
    player, thumb, play, status, hint, cap, cap0, mat, list, assigns, requireCalls,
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
  };
}

test('fachada: nada do YouTube na abertura; logado, o clique abre o iframe youtube-nocookie sem pedir login', async () => {
  const s = setup({ logged: true });
  assert.equal(s.iframe(), null);
  s.play.fire('click');
  const f = s.iframe();
  assert.ok(f);
  assert.equal(f!.attrs.src, `https://www.youtube-nocookie.com/embed/${VIDEO}?autoplay=1&rel=0`);
  assert.equal(f!.attrs.title, 'Aula 14: Transformer');
  assert.equal(f!.attrs.referrerpolicy, 'strict-origin-when-cross-origin');
  assert.ok('allowfullscreen' in f!.attrs);
  assert.equal(s.player.children.length, 1, 'miniatura e botão saem');
  assert.deepEqual(s.requireCalls, [], 'logado não chama require');
  assert.equal(s.hint.hidden, true, 'logado não vê a dica do login');
});

test('sem conta: o clique pede o login; concluído, o vídeo abre; fechado, nada abre e a página avisa', async () => {
  const ok = setup({ requireResult: true });
  assert.equal(ok.hint.hidden, false);
  ok.play.fire('click');
  assert.equal(ok.iframe(), null, 'não abre antes do login');
  assert.equal(ok.status.hidden, false);
  assert.equal(ok.status.textContent, 'Abrindo o login com o Google...');
  await flush();
  assert.ok(ok.iframe());
  assert.equal(ok.status.hidden, true);
  assert.equal(ok.hint.hidden, true);

  for (const r of [false, 'throw'] as const) {
    const no = setup({ requireResult: r });
    no.play.fire('click');
    await flush();
    assert.equal(no.iframe(), null, String(r));
    assert.equal(no.status.textContent, 'O login não foi concluído. Tente de novo.');
    assert.equal(no.status.hidden, false);
  }
});

test('capítulo abre o vídeo no tempo do capítulo (00:00 sem start) e rola até o player; também pede login', async () => {
  const s = setup({ logged: true });
  s.cap.fire('click');
  assert.equal(s.iframe()!.attrs.src, `https://www.youtube-nocookie.com/embed/${VIDEO}?autoplay=1&rel=0&start=754`);
  assert.equal(s.player.scrolled, 1);
  s.cap0.fire('click');
  assert.equal(s.iframe()!.attrs.src, `https://www.youtube-nocookie.com/embed/${VIDEO}?autoplay=1&rel=0`);
  assert.equal(s.player.children.length, 1, 'troca o iframe, não empilha');

  const out = setup({ requireResult: false });
  out.cap.fire('click');
  await flush();
  assert.equal(out.iframe(), null);
  assert.equal(out.requireCalls.length, 1);
});

test('material: logado abre como link normal (sem preventDefault); sem conta, segura o clique e abre nesta aba só depois do login', async () => {
  const s = setup({ logged: true });
  const ev = s.mat.fire('click');
  assert.equal(ev.defaultPrevented, false);
  assert.deepEqual(s.assigns, []);

  const out = setup({ requireResult: true });
  const ev2 = out.mat.fire('click');
  assert.equal(ev2.defaultPrevented, true);
  assert.deepEqual(out.assigns, []);
  await flush();
  assert.deepEqual(out.assigns, [PDF]);

  const no = setup({ requireResult: false });
  const ev3 = no.mat.fire('click');
  assert.equal(ev3.defaultPrevented, true);
  await flush();
  assert.deepEqual(no.assigns, []);
  assert.equal(no.status.textContent, 'O login não foi concluído. Tente de novo.');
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

test('cliques repetidos com o login aberto não abrem outro pedido', async () => {
  const s = setup({ requireResult: 'pending' });
  s.play.fire('click');
  s.play.fire('click');
  s.mat.fire('click');
  s.cap.fire('click');
  assert.equal(s.requireCalls.length, 1);
  s.resolvePending(true);
  await flush();
  assert.ok(s.iframe());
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
  s.play.fire('click');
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
  s.play.fire('click');
  await flush();
  s.advance(2000);
  s.arriveGate();
  assert.equal(s.gateListeners(), 1, 'sobra só o ouvinte permanente da dica e do link');
  assert.equal(s.pendingTimers(), 0, 'prazo cancelado');
  s.advance(10000);
  await flush();
  assert.equal(s.status.textContent, 'Abrindo o login com o Google...');
  s.setLogged(true);
  s.resolvePending(true);
  await flush();
  assert.ok(s.iframe(), 'login demorado ainda abre o vídeo');
});

test('gatilho que chega depois (auth.js tardio): o clique espera o evento guifav-auth-gate; sem ele em 10 s, nada abre', async () => {
  const late = setup({ gate: 'late', requireResult: true });
  late.play.fire('click');
  await flush();
  assert.equal(late.iframe(), null);
  late.arriveGate();
  await flush();
  assert.ok(late.iframe());
  assert.equal(late.requireCalls.length, 1);

  const none = setup({ gate: 'none' });
  none.play.fire('click');
  none.advance(9999);
  await flush();
  assert.equal(none.status.textContent, 'Abrindo o login com o Google...');
  none.advance(1);
  await flush();
  assert.equal(none.iframe(), null);
  assert.equal(none.status.textContent, 'O login não foi concluído. Tente de novo.');
});

test('id de vídeo inválido ou página sem player: o script não faz nada', async () => {
  const bad = setup({ video: 'x"><script>', logged: true });
  bad.play.fire('click');
  assert.equal(bad.iframe(), null);
  const none = setup({ noPlayer: true, logged: true });
  assert.equal(none.list.hasAttribute('open'), true);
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
