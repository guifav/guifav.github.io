// Testes do /assets/auth.js e do carregamento tardio pelo /assets/track.js (épico #197, corte 2).
// O script roda num contexto vm com DOM, storage, IndexedDB e SDKs falsos de Firebase/GIS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import vm from 'node:vm';

const AUTH_SRC = readFileSync(new URL('../../assets/auth.js', import.meta.url), 'utf8');
const CONSENT_SRC = readFileSync(new URL('../../assets/consent.js', import.meta.url), 'utf8');
const TRACK_SRC = readFileSync(new URL('../../assets/track.js', import.meta.url), 'utf8');
const LINKEDIN_PAGE_HTML = readFileSync(new URL('../../conta/linkedin/index.html', import.meta.url), 'utf8');
const DAY = 24 * 3600 * 1000;
const MIN = 60 * 1000;
const NOW = Date.UTC(2026, 10, 27, 15, 0, 0);
const TENANT_ID = 'guifav-dev-g6dp4';
const CLIENT_ID = '486000748530-fj4un9nf6q94dcfjkttbrb87v026eboi.apps.googleusercontent.com';
const API_KEY = 'AIzaSyC16_hENAEO4CH6hHDcbFA9St8P1oLdYgI';
const IDB_USER_KEY = `firebase:authUser:${API_KEY}:[DEFAULT]`;
const IDENTITY_URL = 'https://insights.guifav.dev/identidade';
const UID = 'UidCurso123ABC';
const AD_CONSENT_DENIED = { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' };
const AD_CONSENT_GRANTED = { ad_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted' };
// Sessão logada sem identificar (oposição registrada, ou cookies aceitos sem o vínculo legível): anúncios e sinais
// negados (desenho do #197, item 4).
const LOGIN_AD_DENY = [
  ['consent', 'update', { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' }],
  ['set', 'allow_google_signals', false],
  ['set', 'allow_ad_personalization_signals', false],
];
// Identificação com as 3 condições: anúncios e sinais negados antes do user_id; auth_identified só uma vez por sessão.
const identifySeq = (uid: string, comEvento = true): unknown[][] => [
  ['consent', 'update', AD_CONSENT_DENIED],
  ['set', 'allow_google_signals', false],
  ['set', 'allow_ad_personalization_signals', false],
  ['set', { user_id: uid }],
  ...(comEvento ? [['event', 'auth_identified']] : []),
];
// Oposição registrada no servidor (409 do /identidade): a única marca que segura o vínculo desligado.
const OPPOSED_LINK = { v: 'denied', t: NOW - DAY, uid: UID, o: 1 };
const UID_TTL = 30 * 60 * 1000;
const isUserIdSet = (c: unknown[], uid: string | null) =>
  c[0] === 'set' && typeof c[1] === 'object' && c[1] !== null && (c[1] as { user_id?: unknown }).user_id === uid;
// Vínculo ligado e já confirmado pelo servidor neste navegador (POST /identidade ok, s: 1).
const linkOk = (t: number, uid = UID) => ({ v: 'granted', t, uid, s: 1 });
const INDEXED_DB_PERSISTENCE = { type: 'INDEXED_DB' };
const BROWSER_LOCAL_PERSISTENCE = { type: 'LOCAL' };
const BROWSER_POPUP_RESOLVER = { type: 'POPUP_REDIRECT_RESOLVER' };

assert.ok(AUTH_SRC.includes('https://www.gstatic.com/firebasejs/12.12.1/firebase-app.js'));
assert.ok(AUTH_SRC.includes('https://www.gstatic.com/firebasejs/12.12.1/firebase-auth.js'));
assert.ok(AUTH_SRC.includes('import(FIREBASE_APP_URL)'));
assert.ok(AUTH_SRC.includes('import(FIREBASE_AUTH_URL)'));

// No Node sem --experimental-vm-modules, dynamic import() em vm.Script lança ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG.
// O harness substitui somente os dois imports dinâmicos já verificados acima por um carregador injetado no contexto.
const AUTH_TEST_SRC = AUTH_SRC
  .replace('import(FIREBASE_APP_URL)', '__loadModule(FIREBASE_APP_URL)')
  .replace('import(FIREBASE_AUTH_URL)', '__loadModule(FIREBASE_AUTH_URL)');

class El {
  tag: string;
  attrs: Record<string, string> = {};
  children: El[] = [];
  parent: El | null = null;
  // Texto como no DOM: atribuir textContent troca os filhos por um nó #text; ler concatena o texto dos filhos.
  private rawText = '';
  hidden = false;
  disabled = false;
  async = false;
  focused = false;
  handlers: Record<string, Array<{ fn: (e: unknown) => void; once?: boolean }>> = {};
  onFocus?: (el: El) => void;
  constructor(tag: string, onFocus?: (el: El) => void) {
    this.tag = tag;
    this.onFocus = onFocus;
  }
  get textContent(): string {
    if (this.tag === '#text') return this.rawText;
    return this.children.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    const s = String(v ?? '');
    if (this.tag === '#text') {
      this.rawText = s;
      return;
    }
    for (const c of this.children) c.parent = null;
    this.children = [];
    if (s) {
      const t = new El('#text');
      t.rawText = s;
      t.parent = this;
      this.children.push(t);
    }
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = String(v);
  }
  getAttribute(k: string) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  removeAttribute(k: string) {
    delete this.attrs[k];
  }
  appendChild(c: El) {
    if (c.parent) c.parent.removeChild(c);
    c.parent = this;
    this.children.push(c);
    return c;
  }
  insertBefore(c: El, ref: El | null) {
    if (c.parent) c.parent.removeChild(c);
    const i = ref ? this.children.indexOf(ref) : -1;
    c.parent = this;
    if (i < 0) this.children.push(c);
    else this.children.splice(i, 0, c);
    return c;
  }
  removeChild(c: El) {
    const i = this.children.indexOf(c);
    if (i >= 0) this.children.splice(i, 1);
    c.parent = null;
    return c;
  }
  replaceChild(n: El, old: El) {
    const i = this.children.indexOf(old);
    if (i < 0) return old;
    if (n.parent) n.parent.removeChild(n);
    n.parent = this;
    this.children[i] = n;
    old.parent = null;
    return old;
  }
  get parentNode() {
    return this.parent;
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  get nextSibling() {
    if (!this.parent) return null;
    const sib = this.parent.children;
    return sib[sib.indexOf(this) + 1] ?? null;
  }
  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.children.some((c) => c.contains(node));
  }
  focus() {
    this.focused = true;
    this.onFocus?.(this);
  }
  addEventListener(type: string, fn: (e: unknown) => void, opts?: { once?: boolean }) {
    (this.handlers[type] ??= []).push({ fn, once: opts?.once });
  }
  emit(type: string, ev: unknown = {}) {
    const list = [...(this.handlers[type] ?? [])];
    for (const h of list) {
      if (h.once) {
        this.handlers[type] = (this.handlers[type] ?? []).filter((x) => x !== h);
      }
      h.fn(ev);
    }
  }
  findAll(pred: (e: El) => boolean, out: El[] = []): El[] {
    if (pred(this)) out.push(this);
    for (const c of this.children) c.findAll(pred, out);
    return out;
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
  clear() {
    this.m.clear();
  }
}

// Storage que registra cada gravação: prova que uma chave nunca foi escrita, nem por um instante.
class SpyStorage extends Storage {
  writes: Array<[string, string]> = [];
  setItem(k: string, v: string) {
    this.writes.push([k, String(v)]);
    super.setItem(k, v);
  }
}

// POST /identidade que só responde quando o teste mandar.
function identidadePendente() {
  const fila: Array<(r: { ok: boolean; status: number }) => void> = [];
  return {
    fetch: () => new Promise<{ ok: boolean; status: number }>((res) => {
      fila.push(res);
    }),
    responder: (status: number) => {
      const r = fila.shift();
      assert.ok(r, 'POST em andamento');
      r({ ok: status >= 200 && status < 300, status });
    },
    pendentes: () => fila.length,
  };
}

interface FakeUser {
  uid: string;
  tenantId: string | null;
  displayName?: string | null;
  email?: string | null;
  emailVerified?: boolean;
  photoURL?: string | null;
  getIdToken?: () => Promise<string>;
  getIdTokenResult?: () => Promise<{ token: string; signInProvider?: string | null }>;
  providerData?: { providerId: string }[];
}

type FakeIdbMode =
  | 'missing'
  | 'error'
  | 'upgrade'
  | 'no-store'
  | 'empty'
  | 'session'
  | 'session-null-value'
  // IndexedDB que nunca responde (nem sucesso nem erro).
  | 'hang';

interface SetupOpts {
  hostname?: string;
  pathname?: string;
  search?: string;
  title?: string;
  now?: number;
  consent?: unknown;
  heatingLink?: unknown;
  heatingUid?: unknown;
  local?: Storage;
  session?: Storage;
  initialUser?: FakeUser | null;
  firebaseFail?: boolean;
  // O import do Firebase só termina (com sucesso ou falha) quando esta Promise resolve: simula o SDK ainda carregando.
  firebaseImportGate?: Promise<void>;
  gisAvailable?: boolean;
  gisThrowOn?: 'initialize' | 'prompt';
  identityStatus?: number;
  identityThrow?: boolean;
  identityFetch?: () => Promise<{ ok: boolean; status: number }>;
  enterFetch?: (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json?: () => Promise<unknown> }>;
  idbMode?: FakeIdbMode;
  signOutFn?: () => Promise<void>;
  signInPopupFn?: () => Promise<unknown>;
  signInCredFn?: (cred: unknown) => Promise<unknown>;
  linkWithCredentialFn?: (u: FakeUser, cred: unknown) => Promise<unknown>;
  openFn?: (url: string, name: string, feat: string) => unknown;
  // Site com LINKEDIN_LOGIN desligado: o botão Entrar abre o popup do Google direto, sem a caixa.
  linkedinOff?: boolean;
  withConsentScript?: boolean;
  // Página sem o menu superior (sem #theme-toggle): o auth.js não mostra botão de conta.
  noHeader?: boolean;
  // Outro item no menu superior depois do botão de tema: o botão da conta entra entre os dois, não no fim.
  extraAfterTheme?: boolean;
  // Ouvintes no window registrados antes de o auth.js rodar (ex.: guifav-auth-gate, #221).
  winListeners?: Record<string, (e: unknown) => void>;
  // Ouvinte do guifav-auth-gate que recebe a janela: simula o curso.js chamando require() no momento em que o gatilho chega.
  onGate?: (win: Record<string, unknown>) => void;
}

async function flush() {
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

function makeFakeIndexedDb(mode: FakeIdbMode) {
  let upgradeAborted = false;
  let dbClosed = false;
  let requestedKey: string | null = null;
  let openedName: string | null = null;

  if (mode === 'missing') {
    return {
      indexedDB: undefined,
      stats: () => ({ upgradeAborted, dbClosed, requestedKey, openedName }),
    };
  }

  const indexedDB = {
    open(name: string) {
      openedName = name;
      if (mode === 'error') throw new Error('IDB blocked');
      const req: Record<string, unknown> = {
        result: null,
        transaction: {
          abort() {
            upgradeAborted = true;
          },
        },
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      Promise.resolve().then(() => {
        if (mode === 'hang') return;
        if (mode === 'upgrade') {
          if (typeof req.onupgradeneeded === 'function') (req.onupgradeneeded as () => void)();
          if (typeof req.onerror === 'function') (req.onerror as () => void)();
          return;
        }
        const storeNames = mode === 'no-store' ? [] : ['firebaseLocalStorage'];
        req.result = {
          objectStoreNames: {
            contains: (s: string) => storeNames.includes(s),
          },
          close: () => {
            dbClosed = true;
          },
          transaction: (_store: string, _mode: string) => ({
            onerror: null,
            objectStore: () => ({
              get: (key: string) => {
                requestedKey = key;
                const getReq: Record<string, unknown> = { result: undefined, onsuccess: null, onerror: null };
                Promise.resolve().then(() => {
                  if (mode === 'session' && key === IDB_USER_KEY) {
                    getReq.result = { fbase_key: key, value: { uid: 'UidCurso123ABC' } };
                  } else if (mode === 'session-null-value' && key === IDB_USER_KEY) {
                    getReq.result = { fbase_key: key, value: null };
                  }
                  if (typeof getReq.onsuccess === 'function') (getReq.onsuccess as () => void)();
                });
                return getReq;
              },
            }),
          }),
        };
        if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)();
      });
      return req;
    },
  };
  return {
    indexedDB,
    stats: () => ({ upgradeAborted, dbClosed, requestedKey, openedName }),
  };
}

async function setupAuth(opts: SetupOpts = {}) {
  const gtagCalls: unknown[][] = [];
  const clarityCalls: unknown[][] = [];
  const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
  const warns: string[] = [];
  const firebaseImports: string[] = [];
  const oneTapInits: Record<string, unknown>[] = [];
  const oneTapPrompts: number[] = [];
  const oneTapCancels: number[] = [];
  const oneTapDisableAutoSelects: number[] = [];
  const signInCredCalls: Array<{ tenantId: string | null; cred: unknown }> = [];
  const signInPopupCalls: Array<{ tenantId: string | null; resolver: unknown }> = [];
  const linkCalls: Array<{ u: FakeUser; cred: unknown }> = [];
  const openCalls: Array<{ url: string; name: string; feat: string }> = [];
  const initializeAuthCalls: Array<{ app: unknown; deps: Record<string, unknown> | undefined }> = [];
  const apiJsRequests: string[] = [];
  const channelsByName = new Map<string, Set<{
    closed: boolean;
    onmessage: ((ev: { data: unknown }) => void) | null;
    listeners: Array<(ev: { data: unknown }) => void>;
    postMessage: (data: unknown) => void;
    addEventListener: (type: string, fn: (ev: { data: unknown }) => void) => void;
    close: () => void;
  }>>();
  const broadcastMessages: Array<{ channel: string; data: unknown }> = [];
  let getAuthCalls = 0;
  let signOutCalls = 0;
  let currentNow = opts.now ?? NOW;
  let initializedConfig: Record<string, unknown> | null = null;
  let authListener: ((u: FakeUser | null) => void) | null = null;
  let promptCb: ((n: Record<string, unknown>) => void) | null = null;
  let activeElement: El | null = null;
  let visibilityState = 'visible';
  let nextTimerId = 1;
  const pendingTimers = new Map<number, { fn: () => void; at: number }>();

  const setActive = (el: El) => {
    activeElement = el;
  };

  const html = new El('html', setActive);
  const head = html.appendChild(new El('head', setActive));
  const body = html.appendChild(new El('body', setActive));
  // Menu superior do site: nav > .nav-links > ... #lang-toggle, #theme-toggle (o botão da conta entra depois do tema).
  let navLinks: El | null = null;
  let themeToggle: El | null = null;
  if (!opts.noHeader) {
    const nav = body.appendChild(new El('nav', setActive));
    navLinks = nav.appendChild(new El('div', setActive));
    navLinks.setAttribute('class', 'nav-links');
    const lang = navLinks.appendChild(new El('button', setActive));
    lang.setAttribute('id', 'lang-toggle');
    themeToggle = navLinks.appendChild(new El('button', setActive));
    themeToggle.setAttribute('id', 'theme-toggle');
    if (opts.extraAfterTheme) navLinks.appendChild(new El('a', setActive)).setAttribute('id', 'nav-extra');
  }
  const docHandlers: Record<string, Array<(e: unknown) => void>> = {};
  const winHandlers: Record<string, Array<(e: unknown) => void>> = {};
  for (const [t, fn] of Object.entries(opts.winListeners ?? {})) (winHandlers[t] ??= []).push(fn);

  const local = opts.local ?? new Storage();
  if (opts.consent !== undefined) {
    local.setItem('consent-v1', typeof opts.consent === 'string' ? opts.consent : JSON.stringify(opts.consent));
  }
  if (opts.heatingLink !== undefined) {
    local.setItem('heating-link-v1', typeof opts.heatingLink === 'string' ? opts.heatingLink : JSON.stringify(opts.heatingLink));
  }
  if (opts.heatingUid !== undefined) {
    local.setItem('heating-uid-v1', typeof opts.heatingUid === 'string' ? opts.heatingUid : JSON.stringify(opts.heatingUid));
  }
  const session = opts.session ?? new Storage();

  const idb = makeFakeIndexedDb(opts.idbMode ?? 'empty');

  const authObj: { tenantId: string | null } = { tenantId: null };
  const fakeModules: Record<string, unknown> = {
    'https://www.gstatic.com/firebasejs/12.12.1/firebase-app.js': {
      getApps: () => [],
      getApp: () => ({ name: '[DEFAULT]' }),
      initializeApp: (cfg: Record<string, unknown>) => {
        initializedConfig = cfg;
        return { name: '[DEFAULT]', cfg };
      },
    },
    'https://www.gstatic.com/firebasejs/12.12.1/firebase-auth.js': {
      indexedDBLocalPersistence: INDEXED_DB_PERSISTENCE,
      browserLocalPersistence: BROWSER_LOCAL_PERSISTENCE,
      browserPopupRedirectResolver: BROWSER_POPUP_RESOLVER,
      // Simula firebase-auth 12.12.1 em Safari/iOS/celular: getAuth() ou initializeAuth com popupRedirectResolver
      // dispara carregamento proativo de https://apis.google.com/js/api.js.
      getAuth: () => {
        getAuthCalls += 1;
        apiJsRequests.push('https://apis.google.com/js/api.js');
        return authObj;
      },
      initializeAuth: (app: unknown, deps?: Record<string, unknown>) => {
        initializeAuthCalls.push({ app, deps });
        if (deps && deps.popupRedirectResolver) {
          apiJsRequests.push('https://apis.google.com/js/api.js');
        }
        return authObj;
      },
      onAuthStateChanged: (_a: unknown, cb: (u: FakeUser | null) => void) => {
        authListener = cb;
        if ('initialUser' in opts) {
          Promise.resolve().then(() => cb(opts.initialUser ?? null));
        }
        return () => {};
      },
      GoogleAuthProvider: Object.assign(
        function GoogleAuthProvider(this: { params?: Record<string, string> }) {
          this.params = {};
          return {
            setCustomParameters: (p: Record<string, string>) => {
              this.params = p;
            },
          };
        },
        {
          credential: (idToken: string) => ({ providerId: 'google.com', idToken }),
        },
      ),
      signInWithCredential: async (a: { tenantId: string | null }, cred: unknown) => {
        signInCredCalls.push({ tenantId: a.tenantId, cred });
        if (opts.signInCredFn) return opts.signInCredFn(cred);
        return { user: opts.initialUser };
      },
      OAuthProvider: function FakeOAuthProvider(providerId: string) {
        return {
          providerId,
          credential: (c: { idToken?: string }) => ({ providerId, ...c }),
        };
      },
      linkWithCredential: async (u: FakeUser, cred: unknown) => {
        linkCalls.push({ u, cred });
        if (opts.linkWithCredentialFn) return opts.linkWithCredentialFn(u, cred);
        return { user: u };
      },
      signInWithPopup: async (a: { tenantId: string | null }, _provider: unknown, resolver?: unknown) => {
        signInPopupCalls.push({ tenantId: a.tenantId, resolver });
        if (!resolver) {
          throw Object.assign(new Error('missing popupRedirectResolver'), { code: 'auth/argument-error' });
        }
        apiJsRequests.push('https://apis.google.com/js/api.js');
        if (opts.signInPopupFn) return opts.signInPopupFn();
        return { user: opts.initialUser };
      },
      signOut: async () => {
        signOutCalls += 1;
        if (opts.signOutFn) return opts.signOutFn();
        authListener?.(null);
      },
    },
  };

  const document = {
    documentElement: html,
    head,
    body,
    cookie: '',
    title: opts.title ?? 'Guilherme Favaron | Builder e CTO',
    get activeElement() {
      return activeElement;
    },
    get visibilityState() {
      return visibilityState;
    },
    createElement: (t: string) => new El(t, setActive),
    createTextNode: (t: string) => {
      const n = new El('#text', setActive);
      n.textContent = t;
      return n;
    },
    getElementById: (id: string) => html.findAll((e) => e.attrs.id === id)[0] ?? null,
    querySelector: (sel: string) => {
      const m = sel.match(/^script\[src="([^"]+)"\]$/);
      if (m) return html.findAll((e) => e.tag === 'script' && e.attrs.src === m[1])[0] ?? null;
      return null;
    },
    addEventListener: (t: string, fn: (e: unknown) => void) => {
      (docHandlers[t] ??= []).push(fn);
    },
  };

  const ctx: Record<string, unknown> = {
    document,
    localStorage: local,
    sessionStorage: session,
    indexedDB: idb.indexedDB,
    location: {
      hostname: opts.hostname ?? 'guifav.dev',
      pathname: opts.pathname ?? '/',
      search: opts.search ?? '',
      reload: () => {},
    },
    JSON,
    Promise,
    URL,
    URLSearchParams,
    btoa: (s: string) => Buffer.from(s, 'latin1').toString('base64'),
    crypto: {
      getRandomValues: (arr: Uint8Array) => {
        for (let i = 0; i < arr.length; i++) arr[i] = (i * 17 + 42) & 255;
        return arr;
      },
    },
    BroadcastChannel: class FakeBroadcastChannel {
      name: string;
      closed = false;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      listeners: Array<(ev: { data: unknown }) => void> = [];
      constructor(name: string) {
        this.name = name;
        let set = channelsByName.get(name);
        if (!set) {
          set = new Set();
          channelsByName.set(name, set);
        }
        set.add(this);
      }
      addEventListener(type: string, fn: (ev: { data: unknown }) => void) {
        if (type === 'message') this.listeners.push(fn);
      }
      postMessage(data: unknown) {
        if (this.closed) return;
        broadcastMessages.push({ channel: this.name, data: JSON.parse(JSON.stringify(data)) });
        const peers = [...(channelsByName.get(this.name) ?? [])].filter((c) => c !== this && !c.closed);
        Promise.resolve().then(() => {
          for (const peer of peers) {
            if (peer.closed) continue;
            const ev = { data };
            peer.onmessage?.(ev);
            for (const fn of [...peer.listeners]) fn(ev);
          }
        });
      }
      close() {
        this.closed = true;
        channelsByName.get(this.name)?.delete(this);
      }
    },
    open: (url: string, name: string, feat: string) => {
      openCalls.push({ url, name, feat });
      if (opts.openFn) return opts.openFn(url, name, feat);
      return { closed: false, close() {} };
    },
    Date: { now: () => currentNow },
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      pendingTimers.set(id, { fn, at: currentNow + Math.max(0, Number(ms) || 0) });
      return id;
    },
    clearTimeout: (id: number) => {
      pendingTimers.delete(id);
    },
    console: { warn: (...a: unknown[]) => warns.push(a.map(String).join(' ')) },
    gtag: (...a: unknown[]) => gtagCalls.push(JSON.parse(JSON.stringify(a))),
    clarity: (...a: unknown[]) => clarityCalls.push(JSON.parse(JSON.stringify(a))),
    guifavClarity: () => {},
    CustomEvent: class FakeCustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    dispatchEvent: (ev: { type?: string; detail?: unknown }) => {
      for (const fn of winHandlers[String(ev?.type || '')] ?? []) fn(ev);
      return true;
    },
    fetch: async (url: string, init?: RequestInit) => {
      fetchCalls.push({ url, init: init ? JSON.parse(JSON.stringify(init)) : undefined });
      if (url === 'https://insights.guifav.dev/linkedin/entrar' && opts.enterFetch) {
        return opts.enterFetch(url, init);
      }
      if (opts.identityThrow) throw new Error('NetworkError');
      if (opts.identityFetch) return opts.identityFetch();
      const status = opts.identityStatus ?? 204;
      return { ok: status >= 200 && status < 300, status };
    },
    addEventListener: (t: string, fn: (e: unknown) => void) => {
      (winHandlers[t] ??= []).push(fn);
    },
    __loadModule: async (url: string) => {
      firebaseImports.push(url);
      if (opts.firebaseImportGate) await opts.firebaseImportGate;
      if (opts.firebaseFail) throw new Error('import failed');
      const mod = fakeModules[url];
      if (!mod) throw new Error(`unexpected module: ${url}`);
      return mod;
    },
  };
  ctx.window = ctx;
  if (opts.onGate) (winHandlers['guifav-auth-gate'] ??= []).push(() => opts.onGate!(ctx as Record<string, unknown>));

  const installGis = () => {
    ctx.google = {
      accounts: {
        id: {
          initialize: (cfg: Record<string, unknown>) => {
            if (opts.gisThrowOn === 'initialize') throw new Error('GIS init broken');
            oneTapInits.push(cfg);
          },
          prompt: (cb: (n: Record<string, unknown>) => void) => {
            if (opts.gisThrowOn === 'prompt') throw new Error('FedCM prompt error');
            oneTapPrompts.push(1);
            promptCb = cb;
          },
          cancel: () => oneTapCancels.push(1),
          disableAutoSelect: () => oneTapDisableAutoSelects.push(1),
        },
      },
    };
  };

  if (opts.gisAvailable) installGis();

  const vmCtx = vm.createContext(ctx);
  if (opts.withConsentScript) {
    html.attrs.lang = 'pt-BR';
    const cookieLink = body.appendChild(new El('a', setActive));
    cookieLink.setAttribute('href', '/privacidade/#cookies');
    cookieLink.setAttribute('data-consent-open', '');
    (cookieLink as El & { closest?: (sel: string) => El | null }).closest = (sel: string) =>
      sel === '[data-consent-open]' ? cookieLink : null;
    vm.runInContext(CONSENT_SRC, vmCtx);
  }
  vm.runInContext(opts.linkedinOff ? AUTH_TEST_SRC.replace('var LINKEDIN_LOGIN = true;', 'var LINKEDIN_LOGIN = false;') : AUTH_TEST_SRC, vmCtx);
  await flush();

  const gisScripts = () => html.findAll((e) => e.tag === 'script' && e.attrs.src === 'https://accounts.google.com/gsi/client');
  const finishGisLoad = () => {
    installGis();
    for (const s of gisScripts()) s.emit('load');
  };

  const emitAuth = async (user: FakeUser | null) => {
    authListener?.(user);
    await flush();
  };

  const emitConsent = async (detail: 'granted' | 'denied') => {
    local.setItem('consent-v1', JSON.stringify({ v: detail, t: currentNow }));
    for (const fn of winHandlers['guifav-consent'] ?? []) fn({ type: 'guifav-consent', detail });
    await flush();
  };

  const emitStorage = async (key: string | null, newValue: string | null = null) => {
    if (key === null) {
      local.clear();
    } else if (newValue === null) {
      local.removeItem(key);
    } else {
      local.setItem(key, newValue);
    }
    for (const fn of winHandlers.storage ?? []) fn({ type: 'storage', key, newValue });
    await flush();
  };

  const click = async (el: El) => {
    el.emit('click', { target: el });
    for (const fn of docHandlers.click ?? []) fn({ target: el });
    await flush();
  };

  const clickOutside = async () => {
    const outside = new El('main');
    for (const fn of docHandlers.click ?? []) fn({ target: outside });
    await flush();
  };

  const findClass = (cls: string) => body.findAll((e) => (e.attrs.class ?? '').split(' ').includes(cls))[0] ?? null;

  return {
    head,
    body,
    navLinks,
    themeToggle,
    local,
    session,
    authObj,
    gtagCalls,
    clarityCalls,
    fetchCalls,
    warns,
    firebaseImports,
    oneTapInits,
    oneTapPrompts,
    oneTapCancels,
    oneTapDisableAutoSelects,
    signInCredCalls,
    signInPopupCalls,
    linkCalls,
    openCalls,
    broadcastMessages,
    openChannel: (name: string) => new (ctx.BroadcastChannel as new (n: string) => {
      postMessage: (d: unknown) => void;
      close: () => void;
      listeners: Array<(ev: { data: unknown }) => void>;
    })(name),
    initializeAuthCalls,
    apiJsRequests,
    getAuthCalls: () => getAuthCalls,
    signOutCalls: () => signOutCalls,
    setNow: (ms: number) => {
      currentNow = ms;
    },
    pendingTimers: () => pendingTimers.size,
    win: ctx,
    createElement: (t: string) => new El(t, setActive),
    // Avança o relógio rodando, em ordem, os temporizadores que vencem no caminho (inclusive os agendados por eles).
    advance: async (ms: number) => {
      const end = currentNow + ms;
      for (;;) {
        let next: [number, { fn: () => void; at: number }] | null = null;
        for (const e of pendingTimers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
        if (!next) break;
        pendingTimers.delete(next[0]);
        currentNow = Math.max(currentNow, next[1].at);
        next[1].fn();
        await flush();
      }
      currentNow = end;
      await flush();
    },
    // Simula aba em segundo plano com temporizador atrasado: muda o relógio sem rodar temporizadores.
    emitVisibility: async (state: 'visible' | 'hidden') => {
      visibilityState = state;
      for (const fn of docHandlers.visibilitychange ?? []) fn({ type: 'visibilitychange' });
      await flush();
    },
    initializedConfig: () => initializedConfig,
    idbStats: idb.stats,
    activeElement: () => activeElement,
    gisScripts,
    finishGisLoad,
    emitAuth,
    emitConsent,
    emitStorage,
    click,
    clickOutside,
    findClass,
    triggerPromptMoment: (n: Record<string, unknown>) => promptCb?.(n),
    keydown: (key: string, target?: El, extra: { shiftKey?: boolean } = {}) => {
      let prevented = false;
      for (const fn of docHandlers.keydown ?? []) {
        fn({ key, shiftKey: Boolean(extra.shiftKey), target: target ?? activeElement, preventDefault: () => { prevented = true; } });
      }
      return prevented;
    },
  };
}

function makeUser(overrides: Partial<FakeUser> = {}): FakeUser {
  return {
    uid: 'UidCurso123ABC',
    tenantId: TENANT_ID,
    displayName: 'Maria Silva',
    email: 'maria.secreta@exemplo.com',
    getIdToken: async () => 'jwt.token.falso',
    ...overrides,
  };
}

// Aviso do login, região aria-live e interruptor do vínculo saíram em 28/11: nada disso pode existir no DOM.
function assertSemAvisoNemInterruptor(s: { body: El }, label = '') {
  const avisos = s.body.findAll((e) => /(^|\s)guifav-auth-(notice|live|yes|no|state)(\s|$)/.test(e.attrs.class ?? ''));
  assert.equal(avisos.length, 0, `${label}: nenhum aviso do login`);
  assert.equal(
    s.body.findAll((e) => e.attrs.role === 'menuitemcheckbox' || e.attrs.role === 'switch').length,
    0,
    `${label}: nenhum interruptor do vínculo`,
  );
  assert.equal(s.body.findAll((e) => 'aria-live' in e.attrs).length, 0, `${label}: nenhuma região aria-live`);
}

// Tudo o que sai ou fica visível (DOM com atributos, GA4, Worker, logs e storage) sem o email da conta.
function assertSemEmail(
  s: { body: El; gtagCalls: unknown[]; fetchCalls: unknown[]; warns: string[]; local: Storage; session: Storage },
  label = '',
) {
  const dump = JSON.stringify({
    dom: s.body.findAll(() => true).map((e) => [e.textContent, e.attrs]),
    gtag: s.gtagCalls,
    fetch: s.fetchCalls,
    warns: s.warns,
    local: [...s.local.m.entries()],
    session: [...s.session.m.entries()],
  });
  assert.ok(!dump.includes('maria.secreta'), `${label}: email não aparece`);
  assert.ok(!dump.includes('@'), `${label}: nenhum @`);
}

test('o auth.js não tem mais aviso do login, interruptor do vínculo nem exclusão de /prioridade', () => {
  for (const s of ['guifav-auth-notice', 'guifav-auth-yes', 'guifav-auth-no', 'guifav-auth-live', 'menuitemcheckbox',
    'aria-live', 'Ligar minha atividade', 'column-reverse', "'/prioridade'"]) {
    assert.ok(!AUTH_SRC.includes(s), s);
  }
});

test('track.js carrega auth.js com ?v= em idle só em guifav.dev e nunca em prévia local ou /admin', () => {
  function runTrack(hostname: string, pathname: string, useIdle: boolean) {
    const appended: El[] = [];
    const idleCalls: Array<() => void> = [];
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const html = new El('html');
    html.attrs.lang = 'pt-BR';
    const body = html.appendChild(new El('body'));
    body.attrs['data-theme'] = 'light';
    const origAppend = body.appendChild.bind(body);
    body.appendChild = (c: El) => {
      appended.push(c);
      return origAppend(c);
    };
    const ctx: Record<string, unknown> = {
      document: {
        documentElement: html,
        body,
        baseURI: `https://${hostname}${pathname}`,
        referrer: '',
        cookie: '',
        createElement: (t: string) => new El(t),
        querySelector: () => null,
        addEventListener: () => {},
      },
      location: { hostname, pathname, href: `https://${hostname}${pathname}` },
      sessionStorage: new Storage(),
      localStorage: new Storage(),
      URL,
      JSON,
      Date,
      setTimeout: (fn: () => void, ms: number) => timers.push({ fn, ms }),
    };
    if (useIdle) {
      ctx.requestIdleCallback = (fn: () => void) => idleCalls.push(fn);
    }
    ctx.window = ctx;
    vm.runInContext(TRACK_SRC, vm.createContext(ctx));
    return { appended, idleCalls, timers };
  }

  const prod = runTrack('guifav.dev', '/', true);
  assert.equal(prod.idleCalls.length, 1);
  assert.equal(prod.appended.length, 0, 'só injeta quando idle dispara');
  prod.idleCalls[0]();
  assert.equal(prod.appended.length, 1);
  assert.match(prod.appended[0].attrs.src, /^\/assets\/auth\.js\?v=\d{12}$/);

  // Todos os cursos usam o login do site, com ou sem barra final.
  for (const path of ['/cursos/', '/cursos/sutskever-30/', '/cursos/chatgpt-no-dia-a-dia',
    '/cursos/chatgpt-no-dia-a-dia/', '/cursos/chatgpt-no-dia-a-dia/dia/week-1-day-1/', '/administrativo']) {
    const r = runTrack('guifav.dev', path, true);
    assert.equal(r.idleCalls.length, 1, `${path} carrega auth.js`);
  }

  const fallback = runTrack('guifav.dev', '/blog/', false);
  assert.equal(fallback.timers.length, 1);
  assert.equal(fallback.timers[0].ms, 1500);
  fallback.timers[0].fn();
  assert.equal(fallback.appended.length, 1);

  for (const [host, path] of [
    ['localhost', '/'],
    ['127.0.0.1', '/'],
    ['preview.guifav.dev', '/'],
    ['guifav.dev', '/admin'],
    ['guifav.dev', '/admin/contatos'],
  ]) {
    const r = runTrack(host, path, true);
    assert.equal(r.idleCalls.length, 0, `${host}${path} não deve carregar auth.js`);
    assert.equal(r.timers.length, 0, `${host}${path} não deve agendar fallback`);
  }
});

test('nada do Google carrega antes da resposta ao banner, sessão salva no IndexedDB ou clique em Entrar', async () => {
  // Sem banner respondido e sem sessão salva: zero import de gstatic, zero GIS, mas botão HTML próprio já aparece.
  for (const idbMode of ['empty', 'missing', 'error', 'upgrade', 'no-store', 'session-null-value'] as FakeIdbMode[]) {
    const s = await setupAuth({ pathname: '/', idbMode, initialUser: null });
    assert.deepEqual(s.firebaseImports, [], `idbMode=${idbMode}: não deve importar Firebase`);
    assert.equal(s.gisScripts().length, 0, `idbMode=${idbMode}: não deve carregar GIS`);
    assert.equal(s.findClass('guifav-auth-btn')?.textContent, 'Entrar', `idbMode=${idbMode}`);
    if (idbMode === 'upgrade') {
      assert.equal(s.idbStats().upgradeAborted, true, 'onupgradeneeded deve abortar para não criar DB vazio');
    }
    if (idbMode === 'empty') {
      assert.equal(s.idbStats().openedName, 'firebaseLocalStorageDb');
      assert.equal(s.idbStats().requestedKey, IDB_USER_KEY);
      assert.equal(s.idbStats().dbClosed, true);
    }
  }

  // (b) Sessão salva no IndexedDB carrega Firebase mesmo antes do banner, sem One Tap e sem aviso: a conta aparece
  // no menu superior.
  const withSession = await setupAuth({ pathname: '/', idbMode: 'session', initialUser: makeUser() });
  assert.equal(withSession.firebaseImports.length, 2);
  const userBtn = withSession.findClass('guifav-auth-btn')!;
  assert.equal(userBtn.attrs.class, 'nav-btn guifav-auth-btn is-user');
  assert.equal(userBtn.attrs['aria-label'], 'Maria, menu da conta');
  assert.equal(userBtn.textContent, 'M', 'sem foto, a inicial do primeiro nome');
  assertSemAvisoNemInterruptor(withSession, 'antes do banner');
  assert.equal(withSession.gisScripts().length, 0);

  // (c) Sem banner e sem sessão: clicar em "Entrar" abre a caixa de login, carrega Firebase sob demanda e, no Google, abre popup no tenant.
  const onClick = await setupAuth({ pathname: '/', idbMode: 'empty', initialUser: null });
  assert.equal(onClick.firebaseImports.length, 0);
  await onClick.click(onClick.findClass('guifav-auth-btn')!);
  assert.equal(onClick.firebaseImports.length, 2);
  await onClick.click(boxGoogleBtn(onClick)!);
  assert.equal(onClick.signInPopupCalls.length, 1);
  assert.equal(onClick.signInPopupCalls[0].tenantId, TENANT_ID);

  // (a) Responder ao banner ("Não" ou "Sim") carrega Firebase.
  const onBanner = await setupAuth({ pathname: '/', idbMode: 'empty', initialUser: null });
  assert.equal(onBanner.firebaseImports.length, 0);
  await onBanner.emitConsent('denied');
  assert.equal(onBanner.firebaseImports.length, 2);
});

test('One Tap: só carrega depois da resposta ao banner (granted ou denied), nunca em páginas excluídas nem logado, e respeita supressão na sessão', async () => {
  // Sem escolha no banner: GIS e Firebase não carregam.
  const noConsent = await setupAuth({ pathname: '/', initialUser: null });
  assert.equal(noConsent.gisScripts().length, 0);
  assert.equal(noConsent.oneTapPrompts.length, 0);

  // Ao responder "Não" no banner, já respondeu ao aviso de cookies: Firebase e One Tap carregam.
  await noConsent.emitConsent('denied');
  assert.equal(noConsent.gisScripts().length, 1);
  noConsent.finishGisLoad();
  assert.equal(noConsent.oneTapInits.length, 1);
  assert.equal(noConsent.oneTapInits[0].client_id, CLIENT_ID);
  assert.equal(noConsent.oneTapInits[0].itp_support, true);
  assert.equal(noConsent.oneTapInits[0].cancel_on_tap_outside, false);
  assert.equal(noConsent.oneTapPrompts.length, 1);

  // Fechar o One Tap (user_cancel / tap_outside) grava ONE_TAP_SUPPRESSED_KEY e suprime na sessão.
  for (const reason of ['user_cancel', 'tap_outside']) {
    const sess = new Storage();
    const s = await setupAuth({ pathname: '/', consent: { v: 'denied', t: NOW - 1000 }, session: sess, initialUser: null, gisAvailable: true });
    assert.equal(s.oneTapPrompts.length, 1, reason);
    s.triggerPromptMoment({ isSkippedMoment: () => true, getSkippedReason: () => reason });
    assert.equal(sess.getItem('guifav_one_tap_suppressed'), '1', reason);

    const nextPage = await setupAuth({ pathname: '/blog/', consent: { v: 'denied', t: NOW - 1000 }, session: sess, initialUser: null, gisAvailable: true });
    assert.equal(nextPage.oneTapPrompts.length, 0, `${reason}: suprimido na sessão`);
    assert.equal(nextPage.gisScripts().length, 0, `${reason}: não injeta GIS`);
  }

  // Credencial do One Tap chama signInWithCredential no tenant certo e limpa supressão.
  noConsent.session.setItem('guifav_one_tap_suppressed', '1');
  const cb = noConsent.oneTapInits[0].callback as (r: { credential: string }) => void;
  cb({ credential: 'google-id-token-xyz' });
  await flush();
  assert.equal(noConsent.signInCredCalls.length, 1);
  assert.equal(noConsent.signInCredCalls[0].tenantId, TENANT_ID);
  assert.deepEqual(noConsent.signInCredCalls[0].cred, { providerId: 'google.com', idToken: 'google-id-token-xyz' });
  assert.equal(noConsent.session.getItem('guifav_one_tap_suppressed'), null);

  // Quando o usuário loga enquanto GIS está carregado, cancelOneTap() é chamado.
  const cancels = await setupAuth({
    pathname: '/',
    consent: { v: 'granted', t: NOW - 1000 },
    initialUser: null,
    gisAvailable: true,
  });
  assert.equal(cancels.oneTapCancels.length, 0);
  await cancels.emitAuth(makeUser());
  assert.equal(cancels.oneTapCancels.length, 1);

  // Páginas excluídas: nunca carregam GIS nem chamam prompt.
  for (const [pathname, title] of [
    ['/privacidade/', 'Política de privacidade'],
    ['/termos/', 'Termos de uso'],
    ['/conta/', 'Minha conta | Guilherme Favaron'],
    ['/404.html', 'Página não encontrada | Guilherme Favaron'],
    ['/inexistente/', 'Página não encontrada | Guilherme Favaron'],
  ]) {
    const s = await setupAuth({
      pathname,
      title,
      consent: { v: 'granted', t: NOW - 1000 },
      initialUser: null,
      gisAvailable: true,
    });
    assert.equal(s.gisScripts().length, 0, pathname);
    assert.equal(s.oneTapPrompts.length, 0, pathname);
  }

  // Já logado: nunca carrega One Tap.
  const logged = await setupAuth({
    pathname: '/',
    consent: { v: 'granted', t: NOW - 1000 },
    initialUser: makeUser(),
    gisAvailable: true,
  });
  assert.equal(logged.gisScripts().length, 0);
  assert.equal(logged.oneTapPrompts.length, 0);
  assert.ok(!AUTH_SRC.includes('getNotDisplayedReason'), 'não deve depender de getNotDisplayedReason por causa do FedCM');
});

test('login antes do banner liga o vínculo sem aviso e manda o POST uma vez sem a origem; Não não identifica; Sim identifica sem repetir o POST', async () => {
  // Logado (sessão salva no IndexedDB) sem resposta no banner: o vínculo liga e o login vai ao servidor como origem
  // desconhecida, mesmo com a origem da visita disponível; nada vai ao GA4.
  const s = await setupAuth({ idbMode: 'session' });
  s.win.guifavOrigin = { current: () => ({ canal: 'busca', fonte: 'google' }) };
  await s.emitAuth(makeUser());
  // O servidor respondeu ok: o vínculo fica confirmado (s: 1), mas sem cookies aceitos o GA4 não recebe nada.
  assert.deepEqual(JSON.parse(s.local.getItem('heating-link-v1')!), linkOk(NOW));
  assert.equal(s.fetchCalls.length, 1);
  assert.equal(s.fetchCalls[0].url, IDENTITY_URL);
  assert.equal(s.fetchCalls[0].init?.body, 'origem_canal=desconhecida');
  assert.deepEqual(s.gtagCalls, []);
  assert.equal(s.local.getItem('heating-uid-v1'), null);
  assertSemAvisoNemInterruptor(s, 'sem resposta no banner');

  // "Não" no banner: só o user_id null defensivo; nada de heating-uid-v1 nem novo POST.
  await s.emitConsent('denied');
  assert.deepEqual(s.gtagCalls, [['set', { user_id: null }]]);
  assert.equal(s.local.getItem('heating-uid-v1'), null);
  assert.equal(s.fetchCalls.length, 1);
  assertSemAvisoNemInterruptor(s, 'Não');

  // "Sim" depois: identifica na hora (vínculo já confirmado), sem aviso e sem repetir o POST da mesma sessão.
  await s.emitConsent('granted');
  assert.deepEqual(s.gtagCalls.slice(1), identifySeq(UID));
  assert.deepEqual(JSON.parse(s.local.getItem('heating-uid-v1')!), { uid: UID, t: NOW });
  assert.equal(s.fetchCalls.length, 1, 'uma vez por sessão e por uid');
  assertSemAvisoNemInterruptor(s, 'Sim');
});

test('login com cookies recusados ou sem resposta: liga o vínculo e manda o POST /identidade uma vez com origem_canal=desconhecida, sem user_id nem heating-uid-v1', async () => {
  for (const caso of ['recusados', 'sem resposta'] as const) {
    const local = new Storage();
    const session = new Storage();
    if (caso === 'recusados') local.setItem('consent-v1', JSON.stringify({ v: 'denied', t: NOW - 1000 }));
    // Sobra de heating-uid-v1 de quando os cookies estavam aceitos.
    local.setItem('heating-uid-v1', JSON.stringify({ uid: UID, t: NOW - 1000 }));
    const s = await setupAuth({ local, session, idbMode: 'session' });
    s.win.guifavOrigin = {
      current: () => ({ canal: 'busca', fonte: 'google', utm_source: 'news', utm_campaign: 'lanc-1', entrada: '/blog/x/' }),
    };
    await s.emitAuth(makeUser());
    assert.deepEqual(JSON.parse(local.getItem('heating-link-v1')!), linkOk(NOW), `${caso}: confirmado pelo servidor`);
    assert.deepEqual(JSON.parse(local.getItem('heating-login-v1')!), { t: NOW }, caso);
    assert.equal(s.fetchCalls.length, 1, caso);
    assert.equal(s.fetchCalls[0].url, IDENTITY_URL, caso);
    assert.equal(s.fetchCalls[0].init?.method, 'POST', caso);
    assert.deepEqual(
      s.fetchCalls[0].init?.headers,
      { Authorization: 'Bearer jwt.token.falso', 'Content-Type': 'application/x-www-form-urlencoded' },
      caso,
    );
    assert.equal(s.fetchCalls[0].init?.body, 'origem_canal=desconhecida', `${caso}: a origem só vai com cookies aceitos`);
    assert.deepEqual(s.gtagCalls, [], `${caso}: nada de user_id nem consentimento no GA4`);
    assert.equal(local.getItem('heating-uid-v1'), null, caso);
    assert.equal(session.getItem('guifav_identidade_sent_v2:UidCurso123ABC'), '1', caso);
    assertSemAvisoNemInterruptor(s, caso);
    assertSemEmail(s, caso);

    // Outra página na mesma sessão: não repete o POST nem manda nada ao GA4.
    const s2 = await setupAuth({ local, session, idbMode: 'session', initialUser: makeUser() });
    assert.equal(s2.fetchCalls.length, 0, caso);
    assert.deepEqual(s2.gtagCalls, [], caso);
    assert.equal(local.getItem('heating-uid-v1'), null, caso);
  }
});

test('Gui (28/11): todo login liga o vínculo; denied antigo sem o, vencido, quebrado ou de outro uid viram granted agora; só a oposição (o: 1) segura', async () => {
  for (const [caso, link] of [
    ['denied antigo do interruptor (sem o)', { v: 'denied', t: NOW - DAY, uid: UID }],
    ['granted vencido (> 365 dias)', { v: 'granted', t: NOW - 366 * DAY, uid: UID }],
    ['granted de outro uid', { v: 'granted', t: NOW - DAY, uid: 'UidOutraConta9' }],
    ['oposição de outro uid', { v: 'denied', t: NOW - DAY, uid: 'UidOutraConta9', o: 1 }],
    ['oposição vencida (> 365 dias)', { ...OPPOSED_LINK, t: NOW - 366 * DAY }],
    ['quebrado', '{nao-e-json'],
  ] as const) {
    const s = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, heatingLink: link, initialUser: makeUser() });
    assert.deepEqual(JSON.parse(s.local.getItem('heating-link-v1')!), linkOk(NOW), caso);
    assert.deepEqual(JSON.parse(s.local.getItem('heating-uid-v1')!), { uid: UID, t: NOW }, caso);
    // Sessão logada nega anúncios na hora; a identificação só vem com a resposta ok do POST.
    assert.deepEqual(s.gtagCalls, [...LOGIN_AD_DENY, ...identifySeq(UID)], caso);
    assert.equal(s.fetchCalls.length, 1, caso);
    assert.equal(s.fetchCalls[0].init?.body, 'origem_canal=desconhecida', caso);
  }

  // Vínculo confirmado numa sessão anterior (s: 1, sem a marca de envio desta aba): não identifica antes de o POST desta
  // sessão responder (rodada 2 do #212); com a resposta ok, identifica uma vez. Nem o login nem o POST ok reescrevem o
  // instante (a validade de 365 dias não é renovada a cada página).
  const kept = linkOk(NOW - DAY);
  const k = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, heatingLink: kept, initialUser: makeUser() });
  assert.deepEqual(JSON.parse(k.local.getItem('heating-link-v1')!), kept);
  assert.deepEqual(k.gtagCalls, [...LOGIN_AD_DENY, ...identifySeq(UID)]);
  assert.equal(k.fetchCalls.length, 1);

  // Vínculo ligado antes do s: 1 (sem confirmação): nega anúncios, e a primeira resposta ok confirma, renova o instante e
  // identifica.
  const legado = { v: 'granted', t: NOW - DAY, uid: UID };
  const l = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, heatingLink: legado, initialUser: makeUser() });
  assert.deepEqual(JSON.parse(l.local.getItem('heating-link-v1')!), linkOk(NOW));
  assert.deepEqual(l.gtagCalls, [...LOGIN_AD_DENY, ...identifySeq(UID)]);

  // Oposição válida do mesmo uid: a marca fica como está e nada vai ao Worker; com cookies aceitos, a sessão logada só
  // nega anúncios e sinais, sem user_id nem heating-uid-v1.
  for (const consent of [{ v: 'granted', t: NOW - 1000 }, { v: 'denied', t: NOW - 1000 }, undefined]) {
    const label = consent ? consent.v : 'sem resposta';
    const o = await setupAuth({
      consent,
      heatingLink: OPPOSED_LINK,
      heatingUid: { uid: UID, t: NOW - 1000 },
      idbMode: 'session',
      initialUser: makeUser(),
    });
    assert.deepEqual(JSON.parse(o.local.getItem('heating-link-v1')!), OPPOSED_LINK, label);
    assert.deepEqual(o.fetchCalls, [], label);
    assert.equal(o.local.getItem('heating-uid-v1'), null, label);
    assert.ok(!o.gtagCalls.some((c) => isUserIdSet(c, UID)), `${label}: nunca user_id`);
    assert.ok(!o.gtagCalls.some((c) => c[0] === 'event'), `${label}: nunca auth_identified`);
    if (label === 'granted') {
      // O <head> mandou o uid da sobra; o auth.js tira o user_id e mantém anúncios negados.
      assert.deepEqual(o.gtagCalls, [...LOGIN_AD_DENY, ['set', { user_id: null }]], label);
    } else {
      assert.deepEqual(o.gtagCalls, [], label);
    }
    assertSemAvisoNemInterruptor(o, label);
  }
});

test('tenant errado é ignorado; tenant certo mostra a conta no menu superior e liga o vínculo sem aviso', async () => {
  const wrongTenant = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidOutroTenant1' },
    initialUser: makeUser({ uid: 'UidOutroTenant1', tenantId: 'outro-tenant' }),
  });
  assert.equal(wrongTenant.authObj.tenantId, TENANT_ID);
  assert.equal(wrongTenant.findClass('guifav-auth-btn')?.textContent, 'Entrar');
  assert.equal(wrongTenant.findClass('guifav-auth-btn')?.attrs['aria-label'], 'Entrar');
  assert.deepEqual(wrongTenant.gtagCalls, []);
  assert.deepEqual(wrongTenant.fetchCalls, []);
  assert.deepEqual(
    JSON.parse(wrongTenant.local.getItem('heating-link-v1')!),
    { v: 'granted', t: NOW - 1000, uid: 'UidOutroTenant1' },
    'outro tenant não mexe no vínculo',
  );
  assert.equal(wrongTenant.local.getItem('heating-login-v1'), null, 'outro tenant não marca login');

  const ok = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    initialUser: makeUser(),
  });
  const btn = ok.findClass('guifav-auth-btn')!;
  assert.equal(btn.attrs.class, 'nav-btn guifav-auth-btn is-user');
  assert.equal(btn.attrs['aria-label'], 'Maria, menu da conta');
  assert.equal(btn.attrs.title, 'Maria');
  assert.equal(ok.findClass('guifav-auth-name')?.textContent, 'Conectado como Maria');
  assertSemAvisoNemInterruptor(ok, 'tenant certo');
  // Sem aviso: o login liga o vínculo, nega anúncios e manda o POST /identidade (sem guifavOrigin, como origem
  // desconhecida); com a resposta ok, confirma o vínculo, grava heating-uid-v1 e identifica no GA4. A marca de login
  // (sem uid nem email) vai para o <head> das próximas páginas.
  assert.deepEqual(JSON.parse(ok.local.getItem('heating-link-v1')!), linkOk(NOW));
  assert.deepEqual(JSON.parse(ok.local.getItem('heating-uid-v1')!), { uid: UID, t: NOW });
  assert.deepEqual(ok.gtagCalls, [...LOGIN_AD_DENY, ...identifySeq(UID)]);
  assert.deepEqual(JSON.parse(ok.local.getItem('heating-login-v1')!), { t: NOW });
  assert.equal(ok.fetchCalls.length, 1);
  assert.equal(ok.fetchCalls[0].init?.body, 'origem_canal=desconhecida');
});

test('login com cookies aceitos liga o vínculo sozinho: as três condições do user_id, heating-uid-v1, sinais de anúncio desligados, POST com a origem uma vez por sessão e zero vazamento de email', async () => {
  const local = new Storage();
  const session = new Storage();
  local.setItem('consent-v1', JSON.stringify({ v: 'granted', t: NOW - 1000 }));

  const s = await setupAuth({ local, session });
  s.win.guifavOrigin = { current: () => ({ canal: 'busca', fonte: 'google', entrada: '/blog/x/' }) };
  await s.emitAuth(makeUser());

  // Vínculo (confirmado pelo servidor) e heating-uid-v1 gravados com validade, sem aviso nem clique.
  assert.deepEqual(JSON.parse(local.getItem('heating-link-v1')!), linkOk(NOW));
  assert.deepEqual(JSON.parse(local.getItem('heating-uid-v1')!), { uid: UID, t: NOW });
  assert.deepEqual(JSON.parse(local.getItem('heating-login-v1')!), { t: NOW });
  assertSemAvisoNemInterruptor(s, 'login');

  // Ordem no GA4: a sessão logada nega anúncios e sinais na hora; com a resposta ok do POST, consentimento de anúncio
  // negado (sem mexer em analytics_storage) e sinais desligados antes de user_id, seguido de auth_identified.
  assert.deepEqual(s.gtagCalls, [...LOGIN_AD_DENY, ...identifySeq(UID)]);

  // POST /identidade com Bearer e a origem da visita (cookies aceitos).
  assert.equal(s.fetchCalls.length, 1);
  assert.equal(s.fetchCalls[0].url, IDENTITY_URL);
  assert.equal(s.fetchCalls[0].init?.method, 'POST');
  assert.deepEqual(s.fetchCalls[0].init?.headers, { Authorization: 'Bearer jwt.token.falso', 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.equal(s.fetchCalls[0].init?.body, 'origem_canal=busca&origem_fonte=google&origem_entrada=%2Fblog%2Fx%2F');
  assert.equal(session.getItem('guifav_identidade_sent_v2:UidCurso123ABC'), '1');

  // Nunca chama Clarity nem vaza email em nenhum canal, storage ou DOM.
  assert.deepEqual(s.clarityCalls, []);
  assertSemEmail(s, 'login');

  // Segunda página na mesma sessão, um minuto depois: renova heating-uid-v1, reaplica a negação e o user_id, mas NÃO
  // repete auth_identified nem o POST e não reescreve o vínculo.
  const s2 = await setupAuth({ local, session, now: NOW + MIN, initialUser: makeUser() });
  assert.deepEqual(JSON.parse(local.getItem('heating-uid-v1')!), { uid: UID, t: NOW + MIN });
  assert.deepEqual(JSON.parse(local.getItem('heating-link-v1')!), linkOk(NOW));
  assert.deepEqual(s2.gtagCalls, identifySeq(UID, false), 'confirmado: identifica na hora, sem negar antes');
  assert.equal(s2.fetchCalls.length, 0);

  // Outro uid na mesma sessão não herda nada do primeiro: o login dele liga o vínculo dele e identifica, com POST e
  // auth_identified próprios.
  const t3 = NOW + 2 * MIN;
  const otherUid = await setupAuth({
    local,
    session,
    now: t3,
    initialUser: makeUser({ uid: 'UidDiferente999', displayName: 'Ana Paula' }),
  });
  assert.deepEqual(JSON.parse(local.getItem('heating-link-v1')!), linkOk(t3, 'UidDiferente999'));
  assert.deepEqual(JSON.parse(local.getItem('heating-uid-v1')!), { uid: 'UidDiferente999', t: t3 });
  // O <head> mandou o uid anterior (heating-uid-v1 da sessão): ele sai na hora, e o novo uid só entra com a confirmação.
  assert.deepEqual(otherUid.gtagCalls, [...LOGIN_AD_DENY, ['set', { user_id: null }], ...identifySeq('UidDiferente999')]);
  assert.equal(otherUid.fetchCalls.length, 1);
  assert.equal(otherUid.findClass('guifav-auth-btn')?.attrs['aria-label'], 'Ana, menu da conta');

  // Troca de usuário na mesma página sem reload: o user_id anterior sai na hora e o novo uid só é identificado depois de
  // o POST dele confirmar o vínculo dele; o botão passa a mostrar a conta nova.
  const switchUser = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: UID },
    initialUser: makeUser(),
  });
  const callsBeforeSwitch = switchUser.gtagCalls.length;
  await switchUser.emitAuth(makeUser({ uid: 'UidDiferente999', displayName: 'Ana Paula' }));
  assert.deepEqual(switchUser.gtagCalls.slice(callsBeforeSwitch), [['set', { user_id: null }], ...identifySeq('UidDiferente999')]);
  assert.deepEqual(JSON.parse(switchUser.local.getItem('heating-uid-v1')!), { uid: 'UidDiferente999', t: NOW });
  assert.deepEqual(JSON.parse(switchUser.local.getItem('heating-link-v1')!), linkOk(NOW, 'UidDiferente999'));
  assert.equal(switchUser.fetchCalls.length, 2);
  const switchBtn = switchUser.findClass('guifav-auth-btn')!;
  assert.equal(switchBtn.attrs['aria-label'], 'Ana, menu da conta');
  assert.equal(switchBtn.attrs.title, 'Ana');
  assert.equal(switchBtn.textContent, 'A');
  assert.equal(switchUser.findClass('guifav-auth-name')?.textContent, 'Conectado como Ana');

  // Se heating-uid-v1 existia (snippet do <head> enviou user_id e negou anúncios), mas a sessão Firebase não existe mais:
  // limpa a chave e envia user_id null; anúncios seguem negados (vínculo ligado).
  const staleSession = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: UID },
    heatingUid: { uid: UID, t: NOW - 1000 },
    initialUser: null,
  });
  assert.equal(staleSession.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(staleSession.gtagCalls, [['set', { user_id: null }]]);
  assert.deepEqual(staleSession.fetchCalls, []);
});

test('limpeza de heating-uid-v1, user_id null literal e consentimento de anúncios em: logout e revogação de cookies; Sair suprime One Tap na mesma página', async () => {
  // 1. Logout ("Sair"): limpa heating-uid-v1 e user_id, marca supressão na sessão, chama disableAutoSelect() e NÃO dispara
  // One Tap; anúncios seguem negados (o vínculo deste navegador continua ligado).
  const s1 = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: UID },
    initialUser: makeUser(),
    gisAvailable: true,
  });
  assert.ok(s1.local.getItem('heating-uid-v1'));
  const callsBeforeSair = s1.gtagCalls.length;
  await s1.click(s1.findClass('guifav-auth-btn')!);
  const sair = s1.body.findAll((e) => e.attrs.role === 'menuitem' && e.tag === 'button')[0];
  assert.equal(sair.textContent, 'Sair da conta');
  await s1.click(sair);
  assert.equal(s1.signOutCalls(), 1);
  assert.equal(s1.local.getItem('heating-uid-v1'), null);
  assert.equal(s1.local.getItem('heating-login-v1'), null);
  assert.equal(s1.session.getItem('guifav_one_tap_suppressed'), '1');
  assert.equal(s1.oneTapDisableAutoSelects.length, 1);
  assert.equal(s1.oneTapPrompts.length, 0, 'Sair não pode disparar One Tap na mesma página');
  const sairCalls = s1.gtagCalls.slice(callsBeforeSair);
  assert.deepEqual(sairCalls.slice(0, 1), [['set', { user_id: null }]]);
  assert.equal((sairCalls[0][1] as { user_id: unknown }).user_id, null, 'null literal, não string vazia');
  assert.equal(
    sairCalls.filter((c) => c[0] === 'consent' && c[1] === 'update').length,
    0,
    'com o vínculo ligado no navegador, o logout não devolve anúncios',
  );
  assert.equal(s1.findClass('guifav-auth-btn')?.textContent, 'Entrar');

  // 1b. Mesmo com signOut lento/pendente, o clique em "Sair" já limpa heating-uid-v1 e manda user_id null sincronamente.
  const s1b = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: UID },
    initialUser: makeUser(),
    signOutFn: () => new Promise<void>(() => {}),
  });
  await s1b.click(s1b.findClass('guifav-auth-btn')!);
  const callsBeforeOut = s1b.gtagCalls.length;
  await s1b.click(s1b.body.findAll((e) => e.attrs.role === 'menuitem' && e.tag === 'button')[0]);
  assert.equal(s1b.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(s1b.gtagCalls.slice(callsBeforeOut), [['set', { user_id: null }]]);

  // 2. Visitante muda banner de cookies para "Não" (guifav-consent denied): limpa user_id, NÃO devolve anúncios para
  // granted e não manda outro POST.
  const s2 = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: UID },
    initialUser: makeUser(),
  });
  assert.ok(s2.local.getItem('heating-uid-v1'));
  const countBefore = s2.fetchCalls.length;
  const callsBeforeDeny = s2.gtagCalls.length;
  await s2.emitConsent('denied');
  assert.equal(s2.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(s2.gtagCalls.slice(callsBeforeDeny), [['set', { user_id: null }]]);
  assert.equal((s2.gtagCalls[callsBeforeDeny][1] as { user_id: unknown }).user_id, null);
  assert.equal(s2.fetchCalls.length, countBefore);
  assert.deepEqual(JSON.parse(s2.local.getItem('heating-link-v1')!), linkOk(NOW), 'o vínculo (confirmado no carregamento) fica');

  // 2b. Se aceitar cookies de novo na mesma página com login e heating-link-v1 ativos, volta a negar anúncios antes de
  // setar user_id, sem repetir auth_identified nem o POST.
  const callsBeforeRegrant = s2.gtagCalls.length;
  await s2.emitConsent('granted');
  assert.deepEqual(s2.gtagCalls.slice(callsBeforeRegrant), identifySeq(UID, false));
  assert.equal(s2.fetchCalls.length, countBefore);
});

test('outra aba (evento storage): oposição gravada lá, cookies revogados, heating-uid-v1 apagado ou trocado e localStorage.clear() mandam user_id null aqui sem devolver anúncios', async () => {
  // 1. Outra aba recebe 409 do /identidade e grava a oposição -> user_id null aqui também, sem religar o vínculo nem
  // mandar outro POST; logado, os anúncios seguem negados.
  const s1 = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: UID },
    initialUser: makeUser(),
  });
  const calls1 = s1.gtagCalls.length;
  const fetch1 = s1.fetchCalls.length;
  const oposicao = JSON.stringify({ v: 'denied', t: NOW, uid: UID, o: 1 });
  await s1.emitStorage('heating-link-v1', oposicao);
  assert.equal(s1.local.getItem('heating-link-v1'), oposicao, 'esta aba não religa o vínculo');
  assert.equal(s1.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(s1.gtagCalls.slice(calls1), [['set', { user_id: null }]]);
  assert.equal(s1.fetchCalls.length, fetch1);
  assertSemAvisoNemInterruptor(s1, 'oposição em outra aba');

  // 2. Outra aba revoga consent-v1 -> manda user_id null e NÃO devolve anúncios para granted.
  const s2 = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: UID },
    initialUser: makeUser(),
  });
  const calls2 = s2.gtagCalls.length;
  await s2.emitStorage('consent-v1', JSON.stringify({ v: 'denied', t: NOW }));
  assert.equal(s2.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(s2.gtagCalls.slice(calls2), [['set', { user_id: null }]]);

  // 3. Outra aba remove heating-uid-v1 (ex.: logout lá) -> manda user_id null sem reescrever heating-uid-v1; anúncios
  // seguem negados (vínculo ligado).
  const s3 = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: UID },
    initialUser: makeUser(),
  });
  const calls3 = s3.gtagCalls.length;
  await s3.emitStorage('heating-uid-v1', null);
  assert.equal(s3.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(s3.gtagCalls.slice(calls3), [['set', { user_id: null }]]);

  // 4. Outra aba troca heating-uid-v1 para outro uid -> manda user_id null nesta aba sem apagar o uid da outra aba;
  // anúncios seguem negados.
  const s4 = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: UID },
    initialUser: makeUser(),
  });
  const calls4 = s4.gtagCalls.length;
  const otherUidVal = JSON.stringify({ uid: 'UidOutraConta9', t: NOW });
  await s4.emitStorage('heating-uid-v1', otherUidVal);
  assert.equal(s4.local.getItem('heating-uid-v1'), otherUidVal);
  assert.deepEqual(s4.gtagCalls.slice(calls4), [['set', { user_id: null }]]);

  // 5. Outra aba chama localStorage.clear() (key === null) -> manda user_id null, NÃO devolve anúncios para granted e não
  // religa o vínculo apagado (só o próximo login liga).
  const s5 = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: UID },
    initialUser: makeUser(),
  });
  const calls5 = s5.gtagCalls.length;
  await s5.emitStorage(null, null);
  assert.deepEqual(s5.gtagCalls.slice(calls5), [['set', { user_id: null }]]);
  assert.equal(s5.local.getItem('heating-link-v1'), null);
});

test('getIdToken pendente com Sair, oposição gravada em outra aba ou troca de conta no meio não faz POST /identidade com o token antigo', async () => {
  const pendente = () => {
    let resolveToken: ((tok: string) => void) | null = null;
    const user = makeUser({
      getIdToken: () => new Promise<string>((resolve) => {
        resolveToken = resolve;
      }),
    });
    return { user, resolve: (tok: string) => resolveToken?.(tok) };
  };

  // 1. Sair no menu enquanto getIdToken ainda está pendente: nenhum fetch sai depois.
  const p1 = pendente();
  const s = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: p1.user });
  assert.equal(s.fetchCalls.length, 0);
  await s.click(s.findClass('guifav-auth-btn')!);
  await s.click(s.body.findAll((e) => e.attrs.role === 'menuitem' && e.tag === 'button')[0]);
  assert.equal(s.signOutCalls(), 1);
  p1.resolve('jwt.tardio.saiu');
  await flush();
  assert.equal(s.fetchCalls.length, 0);

  // 2. Outra aba grava a oposição (409 lá) enquanto o token daqui está pendente: nenhum fetch.
  const p2 = pendente();
  const r = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: p2.user });
  await r.emitStorage('heating-link-v1', JSON.stringify({ v: 'denied', t: NOW, uid: UID, o: 1 }));
  p2.resolve('jwt.tardio.oposicao');
  await flush();
  assert.equal(r.fetchCalls.length, 0);

  // 3. Outra conta entra na mesma página antes do token: só a conta nova vai ao servidor, com o token dela.
  const p3 = pendente();
  const q = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: p3.user });
  await q.emitAuth(makeUser({ uid: 'UidOutraConta9', displayName: 'Outra Pessoa' }));
  p3.resolve('jwt.tardio.trocou');
  await flush();
  assert.equal(q.fetchCalls.length, 1);
  assert.equal((q.fetchCalls[0].init?.headers as Record<string, string>).Authorization, 'Bearer jwt.token.falso');
});

test('Clarity mask e acessibilidade: botão no menu superior, menu com o nome, links da conta, separador e Sair da conta, setas, clique fora e Escape', async () => {
  const s = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    initialUser: makeUser(),
  });

  // Clarity mask no container do botão e no menu.
  const root = s.findClass('guifav-auth')!;
  const btn = s.findClass('guifav-auth-btn')!;
  const menu = s.findClass('guifav-auth-menu')!;
  assert.equal(root.tag, 'span');
  assert.equal(root.attrs['data-clarity-mask'], 'true');
  assert.equal(menu.attrs['data-clarity-mask'], 'true');

  // Ordem no DOM: botão antes do menu; o menu abre para baixo do botão (sem column-reverse).
  assert.deepEqual(root.children.map((c) => c.attrs.class), ['nav-btn guifav-auth-btn is-user', 'guifav-auth-menu']);
  const style = s.head.findAll((e) => e.attrs.id === 'guifav-auth-style')[0];
  assert.ok(style);
  assert.ok(!style.textContent.includes('column-reverse'));
  assert.ok(style.textContent.includes('.guifav-auth-menu{position:absolute;top:calc(100% + 8px);right:0'));

  // Botão: nome no aria-label e no title (a foto ou a inicial não têm texto legível).
  assert.equal(btn.tag, 'button');
  assert.equal(btn.attrs.type, 'button');
  assert.equal(btn.attrs['aria-label'], 'Maria, menu da conta');
  assert.equal(btn.attrs.title, 'Maria');
  assert.equal(btn.attrs['aria-haspopup'], 'menu');
  assert.equal(btn.attrs['aria-controls'], 'guifav-auth-menu');
  assert.equal(btn.attrs['aria-expanded'], 'false');

  // Painel (escondido, mascarado) sem role nem id: o nome fica fora do menu ARIA, que só tem itens e separador (P3 da
  // revisão do #212: um role="menu" só tem itens/separadores).
  assert.equal(menu.hidden, true);
  assert.equal(menu.getAttribute('role'), null);
  assert.equal(menu.getAttribute('id'), null);
  assert.deepEqual(menu.children.map((c) => c.attrs.class ?? c.attrs.id), ['guifav-auth-name', 'guifav-auth-menu']);
  const nome = menu.children[0];
  assert.equal(nome.textContent, 'Conectado como Maria');
  assert.equal(nome.getAttribute('role'), null);
  const list = menu.children[1];
  assert.equal(list.tag, 'div');
  assert.equal(list.attrs.id, 'guifav-auth-menu', 'o aria-controls do botão aponta para o menu ARIA');
  assert.equal(list.attrs.role, 'menu');
  assert.equal(list.attrs['aria-label'], 'Conta');
  assert.equal(s.body.findAll((e) => e.attrs.id === 'guifav-auth-menu').length, 1);
  assert.equal(s.body.findAll((e) => e.attrs.role === 'menu').length, 1);
  assert.deepEqual(list.children.map((c) => c.attrs.role), ['menuitem', 'menuitem', 'separator', 'menuitem']);
  assert.equal(menu.findAll((e) => e.attrs.role === 'menuitem').length, 3);
  const minhaConta = list.children[0];
  const artigosSalvos = list.children[1];
  const sair = list.children[3];
  assert.equal(minhaConta.tag, 'a');
  assert.equal(minhaConta.attrs.href, '/conta/');
  assert.equal(minhaConta.textContent, 'Minha conta');
  assert.equal(artigosSalvos.tag, 'a');
  assert.equal(artigosSalvos.attrs.href, '/conta/#salvos');
  assert.equal(artigosSalvos.textContent, 'Artigos salvos');
  assert.equal(sair.tag, 'button');
  assert.equal(sair.attrs.type, 'button');
  assert.equal(sair.textContent, 'Sair da conta');
  assert.deepEqual(
    menu.findAll((e) => e.attrs.role === 'menuitem').map((e) => e.textContent),
    ['Minha conta', 'Artigos salvos', 'Sair da conta'],
  );
  assertSemAvisoNemInterruptor(s, 'menu');
  assertSemEmail(s, 'menu');

  // Teclas com o menu fechado não fazem nada.
  assert.equal(s.keydown('ArrowDown'), false);

  // Abrir foca o primeiro item; setas, Home e End percorrem os 3 itens pulando o separador.
  await s.click(btn);
  assert.equal(menu.hidden, false);
  assert.equal(btn.attrs['aria-expanded'], 'true');
  assert.equal(s.activeElement(), minhaConta, 'abrir menu foca o primeiro item');
  assert.equal(s.keydown('ArrowDown'), true);
  assert.equal(s.activeElement(), artigosSalvos);
  assert.equal(s.keydown('ArrowDown'), true);
  assert.equal(s.activeElement(), sair);
  assert.equal(s.keydown('ArrowDown'), true);
  assert.equal(s.activeElement(), minhaConta, 'wrap-around no ArrowDown');
  assert.equal(s.keydown('ArrowUp'), true);
  assert.equal(s.activeElement(), sair, 'wrap-around no ArrowUp');
  assert.equal(s.keydown('Home'), true);
  assert.equal(s.activeElement(), minhaConta);
  assert.equal(s.keydown('End'), true);
  assert.equal(s.activeElement(), sair);

  // Escape fecha menu e devolve foco ao botão.
  assert.equal(s.keydown('Escape'), true);
  assert.equal(menu.hidden, true);
  assert.equal(btn.attrs['aria-expanded'], 'false');
  assert.equal(s.activeElement(), btn);

  // Clique em link do menu fecha o menu.
  for (const link of [minhaConta, artigosSalvos]) {
    await s.click(btn);
    assert.equal(menu.hidden, false);
    await s.click(link);
    assert.equal(menu.hidden, true);
  }

  // Clique fora fecha o menu.
  await s.click(btn);
  assert.equal(menu.hidden, false);
  await s.clickOutside();
  assert.equal(menu.hidden, true);

  // Clique no botão com o menu aberto fecha e devolve o foco ao botão.
  await s.click(btn);
  assert.equal(s.activeElement(), minhaConta);
  await s.click(btn);
  assert.equal(menu.hidden, true);
  assert.equal(s.activeElement(), btn);
});

test('falha do Firebase não quebra a página e emite só log curto sem dado pessoal', async () => {
  const s = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    firebaseFail: true,
    initialUser: null,
  });
  assert.equal(s.warns.length, 1);
  assert.match(s.warns[0], /guifav-auth:/);
  assert.ok(!s.warns[0].includes('@'));
  assert.deepEqual(s.gtagCalls, []);
});

test('initializeAuth sem popupRedirectResolver não pede apis.google.com sem clique; clique em Entrar passa browserPopupRedirectResolver', async () => {
  assert.ok(!AUTH_SRC.includes('getAuth'), 'não deve usar getAuth (carrega apis.google.com em Safari/iOS/celular)');

  // Carregamento via banner respondido (granted ou denied), sessão salva no IndexedDB ou One Tap: zero apis.google.com.
  for (const scenario of [
    { name: 'consent granted', opts: { consent: { v: 'granted', t: NOW - 1000 }, initialUser: null, gisAvailable: true } },
    { name: 'consent denied', opts: { consent: { v: 'denied', t: NOW - 1000 }, initialUser: null, gisAvailable: true } },
    { name: 'sessão salva IDB', opts: { idbMode: 'session' as FakeIdbMode, initialUser: makeUser() } },
  ]) {
    const s = await setupAuth(scenario.opts);
    assert.equal(s.getAuthCalls(), 0, scenario.name);
    assert.equal(s.initializeAuthCalls.length, 1, scenario.name);
    const deps = s.initializeAuthCalls[0].deps;
    assert.ok(deps && typeof deps === 'object', scenario.name);
    assert.deepEqual(Object.keys(deps), ['persistence'], scenario.name);
    const persistence = deps.persistence as unknown[];
    assert.equal(persistence.length, 2, scenario.name);
    assert.equal(persistence[0], INDEXED_DB_PERSISTENCE, scenario.name);
    assert.equal(persistence[1], BROWSER_LOCAL_PERSISTENCE, scenario.name);
    assert.equal(deps.popupRedirectResolver, undefined, scenario.name);
    assert.deepEqual(s.apiJsRequests, [], `${scenario.name}: nada de apis.google.com sem clique em Entrar`);
  }

  // Somente ao clicar em "Entrar com Google" na caixa o signInWithPopup recebe browserPopupRedirectResolver (disparando apis.google.com).
  const clicked = await setupAuth({ consent: { v: 'denied', t: NOW - 1000 }, initialUser: null });
  assert.deepEqual(clicked.apiJsRequests, []);
  await clicked.click(clicked.findClass('guifav-auth-btn')!);
  await clicked.click(boxGoogleBtn(clicked)!);
  assert.equal(clicked.signInPopupCalls.length, 1);
  assert.equal(clicked.signInPopupCalls[0].tenantId, TENANT_ID);
  assert.equal(clicked.signInPopupCalls[0].resolver, BROWSER_POPUP_RESOLVER);
  assert.deepEqual(clicked.apiJsRequests, ['https://apis.google.com/js/api.js']);
  assert.deepEqual(clicked.warns, []);
});

test('heating-uid-v1 tem validade deslizante de 30 min: renova a cada página, não ultrapassa heating-link-v1 e nunca grava com o vínculo vencido sem um novo login', async () => {
  const local = new Storage();
  const session = new Storage();
  local.setItem('consent-v1', JSON.stringify({ v: 'granted', t: NOW - DAY }));
  local.setItem('heating-link-v1', JSON.stringify({ v: 'granted', t: NOW - DAY, uid: UID }));

  // Página 1 em NOW: grava heating-uid-v1 com t = NOW.
  await setupAuth({ local, session, now: NOW, initialUser: makeUser() });
  assert.deepEqual(JSON.parse(local.getItem('heating-uid-v1')!), { uid: UID, t: NOW });

  // Página 2 em NOW + 20 min (dentro dos 30 min): renova t para NOW + 20 min após confirmar as 3 condições.
  const t2 = NOW + 20 * MIN;
  await setupAuth({ local, session, now: t2, initialUser: makeUser() });
  assert.deepEqual(JSON.parse(local.getItem('heating-uid-v1')!), { uid: UID, t: t2 });

  // Página 3 em t2 + 31 min (passou de 30 min): se deslogou no curso, auth.js limpa a chave vencida sem precisar mandar
  // user_id null (o snippet do <head> já ignorou a chave vencida).
  const t3 = t2 + 31 * MIN;
  const loggedOut = await setupAuth({ local, session, now: t3, initialUser: null });
  assert.equal(local.getItem('heating-uid-v1'), null);
  assert.deepEqual(loggedOut.gtagCalls, [], 'head não enviou user_id com chave vencida (> 30 min)');

  // Nova visita em t3 + 5 min com Firebase ainda logado: auth.js confirma as 3 condições e grava novo t.
  const t4 = t3 + 5 * MIN;
  await setupAuth({ local, session, now: t4, initialUser: makeUser() });
  assert.deepEqual(JSON.parse(local.getItem('heating-uid-v1')!), { uid: UID, t: t4 });

  // Quando heating-link-v1 (confirmado) está a 5 min de vencer (dia 365): heating-uid-v1 limita t para expirar junto com
  // heating-link-v1 (nem o login nem o POST ok renovam um vínculo confirmado ainda válido).
  const linkStart = NOW - 365 * DAY + 5 * MIN;
  const nearExpiry = await setupAuth({
    now: NOW,
    consent: { v: 'granted', t: NOW - DAY },
    heatingLink: linkOk(linkStart),
    initialUser: makeUser(),
  });
  const written = JSON.parse(nearExpiry.local.getItem('heating-uid-v1')!);
  assert.equal(written.uid, UID);
  assert.equal(written.t + 30 * MIN, linkStart + 365 * DAY, 'não pode ultrapassar a validade de heating-link-v1');
  assert.equal(JSON.parse(nearExpiry.local.getItem('heating-link-v1')!).t, linkStart);

  // Quando heating-link-v1 já venceu e o Firebase não tem sessão: nunca grava heating-uid-v1 e remove a sobra; sem
  // vínculo nem login válidos, o user_id do <head> sai e os anúncios voltam ao consentimento comum.
  const expiredLink = await setupAuth({
    now: NOW,
    consent: { v: 'granted', t: NOW - DAY },
    heatingLink: { v: 'granted', t: NOW - 365 * DAY, uid: UID },
    heatingUid: { uid: UID, t: NOW - 5 * MIN },
    initialUser: null,
  });
  assert.equal(expiredLink.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(expiredLink.gtagCalls, [
    ['set', { user_id: null }],
    ['consent', 'update', AD_CONSENT_GRANTED],
    ['set', 'allow_google_signals', true],
    ['set', 'allow_ad_personalization_signals', true],
  ]);

  // Vínculo vencido com a sessão logada: o login renova o vínculo (t = agora) e heating-uid-v1 volta com a validade cheia.
  const renewed = await setupAuth({
    now: NOW,
    consent: { v: 'granted', t: NOW - DAY },
    heatingLink: { v: 'granted', t: NOW - 365 * DAY, uid: UID },
    heatingUid: { uid: UID, t: NOW - 5 * MIN },
    initialUser: makeUser(),
  });
  assert.deepEqual(JSON.parse(renewed.local.getItem('heating-link-v1')!), linkOk(NOW));
  assert.deepEqual(JSON.parse(renewed.local.getItem('heating-uid-v1')!), { uid: UID, t: NOW });
  // O uid que o <head> mandou com o vínculo vencido sai até o servidor confirmar o vínculo renovado.
  assert.deepEqual(renewed.gtagCalls, [...LOGIN_AD_DENY, ['set', { user_id: null }], ...identifySeq(UID)]);

  // Evento storage de heating-uid-v1 vindo de outra aba com mesmo uid não reescreve heating-uid-v1 (evita loop entre abas).
  const tab = await setupAuth({
    now: NOW,
    consent: { v: 'granted', t: NOW - DAY },
    heatingLink: { v: 'granted', t: NOW - DAY, uid: UID },
    initialUser: makeUser(),
  });
  tab.setNow(NOW + 5000);
  const fromOtherTab = JSON.stringify({ uid: UID, t: NOW + 1000 });
  await tab.emitStorage('heating-uid-v1', fromOtherTab);
  assert.equal(tab.local.getItem('heating-uid-v1'), fromOtherTab);
});

test('integração consent.js + auth.js: clicar Sim com sessão identificada ou logada com heating-link-v1 nunca concede ad_* nem transitoriamente', async () => {
  // Caso 1: visitante já identificado reabre "Cookies" no rodapé e confirma "Sim".
  const active = await setupAuth({
    withConsentScript: true,
    consent: { v: 'granted', t: NOW - DAY },
    heatingLink: { v: 'granted', t: NOW - DAY, uid: 'UidCurso123ABC' },
    heatingUid: { uid: 'UidCurso123ABC', t: NOW - 5 * MIN },
    initialUser: makeUser(),
  });
  const callsBefore1 = active.gtagCalls.length;
  const cookieLink1 = active.body.findAll((e) => e.getAttribute('data-consent-open') !== null)[0];
  await active.click(cookieLink1);
  await active.click(active.findClass('consent-yes')!);
  const updates1 = active.gtagCalls
    .slice(callsBefore1)
    .filter((c) => c[0] === 'consent' && c[1] === 'update')
    .map((c) => c[2] as Record<string, string>);
  assert.ok(updates1.length >= 1);
  assert.deepEqual(updates1[0], {
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
    analytics_storage: 'granted',
  });
  for (const u of updates1) {
    assert.notEqual(u.ad_storage, 'granted');
    assert.notEqual(u.ad_user_data, 'granted');
    assert.notEqual(u.ad_personalization, 'granted');
  }

  // Caso 2: visitante estava com cookies "Não" (heating-uid-v1 apagado), mas logado com heating-link-v1 aceito, e muda para "Sim".
  const switched = await setupAuth({
    withConsentScript: true,
    consent: { v: 'denied', t: NOW - MIN },
    heatingLink: { v: 'granted', t: NOW - DAY, uid: 'UidCurso123ABC' },
    initialUser: makeUser(),
  });
  assert.equal(switched.local.getItem('heating-uid-v1'), null);
  const callsBefore2 = switched.gtagCalls.length;
  const cookieLink2 = switched.body.findAll((e) => e.getAttribute('data-consent-open') !== null)[0];
  await switched.click(cookieLink2);
  await switched.click(switched.findClass('consent-yes')!);
  const updates2 = switched.gtagCalls
    .slice(callsBefore2)
    .filter((c) => c[0] === 'consent' && c[1] === 'update')
    .map((c) => c[2] as Record<string, string>);
  assert.ok(updates2.length >= 1);
  assert.deepEqual(updates2[0], {
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
    analytics_storage: 'granted',
  });
  for (const u of updates2) {
    assert.notEqual(u.ad_storage, 'granted');
    assert.notEqual(u.ad_user_data, 'granted');
    assert.notEqual(u.ad_personalization, 'granted');
  }
  assert.deepEqual(JSON.parse(switched.local.getItem('heating-uid-v1')!), { uid: 'UidCurso123ABC', t: NOW });
});

test('initOneTap envolve initialize e prompt em try/catch com log curto', async () => {
  for (const phase of ['initialize', 'prompt'] as const) {
    const s = await setupAuth({
      consent: { v: 'denied', t: NOW - 1000 },
      initialUser: null,
      gisAvailable: true,
      gisThrowOn: phase,
    });
    assert.equal(s.warns.length, 1, phase);
    assert.equal(s.warns[0], 'guifav-auth: falha no One Tap', phase);
    assert.ok(!s.warns[0].includes('@'), phase);
  }
});

test('antes do banner: clique em Entrar com popup fechado e sessão IDB que resolve deslogada não iniciam One Tap nem carregam GIS', async () => {
  // 1. Sem banner respondido, clique em Entrar e popup fechado pelo usuário -> Firebase carrega e resolve deslogado, mas GIS/One Tap NÃO iniciam.
  const popupClosed = await setupAuth({
    pathname: '/',
    idbMode: 'empty',
    initialUser: null,
    signInPopupFn: async () => {
      throw Object.assign(new Error('closed'), { code: 'auth/popup-closed-by-user' });
    },
  });
  await popupClosed.click(popupClosed.findClass('guifav-auth-btn')!);
  await popupClosed.click(boxGoogleBtn(popupClosed)!);
  assert.equal(popupClosed.firebaseImports.length, 2);
  assert.equal(popupClosed.signInPopupCalls.length, 1);
  assert.equal(popupClosed.gisScripts().length, 0, 'não deve carregar GIS antes do banner após fechar popup');
  assert.equal(popupClosed.oneTapPrompts.length, 0, 'não deve chamar prompt antes do banner');
  assert.deepEqual(popupClosed.warns, []);

  // Mesmo se GIS já estivesse no window: não chama prompt nem initialize antes do banner.
  const popupClosedGisPresent = await setupAuth({
    pathname: '/',
    idbMode: 'empty',
    initialUser: null,
    gisAvailable: true,
    signInPopupFn: async () => {
      throw Object.assign(new Error('closed'), { code: 'auth/popup-closed-by-user' });
    },
  });
  await popupClosedGisPresent.click(popupClosedGisPresent.findClass('guifav-auth-btn')!);
  await popupClosedGisPresent.click(boxGoogleBtn(popupClosedGisPresent)!);
  assert.equal(popupClosedGisPresent.oneTapInits.length, 0);
  assert.equal(popupClosedGisPresent.oneTapPrompts.length, 0);

  // 2. Sem banner respondido, sessão salva no IndexedDB que resolve deslogada (null) -> Firebase carrega, mas GIS/One Tap NÃO carregam nem iniciam.
  const staleIdb = await setupAuth({
    pathname: '/',
    idbMode: 'session',
    initialUser: null,
  });
  assert.equal(staleIdb.firebaseImports.length, 2);
  assert.equal(staleIdb.gisScripts().length, 0, 'sessão IDB deslogada não deve carregar GIS antes do banner');
  assert.equal(staleIdb.oneTapPrompts.length, 0);

  const staleIdbGisPresent = await setupAuth({
    pathname: '/',
    idbMode: 'session',
    initialUser: null,
    gisAvailable: true,
  });
  assert.equal(staleIdbGisPresent.firebaseImports.length, 2);
  assert.equal(staleIdbGisPresent.oneTapInits.length, 0);
  assert.equal(staleIdbGisPresent.oneTapPrompts.length, 0);
});

test('antes de o Firebase responder: Sim no banner não apaga o uid do <head> nem devolve anúncios; Não revoga na hora', async () => {
  // Visitante identificado pelo <head> reabre "Cookies" e clica em Sim antes de o onAuthStateChanged chegar.
  const s = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
    heatingUid: { uid: 'UidCurso123ABC', t: NOW - 1000 },
  });
  const before = s.gtagCalls.length;
  await s.emitConsent('granted');
  assert.ok(s.local.getItem('heating-uid-v1'), 'o uid do <head> continua até o Firebase decidir');
  // Nada de user_id null nem anúncio concedido antes de o Firebase responder (os sinais do Sim são do consent.js).
  assert.deepEqual(s.gtagCalls.slice(before), []);

  // O Firebase confirma a sessão: identificação normal, com anúncios negados antes do user_id.
  await s.emitAuth(makeUser());
  const ids = s.gtagCalls.filter((c) => c[0] === 'set' && typeof c[1] === 'object' && (c[1] as { user_id?: unknown }).user_id === 'UidCurso123ABC');
  assert.equal(ids.length, 1);

  // Revogação explícita (banner Não) antes de o Firebase responder: limpa na hora, sem devolver anúncios.
  const r = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
    heatingUid: { uid: 'UidCurso123ABC', t: NOW - 1000 },
  });
  const beforeR = r.gtagCalls.length;
  r.local.setItem('consent-v1', JSON.stringify({ v: 'denied', t: NOW }));
  await r.emitConsent('denied');
  assert.equal(r.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(r.gtagCalls.slice(beforeR), [['set', { user_id: null }]]);
});

test('antes de o Firebase responder: storage que não revoga não apaga o uid do <head>; uid apagado em outra aba revoga', async () => {
  const base = {
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
    heatingUid: { uid: 'UidCurso123ABC', t: NOW - 1000 },
  };
  // Outra aba liga o vínculo de novo, aceita os cookies e renova o mesmo uid: o uid fica, nada de user_id null; o vínculo
  // ligado lá só reafirma aqui a negação de anúncios e sinais.
  const s = await setupAuth(base);
  const before = s.gtagCalls.length;
  await s.emitStorage('heating-link-v1', JSON.stringify({ v: 'granted', t: NOW, uid: 'UidCurso123ABC' }));
  await s.emitStorage('consent-v1', JSON.stringify({ v: 'granted', t: NOW }));
  const renovado = JSON.stringify({ uid: 'UidCurso123ABC', t: NOW });
  s.local.setItem('heating-uid-v1', renovado);
  await s.emitStorage('heating-uid-v1', renovado);
  assert.ok(s.local.getItem('heating-uid-v1'), 'o uid do <head> continua');
  assert.deepEqual(s.gtagCalls.slice(before), LOGIN_AD_DENY, 'nada de user_id null antes de o Firebase responder');

  // Outra aba apaga o uid (Sair lá): revogação, o user_id do <head> sai desta aba também.
  const r = await setupAuth(base);
  const beforeR = r.gtagCalls.length;
  r.local.removeItem('heating-uid-v1');
  await r.emitStorage('heating-uid-v1', null);
  assert.deepEqual(r.gtagCalls.slice(beforeR), [['set', { user_id: null }]]);

  // Outra aba desliga o vínculo: revogação de fato, limpa mesmo antes de o Firebase responder.
  const d = await setupAuth(base);
  const beforeD = d.gtagCalls.length;
  const desligado = JSON.stringify({ v: 'denied', t: NOW, uid: 'UidCurso123ABC' });
  d.local.setItem('heating-link-v1', desligado);
  await d.emitStorage('heating-link-v1', desligado);
  assert.equal(d.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(d.gtagCalls.slice(beforeD)[0], ['set', { user_id: null }]);
});

test('Kimi P1 (rodada 4): página aberta sem o Firebase confirmar perde o user_id no vencimento de heating-uid-v1', async () => {
  // Firebase nunca responde (sem initialUser): o uid do <head> vale até o fim dos 30 min e então sai.
  const s = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
    heatingUid: { uid: 'UidCurso123ABC', t: NOW - (UID_TTL - 60_000) },
  });
  const before = s.gtagCalls.length;
  await s.advance(59_000);
  assert.ok(s.local.getItem('heating-uid-v1'), 'antes do vencimento nada muda');
  assert.deepEqual(s.gtagCalls.slice(before), []);
  await s.advance(2_000);
  assert.equal(s.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(s.gtagCalls.slice(before), [['set', { user_id: null }]], 'sem anúncio concedido: o vínculo segue ligado');
  assert.equal(s.pendingTimers(), 0, 'sem novo temporizador depois de limpar');
});

test('Kimi P1 (rodada 4): sessão confirmada renova no vencimento; sem as 3 condições no vencimento, limpa', async () => {
  const s = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
    initialUser: makeUser(),
  });
  assert.ok(s.gtagCalls.some((c) => isUserIdSet(c, 'UidCurso123ABC')));
  const before = s.gtagCalls.length;
  // 3 vencimentos seguidos com as condições de pé: a chave é renovada a cada um e o user_id continua.
  await s.advance(3 * UID_TTL + 1_000);
  const stored = JSON.parse(s.local.getItem('heating-uid-v1') || 'null');
  assert.equal(stored.uid, 'UidCurso123ABC');
  assert.ok(NOW + 3 * UID_TTL + 1_000 - stored.t < UID_TTL, 'renovada dentro da janela');
  assert.ok(!s.gtagCalls.slice(before).some((c) => isUserIdSet(c, null)), 'nenhum user_id null enquanto confirmado');

  // O consentimento muda sem evento (storage perdido): no próximo vencimento a sessão não se confirma e limpa.
  s.local.setItem('consent-v1', JSON.stringify({ v: 'denied', t: NOW }));
  const beforeClear = s.gtagCalls.length;
  await s.advance(UID_TTL + 1_000);
  assert.equal(s.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(s.gtagCalls.slice(beforeClear), [['set', { user_id: null }]]);
  assert.equal(s.pendingTimers(), 0);
});

test('Kimi P1 (rodada 4): aba que volta a ficar visível com o temporizador atrasado confere a validade na hora', async () => {
  const s = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
    heatingUid: { uid: 'UidCurso123ABC', t: NOW - 1000 },
  });
  const before = s.gtagCalls.length;
  await s.emitVisibility('hidden');
  s.setNow(NOW + UID_TTL + 5_000); // relógio andou sem o temporizador rodar (aba em segundo plano)
  await s.emitVisibility('visible');
  assert.equal(s.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(s.gtagCalls.slice(before), [['set', { user_id: null }]]);

  // Ainda dentro da validade: voltar à aba não muda nada.
  const r = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
    heatingUid: { uid: 'UidCurso123ABC', t: NOW - 1000 },
  });
  const beforeR = r.gtagCalls.length;
  await r.emitVisibility('visible');
  assert.ok(r.local.getItem('heating-uid-v1'));
  assert.deepEqual(r.gtagCalls.slice(beforeR), []);
});

test('oposição: /identidade responde 409, o vínculo desliga com o: 1 neste navegador, o user_id sai e o próximo login não religa', async () => {
  const local = new SpyStorage();
  local.setItem('consent-v1', JSON.stringify({ v: 'granted', t: NOW - 1000 }));
  const s = await setupAuth({ local, initialUser: makeUser(), identityStatus: 409 });
  assert.equal(s.fetchCalls.length, 1);
  assert.deepEqual(JSON.parse(local.getItem('heating-link-v1')!), { v: 'denied', t: NOW, uid: UID, o: 1 });
  assert.equal(local.getItem('heating-uid-v1'), null);
  // P2 da revisão do #212: sem a confirmação do servidor, o GA4 nunca identificou; o 409 só manda o user_id null
  // defensivo e, logado, os anúncios seguem negados (nada de consentimento concedido).
  assert.deepEqual(s.gtagCalls, [...LOGIN_AD_DENY, ['set', { user_id: null }]]);
  assert.ok(!local.writes.some(([k]) => k === 'heating-uid-v1'), 'heating-uid-v1 nunca gravado');
  assert.ok(!local.writes.some(([k, v]) => k === 'heating-link-v1' && JSON.parse(v).s === 1), 'nunca confirmado');
  assert.equal(s.session.getItem('guifav_auth_identified:UidCurso123ABC'), null);
  assert.equal(s.session.getItem('guifav_identidade_sent_v2:UidCurso123ABC'), null, 'não marca como enviada');
  assert.equal(s.pendingTimers(), 0);
  assert.equal(s.warns.length, 0, 'oposição não é falha');
  // A conta continua no menu superior, sem interruptor nem aviso.
  const btn = s.findClass('guifav-auth-btn')!;
  assert.equal(btn.attrs.class, 'nav-btn guifav-auth-btn is-user');
  assertSemAvisoNemInterruptor(s, '409');

  // Próxima página (sessão nova, um dia depois) com o mesmo uid: o login não religa, nada vai ao Worker e o GA4 só
  // recebe a negação de anúncios da sessão logada, sem user_id.
  const next = await setupAuth({ local, now: NOW + DAY, initialUser: makeUser() });
  assert.deepEqual(JSON.parse(local.getItem('heating-link-v1')!), { v: 'denied', t: NOW, uid: UID, o: 1 });
  assert.deepEqual(next.fetchCalls, []);
  assert.deepEqual(next.gtagCalls, LOGIN_AD_DENY);
  assert.equal(local.getItem('heating-uid-v1'), null);

  // Sair e entrar de novo na mesma página também não religa.
  await next.click(next.findClass('guifav-auth-btn')!);
  await next.click(next.body.findAll((e) => e.attrs.role === 'menuitem' && e.tag === 'button')[0]);
  await next.emitAuth(makeUser());
  assert.deepEqual(JSON.parse(local.getItem('heating-link-v1')!), { v: 'denied', t: NOW, uid: UID, o: 1 });
  assert.deepEqual(next.fetchCalls, []);
  assert.ok(!next.gtagCalls.some((c) => isUserIdSet(c, UID)), 'nunca user_id');
  assert.ok(!next.gtagCalls.some((c) => c[0] === 'event'), 'nunca auth_identified');

  // Com cookies recusados, o 409 grava a mesma marca (o user_id null é só defensivo) e a próxima página não manda nada.
  const dl = new Storage();
  dl.setItem('consent-v1', JSON.stringify({ v: 'denied', t: NOW - 1000 }));
  const d = await setupAuth({ local: dl, initialUser: makeUser(), identityStatus: 409 });
  assert.equal(d.fetchCalls.length, 1);
  assert.equal(d.fetchCalls[0].init?.body, 'origem_canal=desconhecida');
  assert.deepEqual(JSON.parse(dl.getItem('heating-link-v1')!), { v: 'denied', t: NOW, uid: UID, o: 1 });
  assert.deepEqual(d.gtagCalls, [['set', { user_id: null }]]);
  const d2 = await setupAuth({ local: dl, initialUser: makeUser() });
  assert.deepEqual(d2.fetchCalls, []);
  assert.deepEqual(d2.gtagCalls, []);
});

test('cabeçalho (28/11): o botão da conta entra logo depois de #theme-toggle dentro de .nav-links; sem o menu superior, nenhum botão e o login continua', async () => {
  const isRoot = (e: El) => (e.attrs.class ?? '').split(' ').includes('guifav-auth');
  const styles = (x: { head: El }) => x.head.findAll((e) => e.attrs.id === 'guifav-auth-style');

  // Deslogado: "Entrar" logo depois do botão de tema, dentro de .nav-links.
  const s = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 } });
  const root = s.findClass('guifav-auth')!;
  assert.ok(root);
  assert.equal(root.tag, 'span');
  assert.equal(root.parentNode, s.navLinks);
  assert.equal(s.themeToggle!.nextSibling, root, 'logo depois do botão de tema');
  assert.deepEqual(s.navLinks!.children.map((c) => c.attrs.id ?? c.attrs.class), ['lang-toggle', 'theme-toggle', 'guifav-auth']);
  assert.equal(s.body.findAll(isRoot).length, 1);
  assert.equal(styles(s).length, 1);
  const btn = root.children[0];
  assert.equal(btn.tag, 'button');
  assert.equal(btn.attrs.type, 'button');
  assert.equal(btn.attrs.class, 'nav-btn guifav-auth-btn');
  assert.equal(btn.textContent, 'Entrar');
  assert.equal(btn.attrs['aria-label'], 'Entrar');
  for (const a of ['title', 'aria-haspopup', 'aria-controls', 'aria-expanded']) assert.equal(btn.getAttribute(a), null, a);
  const menu = root.children[1];
  assert.equal(menu.attrs.class, 'guifav-auth-menu');
  assert.equal(menu.hidden, true);
  assert.equal(root.findAll((e) => e.attrs.id === 'guifav-auth-menu')[0]?.attrs.role, 'menu', 'aria-controls aponta para o menu ARIA');
  assertSemAvisoNemInterruptor(s, 'deslogado');

  // Login na mesma página: o mesmo botão vira a conta, sem duplicar nem sair do lugar.
  await s.emitAuth(makeUser());
  assert.equal(s.body.findAll(isRoot).length, 1);
  assert.equal(s.findClass('guifav-auth'), root);
  assert.equal(s.themeToggle!.nextSibling, root);
  assert.equal(root.children[0], btn);
  assert.equal(btn.attrs.class, 'nav-btn guifav-auth-btn is-user');
  assert.equal(btn.attrs['aria-label'], 'Maria, menu da conta');
  assert.equal(btn.attrs.title, 'Maria');
  assert.equal(btn.attrs['aria-haspopup'], 'menu');
  assert.equal(btn.attrs['aria-controls'], 'guifav-auth-menu');
  assert.equal(btn.attrs['aria-expanded'], 'false');
  assert.ok(!btn.textContent.includes('Entrar'), 'o texto Entrar sai');
  assert.deepEqual(btn.children.map((c) => c.attrs.class), ['guifav-auth-initial']);
  assert.equal(styles(s).length, 1, 'estilo injetado uma vez');
  assertSemAvisoNemInterruptor(s, 'logado');

  // Logout: volta a "Entrar", sem foto nem inicial e sem os atributos do menu.
  await s.emitAuth(null);
  assert.equal(btn.attrs.class, 'nav-btn guifav-auth-btn');
  assert.equal(btn.textContent, 'Entrar');
  assert.deepEqual(btn.children.map((c) => c.tag), ['#text']);
  assert.equal(btn.attrs['aria-label'], 'Entrar');
  for (const a of ['title', 'aria-haspopup', 'aria-controls', 'aria-expanded']) assert.equal(btn.getAttribute(a), null, a);
  assert.equal(s.findClass('guifav-auth-name')?.textContent, '');
  assert.equal(menu.hidden, true);

  // Página sem o menu superior (sem #theme-toggle): nenhum botão nem estilo, mas o login liga o vínculo, identifica e vai
  // ao Worker; o logout também funciona sem botão.
  const n = await setupAuth({ noHeader: true, consent: { v: 'granted', t: NOW - 1000 }, initialUser: makeUser() });
  assert.equal(n.navLinks, null);
  assert.equal(n.body.findAll(isRoot).length, 0);
  assert.equal(n.findClass('guifav-auth-btn'), null);
  assert.equal(n.findClass('guifav-auth-menu'), null);
  assert.equal(styles(n).length, 0);
  assert.deepEqual(JSON.parse(n.local.getItem('heating-link-v1')!), linkOk(NOW));
  assert.deepEqual(n.gtagCalls, [...LOGIN_AD_DENY, ...identifySeq(UID)]);
  assert.equal(n.fetchCalls.length, 1);
  assert.deepEqual(n.warns, []);
  await n.emitAuth(null);
  assert.equal(n.local.getItem('heating-uid-v1'), null);
  assert.equal(n.local.getItem('heating-login-v1'), null);
  assert.equal(n.body.findAll(isRoot).length, 0);

  // Com outro item depois do botão de tema, a conta entra entre os dois (logo depois do tema), não no fim.
  const x = await setupAuth({ extraAfterTheme: true, consent: { v: 'granted', t: NOW - 1000 }, initialUser: makeUser() });
  assert.deepEqual(x.navLinks!.children.map((c) => c.attrs.id ?? c.attrs.class), ['lang-toggle', 'theme-toggle', 'guifav-auth', 'nav-extra']);
  assert.equal(x.themeToggle!.nextSibling, x.findClass('guifav-auth'));

  // Sem o menu superior e deslogado: o One Tap continua valendo, entra no tenant e a sessão identifica normalmente.
  const o = await setupAuth({ noHeader: true, consent: { v: 'granted', t: NOW - 1000 }, initialUser: null, gisAvailable: true });
  assert.equal(o.body.findAll(isRoot).length, 0);
  assert.equal(o.oneTapPrompts.length, 1);
  const cb = o.oneTapInits[0].callback as (r: { credential: string }) => void;
  cb({ credential: 'google-id-token-xyz' });
  await flush();
  assert.equal(o.signInCredCalls.length, 1);
  assert.equal(o.signInCredCalls[0].tenantId, TENANT_ID);
  await o.emitAuth(makeUser());
  assert.deepEqual(o.gtagCalls, [...LOGIN_AD_DENY, ...identifySeq(UID)]);
  assert.equal(o.fetchCalls.length, 1);
  assert.equal(o.body.findAll(isRoot).length, 0);
});

test('avatar (28/11): foto do Google por https vira img sem referrer; outro host, http ou lixo vira a inicial; erro da imagem troca pela inicial; menu com o primeiro nome e nada de email', async () => {
  const FOTO = 'https://lh3.googleusercontent.com/a/ACg8ocJfotoFalsa=s96-c';
  const s = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: makeUser({ photoURL: FOTO }) });
  const btn = s.findClass('guifav-auth-btn')!;
  assert.equal(btn.children.length, 1);
  const img = btn.children[0];
  assert.equal(img.tag, 'img');
  assert.equal(img.attrs.class, 'guifav-auth-avatar');
  assert.equal(img.attrs.src, FOTO);
  assert.equal(img.attrs.alt, '', 'decorativa: o nome está no aria-label');
  assert.equal(img.attrs.referrerpolicy, 'no-referrer');
  assert.equal(img.attrs.width, '24');
  assert.equal(img.attrs.height, '24');
  assert.equal(btn.textContent, '');
  assert.equal(btn.attrs['aria-label'], 'Maria, menu da conta');
  assert.equal(btn.attrs.title, 'Maria');
  assert.equal(s.findClass('guifav-auth-initial'), null);
  assert.equal(s.findClass('guifav-auth-name')?.textContent, 'Conectado como Maria');
  assertSemAvisoNemInterruptor(s, 'com foto');
  assertSemEmail(s, 'com foto');

  // Foto que falha ao carregar: a inicial entra no lugar da img (uma vez só).
  img.emit('error');
  assert.equal(img.parentNode, null);
  assert.deepEqual(btn.children.map((c) => c.attrs.class), ['guifav-auth-initial']);
  assert.equal(btn.textContent, 'M');
  assert.equal(btn.children[0].attrs['aria-hidden'], 'true');
  img.emit('error');
  assert.equal(btn.children.length, 1);
  assertSemEmail(s, 'depois do erro');

  // Outro host, http, sufixo enganoso ou valor que não é URL: só a inicial, nunca img.
  for (const photoURL of [
    'https://exemplo.com/foto.png',
    'http://lh3.googleusercontent.com/a/x',
    'https://lh3.googleusercontent.com.evil.example/a',
    'https://evilgoogleusercontent.com/a',
    // Só lh3, o endereço citado na política (revisão da rodada 2 do #212).
    'https://lh4.googleusercontent.com/a/x',
    'https://googleusercontent.com/a/x',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    'não é uma url',
    '',
    null,
  ]) {
    const r = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: makeUser({ photoURL }) });
    const b = r.findClass('guifav-auth-btn')!;
    assert.equal(b.findAll((e) => e.tag === 'img').length, 0, String(photoURL));
    assert.deepEqual(b.children.map((c) => c.attrs.class), ['guifav-auth-initial'], String(photoURL));
    assert.equal(b.textContent, 'M', String(photoURL));
    assertSemEmail(r, String(photoURL));
  }

  // Sem nome, a conta aparece como "Conta" com a inicial "?"; nome com espaços e minúsculo vira o primeiro nome e a
  // inicial maiúscula.
  const semNome = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: makeUser({ displayName: null }) });
  assert.equal(semNome.findClass('guifav-auth-btn')?.textContent, '?');
  assert.equal(semNome.findClass('guifav-auth-btn')?.attrs['aria-label'], 'Conta, menu da conta');
  assert.equal(semNome.findClass('guifav-auth-name')?.textContent, 'Conectado como Conta');
  const minusculo = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    initialUser: makeUser({ displayName: '  joão  da silva ' }),
  });
  assert.equal(minusculo.findClass('guifav-auth-btn')?.textContent, 'J');
  assert.equal(minusculo.findClass('guifav-auth-btn')?.attrs['aria-label'], 'joão, menu da conta');

  // Troca de conta na mesma página: a foto da conta anterior sai.
  const t = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: makeUser({ photoURL: FOTO }) });
  await t.emitAuth(makeUser({ uid: 'UidOutraConta9', displayName: 'Bruno Lima', photoURL: null }));
  const tb = t.findClass('guifav-auth-btn')!;
  assert.equal(tb.findAll((e) => e.tag === 'img').length, 0);
  assert.equal(tb.textContent, 'B');
  assert.equal(t.findClass('guifav-auth-name')?.textContent, 'Conectado como Bruno');
});

test('Claude P3 (rodada 5): antes do Firebase, uid de outra pessoa gravado por outra aba tira o user_id do <head>', async () => {
  const s = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
    heatingUid: { uid: 'UidCurso123ABC', t: NOW - 1000 },
  });
  const before = s.gtagCalls.length;
  const outro = JSON.stringify({ uid: 'UidOutraConta9', t: NOW });
  await s.emitStorage('heating-uid-v1', outro);
  assert.deepEqual(s.gtagCalls.slice(before), [['set', { user_id: null }]]);
  assert.equal(s.local.getItem('heating-uid-v1'), outro, 'não apaga a chave da outra aba');
  assert.equal(s.pendingTimers(), 0);
});

test('Claude P3 (rodada 5): 409 que chega depois de trocar de conta não desliga o vínculo de quem está logado agora', async () => {
  const responders: Array<(r: { ok: boolean; status: number }) => void> = [];
  const s = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
    initialUser: makeUser(),
    identityFetch: () => new Promise((res) => { responders.push(res); }),
  });
  assert.equal(s.fetchCalls.length, 1);
  // Outra conta entra antes da resposta, com o vínculo dela já ligado neste navegador.
  s.local.setItem('heating-link-v1', JSON.stringify({ v: 'granted', t: NOW, uid: 'UidOutraConta9' }));
  await s.emitAuth(makeUser({ uid: 'UidOutraConta9', displayName: 'Outra Pessoa' }));
  assert.equal(responders.length, 2, 'uma chamada por conta');
  responders[0]({ ok: false, status: 409 }); // resposta atrasada da conta anterior
  responders[1]({ ok: true, status: 204 });
  await flush();
  const link = JSON.parse(s.local.getItem('heating-link-v1') || 'null');
  assert.deepEqual([link.v, link.uid], ['granted', 'UidOutraConta9'], 'o 409 da conta anterior não mexe na atual');
  assert.ok(s.gtagCalls.some((c) => isUserIdSet(c, 'UidOutraConta9')));
  const last = s.gtagCalls.filter((c) => c[0] === 'set' && typeof c[1] === 'object' && c[1] !== null && 'user_id' in (c[1] as object)).pop();
  assert.deepEqual(last, ['set', { user_id: 'UidOutraConta9' }]);
});

test('Kimi P1 (rodada 6): sessão logada sem vínculo (oposição) nega anúncios, marca login e só devolve anúncios no logout', async () => {
  const s = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, heatingLink: OPPOSED_LINK, initialUser: makeUser() });
  assert.deepEqual(s.gtagCalls, LOGIN_AD_DENY);
  assert.ok(s.local.getItem('heating-login-v1'));
  assert.deepEqual(s.fetchCalls, []);
  // Logout (Firebase propaga null): a marca sai e os anúncios voltam, porque o vínculo não está ligado.
  const beforeOut = s.gtagCalls.length;
  await s.emitAuth(null);
  assert.equal(s.local.getItem('heating-login-v1'), null);
  // Kimi P2 (rodada 7): user_id null e depois anúncios e os dois sinais juntos de volta ao consentimento comum.
  assert.deepEqual(s.gtagCalls.slice(beforeOut), [
    ['set', { user_id: null }],
    ['consent', 'update', AD_CONSENT_GRANTED],
    ['set', 'allow_google_signals', true],
    ['set', 'allow_ad_personalization_signals', true],
  ]);

  // Com o vínculo ligado no navegador (o que todo login faz), o logout não devolve anúncios.
  const r = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: makeUser() });
  assert.deepEqual(r.gtagCalls, [...LOGIN_AD_DENY, ...identifySeq(UID)]);
  const beforeR = r.gtagCalls.length;
  await r.emitAuth(null);
  assert.equal(r.local.getItem('heating-login-v1'), null);
  assert.equal(r.gtagCalls.slice(beforeR).filter((c) => c[0] === 'consent').length, 0);

  // Cookies recusados: login não manda nada ao GA4 (anúncios já negados por padrão), mas marca o login e manda o POST
  // sem a origem.
  const q = await setupAuth({ consent: { v: 'denied', t: NOW - 1000 }, initialUser: makeUser() });
  assert.deepEqual(q.gtagCalls, []);
  assert.ok(q.local.getItem('heating-login-v1'));
  assert.equal(q.fetchCalls.length, 1);
  assert.equal(q.fetchCalls[0].init?.body, 'origem_canal=desconhecida');
});

test('Kimi P2 (rodada 6): logout em outra aba suprime o One Tap nesta aba; Kimi P3: Sair pelo teclado devolve o foco', async () => {
  const s = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: makeUser(), gisAvailable: true });
  assert.equal(s.session.getItem('guifav_one_tap_suppressed'), null);
  await s.emitAuth(null); // Sair feito em outra aba
  assert.equal(s.session.getItem('guifav_one_tap_suppressed'), '1');
  assert.equal(s.oneTapPrompts.length, 0, 'o convite não aparece logo depois do logout remoto');
  // Visitante que nunca entrou continua vendo o One Tap (a supressão só vem de uma saída).
  const fresh = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: null, gisAvailable: true });
  assert.equal(fresh.oneTapPrompts.length, 1);

  const k = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' }, initialUser: makeUser() });
  const btn = k.findClass('guifav-auth-btn')!;
  await k.click(btn);
  const sair = k.body.findAll((e) => e.attrs.role === 'menuitem' && e.tag === 'button')[0];
  assert.equal(sair.textContent, 'Sair da conta');
  sair.focus();
  await k.click(sair);
  assert.equal(k.activeElement(), btn, 'o foco volta ao botão da conta');
});

test('Kimi P1 (rodada 6): sem a marca de login gravável, a sessão confirmada ainda segura anúncios depois do 409; guifavAuthIdentified', async () => {
  let responder: ((r: { ok: boolean; status: number }) => void) | null = null;
  const s = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    initialUser: makeUser(),
    identityFetch: () => new Promise((res) => {
      responder = res;
    }),
  });
  const authIdentified = () => (s.win.guifavAuthIdentified as () => boolean)();
  assert.equal(authIdentified(), true);
  assert.deepEqual(s.gtagCalls, LOGIN_AD_DENY, 'POST em andamento: vínculo sem confirmação, sem user_id');
  // Armazenamento sem a marca (bloqueado ou apagado): a oposição que chega (409) desliga o vínculo logado sem devolver
  // anúncios.
  s.local.removeItem('heating-login-v1');
  const before = s.gtagCalls.length;
  assert.ok(responder, 'POST em andamento');
  responder!({ ok: false, status: 409 });
  await flush();
  assert.deepEqual(JSON.parse(s.local.getItem('heating-link-v1')!), { v: 'denied', t: NOW, uid: UID, o: 1 });
  assert.deepEqual(s.gtagCalls.slice(before), [['set', { user_id: null }]]);
  assert.equal(authIdentified(), true, 'logado sem vínculo: o consent.js mantém anúncios negados');
  // Logout: sem sessão, marca nem vínculo, o banner volta a conceder e os anúncios voltam aqui.
  const beforeOut = s.gtagCalls.length;
  await s.emitAuth(null);
  assert.equal(authIdentified(), false, 'depois do logout e sem vínculo, o banner volta a conceder');
  assert.deepEqual(s.gtagCalls.slice(beforeOut), [
    ['set', { user_id: null }],
    ['consent', 'update', AD_CONSENT_GRANTED],
    ['set', 'allow_google_signals', true],
    ['set', 'allow_ad_personalization_signals', true],
  ]);
});

test('Claude P3 (rodada 7) e Kimi P2 (rodada 8): no Sim, o auth.js só nega quando a marca de login não é legível; com o vínculo ligado, identifica de uma vez', async () => {
  // Logado com oposição e a marca legível: o consent.js nega ad_* e os dois sinais na hora; o auth.js não repete.
  const s = await setupAuth({ idbMode: 'session', heatingLink: OPPOSED_LINK, initialUser: makeUser() });
  assert.ok(s.local.getItem('heating-login-v1'));
  await s.emitConsent('granted');
  assert.deepEqual(s.gtagCalls, []);
  assert.deepEqual(s.fetchCalls, []);

  // Sessão confirmada nesta página mas a marca sumiu (armazenamento bloqueado ou apagado): o auth.js nega no Sim.
  const r = await setupAuth({ idbMode: 'session', heatingLink: OPPOSED_LINK, initialUser: makeUser() });
  r.local.removeItem('heating-login-v1');
  await r.emitConsent('granted');
  assert.deepEqual(r.gtagCalls, LOGIN_AD_DENY);

  // Sem sessão nem vínculo: o Sim não nega nada.
  const q = await setupAuth({ idbMode: 'session', initialUser: null });
  await q.emitConsent('granted');
  assert.deepEqual(q.gtagCalls, []);

  // Login sem resposta no banner (vínculo ligado no login): o Sim identifica de uma vez, sem negar duas vezes, e não
  // repete o POST feito antes do banner.
  const k = await setupAuth({ idbMode: 'session', initialUser: makeUser() });
  assert.deepEqual(k.gtagCalls, []);
  assert.equal(k.fetchCalls.length, 1);
  await k.emitConsent('granted');
  assert.deepEqual(k.gtagCalls, identifySeq(UID));
  assert.equal(k.fetchCalls.length, 1);
});

test('Kimi P2 e P3 (rodada 7): Não -> Sim logado sem vínculo desliga os sinais só pelo consent.js; com vínculo identifica; logout remoto com foco no menu devolve o foco', async () => {
  // Não -> Sim logado com oposição: quem nega ad_* e os sinais é o consent.js (testado em consent.test.ts); o auth.js
  // não duplica.
  const s = await setupAuth({ consent: { v: 'denied', t: NOW - 1000 }, heatingLink: OPPOSED_LINK, initialUser: makeUser() });
  assert.deepEqual(s.gtagCalls, []);
  await s.emitConsent('granted');
  assert.deepEqual(s.gtagCalls, []);

  // Não -> Sim logado com o vínculo ligado: identifica uma vez, com a negação só dentro da identificação.
  const v = await setupAuth({ consent: { v: 'denied', t: NOW - 1000 }, initialUser: makeUser() });
  assert.deepEqual(v.gtagCalls, []);
  assert.equal(v.fetchCalls.length, 1);
  await v.emitConsent('granted');
  assert.deepEqual(v.gtagCalls, identifySeq(UID));
  assert.equal(v.fetchCalls.length, 1);

  const k = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, heatingLink: { v: 'granted', t: NOW - 1000, uid: UID }, initialUser: makeUser() });
  const btn = k.findClass('guifav-auth-btn')!;
  await k.click(btn);
  const sair = k.body.findAll((e) => e.attrs.role === 'menuitem')[0];
  assert.equal(k.activeElement(), sair);
  await k.emitAuth(null); // Sair feito em outra aba
  assert.equal(k.activeElement(), btn, 'o foco sai do item escondido e volta ao botão');
  assert.equal(btn.textContent, 'Entrar');
  assert.equal(k.findClass('guifav-auth-menu')?.hidden, true);

  // Fechar o menu com clique fora não rouba o foco de onde a pessoa clicou.
  const c = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, heatingLink: { v: 'granted', t: NOW - 1000, uid: UID }, initialUser: makeUser() });
  await c.click(c.findClass('guifav-auth-btn')!);
  const input = c.body.appendChild(c.createElement('input'));
  input.focus();
  await c.clickOutside();
  assert.equal(c.activeElement(), input);
});

test('Kimi P2 (rodada 8): outra aba que entra na conta ou liga o vínculo nega anúncios e sinais aqui na hora', async () => {
  // Esta aba deslogada (Firebase sem usuário), cookies aceitos: outra aba entra e grava a marca de login.
  const s = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: null });
  const before = s.gtagCalls.length;
  await s.emitStorage('heating-login-v1', JSON.stringify({ t: NOW }));
  assert.deepEqual(s.gtagCalls.slice(before), LOGIN_AD_DENY);

  // Outra aba liga o vínculo.
  const r = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: null });
  const beforeR = r.gtagCalls.length;
  await r.emitStorage('heating-link-v1', JSON.stringify({ v: 'granted', t: NOW, uid: 'UidCurso123ABC' }));
  assert.deepEqual(r.gtagCalls.slice(beforeR).slice(0, 3), LOGIN_AD_DENY);

  // Marca apagada ou vínculo desligado em outra aba não nega (só volta ao consentimento comum); cookies recusados também não.
  const q = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: null });
  const beforeQ = q.gtagCalls.length;
  await q.emitStorage('heating-login-v1', null);
  await q.emitStorage('heating-link-v1', JSON.stringify({ v: 'denied', t: NOW, uid: 'UidCurso123ABC' }));
  assert.ok(!q.gtagCalls.slice(beforeQ).some((c) => c[0] === 'set' && c[1] === 'allow_google_signals' && c[2] === false));
  assert.ok(!q.gtagCalls.slice(beforeQ).some((c) => c[0] === 'consent' && (c[2] as { ad_storage?: string }).ad_storage === 'denied'));
  const n = await setupAuth({ consent: { v: 'denied', t: NOW - 1000 }, initialUser: null });
  await n.emitStorage('heating-login-v1', JSON.stringify({ t: NOW }));
  assert.deepEqual(n.gtagCalls, []);
});


test('Claude P4 (rodada 8): antes do Firebase, vínculo apagado em outra aba sem marca de login devolve anúncios e sinais', async () => {
  const s = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
    heatingUid: { uid: 'UidCurso123ABC', t: NOW - 1000 },
  });
  const before = s.gtagCalls.length;
  await s.emitStorage('heating-link-v1', null);
  assert.deepEqual(s.gtagCalls.slice(before), [
    ['set', { user_id: null }],
    ['consent', 'update', AD_CONSENT_GRANTED],
    ['set', 'allow_google_signals', true],
    ['set', 'allow_ad_personalization_signals', true],
  ]);
  // Com a marca de login, o mesmo apagamento só tira o user_id.
  const r = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
    heatingUid: { uid: 'UidCurso123ABC', t: NOW - 1000 },
  });
  r.local.setItem('heating-login-v1', JSON.stringify({ t: NOW }));
  const beforeR = r.gtagCalls.length;
  await r.emitStorage('heating-link-v1', null);
  assert.deepEqual(r.gtagCalls.slice(beforeR), [['set', { user_id: null }]]);
});

test('Roger P2 (86e90be): login e logout em outra aba, com esta aba deslogada, devolvem anúncios e sinais sem recarregar', async () => {
  const s = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: null });
  const before = s.gtagCalls.length;
  await s.emitStorage('heating-login-v1', JSON.stringify({ t: NOW }));
  await s.emitStorage('heating-login-v1', null);
  assert.deepEqual(s.gtagCalls.slice(before), [
    ...LOGIN_AD_DENY,
    ['consent', 'update', AD_CONSENT_GRANTED],
    ['set', 'allow_google_signals', true],
    ['set', 'allow_ad_personalization_signals', true],
  ]);

  // Vínculo ligado e depois desligado em outra aba, esta aba deslogada e sem user_id: o mesmo.
  const r = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: null });
  const beforeR = r.gtagCalls.length;
  await r.emitStorage('heating-link-v1', JSON.stringify({ v: 'granted', t: NOW, uid: 'UidCurso123ABC' }));
  await r.emitStorage('heating-link-v1', JSON.stringify({ v: 'denied', t: NOW, uid: 'UidCurso123ABC' }));
  const after = r.gtagCalls.slice(beforeR);
  assert.deepEqual(after.slice(0, 3), LOGIN_AD_DENY);
  assert.deepEqual(after.filter((c) => c[0] === 'consent').pop(), ['consent', 'update', AD_CONSENT_GRANTED]);
  assert.ok(after.some((c) => c[0] === 'set' && c[1] === 'allow_google_signals' && c[2] === true));

  // Marca apagada, mas esta aba continua logada (Firebase confirma) ou com o vínculo ligado: nada volta.
  const q = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: makeUser() });
  const beforeQ = q.gtagCalls.length;
  await q.emitStorage('heating-login-v1', null);
  assert.ok(!q.gtagCalls.slice(beforeQ).some((c) => c[0] === 'consent'));
  // Cookies recusados: nada volta.
  const n = await setupAuth({ consent: { v: 'denied', t: NOW - 1000 }, initialUser: null });
  await n.emitStorage('heating-login-v1', null);
  assert.deepEqual(n.gtagCalls, []);
});

test('Kimi P2 (rodada 9): logout em outra aba antes da primeira resposta do Firebase desta aba', async () => {
  // A marca existia no carregamento (o <head> negou anúncios); o Firebase daqui responde sem usuário.
  const local = new Storage();
  local.setItem('consent-v1', JSON.stringify({ v: 'granted', t: NOW - 1000 }));
  local.setItem('heating-login-v1', JSON.stringify({ t: NOW - 1000 }));
  const s = await setupAuth({ local, gisAvailable: true });
  const before = s.gtagCalls.length;
  await s.emitAuth(null);
  assert.equal(local.getItem('heating-login-v1'), null);
  assert.equal(s.session.getItem('guifav_one_tap_suppressed'), '1');
  assert.equal(s.oneTapPrompts.length, 0, 'sem One Tap logo depois da saída');
  assert.deepEqual(s.gtagCalls.slice(before), [
    ['consent', 'update', AD_CONSENT_GRANTED],
    ['set', 'allow_google_signals', true],
    ['set', 'allow_ad_personalization_signals', true],
  ]);

  // Se a remoção da marca chega antes pelo evento storage, a restauração acontece ali e a resposta do Firebase não repete.
  const local2 = new Storage();
  local2.setItem('consent-v1', JSON.stringify({ v: 'granted', t: NOW - 1000 }));
  local2.setItem('heating-login-v1', JSON.stringify({ t: NOW - 1000 }));
  const r = await setupAuth({ local: local2, gisAvailable: true });
  const beforeR = r.gtagCalls.length;
  await r.emitStorage('heating-login-v1', null);
  await r.emitAuth(null);
  assert.equal(r.gtagCalls.slice(beforeR).filter((c) => c[0] === 'consent').length, 1);
  // Claude P2 (rodada 10): nessa ordem (Sair termina lá antes do Firebase daqui responder), o One Tap também fica suprimido.
  assert.equal(r.session.getItem('guifav_one_tap_suppressed'), '1');
  assert.equal(r.oneTapPrompts.length, 0);

  // Visitante sem marca: a primeira resposta sem usuário não suprime o One Tap nem mexe em anúncios.
  const v = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, gisAvailable: true });
  await v.emitAuth(null);
  assert.equal(v.session.getItem('guifav_one_tap_suppressed'), null);
  assert.deepEqual(v.gtagCalls, []);
});

test('Kimi P2 (rodada 11 do #203): track.js só agenda o auth.js depois do load da página', () => {
  function run(readyState: string, withIdle = true) {
    const winHandlers: Record<string, Array<() => void>> = {};
    const idleCalls: Array<() => void> = [];
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const appended: El[] = [];
    const html = new El('html');
    const body = html.appendChild(new El('body'));
    const origAppend = body.appendChild.bind(body);
    body.appendChild = (c: El) => { appended.push(c); return origAppend(c); };
    const ctx: Record<string, unknown> = {
      document: {
        documentElement: html, body, readyState, baseURI: 'https://guifav.dev/', referrer: '', cookie: '',
        createElement: (t: string) => new El(t), querySelector: () => null, addEventListener: () => {},
      },
      location: { hostname: 'guifav.dev', pathname: '/', href: 'https://guifav.dev/' },
      sessionStorage: new Storage(), localStorage: new Storage(), URL, JSON, Date,
      setTimeout: (fn: () => void, ms: number) => timers.push({ fn, ms }),
      addEventListener: (t: string, fn: () => void) => { (winHandlers[t] ??= []).push(fn); },
    };
    if (withIdle) ctx.requestIdleCallback = (fn: () => void) => idleCalls.push(fn);
    ctx.window = ctx;
    vm.runInContext(TRACK_SRC, vm.createContext(ctx));
    return { winHandlers, idleCalls, appended, timers };
  }
  const loading = run('loading');
  assert.equal(loading.idleCalls.length, 0, 'nada agendado antes do load');
  assert.equal((loading.winHandlers.load ?? []).length, 1);
  loading.winHandlers.load[0]();
  assert.equal(loading.idleCalls.length, 1, 'agenda no load');
  loading.idleCalls[0]();
  assert.ok(loading.appended.some((e) => e.tag === 'script' && String(e.attrs.src).startsWith('/assets/auth.js?v=')));

  const complete = run('complete');
  assert.equal(complete.idleCalls.length, 1, 'página já carregada: agenda na hora');
  assert.equal((complete.winHandlers.load ?? []).length, 0);

  // interactive (DOM pronto, recursos ainda carregando) também espera o load.
  const interactive = run('interactive');
  assert.equal(interactive.idleCalls.length, 0);
  assert.equal((interactive.winHandlers.load ?? []).length, 1);

  // Sem requestIdleCallback: o fallback de 1,5 s só é agendado depois do load.
  const noIdle = run('loading', false);
  const authTimers = () => noIdle.timers.filter((t) => t.ms === 1500);
  assert.equal(authTimers().length, 0, 'nada antes do load');
  noIdle.winHandlers.load[0]();
  assert.equal(authTimers().length, 1);
  authTimers()[0].fn();
  assert.ok(noIdle.appended.some((e) => e.tag === 'script' && String(e.attrs.src).startsWith('/assets/auth.js?v=')));
});

test('Kimi P2 (rodada 11 do #203): GIS que termina de carregar depois de um logout em outra aba não abre o One Tap', async () => {
  const s = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: null });
  assert.equal(s.gisScripts().length, 1, 'GIS sendo baixado');
  await s.emitStorage('heating-login-v1', JSON.stringify({ t: NOW }));
  await s.emitStorage('heating-login-v1', null);
  s.finishGisLoad();
  await flush();
  assert.equal(s.oneTapPrompts.length, 0);

  // Cookies apagados em outra aba (consent-v1 some) enquanto o GIS baixa: também não abre.
  const k = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: null });
  k.local.removeItem('consent-v1');
  k.finishGisLoad();
  await flush();
  assert.equal(k.oneTapPrompts.length, 0);
  // Kimi P3 (rodada 1 do #205): a tentativa rearma, e a próxima resposta ao banner abre o convite.
  await k.emitConsent('granted');
  assert.equal(k.oneTapPrompts.length, 1);
  // Supressão continua valendo mesmo rearmado.
  const z = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: null });
  await z.emitStorage('heating-login-v1', JSON.stringify({ t: NOW }));
  await z.emitStorage('heating-login-v1', null);
  z.finishGisLoad();
  await flush();
  await z.emitConsent('granted');
  assert.equal(z.oneTapPrompts.length, 0);

  // Controle: sem saída no meio, o GIS carregado abre o convite.
  const c = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: null });
  c.finishGisLoad();
  await flush();
  assert.equal(c.oneTapPrompts.length, 1);
});

test('P3 (rodada 11 do #203): marca gravada em outra aba não suprime; apagada cancela o convite aberto', async () => {
  const s = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: null, gisAvailable: true });
  assert.equal(s.oneTapPrompts.length, 1, 'convite aberto para o visitante');
  await s.emitStorage('heating-login-v1', JSON.stringify({ t: NOW }));
  assert.equal(s.session.getItem('guifav_one_tap_suppressed'), null, 'login em outra aba não é saída');
  assert.equal(s.oneTapCancels.length, 0);
  await s.emitStorage('heating-login-v1', null);
  assert.equal(s.session.getItem('guifav_one_tap_suppressed'), '1');
  assert.equal(s.oneTapCancels.length, 1, 'o convite aberto é cancelado');
});

test('login vira conversão (#197): o POST /identidade leva a origem da visita urlencoded, só com rótulos', async () => {
  const s = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
  });
  s.win.guifavOrigin = {
    current: () => ({ canal: 'busca', fonte: 'google', utm_source: 'news', utm_medium: null, utm_campaign: 'lanc-1', entrada: '/blog/x/' }),
  };
  await s.emitAuth(makeUser());
  assert.equal(s.fetchCalls.length, 1);
  const init = s.fetchCalls[0].init as { headers: Record<string, string>; body?: string };
  assert.deepEqual(init.headers, { Authorization: 'Bearer jwt.token.falso', 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.equal(init.body, 'origem_canal=busca&origem_fonte=google&utm_source=news&utm_campaign=lanc-1&origem_entrada=%2Fblog%2Fx%2F');

  // Kimi P2 (rodada 8 do #206): valores fora do padrão (URL, termo buscado, identificador, maiúsculas) não saem do navegador.
  const h = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
  });
  h.win.guifavOrigin = {
    current: () => ({
      canal: 'busca', fonte: 'Google Ads', utm_source: 'https://evil.example/?gclid=abc', utm_medium: 'como fazer rag',
      utm_campaign: 'ok_1', entrada: '/blog/x/?q=termo buscado',
    }),
  };
  await h.emitAuth(makeUser());
  const initH = h.fetchCalls[0].init as { body?: string };
  assert.equal(initH.body, 'origem_canal=busca&utm_campaign=ok_1');
  // Caminho acima de 200 caracteres também não sai.
  const l = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
  });
  l.win.guifavOrigin = { current: () => ({ canal: 'direto', entrada: '/' + 'a'.repeat(200) }) };
  await l.emitAuth(makeUser());
  assert.equal((l.fetchCalls[0].init as { body?: string }).body, 'origem_canal=direto');
  assert.ok(!String(init.body).includes('@'), 'nunca o email');

  // Sem guifavOrigin (track.js ausente) ou com valor estranho: corpo só com a origem desconhecida.
  const r = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
  });
  r.win.guifavOrigin = { current: () => { throw new Error('quebrado'); } };
  await r.emitAuth(makeUser());
  const initR = r.fetchCalls[0].init as { headers: Record<string, string>; body?: string };
  assert.deepEqual(initR.headers, { Authorization: 'Bearer jwt.token.falso', 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.equal(initR.body, 'origem_canal=desconhecida');
});

test('Kimi P2 (rodada 10 do #206): marca de envio do auth.js antigo na mesma aba não impede o envio com a origem', async () => {
  const session = new Storage();
  session.setItem('guifav_identidade_sent:UidCurso123ABC', '1'); // gravada pelo auth.js antigo (envio sem corpo)
  const s = await setupAuth({
    session,
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
    initialUser: makeUser(),
  });
  assert.equal(s.fetchCalls.length, 1, 'o auth.js atual manda uma vez, já com corpo');
  assert.equal(session.getItem('guifav_identidade_sent_v2:UidCurso123ABC'), '1');
  const s2 = await setupAuth({
    session,
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: 'UidCurso123ABC' },
    initialUser: makeUser(),
  });
  assert.equal(s2.fetchCalls.length, 0, 'e só uma vez por sessão');
});

test('P2 da revisão do #212: o GA4 só identifica depois de o /identidade confirmar o vínculo (s: 1); Sim e outra aba sem confirmação no meio não adiantam', async () => {
  const local = new SpyStorage();
  local.setItem('consent-v1', JSON.stringify({ v: 'granted', t: NOW - 1000 }));
  const pend = identidadePendente();
  const s = await setupAuth({ local, initialUser: makeUser(), identityFetch: pend.fetch });

  // POST em andamento: vínculo ligado sem s, a sessão logada só nega anúncios; nada de user_id, heating-uid-v1 nem
  // auth_identified, e nenhum temporizador do heating-uid-v1.
  assert.equal(s.fetchCalls.length, 1);
  assert.deepEqual(JSON.parse(local.getItem('heating-link-v1')!), { v: 'granted', t: NOW, uid: UID });
  assert.deepEqual(s.gtagCalls, LOGIN_AD_DENY);
  assert.equal(local.getItem('heating-uid-v1'), null);
  assert.equal(s.pendingTimers(), 0);
  assert.equal((s.win.guifavAuthIdentified as () => boolean)(), true, 'o consent.js mantém anúncios negados');

  // Sim de novo no banner enquanto o POST não volta: nada de identificar nem de segundo POST.
  await s.emitConsent('granted');
  assert.deepEqual(s.gtagCalls, LOGIN_AD_DENY);
  assert.equal(s.fetchCalls.length, 1);

  // Servidor confirma: s: 1 com o instante da confirmação, marca de envio da sessão e identificação completa.
  s.setNow(NOW + 2000);
  pend.responder(204);
  await flush();
  assert.deepEqual(JSON.parse(local.getItem('heating-link-v1')!), linkOk(NOW + 2000));
  assert.equal(s.session.getItem('guifav_identidade_sent_v2:UidCurso123ABC'), '1');
  assert.deepEqual(s.gtagCalls, [...LOGIN_AD_DENY, ...identifySeq(UID)]);
  assert.deepEqual(JSON.parse(local.getItem('heating-uid-v1')!), { uid: UID, t: NOW + 2000 });
  // heating-uid-v1 só foi gravado depois da confirmação.
  const confirmWrite = local.writes.findIndex(([k, v]) => k === 'heating-link-v1' && JSON.parse(v).s === 1);
  const firstUidWrite = local.writes.findIndex(([k]) => k === 'heating-uid-v1');
  assert.ok(confirmWrite >= 0 && firstUidWrite > confirmWrite, 'heating-uid-v1 depois do s: 1');
  assert.equal(s.fetchCalls.length, 1);
  assert.deepEqual(s.warns, []);

  // Outra aba confirma o vínculo (s: 1) enquanto o POST daqui está pendente: a confirmação de lá não vale nesta aba
  // (rodada 2 do #212), que só reafirma a negação; a identificação vem com a resposta ok do POST daqui, uma vez.
  const po = identidadePendente();
  const o = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: makeUser(), identityFetch: po.fetch });
  assert.deepEqual(o.gtagCalls, LOGIN_AD_DENY);
  const beforeO = o.gtagCalls.length;
  await o.emitStorage('heating-link-v1', JSON.stringify(linkOk(NOW)));
  assert.deepEqual(o.gtagCalls.slice(beforeO), LOGIN_AD_DENY);
  assert.equal(o.local.getItem('heating-uid-v1'), null);
  po.responder(204);
  await flush();
  assert.deepEqual(o.gtagCalls.slice(beforeO), [...LOGIN_AD_DENY, ...identifySeq(UID)]);

  // Outra aba liga o vínculo sem confirmar: aqui só reafirma a negação, sem user_id.
  const pp = identidadePendente();
  const p = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: makeUser(), identityFetch: pp.fetch });
  const beforeP = p.gtagCalls.length;
  await p.emitStorage('heating-link-v1', JSON.stringify({ v: 'granted', t: NOW, uid: UID }));
  assert.deepEqual(p.gtagCalls.slice(beforeP), LOGIN_AD_DENY);
  assert.equal(p.local.getItem('heating-uid-v1'), null);

  // Vínculo de outro uid com s: 1 não confirma este uid.
  const pq = identidadePendente();
  const q = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: linkOk(NOW - DAY, 'UidOutraConta9'),
    initialUser: makeUser(),
    identityFetch: pq.fetch,
  });
  assert.deepEqual(JSON.parse(q.local.getItem('heating-link-v1')!), { v: 'granted', t: NOW, uid: UID });
  assert.deepEqual(q.gtagCalls, LOGIN_AD_DENY);

  // Marca de envio da sessão (POST aceito por um auth.js de antes do s: 1) vale como confirmação: identifica sem novo
  // POST e grava s: 1.
  const session = new Storage();
  session.setItem('guifav_identidade_sent_v2:UidCurso123ABC', '1');
  const legado = await setupAuth({
    session,
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - DAY, uid: UID },
    initialUser: makeUser(),
  });
  assert.deepEqual(legado.fetchCalls, []);
  assert.deepEqual(JSON.parse(legado.local.getItem('heating-link-v1')!), linkOk(NOW));
  assert.deepEqual(legado.gtagCalls, [...LOGIN_AD_DENY, ...identifySeq(UID)]);
  assert.deepEqual(JSON.parse(legado.local.getItem('heating-uid-v1')!), { uid: UID, t: NOW });

  // Aba identificada cujo vínculo perde a confirmação sem evento (storage perdido; outra aba gravou um vínculo novo sem
  // s: 1): no vencimento de heating-uid-v1, a chave não renova e o user_id sai.
  const v = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, heatingLink: linkOk(NOW - DAY), initialUser: makeUser() });
  assert.ok(v.gtagCalls.some((c) => isUserIdSet(c, UID)));
  v.local.setItem('heating-link-v1', JSON.stringify({ v: 'granted', t: NOW, uid: UID }));
  const beforeV = v.gtagCalls.length;
  await v.advance(UID_TTL + 1000);
  assert.equal(v.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(v.gtagCalls.slice(beforeV), [['set', { user_id: null }]]);
  assert.equal(v.pendingTimers(), 0);
});

test('P2 da revisão do #212: 409 no primeiro login, com cookies aceitos, nunca produz user_id, heating-uid-v1 nem auth_identified em momento algum', async () => {
  const local = new SpyStorage();
  local.setItem('consent-v1', JSON.stringify({ v: 'granted', t: NOW - 1000 }));
  const pend = identidadePendente();
  const s = await setupAuth({ local, initialUser: makeUser(), identityFetch: pend.fetch });
  const nunca = (x: { gtagCalls: unknown[][]; session: Storage }, label: string) => {
    assert.ok(!x.gtagCalls.some((c) => isUserIdSet(c, UID)), `${label}: nunca user_id`);
    assert.ok(!x.gtagCalls.some((c) => c[0] === 'event'), `${label}: nunca auth_identified`);
    assert.ok(!local.writes.some(([k]) => k === 'heating-uid-v1'), `${label}: heating-uid-v1 nunca gravado`);
    assert.ok(!local.writes.some(([k, v]) => k === 'heating-link-v1' && JSON.parse(v).s === 1), `${label}: nunca confirmado`);
    assert.equal(x.session.getItem('guifav_auth_identified:UidCurso123ABC'), null, label);
  };
  nunca(s, 'POST em andamento');

  // Sim no banner, aba escondida e de volta e o relógio passando dos 30 min: nada identifica antes da resposta.
  await s.emitConsent('granted');
  await s.emitVisibility('hidden');
  await s.emitVisibility('visible');
  await s.advance(UID_TTL + 1000);
  nunca(s, 'antes da resposta');

  pend.responder(409);
  await flush();
  nunca(s, 'depois do 409');
  assert.deepEqual(JSON.parse(local.getItem('heating-link-v1')!), { v: 'denied', t: NOW + UID_TTL + 1000, uid: UID, o: 1 });
  assert.deepEqual(s.gtagCalls, [...LOGIN_AD_DENY, ['set', { user_id: null }]]);
  assert.equal(s.session.getItem('guifav_identidade_sent_v2:UidCurso123ABC'), null);
  assert.deepEqual(s.warns, []);

  // Próxima página na mesma sessão: nada de POST nem identificação.
  const s2 = await setupAuth({ local, session: s.session, now: NOW + UID_TTL + 2000, initialUser: makeUser() });
  nunca(s2, 'próxima página');
  assert.deepEqual(s2.fetchCalls, []);
  assert.deepEqual(s2.gtagCalls, LOGIN_AD_DENY);
});

test('P2 da revisão do #212: falha do /identidade (500 ou rede) não confirma o vínculo nem identifica no GA4; a próxima página tenta de novo', async () => {
  for (const caso of ['500', 'rede'] as const) {
    const local = new SpyStorage();
    const session = new Storage();
    local.setItem('consent-v1', JSON.stringify({ v: 'granted', t: NOW - 1000 }));
    const s = await setupAuth({
      local,
      session,
      initialUser: makeUser(),
      ...(caso === '500' ? { identityStatus: 500 } : { identityThrow: true }),
    });
    assert.equal(s.fetchCalls.length, 1, caso);
    assert.deepEqual(JSON.parse(local.getItem('heating-link-v1')!), { v: 'granted', t: NOW, uid: UID }, `${caso}: sem s`);
    assert.deepEqual(s.gtagCalls, LOGIN_AD_DENY, caso);
    assert.equal(local.getItem('heating-uid-v1'), null, caso);
    assert.ok(!local.writes.some(([k]) => k === 'heating-uid-v1'), `${caso}: heating-uid-v1 nunca gravado`);
    assert.equal(session.getItem('guifav_identidade_sent_v2:UidCurso123ABC'), null, caso);
    assert.equal(session.getItem('guifav_auth_identified:UidCurso123ABC'), null, caso);
    assert.deepEqual(
      s.warns,
      [caso === '500' ? 'guifav-auth: identidade nao registrada' : 'guifav-auth: falha ao enviar identidade'],
      caso,
    );
    assertSemEmail(s, caso);

    // Próxima página na mesma sessão, servidor de volta: manda de novo, confirma e identifica.
    const s2 = await setupAuth({ local, session, now: NOW + MIN, initialUser: makeUser() });
    assert.equal(s2.fetchCalls.length, 1, caso);
    assert.deepEqual(JSON.parse(local.getItem('heating-link-v1')!), linkOk(NOW + MIN), caso);
    assert.deepEqual(s2.gtagCalls, [...LOGIN_AD_DENY, ...identifySeq(UID)], caso);
    assert.deepEqual(JSON.parse(local.getItem('heating-uid-v1')!), { uid: UID, t: NOW + MIN }, caso);
  }
});

test('Kimi P2 (rodada 2 do #212): s: 1 de uma sessão anterior não identifica antes de o POST desta sessão responder; o 409 que chega desliga sem nunca identificar', async () => {
  // Repro exato: vínculo confirmado numa sessão anterior (s: 1) e heating-uid-v1 ainda dentro dos 30 min, cookies aceitos,
  // aba nova (sem a marca de envio), POST pendente; a oposição foi registrada no servidor nesse meio tempo.
  const local = new SpyStorage();
  local.setItem('consent-v1', JSON.stringify({ v: 'granted', t: NOW - 1000 }));
  local.setItem('heating-link-v1', JSON.stringify(linkOk(NOW - DAY)));
  local.setItem('heating-uid-v1', JSON.stringify({ uid: UID, t: NOW - 5 * MIN }));
  local.setItem('heating-login-v1', JSON.stringify({ t: NOW - DAY }));
  const w0 = local.writes.length;
  const session = new Storage();
  const pend = identidadePendente();
  const s = await setupAuth({ local, session, initialUser: makeUser(), identityFetch: pend.fetch });
  const nunca = (label: string) => {
    assert.ok(!s.gtagCalls.some((c) => isUserIdSet(c, UID)), `${label}: nunca user_id`);
    assert.ok(!s.gtagCalls.some((c) => c[0] === 'event'), `${label}: nunca auth_identified`);
    assert.ok(!local.writes.slice(w0).some(([k]) => k === 'heating-uid-v1'), `${label}: heating-uid-v1 nunca regravado`);
    assert.equal(session.getItem('guifav_auth_identified:UidCurso123ABC'), null, label);
    assert.equal(session.getItem('guifav_identidade_sent_v2:UidCurso123ABC'), null, label);
  };

  // POST pendente: nada identificado; a sobra de heating-uid-v1 sai e o user_id vai a null (defensivo).
  assert.equal(s.fetchCalls.length, 1);
  assert.deepEqual(s.gtagCalls, [...LOGIN_AD_DENY, ['set', { user_id: null }]]);
  assert.equal(local.getItem('heating-uid-v1'), null);
  assert.equal((s.win.guifavAuthIdentified as () => boolean)(), true);
  nunca('POST pendente');
  // Sim no banner e o relógio andando também não identificam.
  await s.emitConsent('granted');
  await s.advance(UID_TTL + 1000);
  nunca('antes da resposta');

  // O 409 chega: a marca da oposição é gravada e nada nunca foi identificado.
  pend.responder(409);
  await flush();
  assert.deepEqual(JSON.parse(local.getItem('heating-link-v1')!), { v: 'denied', t: NOW + UID_TTL + 1000, uid: UID, o: 1 });
  nunca('depois do 409');
  assert.ok(!s.gtagCalls.some((c) => c[0] === 'consent' && (c[2] as { ad_storage?: string }).ad_storage === 'granted'), 'logado: anúncios nunca voltam');
  assert.deepEqual(s.warns, []);

  // Controle: na mesma aba, com a marca de envio, o s: 1 identifica na hora e sem POST (próxima página da mesma sessão).
  const okSession = new Storage();
  okSession.setItem('guifav_identidade_sent_v2:UidCurso123ABC', '1');
  const c = await setupAuth({
    session: okSession,
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: linkOk(NOW - DAY),
    initialUser: makeUser(),
  });
  assert.deepEqual(c.fetchCalls, []);
  assert.deepEqual(c.gtagCalls, identifySeq(UID));
  // Marca de envio de outro uid não confirma este.
  const other = new Storage();
  other.setItem('guifav_identidade_sent_v2:UidOutraConta9', '1');
  const pd = identidadePendente();
  const d = await setupAuth({
    session: other,
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: linkOk(NOW - DAY),
    initialUser: makeUser(),
    identityFetch: pd.fetch,
  });
  assert.deepEqual(d.gtagCalls, LOGIN_AD_DENY);
  assert.equal(d.fetchCalls.length, 1);
});

test('Kimi P2 (rodada 4 do #212): troca de conta A -> B -> A com o token de A pendente não abre um segundo POST para A', async () => {
  let resolveA!: (t: string) => void;
  let tokensA = 0;
  const userA = makeUser({
    getIdToken: () => {
      tokensA += 1;
      return new Promise<string>((r) => {
        resolveA = r;
      });
    },
  });
  const userB = makeUser({ uid: 'UidOutraConta9', displayName: 'Ana Paula', getIdToken: async () => 'jwt.conta.b' });
  const s = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: userA });
  assert.equal(tokensA, 1);
  await s.emitAuth(userB);
  await s.emitAuth(userA);
  assert.equal(tokensA, 1, 'A não pede um segundo token enquanto o primeiro envio está em andamento');
  resolveA('jwt.conta.a');
  await flush();
  const auth = (c: { init?: RequestInit }) => (c.init?.headers as Record<string, string> | undefined)?.Authorization;
  assert.equal(s.fetchCalls.filter((c) => auth(c) === 'Bearer jwt.conta.a').length, 1, 'um POST só para A nesta aba');
  assert.equal(s.fetchCalls.filter((c) => auth(c) === 'Bearer jwt.conta.b').length, 1, 'e um para B');
});

test('Kimi P2 (rodada 5 do #212): o 409 de A vale por uid na aba; A(409) -> B -> A e o 409 atrasado de A com B ativa não abrem outro POST para A', async () => {
  const auth = (c: { init?: RequestInit }) => (c.init?.headers as Record<string, string> | undefined)?.Authorization;
  const userA = makeUser({ getIdToken: async () => 'jwt.conta.a' });
  const userB = makeUser({ uid: 'UidOutraConta9', displayName: 'Ana Paula', getIdToken: async () => 'jwt.conta.b' });

  // 1. A recebe 409, B entra (a chave heating-link-v1 passa a ser de B), A volta: nenhum POST novo para A.
  const s1 = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: userA, identityStatus: 409 });
  assert.equal(s1.fetchCalls.filter((c) => auth(c) === 'Bearer jwt.conta.a').length, 1);
  await s1.emitAuth(userB);
  await s1.emitAuth(userA);
  assert.equal(s1.fetchCalls.filter((c) => auth(c) === 'Bearer jwt.conta.a').length, 1, 'A não manda o POST de novo nesta aba');
  assert.deepEqual(JSON.parse(s1.local.getItem('heating-link-v1')!), { v: 'denied', t: NOW, uid: UID, o: 1 });
  assert.ok(!s1.gtagCalls.some((c) => c[0] === 'set' && JSON.stringify(c[1]) === JSON.stringify({ user_id: UID })));

  // 2. O 409 de A chega quando B já entrou: a aba guarda a oposição de A pelo uid da resposta.
  const pend = identidadePendente();
  const s2 = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: userA, identityFetch: pend.fetch });
  await s2.emitAuth(userB);
  assert.equal(pend.pendentes(), 2);
  pend.responder(409); // de A, com B ativa
  pend.responder(204); // de B
  await flush();
  await s2.emitAuth(userA);
  assert.equal(s2.fetchCalls.filter((c) => auth(c) === 'Bearer jwt.conta.a').length, 1, 'o 409 atrasado também segura A');
  assert.deepEqual(JSON.parse(s2.local.getItem('heating-link-v1')!), { v: 'denied', t: NOW, uid: UID, o: 1 });
  assert.ok(!s2.gtagCalls.some((c) => c[0] === 'set' && JSON.stringify(c[1]) === JSON.stringify({ user_id: UID })));
});

// ---- Gatilho dos cursos (#221): player e material de uma aula só abrem com a conta Google do site. ----
type Gate = {
  logged: () => boolean;
  require: () => Promise<boolean>;
  ready: () => Promise<boolean>;
  signOut: () => Promise<void>;
  firstName: () => string | null;
  displayName: () => string | null;
  uid: () => string | null;
  idToken: () => Promise<string | null>;
  idTokenResult: () => Promise<{ token: string; signInProvider: string | null } | null>;
};
const gateOf = (s: { win: Record<string, unknown> }) => s.win.guifavAuthGate as Gate;
const boxGoogleBtn = (s: { body: El }) =>
  s.body.findAll((e) => e.attrs.role === 'dialog')[0]?.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com Google')[0] ?? null;
const boxCancelBtn = (s: { body: El }) =>
  s.body.findAll((e) => e.attrs.role === 'dialog')[0]?.findAll((e) => e.tag === 'button' && e.textContent === 'Cancelar')[0] ?? null;

const cursoTexto = '/cursos/chatgpt-no-dia-a-dia/';

test('#321 login do curso respeita hidden em Tentar novamente com o SDK pronto', async () => {
  const s = await setupAuth({ pathname: cursoTexto, consent: { v: 'denied', t: NOW }, initialUser: null });
  const login = gateOf(s).require();
  await flush();
  const dialog = s.findClass('guifav-auth-dialog')!;
  const buttons = dialog.findAll(e => e.tag === 'button');
  const retry = buttons.find(e => e.textContent === 'Tentar novamente')!;
  assert.equal(retry.hidden, true);
  assert.equal(retry.attrs.class, 'guifav-auth-provider-btn');
  assert.deepEqual(buttons.filter(b => !b.hidden && !b.disabled).map(b => b.textContent),
    ['Entrar com Google', 'Entrar com LinkedIn', 'Cancelar']);
  const css = s.head.findAll(e => e.attrs.id === 'guifav-auth-style')[0].textContent;
  assert.ok(css.includes('.guifav-auth-provider-btn[hidden]{display:none}'),
    'O estilo de hidden precisa vencer o display flex dos botões');
  assert.equal(s.keydown('Escape'), true);
  assert.equal(await login, false);
  await s.advance(450);
  assert.equal(s.findClass('guifav-auth-backdrop')!.hidden, true);
});

async function falhaNoLoginDoCabecalho() {
  const opts: SetupOpts = { pathname: cursoTexto, consent: { v: 'denied', t: NOW }, initialUser: null, firebaseFail: true };
  const s = await setupAuth(opts);
  const entrar = s.findClass('guifav-auth-btn')!;
  entrar.focus();
  await s.click(entrar);
  const caixa = s.findClass('guifav-auth-backdrop')!;
  const status = s.findClass('guifav-auth-dialog-status')!;
  const cancelar = boxCancelBtn(s)!;
  const retry = s.body.findAll(e => e.tag === 'button' && e.textContent === 'Tentar novamente')[0];
  assert.equal(retry.hidden, false);
  assert.equal(retry.disabled, false);
  assert.equal(boxGoogleBtn(s)!.disabled, true);
  assert.match(status.textContent, /tente novamente/i);
  assert.doesNotMatch(status.textContent, /recarregue/i);
  assert.ok(s.activeElement() === cancelar);
  assert.equal(s.keydown('Tab'), true);
  assert.ok(s.activeElement() === retry);

  // Ao ocultar o controle focado ou a janela, o navegador pode devolver o foco ao body.
  for (const el of [retry, caixa]) {
    let hidden = el.hidden;
    Object.defineProperty(el, 'hidden', {
      get: () => hidden,
      set(value: boolean) {
        hidden = value;
        if (value && el.contains(s.activeElement())) s.body.focus();
      },
    });
  }
  return { s, opts, entrar, caixa, status, cancelar, retry };
}

test('#321 login pelo cabeçalho mantém o foco na nova falha e Escape volta a Entrar', async () => {
  const { s, entrar, caixa, cancelar, retry } = await falhaNoLoginDoCabecalho();
  const tentativa = s.click(retry);
  assert.equal(retry.hidden, true);
  assert.ok(s.activeElement() === cancelar, 'Cancelar recebe o foco durante a tentativa');
  await tentativa;
  assert.equal(retry.hidden, false);
  assert.ok(s.activeElement() === retry);
  assert.equal(s.keydown('Escape'), true);
  assert.equal(caixa.hidden, true);
  assert.ok(s.activeElement() === entrar);
});

test('#321 login pelo cabeçalho orienta recarregar a página só após nova falha nas mesmas URLs', async () => {
  const { s, status, retry } = await falhaNoLoginDoCabecalho();
  const urls = s.firebaseImports.slice();
  await s.click(retry);
  assert.deepEqual(s.firebaseImports, [...urls, ...urls]);
  assert.match(status.textContent, /recarregue a página/i);
});

test('#321 login pelo cabeçalho respeita Escape enquanto a nova tentativa carrega', async () => {
  const { s, opts, entrar, caixa, retry } = await falhaNoLoginDoCabecalho();
  opts.firebaseFail = false;
  const tentativa = s.click(retry);
  assert.equal(s.keydown('Escape'), true);
  await tentativa;
  assert.equal(caixa.hidden, true);
  assert.ok(s.activeElement() === entrar);
});

test('#321 login pelo cabeçalho foca Google ao recuperar e Escape volta a Entrar', async () => {
  const { s, opts, entrar, status, retry } = await falhaNoLoginDoCabecalho();
  opts.firebaseFail = false;
  await s.click(retry);
  assert.equal(retry.hidden, true);
  assert.equal(boxGoogleBtn(s)!.disabled, false);
  assert.ok(s.activeElement() === boxGoogleBtn(s));
  assert.equal(status.hidden, true);
  assert.equal(s.keydown('Escape'), true);
  assert.ok(s.activeElement() === entrar);
});

test('#321 login pelo cabeçalho recupera o foco se o SDK ficou pronto depois do prazo', async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const s = await setupAuth({ pathname: cursoTexto, initialUser: null, firebaseImportGate: promise });
  const entrar = s.findClass('guifav-auth-btn')!;
  s.body.focus();
  await s.click(entrar);
  await s.advance(15000);
  assert.equal(s.keydown('Tab'), true);
  const retry = s.activeElement()!;
  assert.equal(retry.textContent, 'Tentar novamente');
  resolve();
  await flush();
  await s.click(retry);
  assert.equal(retry.hidden, true);
  assert.ok(s.activeElement() === boxGoogleBtn(s));
  assert.equal(s.findClass('guifav-auth-dialog-status')!.hidden, true);
  assert.equal(s.keydown('Escape'), true);
  assert.ok(s.activeElement() === entrar);
});

for (const falha of [true, false]) {
  test(`#321 login pelo cabeçalho preserva o foco em outro controle após ${falha ? 'nova falha' : 'recuperação'}`, async () => {
    const { s, opts, retry } = await falhaNoLoginDoCabecalho();
    opts.firebaseFail = falha;
    const tentativa = s.click(retry);
    s.themeToggle!.focus();
    await tentativa;
    assert.equal(retry.hidden, !falha);
    assert.ok(s.activeElement() === s.themeToggle);
    assert.equal(s.keydown('Escape'), true);
    assert.ok(s.activeElement() === s.themeToggle);
  });
}

for (const v of ['granted', 'denied'] as const) {
  test(`#321 abertura do curso com cookies ${v} dispensa Firebase e GIS até o login`, async () => {
    const consent = { v, t: NOW - 1000 };
    for (const pathname of [cursoTexto, cursoTexto + 'dia/week-1-day-0/', cursoTexto + 'sandbox/']) {
      const s = await setupAuth({ pathname, consent, initialUser: null });
      assert.equal(await gateOf(s).ready(), false);
      const custo = () => [s.firebaseImports.length, s.gisScripts().length];
      assert.deepEqual(custo(), [0, 0], pathname);
      await s.emitConsent('denied');
      await s.emitStorage('consent-v1', JSON.stringify({ v: 'granted', t: NOW }));
      assert.deepEqual(custo(), [0, 0]);
      const login = gateOf(s).require();
      await flush();
      assert.deepEqual(custo(), [2, 0]);
      assert.ok(boxGoogleBtn(s));
      await s.click(boxCancelBtn(s)!);
      assert.equal(await login, false);
    }
  });

  test(`#321 outros cursos mantêm Firebase e One Tap com cookies ${v}`, async () => {
    for (const pathname of ['/cursos/sutskever-30/', '/cursos/chatgpt-no-dia-a-dia-extra/']) {
      const s = await setupAuth({ pathname, consent: { v, t: NOW }, initialUser: null });
      assert.deepEqual([s.firebaseImports.length, s.gisScripts().length], [2, 1]);
      await s.finishGisLoad();
      assert.equal(s.oneTapPrompts.length, 1);
    }
  });
}

test('#321 o curso restaura as duas persistências do Firebase e o login de outra aba', async () => {
  for (const idbMode of ['session', 'missing'] as const) {
    const local = new Storage();
    if (idbMode === 'missing') local.setItem(IDB_USER_KEY, JSON.stringify({ uid: UID }));
    const s = await setupAuth({ pathname: cursoTexto, local, idbMode, initialUser: makeUser() });
    assert.equal(await gateOf(s).ready(), true);
    assert.equal(gateOf(s).uid(), UID);
    assert.equal(await gateOf(s).require(), true);
    assert.equal(s.signInPopupCalls.length, 0);
    assert.equal(s.gisScripts().length, 0);
  }
  const tab = await setupAuth({ pathname: cursoTexto, consent: { v: 'denied', t: NOW }, initialUser: makeUser() });
  assert.equal(await gateOf(tab).ready(), false);
  await tab.emitStorage('heating-login-v1', JSON.stringify({ t: NOW }));
  assert.equal(await gateOf(tab).ready(), true);
  assert.equal(gateOf(tab).uid(), UID);
});

test('#321 o curso limpa o identificador de uma sessão encerrada e respeita a recusa sem SDK', async () => {
  const s = await setupAuth({ pathname: cursoTexto, consent: { v: 'granted', t: NOW }, initialUser: null,
    heatingLink: linkOk(NOW), heatingUid: { uid: UID, t: NOW } });
  assert.equal(s.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(s.gtagCalls, [['set', { user_id: null }]]);
  assert.equal(s.gisScripts().length, 0);
  const tab = await setupAuth({ pathname: cursoTexto });
  tab.local.setItem('heating-uid-v1', JSON.stringify({ uid: UID, t: NOW }));
  await tab.emitConsent('denied');
  assert.equal(tab.local.getItem('heating-uid-v1'), null);
  assert.deepEqual(tab.gtagCalls, [['set', { user_id: null }]]);
  assert.equal(tab.firebaseImports.length, 0);
});

for (const via of ['guifav-consent', 'storage'] as const) {
  const aceitar = (s: Awaited<ReturnType<typeof setupAuth>>) => via === 'guifav-consent'
    ? s.emitConsent('granted')
    : s.emitStorage('consent-v1', JSON.stringify({ v: 'granted', t: NOW }));

  test(`#321 Sim via ${via} no curso só libera sinais após confirmar a saída da conta`, async () => {
    const local = new Storage();
    const marca = JSON.stringify({ t: NOW - 1000 });
    local.setItem('heating-login-v1', marca);
    const s = await setupAuth({ pathname: cursoTexto, local });
    assert.equal(s.firebaseImports.length, 0);
    await aceitar(s);
    assert.equal(s.initializeAuthCalls.length, 1);
    assert.equal(local.getItem('heating-login-v1'), marca);
    const limpeza = via === 'storage' ? [['set', { user_id: null }]] : [];
    assert.deepEqual(s.gtagCalls, limpeza);

    await s.emitAuth(null);
    assert.equal(local.getItem('heating-login-v1'), null);
    assert.deepEqual(s.gtagCalls, [
      ...limpeza,
      ['consent', 'update', AD_CONSENT_GRANTED],
      ['set', 'allow_google_signals', true],
      ['set', 'allow_ad_personalization_signals', true],
    ]);
    assert.equal(s.fetchCalls.length, 0);
    assert.equal(s.gisScripts().length, 0);
  });

  test(`#321 Sim via ${via} no curso confere o UID pendente e mantém sinais bloqueados com vínculo ativo`, async () => {
    const s = await setupAuth({ pathname: cursoTexto, heatingLink: linkOk(NOW), initialUser: null });
    s.local.setItem('heating-uid-v1', JSON.stringify({ uid: UID, t: NOW }));
    await aceitar(s);
    assert.equal(s.initializeAuthCalls.length, 1);
    assert.equal(s.local.getItem('heating-uid-v1'), null);
    assert.deepEqual(s.gtagCalls, []);
    assert.equal(s.fetchCalls.length, 0);
  });

  test(`#321 Sim via ${via} sem marcas nem sessão adia o login só no curso`, async () => {
    for (const pathname of [cursoTexto, '/blog/']) {
      const s = await setupAuth({ pathname, initialUser: null });
      assert.equal(s.firebaseImports.length, 0);
      await aceitar(s);
      assert.deepEqual([s.firebaseImports.length, s.gisScripts().length], pathname === cursoTexto ? [0, 0] : [2, 1]);
    }
  });
}

test('#321 provedor e token vêm juntos da sessão da conta vinculada e expiram na troca', async () => {
  const s = await setupAuth({ pathname: cursoTexto, idbMode: 'session' });
  const gate = gateOf(s);
  const providerData = [{ providerId: 'google.com' }, { providerId: 'oidc.linkedin' }];
  for (const signInProvider of ['oidc.linkedin', 'google.com', undefined]) {
    await s.emitAuth(makeUser({ providerData, getIdTokenResult: async () => ({ token: 'atual', signInProvider }) }));
    const result = await gate.idTokenResult();
    assert.equal(result?.token, 'atual');
    assert.equal(result?.signInProvider, signInProvider ?? null);
  }
  let release!: (r: { token: string; signInProvider: string }) => void;
  await s.emitAuth(makeUser({ getIdTokenResult: () => new Promise(resolve => { release = resolve; }) }));
  const pending = gate.idTokenResult();
  await s.emitAuth(makeUser({ uid: 'OutraConta' }));
  release({ token: 'anterior', signInProvider: 'google.com' });
  assert.equal(await pending, null);
  await s.emitAuth(makeUser({ tenantId: 'outro', getIdTokenResult: async () => ({ token: 'fora' }) }));
  assert.equal(await gate.idTokenResult(), null);
  await s.emitAuth(makeUser({ providerData }));
  const fallback = await gate.idTokenResult();
  assert.equal(fallback?.token, await gate.idToken());
  assert.equal(fallback?.signInProvider, null);
  await s.emitAuth(makeUser({ getIdToken: undefined }));
  assert.equal(await gate.idTokenResult(), null);
});

test('#221: guifavAuthGate existe em guifav.dev, avisa a página pelo evento guifav-auth-gate e não existe fora de guifav.dev nem em /admin', async () => {
  const eventos: string[] = [];
  const s = await setupAuth({ winListeners: { 'guifav-auth-gate': (e) => eventos.push(String((e as { type?: string }).type)) } });
  assert.equal(typeof gateOf(s).logged, 'function');
  assert.equal(typeof gateOf(s).require, 'function');
  assert.deepEqual(eventos, ['guifav-auth-gate']);
  assert.equal(gateOf(s).logged(), false);
  for (const opts of [{ hostname: 'localhost' }, { pathname: '/admin/' }]) {
    const fora = await setupAuth(opts);
    assert.equal(fora.win.guifavAuthGate, undefined, JSON.stringify(opts));
  }
});

test('#221 parte 2: uid() e idToken() só com conta do tenant; o token é o da conta que continua logada', async () => {
  const s = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 } });
  await s.emitAuth(makeUser({ getIdToken: async () => 'tok-da-conta' }));
  assert.equal(gateOf(s).uid(), 'UidCurso123ABC');
  assert.equal(await gateOf(s).idToken(), 'tok-da-conta');

  await s.emitAuth(makeUser({ tenantId: 'outro-tenant' }));
  assert.equal(gateOf(s).uid(), null);
  assert.equal(await gateOf(s).idToken(), null);

  await s.emitAuth(null);
  assert.equal(gateOf(s).uid(), null);
  assert.equal(await gateOf(s).idToken(), null);

  // A conta sai enquanto o token é buscado: o token não é entregue.
  let solta: (t: string) => void = () => {};
  await s.emitAuth(makeUser({ getIdToken: () => new Promise<string>((r) => { solta = r; }) }));
  const p = gateOf(s).idToken();
  await s.emitAuth(null);
  solta('tok-velho');
  assert.equal(await p, null);

  await s.emitAuth(makeUser({ getIdToken: async () => { throw new Error('rede'); } }));
  assert.equal(await gateOf(s).idToken(), null);
  await s.emitAuth(makeUser({ getIdToken: async () => '' }));
  assert.equal(await gateOf(s).idToken(), null);
});

test('#221: sem sessão e sem o banner respondido, require() abre a caixa, carrega o Firebase e entra pelo Google; Cancelar -> false', async () => {
  const s = await setupAuth({ initialUser: null, idbMode: 'empty', signInPopupFn: async () => ({ user: makeUser() }) });
  assert.equal(s.firebaseImports.length, 0, 'nada do Google antes do clique');
  const reqOk = gateOf(s).require();
  await flush();
  assert.equal(s.firebaseImports.length, 2);
  await s.click(boxGoogleBtn(s)!);
  assert.equal(await reqOk, true);
  assert.equal(s.signInPopupCalls.length, 1);
  assert.equal(s.signInPopupCalls[0].tenantId, TENANT_ID);
  assert.equal(s.signInPopupCalls[0].resolver, BROWSER_POPUP_RESOLVER);

  const fechado = await setupAuth({ initialUser: null,
    idbMode: 'empty',
    signInPopupFn: async () => {
      throw Object.assign(new Error('closed'), { code: 'auth/popup-closed-by-user' });
    },
  });
  const reqFechado = gateOf(fechado).require();
  await flush();
  await fechado.click(boxGoogleBtn(fechado)!);
  assert.equal(fechado.signInPopupCalls.length, 1);
  assert.deepEqual(fechado.warns, [], 'popup fechado pela pessoa não é falha');
  await fechado.click(boxCancelBtn(fechado)!);
  assert.equal(await reqFechado, false);

  const erro = await setupAuth({ initialUser: null, idbMode: 'empty', signInPopupFn: async () => { throw new Error('boom'); } });
  const reqErro = gateOf(erro).require();
  await flush();
  await erro.click(boxGoogleBtn(erro)!);
  assert.equal(erro.warns.length, 1);
  assert.ok(!erro.warns[0].includes('@'), 'log sem email');
  await erro.click(boxCancelBtn(erro)!);
  assert.equal(await reqErro, false);
});

test('#221: conta de outro tenant no retorno do popup não abre a aula', async () => {
  const s = await setupAuth({ initialUser: null, idbMode: 'empty', signInPopupFn: async () => ({ user: makeUser({ tenantId: 'outro-tenant' }) }) });
  const req = gateOf(s).require();
  await flush();
  await s.click(boxGoogleBtn(s)!);
  await s.click(boxCancelBtn(s)!);
  assert.equal(await req, false);
});

test('#221: logado no tenant, logged() é true e require() resolve true sem popup', async () => {
  const s = await setupAuth({ idbMode: 'session', initialUser: makeUser() });
  assert.equal(gateOf(s).logged(), true);
  assert.equal(await gateOf(s).require(), true);
  assert.equal(s.signInPopupCalls.length, 0);
});

test('#221: sessão salva ainda sendo restaurada: require() espera a primeira resposta do Firebase; com conta não abre popup, sem conta abre', async () => {
  // Banner respondido: o Firebase carrega na abertura, mas onAuthStateChanged ainda não respondeu.
  const comConta = await setupAuth({ consent: { v: 'denied', t: NOW - 1000 } });
  assert.equal(comConta.firebaseImports.length, 2);
  let res: boolean | null = null;
  void gateOf(comConta).require().then((v) => { res = v; });
  await flush();
  assert.equal(res, null, 'espera a resposta do Firebase');
  assert.equal(comConta.signInPopupCalls.length, 0);
  assert.equal(comConta.body.findAll((e) => e.attrs.role === 'dialog').length, 0, 'sessão em restauração não pisca diálogo');
  await comConta.emitAuth(makeUser());
  assert.equal(res, true);
  assert.equal(comConta.signInPopupCalls.length, 0, 'sessão restaurada não abre popup');

  const semConta = await setupAuth({ consent: { v: 'denied', t: NOW - 1000 }, signInPopupFn: async () => ({ user: makeUser() }) });
  let res2: boolean | null = null;
  void gateOf(semConta).require().then((v) => { res2 = v; });
  await flush();
  assert.equal(semConta.signInPopupCalls.length, 0);
  await semConta.emitAuth(null);
  await semConta.click(boxGoogleBtn(semConta)!);
  assert.equal(semConta.signInPopupCalls.length, 1);
  assert.equal(res2, true);
});

test('#221: sem resposta do Firebase em 4 s, require() segue para a caixa em vez de ficar parado', async () => {
  const s = await setupAuth({ consent: { v: 'denied', t: NOW - 1000 }, signInPopupFn: async () => ({ user: makeUser() }) });
  let res: boolean | null = null;
  void gateOf(s).require().then((v) => { res = v; });
  await flush();
  await s.advance(3999);
  assert.equal(s.signInPopupCalls.length, 0);
  assert.equal(res, null);
  await s.advance(1);
  await s.click(boxGoogleBtn(s)!);
  assert.equal(s.signInPopupCalls.length, 1);
  assert.equal(res, true);
});

test('#221: Firebase que não carrega resolve false sem abrir diálogo, com o log curto de sempre', async () => {
  const s = await setupAuth({ idbMode: 'empty', firebaseFail: true });
  assert.equal(await gateOf(s).require(), false);
  assert.equal(s.signInPopupCalls.length, 0);
  assert.equal(s.body.findAll((e) => e.attrs.role === 'dialog').length, 0);
  assert.ok(s.warns.some((w) => w.includes('Firebase indisponivel')));

  // Falha enquanto um require() espera a primeira resposta (Firebase carregando pelo banner).
  const carregando = await setupAuth({ consent: { v: 'denied', t: NOW - 1000 }, firebaseFail: true });
  assert.equal(await gateOf(carregando).require(), false);
  assert.equal(carregando.signInPopupCalls.length, 0);
  assert.equal(carregando.body.findAll((e) => e.attrs.role === 'dialog').length, 0);

  // O require() chega com o import ainda em curso e o import falha depois: resolve false sem popup, sem diálogo e sem novo import.
  let soltar: () => void = () => {};
  const portao = new Promise<void>((r) => { soltar = r; });
  const emCurso = await setupAuth({ consent: { v: 'denied', t: NOW - 1000 }, firebaseFail: true, firebaseImportGate: portao });
  const importsAntes = emCurso.firebaseImports.length;
  assert.ok(importsAntes >= 1, 'o banner respondido já pediu o Firebase');
  let res: boolean | null = null;
  void gateOf(emCurso).require().then((v) => { res = v; });
  await flush();
  assert.equal(res, null, 'espera o import em curso');
  soltar();
  await flush();
  await flush();
  assert.equal(res, false);
  assert.equal(emCurso.signInPopupCalls.length, 0);
  assert.equal(emCurso.body.findAll((e) => e.attrs.role === 'dialog').length, 0);
  assert.equal(emCurso.firebaseImports.length, importsAntes, 'não tenta carregar de novo no mesmo pedido');
});

test('#221: clique feito antes de o auth.js chegar, com sessão salva no IndexedDB e sem banner: o require() do ouvinte espera a sessão e não abre popup', async () => {
  let res: boolean | null = null;
  let firebaseNaHora = -1;
  const s = await setupAuth({
    idbMode: 'session',
    signInPopupFn: async () => ({ user: makeUser() }),
    onGate: (win) => {
      firebaseNaHora = (win.guifavAuthGate ? 1 : 0);
      void (win.guifavAuthGate as Gate).require().then((v) => { res = v; });
    },
  });
  assert.equal(firebaseNaHora, 1);
  await flush();
  assert.equal(s.firebaseImports.length, 2, 'a sessão salva carregou o Firebase');
  assert.equal(s.signInPopupCalls.length, 0, 'nenhum popup antes da restauração');
  assert.equal(res, null);
  assert.equal(s.body.findAll((e) => e.attrs.role === 'dialog').length, 0, 'nenhum diálogo enquanto IDB restaura');
  await s.emitAuth(makeUser());
  assert.equal(res, true);
  assert.equal(s.signInPopupCalls.length, 0);

  // Sem sessão salva: a detecção termina vazia e o mesmo require() segue para o popup.
  let res2: boolean | null = null;
  const vazio = await setupAuth({ initialUser: null,
    idbMode: 'empty',
    signInPopupFn: async () => ({ user: makeUser() }),
    onGate: (win) => { void (win.guifavAuthGate as Gate).require().then((v) => { res2 = v; }); },
  });
  await flush();
  await vazio.click(boxGoogleBtn(vazio)!);
  assert.equal(vazio.signInPopupCalls.length, 1);
  assert.equal(res2, true);
});

test('#221: sem IndexedDB e com a sessão no localStorage, o gatilho espera o Firebase restaurar e não abre popup', async () => {
  const s = await setupAuth({ idbMode: 'missing', signInPopupFn: async () => ({ user: makeUser() }) });
  assert.equal(s.firebaseImports.length, 0, 'sem IndexedDB, nada carrega antes do clique');
  let res: boolean | null = null;
  void gateOf(s).require().then((v) => { res = v; });
  await flush();
  assert.equal(s.firebaseImports.length, 2, 'o clique carrega o Firebase');
  assert.equal(s.signInPopupCalls.length, 0, 'nenhum popup antes da primeira resposta');
  assert.equal(res, null);
  assert.equal(s.body.findAll((e) => e.attrs.role === 'dialog').length, 0, 'nenhum diálogo enquanto Firebase restaura');
  await s.emitAuth(makeUser());
  assert.equal(res, true);
  assert.equal(s.signInPopupCalls.length, 0);

  // Primeira resposta sem conta: aí sim o popup.
  const sem = await setupAuth({ idbMode: 'missing', signInPopupFn: async () => ({ user: makeUser() }) });
  let res2: boolean | null = null;
  void gateOf(sem).require().then((v) => { res2 = v; });
  await flush();
  await sem.emitAuth(null);
  await sem.click(boxGoogleBtn(sem)!);
  assert.equal(sem.signInPopupCalls.length, 1);
  assert.equal(res2, true);
});

test('#221: player clicado com o Entrar ainda carregando o SDK: o gatilho segue a mesma caixa, e SDK que falha ou trava deixa tentar de novo', async () => {
  // Falha depois: caixa oferece Tentar novamente; Cancelar resolve false, não abre a aula.
  let soltar: () => void = () => {};
  const falha = await setupAuth({ initialUser: null, idbMode: 'empty', firebaseFail: true, firebaseImportGate: new Promise<void>((r) => { soltar = r; }) });
  await falha.click(falha.findClass('guifav-auth-btn')!);
  let res: boolean | null = null;
  void gateOf(falha).require().then((v) => { res = v; });
  await flush();
  soltar();
  await flush();
  await flush();
  assert.equal(falha.signInPopupCalls.length, 0);
  await falha.click(boxCancelBtn(falha)!);
  assert.equal(res, false);

  // Trava: em 15 s mostra erro/Tentar novamente; Cancelar encerra e resolve false.
  const trava = await setupAuth({ initialUser: null, idbMode: 'empty', firebaseImportGate: new Promise<void>(() => {}) });
  await trava.click(trava.findClass('guifav-auth-btn')!);
  let res2: boolean | null = null;
  void gateOf(trava).require().then((v) => { res2 = v; });
  await flush();
  await trava.advance(14999);
  assert.equal(res2, null);
  await trava.advance(1);
  assert.equal(trava.signInPopupCalls.length, 0);
  await trava.click(boxCancelBtn(trava)!);
  assert.equal(res2, false);
});

test('#221: sessão restaurada com o popup aberto e a pessoa fecha o popup: o gatilho resolve true (ela já tem conta)', async () => {
  let fechar: () => void = () => {};
  const s = await setupAuth({
    consent: { v: 'denied', t: NOW - 1000 },
    signInPopupFn: () => new Promise((_, rej) => { fechar = () => rej(Object.assign(new Error('x'), { code: 'auth/popup-closed-by-user' })); }),
  });
  let res: boolean | null = null;
  void gateOf(s).require().then((v) => { res = v; });
  await flush();
  await s.advance(4000); // primeira resposta do Firebase atrasada: o gatilho segue para a caixa
  await s.click(boxGoogleBtn(s)!);
  assert.equal(s.signInPopupCalls.length, 1);
  await s.emitAuth(makeUser()); // a sessão salva chega com o popup aberto
  fechar();
  await flush();
  assert.equal(res, true);

  // Sem sessão restaurada, fechar o popup e cancelar na caixa resolve false.
  let fechar2: () => void = () => {};
  const sem = await setupAuth({
    initialUser: null,
    idbMode: 'empty',
    signInPopupFn: () => new Promise((_, rej) => { fechar2 = () => rej(Object.assign(new Error('x'), { code: 'auth/popup-closed-by-user' })); }),
  });
  let res2: boolean | null = null;
  void gateOf(sem).require().then((v) => { res2 = v; });
  await flush();
  await sem.click(boxGoogleBtn(sem)!);
  fechar2();
  await flush();
  await sem.click(boxCancelBtn(sem)!);
  assert.equal(res2, false);
});

test('#221: IndexedDB que nunca responde não prende o gatilho: em 4 s segue para a caixa', async () => {
  const s = await setupAuth({ initialUser: null, idbMode: 'hang', signInPopupFn: async () => ({ user: makeUser() }) });
  let res: boolean | null = null;
  void gateOf(s).require().then((v) => { res = v; });
  await flush();
  await s.advance(3999);
  assert.equal(s.signInPopupCalls.length, 0);
  assert.equal(res, null);
  await s.advance(1);
  await s.click(boxGoogleBtn(s)!);
  assert.equal(s.signInPopupCalls.length, 1);
  assert.equal(res, true);
});

test('#221: SDK que nunca termina de carregar resolve false em 15 s (pelo gatilho e pelo Firebase do banner), sem abrir diálogo nem popup', async () => {
  for (const opts of [{ idbMode: 'empty' as FakeIdbMode }, { consent: { v: 'denied', t: NOW - 1000 } }]) {
    const s = await setupAuth({ ...opts, firebaseImportGate: new Promise<void>(() => {}), signInPopupFn: async () => ({ user: makeUser() }) });
    let res: boolean | null = null;
    void gateOf(s).require().then((v) => { res = v; });
    await flush();
    await s.advance(14999);
    assert.equal(res, null, JSON.stringify(opts));
    await s.advance(1);
    assert.equal(res, false, JSON.stringify(opts));
    assert.equal(s.signInPopupCalls.length, 0);
    assert.equal(s.body.findAll((e) => e.attrs.role === 'dialog').length, 0);
  }
});

test('#221: login feito em outra aba, sem o aviso de cookies respondido: esta aba carrega o Firebase e reflete a conta', async () => {
  const s = await setupAuth({ idbMode: 'empty' });
  assert.equal(s.firebaseImports.length, 0);
  await s.emitStorage('heating-login-v1', JSON.stringify({ t: NOW }));
  assert.equal(s.firebaseImports.length, 2, 'a sessão salva por outra aba carrega o Firebase aqui');
  await s.emitAuth(makeUser());
  assert.equal(gateOf(s).logged(), true);

  // Marca apagada (saída em outra aba) sem Firebase carregado não carrega nada.
  const saida = await setupAuth({ idbMode: 'empty' });
  await saida.emitStorage('heating-login-v1', null);
  assert.equal(saida.firebaseImports.length, 0);
});

test('#221: cada resposta do Firebase avisa a página com guifav-auth-change (login e saída nesta aba)', async () => {
  const eventos: string[] = [];
  const s = await setupAuth({
    consent: { v: 'denied', t: NOW - 1000 },
    winListeners: { 'guifav-auth-change': () => eventos.push('change') },
  });
  assert.deepEqual(eventos, []);
  await s.emitAuth(makeUser());
  assert.deepEqual(eventos, ['change']);
  assert.equal(gateOf(s).logged(), true, 'o evento chega com a conta já aplicada');
  await s.emitAuth(null);
  assert.deepEqual(eventos, ['change', 'change']);
});

test('#221: dois pedidos ao mesmo tempo (player e material) abrem um popup só, e o botão Entrar no meio também não abre outro', async () => {
  let liberar: (v: unknown) => void = () => {};
  const s = await setupAuth({
    initialUser: null,
    idbMode: 'empty',
    signInPopupFn: () => new Promise((r) => { liberar = r; }),
  });
  const res: boolean[] = [];
  void gateOf(s).require().then((v) => { res.push(v); });
  void gateOf(s).require().then((v) => { res.push(v); });
  await flush();
  await s.click(s.findClass('guifav-auth-btn')!);
  await s.click(boxGoogleBtn(s)!);
  assert.equal(s.signInPopupCalls.length, 1);
  liberar({ user: makeUser() });
  await flush();
  assert.deepEqual(res, [true, true]);
  // Depois de terminar, um novo pedido sem conta abre a caixa de novo.
  const s2 = await setupAuth({ idbMode: 'empty', initialUser: null, signInPopupFn: async () => { throw Object.assign(new Error('x'), { code: 'auth/popup-closed-by-user' }); } });
  const r2a = gateOf(s2).require();
  await flush();
  await s2.click(boxGoogleBtn(s2)!);
  await s2.click(boxCancelBtn(s2)!);
  assert.equal(await r2a, false);
  const r2b = gateOf(s2).require();
  await flush();
  await s2.click(boxGoogleBtn(s2)!);
  await s2.click(boxCancelBtn(s2)!);
  assert.equal(await r2b, false);
  assert.equal(s2.signInPopupCalls.length, 2);
});

test('#284: guifavAuthGate.signOut(), ready(), firstName() sem email e track.js imediato em /conta/', async () => {
  // 1. signOut() encerra sessão no Firebase, limpa heating-uid-v1, envia user_id null e suprime One Tap.
  const s1 = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    heatingLink: { v: 'granted', t: NOW - 1000, uid: UID },
    initialUser: makeUser({ displayName: 'Ana Mendes' }),
    gisAvailable: true,
  });
  assert.equal(gateOf(s1).firstName(), 'Ana');
  assert.equal(gateOf(s1).displayName(), 'Ana Mendes');
  assert.equal(await gateOf(s1).ready(), true);
  assert.ok(s1.local.getItem('heating-uid-v1'));
  await gateOf(s1).signOut();
  assert.equal(s1.signOutCalls(), 1);
  assert.equal(s1.local.getItem('heating-uid-v1'), null);
  assert.equal(s1.session.getItem('guifav_one_tap_suppressed'), '1');
  assert.equal(gateOf(s1).logged(), false);
  assert.equal(gateOf(s1).firstName(), null);
  assert.equal(gateOf(s1).displayName(), null);
  assertSemEmail(s1, 'signOut');

  // 2. displayName parecido com email nunca vaza @ no menu, em firstName() nem em displayName().
  const sMailName = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    initialUser: makeUser({ displayName: 'maria.secreta@exemplo.com' }),
  });
  assert.equal(gateOf(sMailName).firstName(), 'Conta');
  assert.equal(gateOf(sMailName).displayName(), null);
  assert.equal(sMailName.findClass('guifav-auth-name')?.textContent, 'Conectado como Conta');
  assertSemEmail(sMailName, 'displayName com @');

  // 2b. displayName() remove caracteres de controle, normaliza espaços, rejeita vazio e trunca em 200 caracteres.
  const sDirty = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    initialUser: makeUser({ displayName: '  Ana\u0000\n\t  Paula   Mendes\u007F  ' }),
  });
  assert.equal(gateOf(sDirty).displayName(), 'Ana Paula Mendes');
  assertSemEmail(sDirty, 'displayName sanitizado');

  const sLong = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    initialUser: makeUser({ displayName: 'A'.repeat(240) }),
  });
  assert.equal(gateOf(sLong).displayName(), 'A'.repeat(200));

  const sBlank = await setupAuth({
    consent: { v: 'granted', t: NOW - 1000 },
    initialUser: makeUser({ displayName: ' \n\t\u0007 ' }),
  });
  assert.equal(gateOf(sBlank).displayName(), null);

  // 3. ready() sem banner respondido e sem sessão IDB resolve false sem carregar Firebase.
  const sNoSession = await setupAuth({ idbMode: 'empty', initialUser: null });
  assert.equal(await gateOf(sNoSession).ready(), false);
  assert.deepEqual(sNoSession.firebaseImports, []);

  // 4. ready() com sessão salva no IDB espera restauração do Firebase e resolve true.
  const sSaved = await setupAuth({ idbMode: 'session', initialUser: makeUser() });
  assert.equal(await gateOf(sSaved).ready(), true);
  assert.equal(gateOf(sSaved).logged(), true);

  // 5. track.js carrega auth.js imediatamente em /conta/ (sem esperar idle nem 1,5 s).
  const appended: El[] = [];
  const idleCalls: Array<() => void> = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const html = new El('html');
  html.attrs.lang = 'pt-BR';
  const body = html.appendChild(new El('body'));
  body.attrs['data-theme'] = 'light';
  const origAppend = body.appendChild.bind(body);
  body.appendChild = (c: El) => { appended.push(c); return origAppend(c); };
  const ctx: Record<string, unknown> = {
    document: {
      documentElement: html, body, readyState: 'loading', baseURI: 'https://guifav.dev/conta/', referrer: '', cookie: '',
      createElement: (t: string) => new El(t), querySelector: () => null, addEventListener: () => {},
    },
    location: { hostname: 'guifav.dev', pathname: '/conta/', href: 'https://guifav.dev/conta/' },
    sessionStorage: new Storage(), localStorage: new Storage(), URL, JSON, Date,
    setTimeout: (fn: () => void, ms: number) => timers.push({ fn, ms }),
    requestIdleCallback: (fn: () => void) => idleCalls.push(fn),
  };
  ctx.window = ctx;
  vm.runInContext(TRACK_SRC, vm.createContext(ctx));
  assert.equal(idleCalls.length, 0, 'em /conta/ não espera idle');
  assert.equal(appended.length, 1, 'em /conta/ injeta auth.js na hora');
  assert.match(appended[0].attrs.src, /^\/assets\/auth\.js\?v=\d{12}$/);
});

test('#304 PR 1B: botão visível por padrão (LINKEDIN_LOGIN = true), require() abre a caixa sem ?linkedin=1, resolve pelo Google, LinkedIn, Cancelar, Esc, concorrência e sessão externa', async () => {
  // 1. Ativo por padrão: LINKEDIN_LOGIN = true (e sem ?linkedin=1 abre a caixa normalmente)
  assert.match(AUTH_SRC, /\bvar LINKEDIN_LOGIN = true;/);
  assert.ok(!AUTH_SRC.includes('linkedin=1'), 'remove o parametro ?linkedin=1 depois do PR 1B');

  // 2. Sem ?linkedin=1, require() abre a caixa com Google, LinkedIn e Cancelar; duas chamadas usam a mesma caixa; Cancelar e Esc resolvem false.
  const s1 = await setupAuth({ initialUser: null });
  const r1 = gateOf(s1).require();
  const r2 = gateOf(s1).require();
  await flush();
  const dialogs = s1.body.findAll((e) => e.attrs.role === 'dialog');
  assert.equal(dialogs.length, 1);
  const backdrop = dialogs[0].parent!;
  assert.equal(backdrop.hidden, false);
  assert.equal(s1.openCalls.length, 0, 'nada do LinkedIn carrega antes do clique');

  const btnByText = (txt: string) => dialogs[0].findAll((e) => e.tag === 'button' && e.textContent === txt)[0];
  const gBtn = btnByText('Entrar com Google');
  const lBtn = btnByText('Entrar com LinkedIn');
  const cBtn = btnByText('Cancelar');
  assert.ok(gBtn && lBtn && cBtn);
  assert.equal(s1.activeElement(), gBtn);

  // Foco preso dentro da caixa com Tab / Shift+Tab (gBtn -> lBtn -> cBtn -> gBtn)
  assert.equal(s1.keydown('Tab'), true);
  assert.equal(s1.activeElement(), lBtn);
  assert.equal(s1.keydown('Tab'), true);
  assert.equal(s1.activeElement(), cBtn);
  assert.equal(s1.keydown('Tab'), true);
  assert.equal(s1.activeElement(), gBtn);
  assert.equal(s1.keydown('Tab', gBtn, { shiftKey: true }), true);
  assert.equal(s1.activeElement(), cBtn);

  await s1.click(cBtn);
  assert.equal(await r1, false);
  assert.equal(await r2, false);
  assert.equal(backdrop.hidden, true);

  // Esc fecha e resolve false
  const rEsc = gateOf(s1).require();
  await flush();
  assert.equal(backdrop.hidden, false);
  s1.keydown('Escape');
  await flush();
  assert.equal(await rEsc, false);
  assert.equal(backdrop.hidden, true);

  // 3. Login pelo Google dentro da caixa resolve true
  const googleUser = makeUser({ emailVerified: true });
  const sGoogle = await setupAuth({
    search: '?linkedin=1',
    initialUser: null,
    signInPopupFn: async () => {
      await sGoogle.emitAuth(googleUser);
      return { user: googleUser };
    },
  });
  const rg = gateOf(sGoogle).require();
  await flush();
  const gBtn2 = sGoogle.body.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com Google')[0];
  await sGoogle.click(gBtn2);
  assert.equal(await rg, true);
  assert.equal(sGoogle.signInPopupCalls.length, 1);

  // 4. Sessão externa que aparece com a caixa aberta fecha a caixa e resolve true
  const sExt = await setupAuth({ initialUser: null, idbMode: 'empty' });
  const rExt = gateOf(sExt).require();
  await flush();
  assert.equal(sExt.body.findAll((e) => e.attrs.role === 'dialog')[0].parent!.hidden, false);
  await sExt.emitAuth(makeUser());
  assert.equal(await rExt, true);
  assert.equal(sExt.body.findAll((e) => e.attrs.role === 'dialog')[0].parent!.hidden, true);

  // 5. Falha ao carregar Firebase ao abrir a caixa pelo botão Entrar mostra mensagem e botão Tentar novamente
  const sFail = await setupAuth({ firebaseFail: true, idbMode: 'empty' });
  await sFail.click(sFail.findClass('guifav-auth-btn')!);
  const rFail = gateOf(sFail).require();
  await flush();
  const dlgFail = sFail.body.findAll((e) => e.attrs.role === 'dialog')[0];
  const retryBtn = dlgFail.findAll((e) => e.tag === 'button' && e.textContent === 'Tentar novamente')[0];
  assert.equal(retryBtn.hidden, false);
  assert.equal(dlgFail.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com Google')[0].disabled, true);
  await sFail.click(dlgFail.findAll((e) => e.tag === 'button' && e.textContent === 'Cancelar')[0]);
  assert.equal(await rFail, false);
});

test('#304 PR 1A: LinkedIn abre popup no mesmo turno do clique, trata bloqueio, mensagens de erro, trava Cancelar/Esc e conclui login', async () => {
  // 1. window.open retorna null -> mensagem exata de popup bloqueado
  const sBlocked = await setupAuth({
    search: '?linkedin=1',
    initialUser: null,
    openFn: () => null,
  });
  const rBlk = gateOf(sBlocked).require();
  await flush();
  const dlgBlk = sBlocked.body.findAll((e) => e.attrs.role === 'dialog')[0];
  const lBlk = dlgBlk.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com LinkedIn')[0];
  await sBlocked.click(lBlk);
  assert.equal(sBlocked.openCalls.length, 1);
  const stBlk = dlgBlk.findAll((e) => e.attrs.role === 'status')[0];
  assert.equal(stBlk.textContent, 'O navegador bloqueou a janela do LinkedIn. Libere popups para guifav.dev e tente de novo.');
  await sBlocked.click(dlgBlk.findAll((e) => e.tag === 'button' && e.textContent === 'Cancelar')[0]);
  assert.equal(await rBlk, false);

  // 2. Fluxo completo do LinkedIn: window.open síncrono, BroadcastChannel -> /linkedin/entrar -> signInWithCredential;
  //    enquanto signInWithCredential está pendente, Cancelar e Esc não fecham a caixa.
  let resolveCred!: (v: unknown) => void;
  const credPromise = new Promise((res) => { resolveCred = res; });
  const linkedinUser = makeUser({ uid: 'UidLinkedin99', emailVerified: true });
  const sOk = await setupAuth({
    search: '?linkedin=1',
    initialUser: null,
    enterFetch: async (_url, init) => {
      assert.equal(init?.body, JSON.stringify({ code: 'AQ-code-ok' }));
      return { ok: true, status: 200, json: async () => ({ ok: true, id_token: 'li.id.token' }) };
    },
    signInCredFn: () => credPromise,
  });
  const rOk = gateOf(sOk).require();
  await flush();
  const dlgOk = sOk.body.findAll((e) => e.attrs.role === 'dialog')[0];
  const lOk = dlgOk.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com LinkedIn')[0];
  const cOk = dlgOk.findAll((e) => e.tag === 'button' && e.textContent === 'Cancelar')[0];

  // Clique sem await antes: window.open precisa ocorrer imediatamente no turno síncrono
  lOk.emit('click', { target: lOk });
  assert.equal(sOk.openCalls.length, 1, 'window.open chamado sincronamente no turno do clique');
  const authPopupUrl = new URL(sOk.openCalls[0].url);
  assert.equal(`${authPopupUrl.origin}${authPopupUrl.pathname}`, 'https://insights.guifav.dev/linkedin/autorizar');
  assert.equal(authPopupUrl.searchParams.get('finalidade'), 'entrar');
  const state = authPopupUrl.searchParams.get('state')!;
  assert.ok(state.length >= 16);

  const peer = sOk.openChannel('guifav-linkedin-oauth');
  peer.postMessage({ tipo: 'linkedin-oauth', code: 'AQ-code-ok', state, error: '' });
  await flush();

  assert.ok(sOk.broadcastMessages.some((m) => (m.data as { tipo?: string; state?: string }).tipo === 'linkedin-oauth-ok' && (m.data as { state?: string }).state === state));
  assert.equal(sOk.signInCredCalls.length, 1);
  assert.equal(sOk.signInCredCalls[0].tenantId, TENANT_ID);
  assert.deepEqual(sOk.signInCredCalls[0].cred, { providerId: 'oidc.linkedin', idToken: 'li.id.token' });

  // Durante signInWithCredential em curso, Cancelar e Esc ficam desativados
  assert.equal(cOk.disabled, true);
  await sOk.click(cOk);
  sOk.keydown('Escape');
  await flush();
  assert.equal(dlgOk.parent!.hidden, false, 'não fecha durante signInWithCredential');

  resolveCred({ user: linkedinUser });
  await sOk.emitAuth(linkedinUser);
  assert.equal(await rOk, true);
  assert.equal(dlgOk.parent!.hidden, true);
  peer.close();

  // 3. Cancelamento no LinkedIn e erros 422 / 502 / emailVerified falso (inclusive quando onAuthStateChanged dispara antes de signOut)
  const unverifiedUser = makeUser({ uid: 'UidUnverified99', emailVerified: false });
  const sErr = await setupAuth({
    search: '?linkedin=1',
    consent: { v: 'granted', t: NOW - 1000 },
    initialUser: null,
    enterFetch: async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { code?: string };
      if (parsed.code === 'code-422') return { ok: false, status: 422 };
      if (parsed.code === 'code-502') return { ok: false, status: 502 };
      return { ok: true, status: 200, json: async () => ({ ok: true, id_token: 'li.unverified' }) };
    },
    signInCredFn: async () => {
      const p = sErr.emitAuth(unverifiedUser);
      await Promise.resolve();
      void p;
      return { user: unverifiedUser };
    },
  });
  const rErr = gateOf(sErr).require();
  await flush();
  const dlgErr = sErr.body.findAll((e) => e.attrs.role === 'dialog')[0];
  const lErr = dlgErr.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com LinkedIn')[0];
  const stErr = dlgErr.findAll((e) => e.attrs.role === 'status')[0];
  const chErr = sErr.openChannel('guifav-linkedin-oauth');

  const enviar = async (msg: Record<string, unknown>) => {
    const before = sErr.openCalls.length;
    await sErr.click(lErr);
    const st = new URL(sErr.openCalls[before].url).searchParams.get('state')!;
    chErr.postMessage({ tipo: 'linkedin-oauth', state: st, ...msg });
    await flush();
  };

  await enviar({ error: 'user_cancelled_login', code: '' });
  assert.equal(stErr.textContent, 'Login cancelado no LinkedIn.');
  await enviar({ error: 'user_cancelled_authorize', code: '' });
  assert.equal(stErr.textContent, 'Login cancelado no LinkedIn.');
  await enviar({ error: '', code: 'code-422' });
  assert.equal(stErr.textContent, 'O LinkedIn não confirmou o seu email. Confirme o email lá ou entre com Google.');
  await enviar({ error: '', code: 'code-502' });
  assert.equal(stErr.textContent, 'O login com LinkedIn falhou. Tente de novo ou entre com Google.');
  await enviar({ error: '', code: 'code-unverified' });
  assert.equal(sErr.signOutCalls(), 1, 'emailVerified false encerra a sessão');
  assert.equal(sErr.local.getItem('heating-login-v1'), null, 'emailVerified false não grava marca de login');
  assert.equal(sErr.local.getItem('heating-link-v1'), null, 'emailVerified false não grava vínculo');
  assert.equal(sErr.fetchCalls.filter((f) => f.url.includes('/identidade')).length, 0, 'emailVerified false não chama /identidade');
  assert.equal(gateOf(sErr).logged(), false);
  assert.equal(stErr.textContent, 'O LinkedIn não confirmou o seu email. Confirme o email lá ou entre com Google.');

  chErr.close();
  await sErr.click(dlgErr.findAll((e) => e.tag === 'button' && e.textContent === 'Cancelar')[0]);
  assert.equal(await rErr, false);
});

test('#304 PR 1A: mensagem com state errado ou resposta tardia após Cancelar/prazo não faz login', async () => {
  let resolveEnter!: (v: { ok: boolean; status: number; json: () => Promise<unknown> }) => void;
  const s = await setupAuth({
    search: '?linkedin=1',
    initialUser: null,
    enterFetch: () => new Promise((res) => { resolveEnter = res; }),
  });

  // 1. State errado é ignorado
  const r1 = gateOf(s).require();
  await flush();
  const dlg = s.body.findAll((e) => e.attrs.role === 'dialog')[0];
  const lBtn = dlg.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com LinkedIn')[0];
  const cBtn = dlg.findAll((e) => e.tag === 'button' && e.textContent === 'Cancelar')[0];
  await s.click(lBtn);
  const state1 = new URL(s.openCalls[0].url).searchParams.get('state')!;
  const ch = s.openChannel('guifav-linkedin-oauth');
  ch.postMessage({ tipo: 'linkedin-oauth', code: 'AQ-errado', state: 'state-diferente-123456', error: '' });
  await flush();
  assert.equal(s.fetchCalls.filter((f) => f.url.includes('/linkedin/entrar')).length, 0);

  // 2. State certo inicia POST /linkedin/entrar; pessoa cancela antes de responder; resposta tardia não loga
  ch.postMessage({ tipo: 'linkedin-oauth', code: 'AQ-tardio', state: state1, error: '' });
  await flush();
  assert.equal(s.fetchCalls.filter((f) => f.url.includes('/linkedin/entrar')).length, 1);
  await s.click(cBtn);
  assert.equal(await r1, false);
  resolveEnter({ ok: true, status: 200, json: async () => ({ ok: true, id_token: 'li.tardio' }) });
  await flush();
  assert.equal(s.signInCredCalls.length, 0, 'resposta tardia após Cancelar não chama signInWithCredential');

  // 3. Vencimento de 10 minutos descarta o state (antes do canal e também com /linkedin/entrar pendente)
  const r2 = gateOf(s).require();
  await flush();
  await s.click(lBtn);
  const state2 = new URL(s.openCalls[1].url).searchParams.get('state')!;
  await s.advance(10 * 60 * 1000 + 1);
  assert.equal(dlg.findAll((e) => e.attrs.role === 'status')[0].textContent, 'O login com LinkedIn falhou. Tente de novo ou entre com Google.');
  ch.postMessage({ tipo: 'linkedin-oauth', code: 'AQ-apos-10m', state: state2, error: '' });
  await flush();
  assert.equal(s.fetchCalls.filter((f) => f.url.includes('/linkedin/entrar')).length, 1);
  await s.click(cBtn);
  assert.equal(await r2, false);

  // 4. Mensagem chega antes de 10 minutos, /linkedin/entrar fica pendente e passa de 10 minutos:
  //    timeout ainda vence, invalida a tentativa e resposta tardia não chama signInWithCredential.
  const r3 = gateOf(s).require();
  await flush();
  await s.click(lBtn);
  const state3 = new URL(s.openCalls[2].url).searchParams.get('state')!;
  ch.postMessage({ tipo: 'linkedin-oauth', code: 'AQ-pendente-10m', state: state3, error: '' });
  await flush();
  assert.equal(s.fetchCalls.filter((f) => f.url.includes('/linkedin/entrar')).length, 2);
  await s.advance(10 * 60 * 1000 + 1);
  assert.equal(dlg.findAll((e) => e.attrs.role === 'status')[0].textContent, 'O login com LinkedIn falhou. Tente de novo ou entre com Google.');
  resolveEnter({ ok: true, status: 200, json: async () => ({ ok: true, id_token: 'li.apos-prazo' }) });
  await flush();
  assert.equal(s.signInCredCalls.length, 0, 'resposta de /linkedin/entrar após 10 min não chama signInWithCredential');
  await s.click(cBtn);
  assert.equal(await r3, false);

  // 5. Headers 200 chegam antes de 10 min, mas res.json() fica pendente e passa de 10 min:
  //    timeout vence e res.json() tardio não chama signInWithCredential.
  let resolveJsonLate!: (v: unknown) => void;
  const r4 = gateOf(s).require();
  await flush();
  await s.click(lBtn);
  const state4 = new URL(s.openCalls[3].url).searchParams.get('state')!;
  ch.postMessage({ tipo: 'linkedin-oauth', code: 'AQ-json-10m', state: state4, error: '' });
  await flush();
  resolveEnter({
    ok: true,
    status: 200,
    json: () => new Promise((res) => { resolveJsonLate = res; }),
  });
  await flush();
  await s.advance(10 * 60 * 1000 + 1);
  assert.equal(dlg.findAll((e) => e.attrs.role === 'status')[0].textContent, 'O login com LinkedIn falhou. Tente de novo ou entre com Google.');
  resolveJsonLate({ ok: true, id_token: 'li.json-tardio' });
  await flush();
  assert.equal(s.signInCredCalls.length, 0, 'res.json() tardio após 10 min não chama signInWithCredential');
  await s.click(cBtn);
  assert.equal(await r4, false);

  // 6. Headers 200 chegam, res.json() fica pendente e usuário clica Cancelar antes de resolver:
  //    res.json() tardio também é ignorado e não chama signInWithCredential.
  let resolveJsonCancel!: (v: unknown) => void;
  const r5 = gateOf(s).require();
  await flush();
  await s.click(lBtn);
  const state5 = new URL(s.openCalls[4].url).searchParams.get('state')!;
  ch.postMessage({ tipo: 'linkedin-oauth', code: 'AQ-json-cancel', state: state5, error: '' });
  await flush();
  resolveEnter({
    ok: true,
    status: 200,
    json: () => new Promise((res) => { resolveJsonCancel = res; }),
  });
  await flush();
  await s.click(cBtn);
  assert.equal(await r5, false);
  resolveJsonCancel({ ok: true, id_token: 'li.json-cancelado' });
  await flush();
  assert.equal(s.signInCredCalls.length, 0, 'res.json() tardio após Cancelar não chama signInWithCredential');
  ch.close();
});

test('#304 PR 1A: account-exists-with-different-credential vincula com email igual, recusa email diferente e preserva sessão Google se vínculo falhar', async () => {
  const errExists = (email: string) => Object.assign(new Error('account exists'), {
    code: 'auth/account-exists-with-different-credential',
    customData: { email },
  });

  // 1. Mesmo email (case-insensitive) -> vincula com linkWithCredential e resolve true
  const uMatch = makeUser({ email: 'Ana@Exemplo.com', emailVerified: true });
  const sMatch = await setupAuth({
    search: '?linkedin=1',
    initialUser: null,
    enterFetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, id_token: 'li.match' }) }),
    signInCredFn: async () => { throw errExists('ana@exemplo.com'); },
    signInPopupFn: async () => {
      await sMatch.emitAuth(uMatch);
      return { user: uMatch };
    },
  });
  const rMatch = gateOf(sMatch).require();
  await flush();
  const dlgMatch = sMatch.body.findAll((e) => e.attrs.role === 'dialog')[0];
  await sMatch.click(dlgMatch.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com LinkedIn')[0]);
  const st1 = new URL(sMatch.openCalls[0].url).searchParams.get('state')!;
  const ch1 = sMatch.openChannel('guifav-linkedin-oauth');
  ch1.postMessage({ tipo: 'linkedin-oauth', code: 'AQ-1', state: st1, error: '' });
  await flush();
  assert.match(dlgMatch.findAll((e) => e.attrs.role === 'status')[0].textContent, /Entrar com Google/);
  await sMatch.click(dlgMatch.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com Google')[0]);
  assert.equal(await rMatch, true);
  assert.equal(sMatch.linkCalls.length, 1);
  assert.deepEqual(sMatch.linkCalls[0].cred, { providerId: 'oidc.linkedin', idToken: 'li.match' });
  ch1.close();

  // 2. Email diferente -> NÃO chama linkWithCredential, avisa e mantém sessão Google
  const uDiff = makeUser({ email: 'outra@exemplo.com', emailVerified: true });
  const sDiff = await setupAuth({
    search: '?linkedin=1',
    initialUser: null,
    enterFetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, id_token: 'li.diff' }) }),
    signInCredFn: async () => { throw errExists('ana@exemplo.com'); },
    signInPopupFn: async () => {
      await sDiff.emitAuth(uDiff);
      return { user: uDiff };
    },
  });
  const rDiff = gateOf(sDiff).require();
  await flush();
  const dlgDiff = sDiff.body.findAll((e) => e.attrs.role === 'dialog')[0];
  await sDiff.click(dlgDiff.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com LinkedIn')[0]);
  const st2 = new URL(sDiff.openCalls[0].url).searchParams.get('state')!;
  const ch2 = sDiff.openChannel('guifav-linkedin-oauth');
  ch2.postMessage({ tipo: 'linkedin-oauth', code: 'AQ-2', state: st2, error: '' });
  await flush();
  await sDiff.click(dlgDiff.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com Google')[0]);
  assert.equal(sDiff.linkCalls.length, 0, 'não vincula email diferente');
  assert.match(dlgDiff.findAll((e) => e.attrs.role === 'status')[0].textContent, /não foi vinculado/);
  await sDiff.click(dlgDiff.findAll((e) => e.tag === 'button' && e.textContent === 'Cancelar')[0]);
  assert.equal(await rDiff, true, 'sessão Google continua ativa');
  ch2.close();

  // 3. Falha no linkWithCredential -> mantém sessão Google e resolve true
  const uLinkErr = makeUser({ email: 'ana@exemplo.com', emailVerified: true });
  const sLinkErr = await setupAuth({
    search: '?linkedin=1',
    initialUser: null,
    enterFetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, id_token: 'li.linkerr' }) }),
    signInCredFn: async () => { throw errExists('ana@exemplo.com'); },
    signInPopupFn: async () => {
      await sLinkErr.emitAuth(uLinkErr);
      return { user: uLinkErr };
    },
    linkWithCredentialFn: async () => { throw new Error('link failed'); },
  });
  const rLinkErr = gateOf(sLinkErr).require();
  await flush();
  const dlgLinkErr = sLinkErr.body.findAll((e) => e.attrs.role === 'dialog')[0];
  await sLinkErr.click(dlgLinkErr.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com LinkedIn')[0]);
  const st3 = new URL(sLinkErr.openCalls[0].url).searchParams.get('state')!;
  const ch3 = sLinkErr.openChannel('guifav-linkedin-oauth');
  ch3.postMessage({ tipo: 'linkedin-oauth', code: 'AQ-3', state: st3, error: '' });
  await flush();
  await sLinkErr.click(dlgLinkErr.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com Google')[0]);
  assert.equal(await rLinkErr, true);
  assert.equal(sLinkErr.linkCalls.length, 1);
  assert.equal(gateOf(sLinkErr).logged(), true);
  ch3.close();
});

test('#304 PR 1A: conta/linkedin/index.html limpa endereço antes de tudo, reenvia até o ok e não carrega medição', async () => {
  for (const forbidden of ['googletagmanager.com', 'clarity.ms', '/assets/track.js', '/assets/consent.js', '/assets/auth.js', 'accounts.google.com/gsi/client']) {
    assert.equal(LINKEDIN_PAGE_HTML.includes(forbidden), false, `conta/linkedin não pode conter ${forbidden}`);
  }
  const scriptMatch = LINKEDIN_PAGE_HTML.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'script inline presente em conta/linkedin/index.html');
  const scriptPos = LINKEDIN_PAGE_HTML.indexOf(scriptMatch[0]);
  const linkPos = LINKEDIN_PAGE_HTML.indexOf('<link ');
  const extScriptPos = LINKEDIN_PAGE_HTML.indexOf('<script src=');
  assert.ok(scriptPos >= 0 && linkPos > scriptPos, 'replaceState roda no <head> antes do primeiro <link>');
  assert.ok(extScriptPos > scriptPos, 'replaceState roda antes de qualquer script externo (site.js)');

  const events: string[] = [];
  const posted: unknown[] = [];
  const listeners: Array<(ev: { data: unknown }) => void> = [];
  const domListeners: Array<() => void> = [];
  const intervals = new Map<number, () => void>();
  const timeouts = new Map<number, () => void>();
  let nextId = 1;
  let closedChannel = false;
  let closedWindow = false;
  let bodyParsed = false;
  const statusEl = new El('p');
  statusEl.textContent = 'Volte para a aba anterior para concluir.';

  const ctx: Record<string, unknown> = {
    URLSearchParams,
    document: {
      getElementById: (id: string) => (bodyParsed && id === 'linkedin-status' ? statusEl : null),
      addEventListener: (type: string, fn: () => void) => {
        if (type === 'DOMContentLoaded') domListeners.push(fn);
      },
    },
    history: {
      replaceState: (_s: unknown, _t: string, url: string) => {
        events.push(`replace:${url}`);
      },
    },
    BroadcastChannel: class FakePageChannel {
      constructor(name: string) {
        events.push(`channel:${name}`);
      }
      addEventListener(type: string, fn: (ev: { data: unknown }) => void) {
        if (type === 'message') listeners.push(fn);
      }
      postMessage(data: unknown) {
        events.push('post');
        posted.push(data);
      }
      close() {
        closedChannel = true;
      }
    },
    setInterval: (fn: () => void, ms: number) => {
      assert.equal(ms, 500);
      const id = nextId++;
      intervals.set(id, fn);
      return id;
    },
    clearInterval: (id: number) => intervals.delete(id),
    setTimeout: (fn: () => void, ms: number) => {
      assert.equal(ms, 10 * 60 * 1000);
      const id = nextId++;
      timeouts.set(id, fn);
      return id;
    },
    clearTimeout: (id: number) => timeouts.delete(id),
    close: () => {
      closedWindow = true;
    },
    location: {
      pathname: '/conta/linkedin/',
      search: '?code=AQ-pag-123&state=estado-pag-1234567890',
    },
  };
  ctx.window = ctx;

  vm.runInContext(scriptMatch[1], vm.createContext(ctx));

  // replaceState rodou antes de abrir/postar no canal
  assert.equal(events[0], 'replace:/conta/linkedin/');
  assert.equal(events[1], 'channel:guifav-linkedin-oauth');
  assert.equal(posted.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(posted[0])), {
    tipo: 'linkedin-oauth',
    code: 'AQ-pag-123',
    state: 'estado-pag-1234567890',
    error: '',
  });

  // Reenvia a cada 500 ms enquanto não chega o ok
  for (const fn of [...intervals.values()]) fn();
  assert.equal(posted.length, 2);

  // ok com state diferente é ignorado
  for (const fn of [...listeners]) fn({ data: { tipo: 'linkedin-oauth-ok', state: 'outro-state' } });
  assert.equal(closedChannel, false);
  assert.equal(closedWindow, false);

  // ok com o mesmo state encerra canal e janela; se chegou antes do <body>, DOMContentLoaded atualiza #linkedin-status
  for (const fn of [...listeners]) fn({ data: { tipo: 'linkedin-oauth-ok', state: 'estado-pag-1234567890' } });
  assert.equal(closedChannel, true);
  assert.equal(closedWindow, true);
  assert.equal(intervals.size, 0);
  assert.equal(timeouts.size, 0);
  bodyParsed = true;
  for (const fn of domListeners) fn();
  assert.equal(statusEl.textContent, 'Concluído. Você pode fechar esta aba.');
});

test('#304 PR 1A: relógio avançado sem timer (aba em segundo plano) recusa canal, fetch e res.json() após 10 min', async () => {
  let resolveEnter!: (v: unknown) => void;
  let enterCount = 0;
  let jsonCalls = 0;
  let now = NOW;
  const s = await setupAuth({
    search: '?linkedin=1',
    initialUser: null,
    now,
    enterFetch: () => {
      enterCount += 1;
      return new Promise((res) => { resolveEnter = res; });
    },
  });
  const ch = s.openChannel('guifav-linkedin-oauth');

  const r1 = gateOf(s).require();
  await flush();
  const dlg = s.body.findAll((e) => e.attrs.role === 'dialog')[0];
  const lBtn = dlg.findAll((e) => e.tag === 'button' && e.textContent === 'Entrar com LinkedIn')[0];
  const cBtn = dlg.findAll((e) => e.tag === 'button' && e.textContent === 'Cancelar')[0];
  const statusEl = () => dlg.findAll((e) => e.attrs.role === 'status')[0];

  // 1. Mensagem no canal após 10 min sem timer disparar não chama /linkedin/entrar
  await s.click(lBtn);
  const state1 = new URL(s.openCalls[0].url).searchParams.get('state')!;
  now += 10 * 60 * 1000;
  s.setNow(now);
  ch.postMessage({ tipo: 'linkedin-oauth', code: 'AQ-throttle-canal', state: state1, error: '' });
  await flush();
  assert.equal(enterCount, 0);
  assert.equal(statusEl().textContent, 'O login com LinkedIn falhou. Tente de novo ou entre com Google.');
  assert.match(statusEl().attrs.class ?? '', /\bis-error\b/);
  await s.click(cBtn);
  assert.equal(await r1, false);

  // 2. fetch('/linkedin/entrar') resolve após 10 min sem timer disparar -> não chama res.json() nem signInWithCredential
  const r2 = gateOf(s).require();
  await flush();
  await s.click(lBtn);
  const state2 = new URL(s.openCalls[1].url).searchParams.get('state')!;
  ch.postMessage({ tipo: 'linkedin-oauth', code: 'AQ-throttle-fetch', state: state2, error: '' });
  await flush();
  assert.equal(enterCount, 1);
  now += 10 * 60 * 1000;
  s.setNow(now);
  resolveEnter({
    ok: true,
    status: 200,
    json: async () => {
      jsonCalls += 1;
      return { ok: true, id_token: 'li.throttle-fetch' };
    },
  });
  await flush();
  assert.equal(jsonCalls, 0);
  assert.equal(s.signInCredCalls.length, 0);
  assert.equal(statusEl().textContent, 'O login com LinkedIn falhou. Tente de novo ou entre com Google.');
  await s.click(cBtn);
  assert.equal(await r2, false);

  // 3. res.json() resolve após 10 min sem timer disparar -> não chama signInWithCredential
  let resolveJson!: (v: unknown) => void;
  const r3 = gateOf(s).require();
  await flush();
  await s.click(lBtn);
  const state3 = new URL(s.openCalls[2].url).searchParams.get('state')!;
  ch.postMessage({ tipo: 'linkedin-oauth', code: 'AQ-throttle-json', state: state3, error: '' });
  await flush();
  assert.equal(enterCount, 2);
  resolveEnter({
    ok: true,
    status: 200,
    json: () => new Promise((res) => { resolveJson = res; }),
  });
  await flush();
  now += 10 * 60 * 1000;
  s.setNow(now);
  resolveJson({ ok: true, id_token: 'li.throttle-json' });
  await flush();
  assert.equal(s.signInCredCalls.length, 0);
  assert.equal(statusEl().textContent, 'O login com LinkedIn falhou. Tente de novo ou entre com Google.');
  await s.click(cBtn);
  assert.equal(await r3, false);
  ch.close();
});

test('#304 PR 1A: CSS injetado (#guifav-auth-style) respeita contraste WCAG nos temas claro e escuro', async () => {
  const s = await setupAuth({ search: '?linkedin=1', initialUser: null });
  const styleEl = s.head.findAll((e) => e.attrs.id === 'guifav-auth-style')[0];
  assert.ok(styleEl, 'espera <style id="guifav-auth-style"> no head');
  const css = styleEl.textContent;

  const relLum = (hex: string) => {
    const clean = hex.replace('#', '');
    const chans = [0, 2, 4].map((i) => {
      const v = parseInt(clean.slice(i, i + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * chans[0] + 0.7152 * chans[1] + 0.0722 * chans[2];
  };
  const contrast = (a: string, b: string) => {
    const la = relLum(a);
    const lb = relLum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };

  const lightErrMatch = css.match(/(?<!\[data-theme="dark"\] )\.guifav-auth-dialog-status\.is-error\{color:(#[0-9a-fA-F]{6})\}/);
  const darkErrMatch = css.match(/\[data-theme="dark"\] \.guifav-auth-dialog-status\.is-error\{color:(#[0-9a-fA-F]{6})\}/);
  assert.ok(lightErrMatch && darkErrMatch, 'regras de erro claro e escuro precisam existir no CSS injetado');
  assert.ok(contrast(lightErrMatch[1], '#ffffff') >= 4.5, `contraste claro ${lightErrMatch[1]} < 4.5`);
  assert.ok(contrast(darkErrMatch[1], '#171717') >= 4.5, `contraste escuro ${darkErrMatch[1]} < 4.5`);

  assert.match(css, /\.guifav-auth-btn:focus-visible,\.guifav-auth-item:focus-visible\{outline:2px solid var\(--hl-text,#8a6400\)/);
  assert.match(css, /\.guifav-auth-provider-btn:focus-visible,\.guifav-auth-dialog-cancel:focus-visible\{outline:2px solid var\(--hl-text,#8a6400\)/);
  assert.ok(contrast('#8a6400', '#ffffff') >= 3.0);
  assert.ok(contrast('#8a6400', '#fafafa') >= 3.0);
  assert.ok(contrast('#FFBE00', '#171717') >= 3.0);
});

// Botões com as marcas (#346) e indicação da última entrada (#347).
const LAST_KEY = 'guifav-last-login-v1';
const boxButton = (s: { body: El }, texto: string) =>
  s.body.findAll((e) => e.tag === 'button' && e.textContent === texto)[0];
// Provedores com a indicação à vista: o texto visível e a descrição que o leitor de tela usa andam juntos.
function marcados(s: { body: El }): string[] {
  return ['Google', 'LinkedIn'].filter((nome) => {
    const btn = boxButton(s, `Entrar com ${nome}`);
    const selo = btn.parent!.children[0];
    assert.equal(selo.textContent, 'Usada por último');
    assert.equal(selo.attrs['aria-hidden'], 'true', 'o texto solto não é lido de novo fora do botão');
    assert.equal(btn.getAttribute('aria-describedby'), selo.hidden ? null : selo.attrs.id, nome);
    return !selo.hidden;
  });
}
// Abre a janela, devolve o que está marcado e cancela.
async function marcadosAoAbrir(s: Awaited<ReturnType<typeof setupAuth>>): Promise<string[]> {
  const aberta = gateOf(s).require();
  await flush();
  const nomes = marcados(s);
  await s.click(boxCancelBtn(s)!);
  assert.equal(await aberta, false);
  return nomes;
}
async function voltaDoLinkedin(s: Awaited<ReturnType<typeof setupAuth>>, msg: Record<string, unknown>) {
  const antes = s.openCalls.length;
  await s.click(boxButton(s, 'Entrar com LinkedIn'));
  const state = new URL(s.openCalls[antes].url).searchParams.get('state')!;
  const ch = s.openChannel('guifav-linkedin-oauth');
  ch.postMessage({ tipo: 'linkedin-oauth', state, code: '', error: '', ...msg });
  await flush();
  ch.close();
}
const linkedinOk = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, id_token: 'li.id.token' }) });

test('#346: os dois botões têm o mesmo estilo, o símbolo local da marca sem texto alternativo e o nome uma vez', async () => {
  for (const abrir of ['gatilho', 'cabeçalho'] as const) {
    const s = await setupAuth({ initialUser: null });
    if (abrir === 'gatilho') void gateOf(s).require();
    else await s.click(s.findClass('guifav-auth-btn')!);
    await flush();
    const [g, l] = [boxButton(s, 'Entrar com Google'), boxButton(s, 'Entrar com LinkedIn')];
    assert.equal(g.attrs.class, l.attrs.class, 'mesmo destaque');
    for (const btn of [g, l]) {
      const imgs = btn.findAll((e) => e.tag === 'img');
      assert.equal(imgs.length, 1);
      assert.deepEqual([imgs[0].attrs.alt, imgs[0].attrs.width, imgs[0].attrs.height], ['', '20', '20']);
      assert.match(imgs[0].attrs.src, /^\/assets\/login\/[a-z-]+\.png$/);
      assert.ok(existsSync(new URL(`../..${imgs[0].attrs.src}`, import.meta.url)), imgs[0].attrs.src);
      assert.equal(btn.getAttribute('aria-label'), null);
    }
    assert.notEqual(g.findAll((e) => e.tag === 'img')[0].attrs.src, l.findAll((e) => e.tag === 'img')[0].attrs.src);
    const botoes = s.findClass('guifav-auth-dialog')!.findAll((e) => e.tag === 'button' && !e.hidden);
    assert.deepEqual(botoes.map((b) => b.textContent), ['Entrar com Google', 'Entrar com LinkedIn', 'Cancelar']);
  }
});

test('#346: cores oficiais legíveis nos dois temas, também ao carregar; fonte local; Tentar novamente some em toda página', async () => {
  const s = await setupAuth({ initialUser: null });
  const css = s.head.findAll((e) => e.attrs.id === 'guifav-auth-style')[0].textContent;
  const regra = (sel: string) => {
    const i = css.indexOf(`${sel}{`);
    assert.ok(i >= 0, sel);
    return css.slice(i + sel.length + 1, css.indexOf('}', i));
  };
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const v = parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contraste = (a: string, b: string) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  const normal = regra('.guifav-auth-brand');
  assert.match(normal, /background:#ffffff/);
  assert.match(normal, /border:1px solid #747775/);
  assert.match(normal, /;color:#1f1f1f/);
  assert.ok(contraste('#1f1f1f', '#ffffff') >= 4.5);
  // A borda separa o botão do cartão branco no tema claro; no escuro, o próprio botão branco faz isso.
  assert.ok(contraste('#747775', '#ffffff') >= 3);
  assert.ok(contraste('#ffffff', '#171717') >= 3);
  const carregando = regra('.guifav-auth-brand:disabled');
  const cor = carregando.match(/(?:^|;)color:(#[0-9a-f]{6})/)?.[1];
  assert.ok(cor && contraste(cor, '#ffffff') >= 4.5, 'texto legível enquanto carrega');
  assert.doesNotMatch(carregando, /opacity/, 'o símbolo da marca não perde a cor');
  assert.ok(!css.includes('[data-theme="dark"] .guifav-auth-brand'), 'a combinação é a mesma nos dois temas');
  assert.match(css, /\.guifav-auth-brand:focus-visible,[^{]*\{outline:2px solid var\(--hl-text,#8a6400\)/);
  const urls = [...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /^\/assets\/login\/[a-z0-9-]+\.woff2$/);
  assert.ok(existsSync(new URL(`../..${urls[0]}`, import.meta.url)));
  for (const sel of ['.guifav-auth-provider-btn', '.guifav-auth-last']) {
    assert.equal(regra(`${sel}[hidden]`), 'display:none', 'sem a regra, o display do seletor vence o hidden');
  }
});

test('#347: LinkedIn, Google e One Tap passam a indicação para a última entrada, nas duas ordens, e ela fica depois de sair', async () => {
  const local = new SpyStorage();
  const user = makeUser({ emailVerified: true });
  const s = await setupAuth({
    local, initialUser: null, enterFetch: linkedinOk,
    signInCredFn: async () => { await s.emitAuth(user); return { user }; },
    signInPopupFn: async () => { await s.emitAuth(user); return { user }; },
  });
  const entrar = async (nome: 'Google' | 'LinkedIn') => {
    const r = gateOf(s).require();
    await flush();
    if (nome === 'Google') await s.click(boxGoogleBtn(s)!);
    else await voltaDoLinkedin(s, { code: 'AQ-ok' });
    assert.equal(await r, true);
    await (gateOf(s) as unknown as { signOut: () => Promise<void> }).signOut();
    await flush();
  };
  assert.deepEqual(await marcadosAoAbrir(s), [], 'sem histórico, nenhuma indicação');
  for (const nome of ['LinkedIn', 'Google', 'LinkedIn'] as const) {
    await entrar(nome);
    assert.deepEqual(await marcadosAoAbrir(s), [nome]);
  }
  // Só o provedor vai para o navegador: nada de nome, email ou uid.
  assert.deepEqual(local.writes.filter(([k]) => k === LAST_KEY).map(([, v]) => v), ['linkedin', 'google', 'linkedin']);

  // One Tap, com a última entrada pelo LinkedIn, em outra página do mesmo navegador.
  const t = await setupAuth({
    local, initialUser: null, consent: { v: 'granted', t: NOW - 1000 }, gisAvailable: true,
    signInCredFn: async () => { await t.emitAuth(user); return { user }; },
  });
  assert.equal(t.oneTapInits.length, 1);
  assert.equal(local.getItem(LAST_KEY), 'linkedin', 'mostrar o convite não troca');
  (t.oneTapInits[0].callback as (r: { credential: string }) => void)({ credential: 'gis' });
  await flush();
  assert.equal(local.getItem(LAST_KEY), 'google');
  await (gateOf(t) as unknown as { signOut: () => Promise<void> }).signOut();
  await flush();
  assert.deepEqual(await marcadosAoAbrir(t), ['Google']);
});

test('#347: clique, cancelamento, falha, email não confirmado, outro tenant e sessão restaurada não trocam a indicação', async () => {
  const comHistorico = (v: string) => {
    const local = new Storage();
    local.setItem(LAST_KEY, v);
    return local;
  };
  const fechou = Object.assign(new Error('x'), { code: 'auth/popup-closed-by-user' });

  // LinkedIn: clique, cancelado lá, falhas do Worker, credencial recusada e email não confirmado.
  let resposta: () => Promise<{ ok: boolean; status: number; json?: () => Promise<unknown> }> = linkedinOk;
  let credencial: () => Promise<unknown> = async () => { throw new Error('recusada'); };
  const l = await setupAuth({
    local: comHistorico('google'), initialUser: null,
    enterFetch: () => resposta(), signInCredFn: () => credencial(),
  });
  void gateOf(l).require();
  await flush();
  assert.deepEqual(marcados(l), ['Google']);
  await l.click(boxButton(l, 'Entrar com LinkedIn'));
  assert.equal(l.local.getItem(LAST_KEY), 'google', 'clique');
  await voltaDoLinkedin(l, { error: 'user_cancelled_login' });
  assert.equal(l.local.getItem(LAST_KEY), 'google', 'cancelado');
  for (const status of [422, 502]) {
    resposta = async () => ({ ok: false, status });
    await voltaDoLinkedin(l, { code: 'c' });
    assert.equal(l.local.getItem(LAST_KEY), 'google', String(status));
  }
  resposta = linkedinOk;
  const chamadas = l.signInCredCalls.length;
  await voltaDoLinkedin(l, { code: 'c' });
  assert.equal(l.local.getItem(LAST_KEY), 'google', 'credencial recusada');
  for (const user of [makeUser({ emailVerified: false }), makeUser({ emailVerified: true, tenantId: 'outro' })]) {
    credencial = async () => ({ user });
    await voltaDoLinkedin(l, { code: 'c' });
    assert.equal(l.local.getItem(LAST_KEY), 'google', 'email não confirmado ou outro tenant');
  }
  assert.equal(l.signInCredCalls.length, chamadas + 3);

  // Google: popup fechado, falha, outro tenant e popup fechado com a sessão restaurada no meio.
  let popup: () => Promise<unknown> = async () => { throw fechou; };
  const g = await setupAuth({ local: comHistorico('linkedin'), initialUser: null, signInPopupFn: () => popup() });
  void gateOf(g).require();
  await flush();
  assert.deepEqual(marcados(g), ['LinkedIn']);
  const tentativas: Array<() => Promise<unknown>> = [
    async () => { throw fechou; },
    async () => { throw new Error('rede'); },
    async () => ({ user: makeUser({ tenantId: 'outro' }) }),
    async () => { await g.emitAuth(makeUser()); throw fechou; },
  ];
  for (const [i, fn] of tentativas.entries()) {
    popup = fn;
    await g.click(boxGoogleBtn(g)!);
    assert.equal(g.signInPopupCalls.length, i + 1);
    assert.equal(g.local.getItem(LAST_KEY), 'linkedin', `tentativa ${i}`);
  }
  assert.equal(gateOf(g).logged(), true, 'a sessão restaurada entra sem contar como login');

  // Sessão restaurada com o login em curso e conta de outro tenant na volta: a janela fecha pela sessão, não pelo login.
  for (const nome of ['Google', 'LinkedIn'] as const) {
    const volta = async () => { await m.emitAuth(makeUser({ emailVerified: true })); return { user: makeUser({ tenantId: 'outro' }) }; };
    const antes = nome === 'Google' ? 'linkedin' : 'google';
    const m = await setupAuth({
      local: comHistorico(antes), initialUser: null, enterFetch: linkedinOk, signInPopupFn: volta, signInCredFn: volta,
    });
    const aberta = gateOf(m).require();
    await flush();
    if (nome === 'Google') await m.click(boxGoogleBtn(m)!);
    else await voltaDoLinkedin(m, { code: 'c' });
    assert.equal(await aberta, true);
    assert.equal(m.local.getItem(LAST_KEY), antes, nome);
  }

  // Sessão restaurada na abertura da página, sem nenhuma ação.
  const r = await setupAuth({ local: comHistorico('linkedin'), consent: { v: 'granted', t: NOW - 1000 }, initialUser: makeUser() });
  assert.equal(gateOf(r).logged(), true);
  assert.equal(r.local.getItem(LAST_KEY), 'linkedin');
  const novo = await setupAuth({ consent: { v: 'granted', t: NOW - 1000 }, initialUser: makeUser() });
  assert.equal(novo.local.getItem(LAST_KEY), null, 'sessão de antes desta mudança não inventa histórico');

  // One Tap recusado pelo Firebase ou com conta de outro tenant.
  for (const fn of [async () => { throw new Error('x'); }, async () => ({ user: makeUser({ tenantId: 'outro' }) })]) {
    const t = await setupAuth({
      local: comHistorico('linkedin'), initialUser: null, consent: { v: 'granted', t: NOW - 1000 }, gisAvailable: true, signInCredFn: fn,
    });
    (t.oneTapInits[0].callback as (x: { credential: string }) => void)({ credential: 'gis' });
    await flush();
    assert.equal(t.signInCredCalls.length, 1);
    assert.equal(t.local.getItem(LAST_KEY), 'linkedin');
  }
});

test('#347: Google usado para vincular o LinkedIn pendente conta como Google, com vínculo feito, recusado ou com outro email', async () => {
  const existe = Object.assign(new Error('x'), {
    code: 'auth/account-exists-with-different-credential', customData: { email: 'ana@exemplo.com' },
  });
  for (const [email, vinculo] of [['ana@exemplo.com', true], ['ana@exemplo.com', false], ['outra@exemplo.com', true]] as const) {
    const user = makeUser({ email, emailVerified: true });
    const local = new Storage();
    local.setItem(LAST_KEY, 'linkedin');
    const s = await setupAuth({
      local, initialUser: null, enterFetch: linkedinOk,
      signInCredFn: async () => { throw existe; },
      signInPopupFn: async () => { await s.emitAuth(user); return { user }; },
      linkWithCredentialFn: async () => { if (!vinculo) throw new Error('x'); return { user }; },
    });
    void gateOf(s).require();
    await flush();
    await voltaDoLinkedin(s, { code: 'c' });
    assert.equal(local.getItem(LAST_KEY), 'linkedin', 'LinkedIn pendente ainda não é login');
    await s.click(boxGoogleBtn(s)!);
    assert.equal(s.linkCalls.length, email === 'ana@exemplo.com' ? 1 : 0);
    assert.equal(local.getItem(LAST_KEY), 'google', `${email} ${vinculo}`);
  }
});

test('#347: com o LinkedIn desligado, o popup direto do Google também grava, e só com a conta que ele devolve', async () => {
  const user = makeUser();
  for (const [devolvida, esperado] of [[user, 'google'], [makeUser({ tenantId: 'outro' }), null]] as const) {
    const s = await setupAuth({ initialUser: null, linkedinOff: true, signInPopupFn: async () => ({ user: devolvida }) });
    await s.click(s.findClass('guifav-auth-btn')!);
    assert.equal(s.signInPopupCalls.length, 1);
    assert.equal(s.findClass('guifav-auth-dialog'), null);
    assert.equal(s.local.getItem(LAST_KEY), esperado);
  }
});

test('#347: valor estranho, dados apagados ou armazenamento bloqueado deixam os dois botões funcionando sem a indicação', async () => {
  for (const v of ['', 'github', '{"provider":"google"}', 'constructor']) {
    const local = new Storage();
    local.setItem(LAST_KEY, v);
    assert.deepEqual(await marcadosAoAbrir(await setupAuth({ local, initialUser: null })), [], v);
  }
  const apagado = new Storage();
  apagado.setItem(LAST_KEY, 'google');
  const s = await setupAuth({ local: apagado, initialUser: null });
  assert.deepEqual(await marcadosAoAbrir(s), ['Google']);
  apagado.clear();
  assert.deepEqual(await marcadosAoAbrir(s), [], 'reabrir lê de novo');

  class Bloqueado extends Storage {
    getItem(): string | null { throw new Error('SecurityError'); }
    setItem() { throw new Error('SecurityError'); }
    removeItem() { throw new Error('SecurityError'); }
  }
  for (const nome of ['Google', 'LinkedIn'] as const) {
    const user = makeUser({ emailVerified: true });
    const b = await setupAuth({
      local: new Bloqueado(), initialUser: null, enterFetch: linkedinOk,
      signInCredFn: async () => { await b.emitAuth(user); return { user }; },
      signInPopupFn: async () => { await b.emitAuth(user); return { user }; },
    });
    const r = gateOf(b).require();
    await flush();
    assert.deepEqual(marcados(b), []);
    if (nome === 'Google') await b.click(boxGoogleBtn(b)!);
    else await voltaDoLinkedin(b, { code: 'c' });
    assert.equal(await r, true, nome);
  }
});

test('#347: a indicação não muda a ordem nem o foco inicial, não inicia login e não vincula contas', async () => {
  const local = new Storage();
  local.setItem(LAST_KEY, 'linkedin');
  const s = await setupAuth({ local, initialUser: null });
  void gateOf(s).require();
  await flush();
  assert.deepEqual(marcados(s), ['LinkedIn']);
  assert.equal(s.activeElement(), boxGoogleBtn(s));
  s.keydown('Tab');
  assert.equal(s.activeElement(), boxButton(s, 'Entrar com LinkedIn'));
  assert.deepEqual([s.signInPopupCalls.length, s.signInCredCalls.length, s.openCalls.length, s.linkCalls.length], [0, 0, 0, 0]);
});
