// Executa o script real de uma aula com armazenamento e sessão controlados.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../../assets/curso-texto.js', import.meta.url),'utf8');
const key = 'academia-da-ia/progress/v1';
const lastKey = 'academia-da-ia/last/anonymous/v1';
const profileKey = 'academia-da-ia/profile/v1';
const tracks = ['people-heavy', 'produto-ops', 'comercial'];
const days = Array.from({length:31},(_,i)=>'dia-'+i);

type Browser = { values: Map<string,string>; blocked?: 'read' | 'write' | 'silent' };
type Options = {
  day?: number; user?: string; hidden?: boolean; prerendering?: boolean; digest?: () => Promise<ArrayBuffer>;
  late?: boolean; local?: boolean; ready?: () => Promise<boolean>;
  idTokenResult?: () => Promise<{ token:string; signInProvider?:string | null } | null>;
  request?: (method:string, body:URLSearchParams, auth:string) => Promise<Response> | undefined;
  noObserver?: boolean; confirmed?: boolean; token?: boolean; landing?: boolean; prompt?: boolean;
  clipboard?: {writeText:(text:string)=>Promise<void>};
  field?: {value:string; placeholder:string; label:string};
};

function site(legacy: boolean, emailStatus = 200, browser?: Browser, diagnostic = false, options:Options = {}) {
  const progress = Object.fromEntries(days.slice(0,10).map(id => [id,true]));
  const values = browser?.values ?? new Map([[key,JSON.stringify(legacy ? progress : {version:2,scope:'anonymous',progress})]]);
  const localStorage = {
    getItem: (k:string) => {
      if (browser?.blocked === 'read') throw new Error('indisponível');
      return values.get(k) || null;
    },
    setItem: (k:string,v:string) => {
      if (browser?.blocked === 'write' || browser?.blocked === 'read') throw new Error('indisponível');
      if (browser?.blocked !== 'silent') values.set(k,v);
    },
    removeItem: (k:string) => {
      if (browser?.blocked === 'read' || browser?.blocked === 'write') throw new Error('indisponível');
      if (browser?.blocked !== 'silent') values.delete(k);
    },
  };
  const tips = tracks.map(track => ({dataset:{for:track},hidden:false}));
  const elements = new Map<string,any>();
  const manual = {hidden:false};
  let copy:any;
  const input = options.field && {
    ...options.field, dataset:{slot:'jobTitle'}, hidden:true, previousElementSibling:{remove(){}},
    getAttribute:(key:string)=>key==='aria-label'?options.field!.label:null,
  };
  const prompt = {
    parentElement: {querySelector:()=>copyStatus},
    cloneNode:()=>{
      let value='';
      return {
        get textContent(){return input?'Sou '+value+'. [Mantenha a ordem.]':'Texto do exercício';},
        querySelectorAll:()=>input?[{...input,replaceWith:(text:string)=>{value=text;}}]:[],
      };
    },
    after:(button:any)=>{copy=button;},
  };
  const copyStatus={textContent:''};
  const scripts:any[] = [];
  const timers = new Map<number,{at:number,fn:()=>void}>();
  let now=0, seq=0;
  function setTimeout(fn:()=>void,ms:number) {
    timers.set(++seq,{at:now+ms,fn});
    return seq;
  }
  function clearTimeout(id:number) { timers.delete(id); }
  async function advance(ms:number) {
    const until=now+ms;
    for (;;) {
      const next = [...timers.entries()].sort((a,b)=>a[1].at-b[1].at)[0];
      if (!next || next[1].at>until) break;
      now=next[1].at;
      timers.delete(next[0]);
      next[1].fn();
      await flush();
    }
    now=until;
  }
  let observed:any, intersect:Function;
  class Observer {
    constructor(fn:Function) { intersect=fn; }
    observe(el:any) { observed=el; }
    disconnect() { observed=null; }
  }
  const lifecycle = new Map<string,()=>void>();
  const document = {
    visibilityState: options.hidden ? 'hidden' : 'visible',
    prerendering: !!options.prerendering,
    addEventListener: (name:string,fn:()=>void)=>lifecycle.set(name,fn),
    body: {focus(){document.activeElement=this;}},
    activeElement: null as any,
    createElement: (tag:string) => ({tag,remove(){},setAttribute(k:string,v:string){this[k]=v;}}),
    head: {appendChild:(el:any)=>scripts.push(el)},
    querySelector: (sel:string) => {
      if (sel==='#diagnostico' && !diagnostic) return null;
      if (options.landing && ['[data-marcar]','.concluir','#estado-aula','#tentar-aula'].includes(sel)) return null;
      if (!options.landing && ['#retomar','.mapa'].includes(sel)) return null;
      if (!elements.has(sel)) elements.set(sel,{
        ...document, dataset:{dias:days.join(' '),marcar:String((options.day??0)+1)}, reset(){},
        addEventListener(name:string,fn:Function){this['on'+name]=fn;},
        setAttribute(k:string,v:string){this[k]=v;}, removeAttribute(k:string){delete this[k];},
        focus(){if(!this.disabled && !this.hidden) document.activeElement=this;},
        closest(){return null;},
        hidden:['#diagnostico','#email-curso','#entrar','#preferencia','#tentar','#tentar-aula',
          '.concluir','.progresso','#convite','#retomar','#curso-concluido'].includes(sel), value:'', textContent:'',
      });
      return elements.get(sel);
    },
    querySelectorAll: (sel:string) => sel==='[data-for]' ? tips : sel==='[data-manual]' ? [manual]
      : sel==='[data-slot]' && input ? [input] : sel==='.prompt-body' && options.prompt ? [prompt] : [],
  };
  let user: string|null = options.user ?? null;
  let fail = true;
  const signupEvents:Record<string,string>[] = [];
  const events = new Map<string,(event?:any)=>Promise<void>>();
  const gate = {uid:()=>user,idToken:async()=>user,idTokenResult:options.idTokenResult,ready:options.ready,require:async()=>false};
  const window = {
    setTimeout,clearTimeout,IntersectionObserver:options.noObserver?undefined:Observer,turnstile:undefined as any,
    addEventListener: (name:string,fn:()=>Promise<void>)=>events.set(name,fn),
    guifavOrigin:{current:()=>({canal:'busca', fonte:'google', utm_medium:'busca', entrada:'/cursos/'})},
    guifavAuthGate:options.late?undefined:gate,
    gtag: (_:string,event:string,params:Record<string,string>)=>{if(event==='course_signup') signupEvents.push({...params});},
  };
  const calls: string[] = [];
  const forms: URLSearchParams[] = [];
  const lessons = new Set<number>();
  const contas: string[] = [];
  const respond = async (req:any) => {
    if (req.body) forms.push(req.body);
    const n = Number(req.body?.get('aula'));
    calls.push([req.headers?.Authorization,req.method,n].join('/'));
    contas.push(req.method+'/'+(req.headers?.['x-conta-esperada'] ?? 'sem conta'));
    const response=options.request?.(req.method,req.body,req.headers?.Authorization);
    if (response) return response;
    if (req.method==='GET') return Response.json({aulas:user==='A'?[...lessons]:[],emails:false});
    if (req.method==='PUT') return Response.json({emails:emailStatus===200},{status:emailStatus});
    if (req.method==='DELETE') { lessons.delete(n); return new Response(null,{status:204}); }
    if (fail && n===4) return new Response(null,{status:503});
    lessons.add(n);
    return Response.json({created:lessons.size===1});
  };
  // O servidor devolve `conta` na leitura (#350); o teste que quer outro valor põe a chave na resposta.
  const fetch = async (_:string,req:any) => {
    const response = await respond(req);
    if (req.method!=='GET' || !response.ok) return response;
    return Response.json({conta:'conta-teste',...await response.json()});
  };
  const location={hash:options.confirmed?'#confirmado':'',hostname:options.local?'localhost':'guifav.dev'};
  const hashes:Promise<ArrayBuffer>[]=[];
  function digest(algorithm:string,data:Uint8Array) {
    const result=options.digest?.() ?? crypto.subtle.digest(algorithm,data);
    hashes.push(result);
    return result;
  }
  vm.runInNewContext(src,{window,document,location,localStorage,crypto:{subtle:{digest}},TextEncoder,URLSearchParams,fetch,
    navigator:{clipboard:options.clipboard},
    setTimeout,clearTimeout,AbortController,IntersectionObserver:window.IntersectionObserver,
    FormData:class extends URLSearchParams {
      constructor(){ super(); if(options.token) this.set('cf-turnstile-response','test'); }
    }});
  return {
    localStorage, calls, contas, forms, lessons, signupEvents, signups:()=>signupEvents.length, el:document.querySelector,
    gate, window, scripts, advance, manual, copy, copyStatus, input, observed:()=>observed, focus:()=>document.activeElement, body:document.body,
    intersect:(isIntersecting:boolean)=>intersect([{target:document.querySelector('#email-curso'),isIntersecting}]),
    publish:(notify=true)=>{window.guifavAuthGate=gate;if(notify) return events.get('guifav-auth-gate')!();},
    user:(id:string|null)=>{user=id;},
    visible:()=>tips.filter(t=>!t.hidden).map(t=>t.dataset.for),
    storage:(key:string|null)=>events.get('storage')!({key}),
    hashes, settle:async()=>{await flush(); await Promise.allSettled(hashes); await flush();},
    hide:()=>events.get('pagehide')?.({persisted:true}),
    show:()=>{document.visibilityState='visible';lifecycle.get('visibilitychange')?.();},
    activate:()=>{document.prerendering=false;lifecycle.get('prerenderingchange')?.();},
    restore:()=>events.get('pageshow')!({persisted:true}),
    change: async (id:string|null)=>{user=id;await events.get('guifav-auth-change')!();},
    retry: ()=>{fail=false;return document.querySelector('#tentar').onclick();},
  };
}

async function flush() { await new Promise(resolve=>setImmediate(resolve)); }
function deferred<T>() {
  let resolve!:(value:T)=>void;
  const promise = new Promise<T>(accept=>{resolve=accept;});
  return {promise,resolve};
}
function lesson(options:Options={},browser:Browser={values:new Map()}) {
  return site(false,200,browser,false,options);
}

function checkAction(mark:any,completed:boolean) {
  assert.equal(mark.textContent,completed?'Desmarcar aula':'Marcar como concluída');
  assert.equal('aria-pressed' in mark,false);
  assert.equal('data-concluida' in mark,completed);
}

test('#321 tema indica em português a próxima ação só no curso em pt-BR',()=>{
  const script=readFileSync(new URL('../../assets/site.js',import.meta.url),'utf8');
  const courseScript=readFileSync(new URL('../../assets/curso-texto-tema.js',import.meta.url),'utf8');
  for(const [course,lang] of [['chatgpt-no-dia-a-dia','pt-BR'],['','pt-BR'],['chatgpt-no-dia-a-dia','en']]){
    const pt=course && lang==='pt-BR';
    const clicks:Function[]=[];
    const button:any={
      setAttribute(k:string,v:string){this[k]=v;},
      addEventListener(k:string,fn:Function){if(k==='click') clicks.push(fn);},
      click(){clicks.forEach(fn=>fn());},
    };
    const document={
      documentElement:{lang,dataset:{cursoTexto:course}},
      body:{setAttribute(k:string,v:string){this[k]=v;},getAttribute(k:string){return this[k];}},
      getElementById:(id:string)=>id==='theme-toggle'?button:null,
      querySelectorAll:()=>[],
    };
    const context=vm.createContext({document,window:{}});
    vm.runInContext(script,context);
    vm.runInContext(courseScript,context);
    assert.equal(button['aria-label'],pt?'Usar tema escuro':'Switch to dark theme');
    button.click();
    assert.equal(button['aria-label'],pt?'Usar tema claro':'Switch to light theme');
    button.click();
    assert.equal(button['aria-label'],pt?'Usar tema escuro':'Switch to dark theme');
  }
});

function diaZero(browser: Browser = {values:new Map()}) {
  const s = site(false,200,browser,true);
  const form = s.el('#diagnostico');
  const select = s.el('select');
  assert.equal(form.hidden,false);
  return {
    ...s, select,
    status:()=>s.el('#resultado').textContent,
    choose(track:string) { select.value = track; select.onchange(); },
    save() {
      let prevented = false;
      form.onsubmit({preventDefault(){prevented=true;}});
      assert.ok(prevented);
    },
  };
}

test('#321 selecionar, salvar, marcar e receber emails são ações separadas no Dia 0', async()=>{
  const values = new Map([['academia-da-ia/slots/v1','{}'],['consent-v1','{}']]);
  const original = new Map(values);
  const s = diaZero({values});
  original.set(lastKey, JSON.stringify({id:days[0]}));
  assert.deepEqual(values,original);
  s.choose('comercial');
  assert.deepEqual(values,original);
  assert.deepEqual(s.visible(),tracks);
  assert.match(s.status(),/Salvar minha trilha/);
  s.save();
  assert.match(s.status(),/trilha salva/i);
  assert.deepEqual(s.visible(),['comercial']);
  assert.deepEqual(JSON.parse(values.get(profileKey)!),{track:'comercial'});
  original.set(profileKey,values.get(profileKey)!);
  assert.deepEqual(values,original);
  assert.match(s.el('#contagem').textContent,/^0 de 31/);
  assert.deepEqual(s.calls,[]);
  assert.equal(s.signups(),0);
  await s.el('[data-marcar]').onclick();
  assert.equal(JSON.parse(values.get(key)!).progress[days[0]],true);
  assert.deepEqual(s.calls,[]);
  assert.equal(s.signups(),0);
});

test('#321 recarregar lê a trilha antiga e trocar grava só track, preservando o progresso',()=>{
  const progress = JSON.stringify({[days[0]]:true});
  const old = JSON.stringify({track:'people-heavy', commitmentDateISO:'2025-01-01', maturity:'never'});
  const values = new Map([[profileKey,old],[key,progress]]);
  const s = diaZero({values});
  assert.equal(s.select.value,'people-heavy');
  assert.equal(values.get(profileKey),old);
  s.choose('produto-ops');
  assert.doesNotMatch(s.status(),/trilha salva/i);
  assert.equal(diaZero({values}).select.value,'people-heavy');
  s.save();
  assert.deepEqual(JSON.parse(values.get(profileKey)!),{track:'produto-ops'});
  const reload = diaZero({values});
  assert.equal(reload.select.value,'produto-ops');
  assert.match(reload.status(),/trilha salva/i);
  assert.equal(values.get(key),progress);
});

test('#321 sem persistência não há confirmação nem perda da escolha e dá para tentar de novo',()=>{
  for (const blocked of ['read','write','silent'] as const) {
    const browser: Browser = {values:new Map([[profileKey,'{"track":"comercial"}']]), blocked};
    const s = diaZero(browser);
    s.choose('people-heavy');
    s.save();
    assert.match(s.status(),/tente de novo/i);
    assert.doesNotMatch(s.status(),/trilha salva/i);
    assert.equal(s.select.value,'people-heavy');
    assert.equal(s.el('#diagnostico').hidden,false);
    assert.deepEqual(s.visible(),blocked==='read'?tracks:['comercial']);
    browser.blocked = undefined;
    s.save();
    assert.match(s.status(),/trilha salva/i);
    assert.deepEqual(s.visible(),['people-heavy']);
  }
});

test('#321 só confirma uma nova gravação se o perfil antigo ficou reduzido à trilha',()=>{
  const values = new Map([[profileKey,'{"track":"comercial","maturity":"never"}']]);
  const s = diaZero({values,blocked:'silent'});
  s.save();
  assert.match(s.status(),/tente de novo/i);
  assert.doesNotMatch(s.status(),/trilha salva/i);
  assert.equal(s.select.value,'comercial');
});

test('#321 abas acompanham troca e remoção sem descartar a seleção em edição',()=>{
  const values = new Map([[profileKey,'{"track":"inválida"}']]);
  const a = diaZero({values}), b = diaZero({values}), lesson = site(false,200,{values});
  assert.equal(b.select.value,'');
  assert.deepEqual(lesson.visible(),tracks);
  a.choose('comercial');
  a.save();
  b.storage(profileKey);
  lesson.storage(profileKey);
  assert.equal(b.select.value,'comercial');
  assert.deepEqual(lesson.visible(),['comercial']);
  b.choose('people-heavy');
  a.choose('produto-ops');
  a.save();
  b.storage(profileKey);
  assert.equal(b.select.value,'people-heavy');
  assert.match(b.status(),/Salvar minha trilha/);
  assert.match(b.status(),/outra aba/);
  assert.deepEqual(b.visible(),['produto-ops']);
  b.save();
  a.restore();
  assert.equal(a.select.value,'people-heavy');
  values.delete(profileKey);
  a.storage(null);
  lesson.storage(null);
  assert.equal(a.select.value,'');
  assert.doesNotMatch(a.status(),/trilha salva/i);
  assert.deepEqual(lesson.visible(),tracks);
});

test('#321 ignora perfil corrompido e impede gravar uma trilha desconhecida',()=>{
  for (const raw of ['{', '[]', 'null', '{"track":"outra"}']) {
    const values = new Map([[profileKey,raw]]);
    const s = diaZero({values});
    assert.equal(s.select.value,'');
    assert.deepEqual(s.visible(),tracks);
    s.choose('outra');
    s.save();
    assert.equal(values.get(profileKey),raw);
    assert.doesNotMatch(s.status(),/trilha salva/i);
  }
});

for (const legacy of [true,false]) {
  test('sincroniza apenas as aulas pendentes da conta original, formato '+(legacy?'antigo':'v2'),async()=>{
    const s=site(legacy);
    assert.match(s.el('#contagem').textContent,/^10 de 31/);
    await s.change('A');
    assert.equal(s.lessons.size,3);
    assert.match(s.el('#contagem').textContent,/^10 de 31/);
    assert.equal(s.el('#tentar').hidden,false);
    assert.equal(s.el('[data-marcar]').disabled,true);
    const queued=s.localStorage.getItem(key);
    assert.ok(queued);
    assert.deepEqual(Object.keys(Object.values(JSON.parse(queued).pending)[0] as object),days.slice(3,10));
    await s.change('B');
    assert.deepEqual(s.calls.filter(c=>c.startsWith('Bearer B')),['Bearer B/GET/NaN']);
    assert.match(s.el('#contagem').textContent,/^0 de 31/);
    await s.change(null);
    assert.equal(s.localStorage.getItem(key),queued);
    assert.match(s.el('#contagem').textContent,/^7 de 31/);
    await s.change('A');
    await s.retry();
    assert.equal(s.lessons.size,10);
    assert.equal(s.localStorage.getItem(key),null);
    assert.equal(s.signups(),1);
    await s.el('[data-marcar]').onclick();
    assert.equal(s.lessons.size,9);
    assert.equal(s.calls.at(-1),'Bearer A/DELETE/1');
  });
}

test('#321 course_signup usa o provedor do token da criação mesmo se o login mudar com o mesmo uid',async()=>{
  for (const [provider,method,button] of [
    ['oidc.linkedin','linkedin','[data-marcar]'], ['google.com','google','#preferencia'],
  ]) {
    const wait=deferred<Response>();
    let signInProvider=provider;
    const s=lesson({idTokenResult:async()=>({token:'sessao',signInProvider}),
      request:m=>m==='GET'?undefined:wait.promise});
    s.localStorage.setItem('consent-v1',JSON.stringify({v:'granted',t:Date.now()}));
    await s.change('A');
    const saving=s.el(button).onclick();
    await flush();
    assert.match(s.calls.at(-1)!,/^Bearer sessao\/(POST|PUT)\//);
    signInProvider=provider==='google.com'?'oidc.linkedin':'google.com';
    await s.change('A');
    wait.resolve(Response.json({created:true,emails:true}));
    await saving;
    assert.deepEqual(s.signupEvents,[{method,origin_channel:'busca',origin_source:'google'}]);
    assert.equal(s.forms[0].get('utm_medium'),'busca');
  }
});

test('#321 course_signup sem provedor reconhecido ou com gate antigo omite o método',async()=>{
  for (const provider of [undefined, null, 'outro']) {
    const s=lesson({idTokenResult:provider===undefined ? undefined : async()=>({token:'A',signInProvider:provider})});
    s.localStorage.setItem('consent-v1',JSON.stringify({v:'denied',t:Date.now()}));
    await s.change('A');
    await s.el('[data-marcar]').onclick();
    assert.deepEqual(s.signupEvents,[{origin_channel:'desconhecida'}]);
    assert.equal(s.forms[0].has('utm_medium'),false);
    assert.equal(s.lessons.size,1);
  }
});

test('somente o aceite válido envia a origem da inscrição no curso', async()=>{
  const now = Date.now();
  for (const consent of [null, {v:'denied',t:now}, {v:'granted',t:now-365*86400000},
    {v:'granted',t:now+86400000}, {v:'granted',t:now}]) {
    const s=site(true);
    if (consent) s.localStorage.setItem('consent-v1',JSON.stringify(consent));
    await s.change('A');
    const allowed=consent?.v==='granted' && consent.t===now;
    assert.equal(s.forms[0].get('origem_canal'),allowed?'busca':null);
    assert.equal(s.forms[0].get('origem_fonte'),allowed?'google':null);
    assert.equal(s.forms[0].get('utm_medium'),allowed?'busca':null);
    assert.equal(s.forms[0].get('origem_entrada'),allowed?'/cursos/':null);
  }
});

test('marcar após logout não transfere as aulas pendentes para a próxima conta',async()=>{
  const s=site(true);
  await s.change('A');
  await s.change(null);
  const mark=s.el('[data-marcar]');
  mark.dataset.marcar='11';
  await mark.onclick();
  assert.match(s.el('#contagem').textContent,/^8 de 31/);
  mark.dataset.marcar='5';
  await mark.onclick();
  assert.match(s.el('#contagem').textContent,/^7 de 31/);
  await s.change('B');
  assert.deepEqual(s.calls.filter(c=>c.startsWith('Bearer B')),['Bearer B/GET/NaN','Bearer B/POST/11']);
  const stored=JSON.parse(s.localStorage.getItem(key)!);
  assert.deepEqual(Object.keys(Object.values(stored.pending)[0] as object),days.slice(3,10).filter(id=>id!==days[4]));
  await s.change(null);
  assert.match(s.el('#contagem').textContent,/^6 de 31/);
});

test('opção de email distingue indisponibilidade de recusa sem expor o motivo',async()=>{
  for (const status of [200,409,503]) {
    const s=site(false,status);
    await s.change('A');
    await s.retry();
    const opt=s.el('#preferencia');
    await opt.onclick();
    const text=s.el('.emails [role=status]').textContent;
    assert.equal(opt.disabled,false);
    assert.equal(opt.textContent,status===200?'Parar de receber as aulas':'Receber as aulas por email');
    if (status===409) {
      assert.match(text,/contact@guifav.dev/);
      assert.doesNotMatch(text,/bloque|tente de novo/i);
    } else assert.match(text,status===200?/Você vai receber/:/Tente de novo/);
  }
});

test('#321 aguarda a sessão e o GET sem zero, convite ou marcação provisória',async()=>{
  const ready=deferred<boolean>(), get=deferred<Response>();
  const s=lesson({ready:()=>ready.promise,request:()=>get.promise});
  const count=s.el('#contagem'), mark=s.el('[data-marcar]');
  assert.match(count.textContent,/carregando/i);
  assert.equal('value' in s.el('progress'),false);
  assert.equal(s.el('#email-curso').hidden,true);
  assert.equal(s.el('#convite').hidden,true);
  assert.equal(mark.disabled,true);
  s.user('A');
  ready.resolve(true);
  await flush();
  assert.deepEqual(s.calls,['Bearer A/GET/NaN']);
  assert.match(count.textContent,/carregando/i);
  assert.equal(s.el('#preferencia').hidden,true);
  get.resolve(Response.json({aulas:[1,2],emails:false}));
  await flush();
  assert.match(count.textContent,/^2 de 31/);
  assert.equal(mark.disabled,false);
  checkAction(mark,true);
  assert.equal(s.el('.concluir').hidden,false);
  await s.change('A');
  assert.equal(s.calls.length,1);
});

for (const destino of ['caixa oculta','body','outro controle','clique sem foco prévio']) {
  test(`#321 login do curso restaura ou preserva o foco após Escape com ${destino}`,async()=>{
    const s=lesson({landing:true});
    const entrar=s.el('#entrar');
    const google=s.el('.guifav-auth-provider-btn');
    const caixa=s.el('.guifav-auth-backdrop');
    google.closest=(sel:string)=>sel==='.guifav-auth-backdrop[hidden]' && caixa.hidden ? caixa : null;
    const outro=s.el('a');
    const login=deferred<boolean>();
    let aberturas=0;
    s.gate.require=()=>{
      aberturas++;
      caixa.hidden=false;
      google.focus();
      return login.promise;
    };
    if (destino==='clique sem foco prévio') s.body.focus();
    else entrar.focus();
    const tentativa=entrar.onclick();
    assert.ok(s.focus()===google);
    // O Escape oculta a caixa antes de o navegador tirar o foco do provedor.
    caixa.hidden=true;
    if (destino==='body') s.body.focus();
    if (destino==='outro controle') outro.focus();
    login.resolve(false);
    await tentativa;
    if (s.focus()===google) s.body.focus();
    await s.advance(450);
    assert.equal(entrar.disabled,false);
    assert.ok(s.focus()===(destino==='outro controle' ? outro : entrar),destino);
    assert.equal(aberturas,1);
    assert.equal(caixa.hidden,true);
  });
}

test('#321 login iniciado antes do auth.js funciona com evento atrasado ou ausente', async()=>{
  for (const notify of [false,true]) {
    const s=lesson({late:true});
    let attempts=0;
    s.gate.require=async()=>{attempts++;return true;};
    const login=s.el('#entrar');
    assert.equal(login.hidden,false);
    const p=login.onclick();
    assert.equal(login.disabled,true);
    await s.advance(200);
    s.publish(notify);
    await flush();
    await s.advance(500);
    assert.equal(attempts,1);
    s.user('A');
    await s.advance(500);
    await p;
    assert.equal(login.hidden,true);
    assert.deepEqual(s.calls,['Bearer A/GET/NaN']);
    await s.change('A');
    assert.equal(s.calls.length,1);
  }
});

test('#321 timeout do gate, cancelamento e falha no login permitem nova tentativa e uso local',async()=>{
  const s=lesson({late:true});
  const login=s.el('#entrar');
  const p=login.onclick();
  await s.advance(30000);
  await p;
  assert.equal(login.disabled,false);
  assert.match(s.el('#estado-login').textContent,/tente de novo/i);
  assert.equal(s.el('[data-marcar]').disabled,false);
  s.publish();
  for(const result of [async()=>false,async()=>{throw new Error();},()=>new Promise<boolean>(()=>{})]) {
    s.gate.require=result;
    const attempt=login.onclick();
    await flush();
    await s.advance(120000);
    await attempt;
    assert.equal(login.disabled,false);
    assert.match(s.el('#estado-login').textContent,/tente de novo/i);
    assert.doesNotMatch(s.el('#estado-login').textContent,/aguarde|carregando/i);
  }
  s.gate.require=async()=>{s.user('A');return true;};
  await login.onclick();
  assert.equal(login.hidden,true);
  const local=lesson({local:true,late:true});
  assert.equal(local.el('#entrar').hidden,true);
  await local.el('[data-marcar]').onclick();
  assert.match(local.el('#contagem').textContent,/^1 de 31/);
  assert.deepEqual(local.calls,[]);
});

test('#321 o gate tardio sem usuário limpa o aviso de timeout e respeita um login em andamento',async()=>{
  for (const signingIn of [false,true]) {
    const ready=deferred<boolean>(), login=deferred<boolean>();
    const s=lesson({late:true,ready:()=>ready.promise});
    const status=s.el('#estado-login');
    await s.advance(11000);
    assert.match(status.textContent,/não consegui carregar o login/i);
    s.gate.require=()=>login.promise;
    const hydration=s.publish();
    const attempt=signingIn ? s.el('#entrar').onclick() : undefined;
    if (signingIn) assert.match(status.textContent,/conclua o login/i);
    else assert.match(status.textContent,/não consegui carregar o login/i);
    const expected=signingIn ? status.textContent : '';
    ready.resolve(false);
    await hydration;
    assert.equal(status.textContent,expected);
    assert.equal(s.el('[data-marcar]').disabled,false);
    assert.deepEqual(s.calls,[]);
    login.resolve(false);
    await attempt;
  }
});

test('#321 o timeout inicial e a chegada do gate preservam o login iniciado durante a espera',async()=>{
  const s=lesson({late:true});
  const status=s.el('#estado-login');
  await s.advance(9000);
  const attempt=s.el('#entrar').onclick();
  assert.match(status.textContent,/carregando o login/i);
  await s.advance(1100);
  await s.publish();
  assert.match(status.textContent,/carregando o login/i);
  await s.advance(100);
  await attempt;
  assert.match(status.textContent,/login não foi concluído/i);
});

test('#321 carregar de novo após falha ou timeout do GET não publica a resposta antiga',async()=>{
  const first=deferred<Response>();
  let attempt=0;
  const s=lesson({request:()=>++attempt===1?first.promise:attempt===2?Promise.resolve(new Response(null,{status:503})):undefined});
  const p=s.change('A');
  await flush();
  await s.advance(60000);
  assert.equal(s.el('#tentar-aula').hidden,false);
  await p;
  for(let i=0;i<2;i++){
    assert.doesNotMatch(s.el('#contagem').textContent,/^0|carregando/i);
    assert.equal(s.el('#convite').hidden,true);
    assert.equal(s.el('[data-marcar]').disabled,true);
    assert.equal(s.el('#tentar-aula').hidden,false);
    await s.el('#tentar-aula').onclick();
  }
  first.resolve(Response.json({aulas:[1,2],emails:true}));
  await flush();
  assert.match(s.el('#contagem').textContent,/^0 de 31/);
  assert.equal(s.el('[data-marcar]').disabled,false);
  assert.equal(attempt,3);
});

test('#321 erro ao marcar ou desmarcar mantém a contagem e repete a mesma ação com foco',async()=>{
  for (const remove of [false,true]) {
    const wait=deferred<Response>();
    let attempts=0;
    const s=lesson({request:(method)=>method==='GET' ? Promise.resolve(Response.json({aulas:remove?[1]:[],emails:false}))
      : ++attempts===1 ? wait.promise : undefined});
    await s.change('A');
    const mark=s.el('[data-marcar]'), retry=s.el('#tentar-aula'), state=s.el('#estado-aula');
    mark.focus();
    const p=mark.onclick();
    await flush();
    assert.match(state.textContent,remove?/desmarcando/i:/salvando/i);
    assert.equal(mark.disabled,true);
    await mark.onclick();
    wait.resolve(new Response(null,{status:503}));
    await p;
    assert.match(state.textContent,remove?/não consegui desmarcar/i:/não consegui marcar/i);
    assert.equal(s.el('progress').value,remove?1:0);
    assert.equal(retry.hidden,false);
    assert.equal(s.focus(),retry);
    await retry.onclick();
    assert.equal(retry.hidden,true);
    assert.equal(s.focus(),mark);
    checkAction(mark,!remove);
    assert.match(state.textContent,remove?/desmarcada/i:/salva/i);
    const call='Bearer A/'+(remove?'DELETE':'POST')+'/1';
    assert.deepEqual(s.calls,['Bearer A/GET/NaN',call,call]);
  }
});

test('#321 troca de conta descarta retorno do salvamento e nova tentativa antiga',async()=>{
  const wait=deferred<Response>();
  const s=lesson({request:(m)=>m==='POST'?wait.promise:undefined});
  await s.change('A');
  const p=s.el('[data-marcar]').onclick();
  await flush();
  await s.change('B');
  wait.resolve(Response.json({created:true}));
  await p;
  assert.equal(s.signups(),0);
  assert.equal(s.el('progress').value,0);
  assert.equal(s.el('#tentar-aula').hidden,true);
  assert.equal(s.el('[data-marcar]').disabled,false);
  assert.deepEqual(s.calls,['Bearer A/GET/NaN','Bearer A/POST/1','Bearer B/GET/NaN']);
});

test('#321 armazenamento bloqueado ou silencioso não confirma marcação nem desmarcação',async()=>{
  for(const blocked of ['read','write','silent'] as const) {
    for(const remove of [false,true]) {
      const values=new Map(remove?[[key,JSON.stringify({[days[0]]:true})]]:[]);
      const browser:Browser={values};
      const s=lesson({},browser);
      browser.blocked=blocked;
      await s.el('[data-marcar]').onclick();
      assert.equal(values.has(key),remove);
      assert.equal(s.el('progress').value,remove?1:0);
      assert.match(s.el('#estado-aula').textContent,/não consegui/i);
      browser.blocked=undefined;
      await s.el('#tentar-aula').onclick();
      assert.equal(values.has(key),!remove);
      assert.equal(s.el('progress').value,remove?0:1);
    }
  }
});

test('#321 falha de leitura local não apaga aulas e permite carregar da conta',async()=>{
  const browser:Browser={values:new Map([[key,JSON.stringify({[days[0]]:true})]]),blocked:'read'};
  const s=lesson({},browser);
  assert.doesNotMatch(s.el('#contagem').textContent,/^0/);
  assert.match(s.el('#estado-aula').textContent,/navegador/i);
  await s.change('A');
  assert.deepEqual(s.calls,['Bearer A/GET/NaN']);
  assert.equal(s.el('[data-marcar]').disabled,false);
  assert.ok(browser.values.has(key));
});

function checkBlockedRemoval(s:ReturnType<typeof lesson>) {
  const mark=s.el('[data-marcar]'), detail=s.el('#estado-aula').textContent;
  checkAction(mark,true);
  assert.equal(mark.disabled,true);
  assert.match(detail,/ler.*navegador/i);
  assert.match(detail,/desmarcar/i);
  assert.match(detail,/sincronizar/i);
  assert.match(detail,/tentar de novo/i);
  assert.equal(s.el('#tentar-aula').hidden,false);
  assert.equal(s.el('#tentar').hidden,false);
}

for (const legacy of [true,false]) {
  test('#321 a fila ilegível não desfaz a desmarcação, formato '+(legacy?'antigo':'v2'),async()=>{
    const progress={[days[0]]:true};
    const browser:Browser={values:new Map([[key,JSON.stringify(legacy?progress:{version:2,scope:'anonymous',progress})]])};
    if (!legacy) {
      // Deixar uma pendência da conta A no formato atual antes de bloquear a leitura.
      const seed=lesson({request:m=>m==='POST'?Promise.resolve(new Response(null,{status:503})):undefined},browser);
      await seed.change('A');
      assert.deepEqual(Object.values(JSON.parse(browser.values.get(key)!).pending),[progress]);
    }
    browser.blocked='read';
    const s=lesson({},browser);
    s.lessons.add(1);
    if (!legacy) await s.change('B');
    await s.change('A');
    const mark=s.el('[data-marcar]'), retry=s.el('#tentar-aula');
    const before=s.calls.length;
    await mark.onclick();
    browser.blocked=undefined;
    await retry.onclick();
    assert.deepEqual(s.calls.slice(before),['Bearer A/GET/NaN']);
    assert.equal(browser.values.has(key),false);
    assert.equal(retry.hidden,true);
    assert.equal(mark.disabled,false);
    assert.doesNotMatch(s.el('#estado-aula').textContent,/desmarcar/i);
    await mark.onclick();
    await s.change(null);
    await s.change('A');
    assert.deepEqual(s.calls.slice(before),['Bearer A/GET/NaN','Bearer A/DELETE/1','Bearer A/GET/NaN']);
    checkAction(mark,false);
    assert.equal(s.el('progress').value,0);
    assert.equal(s.lessons.has(1),false);
  });
}

test('#321 a desmarcação aguarda a leitura mesmo ao tentar de novo e alterar os emails',async()=>{
  const browser:Browser={values:new Map([[key,JSON.stringify({[days[0]]:true})]]),blocked:'read'};
  const wait=deferred<Response>();
  const s=lesson({request:m=>m==='PUT'?wait.promise:undefined},browser);
  s.lessons.add(1);
  await s.change('A');
  checkBlockedRemoval(s);
  await s.el('#tentar').onclick();
  checkBlockedRemoval(s);
  const opt=s.el('#preferencia');
  assert.equal(opt.disabled,false);
  const saving=opt.onclick();
  await flush();
  checkBlockedRemoval(s);
  await s.el('[data-marcar]').onclick();
  wait.resolve(Response.json({emails:true}));
  await saving;
  assert.match(opt.textContent,/parar/i);
  checkBlockedRemoval(s);
  assert.match(s.el('#contagem').textContent,/^1 de 31/);
  assert.deepEqual(s.calls,['Bearer A/GET/NaN','Bearer A/GET/NaN','Bearer A/PUT/0']);
});

test('#321 a nova tentativa salva a marcação que falhou e volta a oferecer a sincronização',async()=>{
  const browser:Browser={values:new Map([[key,JSON.stringify({[days[3]]:true})]]),blocked:'read'};
  const s=lesson({},browser);
  const mark=s.el('[data-marcar]');
  mark.dataset.marcar='4';
  await s.change('A');
  await mark.onclick();
  assert.match(s.el('#estado-aula').textContent,/não consegui marcar/i);
  assert.equal(s.el('progress').value,0);
  await s.retry();
  checkBlockedRemoval(s);
  await s.el('#preferencia').onclick();
  checkBlockedRemoval(s);
  assert.match(s.el('#estado-aula').textContent,/aula salva/i);
  assert.equal(s.el('progress').value,1);
  await mark.onclick();
  assert.deepEqual(s.calls,['Bearer A/GET/NaN','Bearer A/POST/4','Bearer A/POST/4','Bearer A/PUT/0']);
});

test('#321 a leitura bloqueada permite usar a conta e tentar a sincronização após o GET',async()=>{
  const raw=JSON.stringify({[days[1]]:true});
  const browser:Browser={values:new Map([[key,raw]]),blocked:'read'};
  const s=lesson({},browser);
  s.lessons.add(3);
  await s.change('A');
  assert.equal(s.el('progress').value,1);
  assert.equal(s.el('#tentar').hidden,false);
  assert.equal(s.el('#tentar-aula').hidden,false);
  assert.match(s.el('#estado-aula').textContent,/navegador/i);
  assert.equal(s.el('#preferencia').disabled,false);
  const mark=s.el('[data-marcar]');
  mark.focus();
  await mark.onclick();
  assert.equal(s.el('progress').value,2);
  checkBlockedRemoval(s);
  assert.match(s.el('#estado-aula').textContent,/aula salva/i);
  assert.equal(s.focus(),s.el('#tentar-aula'));
  await mark.onclick();
  assert.equal(browser.values.get(key),raw);
  browser.blocked=undefined;
  await s.el('#tentar-aula').onclick();
  assert.deepEqual(s.calls,['Bearer A/GET/NaN','Bearer A/POST/1','Bearer A/GET/NaN','Bearer A/POST/2']);
  assert.equal(s.el('progress').value,3);
  assert.equal(s.el('#tentar').hidden,true);
  assert.equal(mark.disabled,false);
  assert.equal(s.focus(),mark);
  assert.equal(browser.values.has(key),false);
});

test('#321 a primeira conta conserva o lote ilegível quando a leitura volta antes da entrada de B',async()=>{
  for (const logout of [false,true]) {
    const raw=JSON.stringify({version:2,scope:'anonymous',progress:{[days[1]]:true}});
    const browser:Browser={values:new Map([[key,raw]]),blocked:'read'};
    const s=lesson({},browser);
    await s.change('conta-A');
    assert.equal(browser.values.get(key),raw);
    browser.blocked=undefined;
    if (logout) {
      await s.change(null);
      await s.el('[data-marcar]').onclick();
    }
    await s.change('conta-B');
    assert.deepEqual(s.calls.filter(c=>c.startsWith('Bearer conta-B')),
      logout ? ['Bearer conta-B/GET/NaN','Bearer conta-B/POST/1'] : ['Bearer conta-B/GET/NaN']);
    assert.equal(s.el('progress').value,logout?1:0);
    const saved=browser.values.get(key)!;
    assert.doesNotMatch(saved,/conta-[AB]/);
    const {progress,pending}=JSON.parse(saved);
    assert.deepEqual(progress,{});
    assert.deepEqual(Object.values(pending),[{[days[1]]:true}]);
    assert.match(Object.keys(pending)[0],/^[a-f0-9]{64}$/);
    await s.change('conta-A');
    assert.deepEqual(s.calls.slice(-2),['Bearer conta-A/GET/NaN','Bearer conta-A/POST/2']);
    assert.equal(browser.values.has(key),false);
  }
});

test('#321 lote mostra avanço, mantém cada pendência e retoma na recarga sem reenviar aula confirmada',async()=>{
  const browser:Browser={values:new Map([[key,JSON.stringify({[days[0]]:true,[days[1]]:true,[days[2]]:true})]])};
  const wait=deferred<Response>(),started=deferred<boolean>();
  const s=lesson({request:(m,b)=>{if(m==='POST' && b.get('aula')==='2'){started.resolve(true);return wait.promise;}}},browser);
  const p=s.change('A');
  await started.promise;
  assert.match(s.el('#estado').textContent,/2 de 3/);
  assert.match(s.el('#estado-aula').textContent,/2 de 3/);
  wait.resolve(new Response(null,{status:503}));
  await p;
  assert.deepEqual(Object.values(JSON.parse(browser.values.get(key)!).pending),[{[days[1]]:true,[days[2]]:true}]);
  const reload=lesson({},browser);
  reload.lessons.add(1);
  reload.lessons.add(2);
  await reload.change('B');
  await reload.change('A');
  assert.deepEqual(reload.calls,['Bearer B/GET/NaN','Bearer A/GET/NaN','Bearer A/POST/3']);
  assert.equal(reload.forms[0].get('sincronizar'),'1');
  assert.equal(browser.values.has(key),false);
});

test('#321 conclusão local ou na conta esconde o convite e permite cancelar emails ativos',async()=>{
  const all=days.map((_,i)=>i+1);
  const local=lesson({},{values:new Map([[key,JSON.stringify(Object.fromEntries(days.map(d=>[d,true])))]])});
  assert.equal(local.el('#email-curso').hidden,true);
  assert.equal(local.observed(),undefined);
  for(const emails of [false,true]) {
    const s=lesson({request:m=>m==='GET'?Promise.resolve(Response.json({aulas:all,emails})):
      Promise.resolve(Response.json({emails:false}))});
    await s.change('A');
    assert.equal(s.el('#convite').hidden,true);
    assert.equal(s.el('#preferencia').hidden,!emails);
    if(emails) {
      assert.match(s.el('#preferencia').textContent,/parar/i);
      await s.el('#preferencia').onclick();
      assert.equal(s.forms[0].get('emails'),'0');
      assert.equal(s.el('#preferencia').hidden,true);
      assert.match(s.el('.emails [role=status]').textContent,/interrompido/);
    }
  }
});

test('#321 Turnstile só inicia ao entrar na tela ou no foco, sem duplicar e com recuperação',async()=>{
  const s=lesson();
  const form=s.el('#email-curso');
  assert.equal(s.observed(),form);
  assert.equal(s.scripts.length,0);
  s.intersect(false);
  assert.equal(s.scripts.length,0);
  s.intersect(true);
  form.onfocusin();
  assert.equal(s.scripts.length,1);
  s.scripts[0].onerror();
  assert.match(s.el('.emails [role=status]').textContent,/tente de novo/i);
  form.onfocusin();
  assert.equal(s.scripts.length,2);
  let renders=0;
  s.window.turnstile={render(){renders++;return 'test';},remove(){}};
  s.scripts[1].onload();
  form.onfocusin();
  assert.equal(renders,1);
  await s.change('A');
  s.intersect(true);
  assert.equal(renders,1);
  assert.equal(s.scripts.length,2);
  const fallback=lesson({noObserver:true});
  fallback.el('#email-curso').onfocusin();
  assert.equal(fallback.scripts.length,1);
  await fallback.advance(60000);
  assert.match(fallback.el('.emails [role=status]').textContent,/tente de novo/i);
});

test('#321 só a primeira conta pode retomar a reserva mesmo com troca imediata ou escrita bloqueada',async()=>{
  for(const blocked of [undefined,'silent'] as const) {
    const browser:Browser={values:new Map([[key,JSON.stringify({[days[0]]:true})]]),blocked};
    const s=lesson({},browser);
    const starting=s.change('A');
    if(blocked) {
      await starting;
      assert.ok(browser.values.has(key));
      assert.equal(s.calls.some(c=>c.includes('/POST/')),false);
      browser.blocked=undefined;
    }
    await s.change('B');
    await starting;
    assert.deepEqual(s.calls.filter(c=>c.startsWith('Bearer B')),['Bearer B/GET/NaN']);
    assert.equal(s.el('progress').value,0);
    const reload=lesson({},browser);
    await reload.change('B');
    assert.deepEqual(reload.calls,['Bearer B/GET/NaN']);
    await reload.change('A');
    assert.equal(reload.calls.at(-1),'Bearer A/POST/1');
    assert.equal(browser.values.has(key),false);
  }
});

test('#321 após falha no lote a pessoa ainda pode cancelar os emails e retomar as pendências',async()=>{
  const browser:Browser={values:new Map([[key,JSON.stringify({[days[3]]:true})]])};
  const s=lesson({request:m=>m==='GET'?Promise.resolve(Response.json({aulas:[],emails:true})):
    m==='PUT'?Promise.resolve(Response.json({emails:false})):undefined},browser);
  await s.change('A');
  const opt=s.el('#preferencia');
  assert.equal(opt.disabled,false);
  assert.match(opt.textContent,/parar/i);
  await opt.onclick();
  assert.equal(s.forms.at(-1)?.get('emails'),'0');
  assert.equal(s.el('#tentar-aula').hidden,false);
  await s.retry();
  assert.equal(browser.values.has(key),false);
});

test('#321 Turnstile não apaga a confirmação nem a mensagem de envio ao renovar o desafio',async()=>{
  const s=lesson({confirmed:true,token:true});
  let callbacks:any;
  s.window.turnstile={render(_:any,settings:any){callbacks=settings;return 'widget';},
    reset(){callbacks.callback();},remove(){}};
  s.intersect(true);
  callbacks['error-callback']();
  assert.match(s.el('.emails [role=status]').textContent,/email confirmado/i);
  s.el('#email-curso').onfocusin();
  callbacks.callback();
  assert.match(s.el('.emails [role=status]').textContent,/email confirmado/i);
  await s.el('#email-curso').onsubmit({preventDefault(){}});
  assert.match(s.el('.emails [role=status]').textContent,/48 horas/);
  assert.equal(s.calls.length,1);
  assert.equal(s.forms[0].get('cf-turnstile-response'),'test');
});

for (const [code,event,delay] of [
  [202,'error-callback',0], [202,'error-callback',1], [503,'timeout-callback',1],
] as const) {
  test(`#321 POST ${code} mantém o resultado após ${event} ${delay?'tardio':'síncrono'} do reset`,async()=>{
    let responseCode=code;
    const options:Options={token:true,request:method=>{
      if (method==='POST') return Promise.resolve(new Response(null,{status:responseCode}));
    }};
    const s=lesson(options);
    const form=s.el('#email-curso');
    const submit=()=>form.onsubmit({preventDefault(){}});
    const status=s.el('.emails [role=status]');
    let callbacks:any;
    s.window.turnstile={
      render(_:any,settings:any){callbacks=settings;return 'widget';},
      reset(){
        options.token=false;
        if (delay) s.window.setTimeout(callbacks[event],delay);
        else callbacks[event]();
      },
      remove(){},
    };
    s.intersect(true);
    callbacks.callback();
    await submit();
    assert.match(status.textContent,code===202?/48 horas/:/não consegui enviar o pedido/i);
    const result=status.textContent;
    await s.advance(delay);
    assert.equal(status.textContent,result);
    assert.equal(s.el('button').disabled,false);

    await submit();
    assert.match(status.textContent,/aguarde/i);
    callbacks['error-callback']();
    assert.match(status.textContent,/não consegui carregar a verificação/i);
    await submit();
    callbacks.callback();
    assert.match(status.textContent,/verificação concluída/i);
    assert.equal(s.calls.length,1);
    options.token=true;
    responseCode=202;
    await submit();
    assert.equal(s.calls.length,2);
    assert.match(status.textContent,/48 horas/);
    await s.change('A');
    await s.advance(delay);
    assert.equal(status.textContent,'');
    await s.change(null);
    s.intersect(true);
    callbacks['error-callback']();
    assert.match(status.textContent,/não consegui carregar a verificação/i);
  });
}

test('#321 falha no widget ou desafio que não termina permite nova tentativa sem novo script',async()=>{
  const s=lesson();
  let callbacks:any, attempts=0;
  s.window.turnstile={render(_:any,settings:any){callbacks=settings;return 'widget'+(++attempts);},remove(){}};
  s.intersect(true);
  callbacks['error-callback']();
  const status=s.el('.emails [role=status]');
  assert.match(status.textContent,/tente de novo/i);
  const submit=()=>s.el('#email-curso').onsubmit({preventDefault(){}});
  await submit();
  assert.equal(attempts,2);
  await s.advance(60000);
  assert.doesNotMatch(status.textContent,/aguarde/i);
  assert.match(status.textContent,/tente de novo/i);
  await submit();
  assert.equal(attempts,3);
  callbacks.callback();
  assert.doesNotMatch(status.textContent,/aguarde|não consegui/i);
  assert.equal(s.scripts.length,0);
  assert.equal(s.calls.length,0);
});

for (const event of ['storage','pageshow']) {
  test(`#321 ${event} preserva o pedido anônimo em andamento e o resultado sem duplicar o envio`,async()=>{
    const wait=deferred<Response>();
    const browser:Browser={values:new Map()};
    const s=lesson({token:true,request:m=>m==='POST'?wait.promise:undefined},browser);
    const refresh=()=>event==='storage' ? s.storage(key) : s.restore();
    const form=s.el('#email-curso'), status=s.el('.emails [role=status]');
    const submit=()=>form.onsubmit({preventDefault(){}});
    let removed=0;
    s.window.turnstile={render:()=> 'widget',remove(){removed++;},reset(){}};
    s.intersect(true);
    const pending=submit();
    browser.values.set(key,JSON.stringify({[days[0]]:true}));
    await refresh();
    assert.equal(s.el('progress').value,1);
    assert.equal(form.hidden,false);
    assert.equal(s.el('button').disabled,true);
    assert.match(status.textContent,/enviando/i);
    assert.equal(removed,0);
    const duplicate=submit();
    assert.equal(s.calls.length,1);
    wait.resolve(new Response(null,{status:202}));
    await Promise.all([pending,duplicate]);
    assert.match(status.textContent,/48 horas/);
    assert.equal(s.el('button').disabled,false);
    await refresh();
    assert.match(status.textContent,/48 horas/);
    assert.equal(removed,0);
    browser.values.delete(key);
    await s.change('A');
    assert.equal(status.textContent,'');
    assert.equal(form.hidden,true);
    assert.equal(removed,1);
    assert.equal(s.calls.length,2);
  });
}

test('#321 concluir o curso em outra aba invalida o pedido anônimo pendente',async()=>{
  const wait=deferred<Response>();
  const browser:Browser={values:new Map()};
  const s=lesson({token:true,request:()=>wait.promise},browser);
  const form=s.el('#email-curso');
  const pending=form.onsubmit({preventDefault(){}});
  browser.values.set(key,JSON.stringify(Object.fromEntries(days.map(day=>[day,true]))));
  await s.storage(key);
  assert.equal(form.hidden,true);
  browser.values.delete(key);
  await s.storage(key);
  assert.equal(form.hidden,false);
  wait.resolve(new Response(null,{status:202}));
  await pending;
  assert.equal(s.el('.emails [role=status]').textContent,'');
  assert.equal(s.el('button').disabled,false);
});

test('#321 evento de sessão durante o envio anônimo não deixa resposta para a conta seguinte',async()=>{
  const wait=deferred<Response>();
  const s=lesson({token:true,request:m=>m==='POST'?wait.promise:undefined});
  const p=s.el('#email-curso').onsubmit({preventDefault(){}});
  await s.change('A');
  wait.resolve(new Response(null,{status:202}));
  await p;
  assert.equal(s.el('.emails [role=status]').textContent,'');
  assert.equal(s.el('#email-curso').hidden,true);
  await s.change(null);
  assert.equal(s.el('button').disabled,false);
});

test('#321 pular, concluir e voltar pelo histórico separam a visita da primeira pendência',async()=>{
  const browser = {values:new Map<string,string>()};
  const start = lesson({day:0},browser);
  await start.el('[data-marcar]').onclick();
  const skipped = lesson({day:5},browser);
  assert.equal(skipped.el('#continuar').hidden,true);
  await skipped.el('[data-marcar]').onclick();
  // Concluir o Dia 5 leva ao Dia 6. Antes, o botão devolvia a pessoa ao Dia 1.
  assert.equal(skipped.el('#continuar').hidden,false);
  assert.match(skipped.el('#continuar').href,/\/dia\/dia-6\/$/);
  assert.equal(skipped.el('#continuar').textContent,'Ir para o Dia 6');
  const home = lesson({landing:true},browser);
  const last = home.el('#retomar'), next = home.el('#continuar');
  assert.equal(last.hidden,false);
  assert.match(last.textContent,/última aula.*Dia 5/i);
  assert.match(last.href,/\/dia\/dia-5\/$/);
  assert.match(next.href,/\/dia\/dia-1\/$/);
  assert.equal(next.textContent,'Continuar no Dia 1');
  assert.equal(home.el('progress').value,2);
  start.restore();
  home.restore();
  assert.match(last.href,/dia-0\/$/);
  assert.match(next.href,/dia-1\/$/);
  await start.el('[data-marcar]').onclick();
  home.storage(key);
  assert.match(next.href,/dia-0\/$/);
  assert.match(last.href,/dia-0\/$/);
  assert.equal(home.el('progress').value,1);
});

test('#321 a visita exige uma página ativa e não se repete ao mostrar a aba ou atualizar o progresso',()=>{
  const browser = {values:new Map<string,string>()};
  const tab = lesson({day:7,hidden:true,prerendering:true},browser);
  assert.equal(browser.values.size,0);
  tab.show();
  assert.equal(browser.values.size,0);
  tab.activate();
  assert.deepEqual(JSON.parse(browser.values.get(lastKey)!),{id:days[7]});
  const other = lesson({day:8,hidden:true},browser);
  assert.deepEqual(JSON.parse(browser.values.get(lastKey)!),{id:days[7]});
  other.show();
  tab.show();
  tab.storage(key);
  assert.deepEqual(JSON.parse(browser.values.get(lastKey)!),{id:days[8]});
  assert.equal(browser.values.size,1);
});

test('#321 cada conta e o navegador sem login retomam só a sua visita, sem expor o identificador',async()=>{
  const browser = {values:new Map<string,string>()};
  const a='conta-de-teste-a', b='conta-de-teste-b';
  lesson({day:4},browser);
  const first=lesson({day:6,user:a},browser);
  await first.settle();
  await first.change(b);
  await first.settle();
  const home=lesson({landing:true,user:b},browser);
  const last=home.el('#retomar');
  await home.settle();
  assert.equal(last.hidden,true);
  await lesson({day:9,user:b},browser).settle();
  home.restore();
  await home.settle();
  assert.match(last.href,/dia-9\/$/);
  const changing=home.change(a);
  assert.equal(last.hidden,true);
  assert.equal(last.href,undefined);
  assert.equal(last.textContent,'');
  await changing;
  await home.settle();
  assert.match(last.href,/dia-6\/$/);
  await first.change(null);
  await home.change(null);
  assert.match(last.href,/dia-4\/$/);
  assert.equal(browser.values.size,3);
  assert.doesNotMatch(JSON.stringify([...browser.values]),/conta-de-teste/);
});

test('#321 um identificador derivado tarde não registra uma visita após sair ou trocar de conta',async()=>{
  for(const leave of [false,true]) {
    const browser = {values:new Map<string,string>()};
    const hash=deferred<ArrayBuffer>();
    const tab=lesson({day:2,user:'A',digest:()=>hash.promise},browser);
    assert.equal(tab.hashes.length,1);
    if(leave) tab.hide(); else await tab.change(null);
    hash.resolve(new ArrayBuffer(32));
    await tab.settle();
    assert.equal(browser.values.size,0);
  }
});

test('#321 a retomada espera a sessão e não publica o histórico anônimo se o login atrasar',async()=>{
  const browser = {values:new Map<string,string>()};
  lesson({day:8},browser);
  const ready=deferred<boolean>();
  const tab=lesson({day:3,ready:()=>ready.promise},browser);
  const home=lesson({landing:true,late:true},browser);
  await home.advance(11000);
  assert.equal(home.el('#retomar').hidden,true);
  assert.deepEqual(JSON.parse(browser.values.get(lastKey)!),{id:days[8]});
  tab.user('A');
  ready.resolve(true);
  await tab.settle();
  home.user('A');
  await home.publish();
  await home.settle();
  assert.match(home.el('#retomar').href,/dia-3\/$/);
  assert.deepEqual(JSON.parse(browser.values.get(lastKey)!),{id:days[8]});
});

test('#321 voltar pelo histórico com outra conta não transfere a visita nem o destino anterior',async()=>{
  const browser = {values:new Map<string,string>()};
  const tab=lesson({user:'A',day:8},browser);
  await tab.settle();
  tab.hide();
  await lesson({user:'B',day:2},browser).settle();
  tab.user('B');
  tab.restore();
  await tab.settle();
  const home=lesson({landing:true,user:'A'},browser);
  await home.settle();
  const last=home.el('#retomar');
  assert.match(last.href,/dia-8\/$/);
  home.hide();
  assert.equal(last.href,undefined);
  home.user('B');
  home.restore();
  assert.equal(last.hidden,true);
  await home.settle();
  assert.match(last.href,/dia-2\/$/);
});

test('#321 sem chave derivada a conta usa o progresso remoto e preserva a visita anônima',async()=>{
  const browser = {values:new Map<string,string>()};
  lesson({day:3},browser);
  const before=new Map(browser.values);
  const digest=async()=>{throw new Error('indisponível');};
  const tab=lesson({day:2,user:'A',digest},browser);
  await tab.settle();
  await tab.el('[data-marcar]').onclick();
  assert.equal(tab.el('progress').value,1);
  const home=lesson({landing:true,user:'A',digest},browser);
  await home.settle();
  assert.equal(home.el('#retomar').hidden,true);
  assert.equal(home.el('#retomar').href,undefined);
  assert.deepEqual(browser.values,before);
  await home.change(null);
  assert.match(home.el('#retomar').href,/dia-3\/$/);
});

test('#321 uma visita inválida ou bloqueada não altera o progresso nem cria um destino',async()=>{
  const values=new Map([[lastKey,JSON.stringify({id:'../fora'})],[key,JSON.stringify({[days[0]]:true})]]);
  const browser:Browser={values};
  const home=lesson({landing:true},browser);
  const last=home.el('#retomar');
  assert.equal(last.hidden,true);
  assert.match(home.el('#continuar').href,/dia-1\/$/);
  values.set(lastKey,JSON.stringify({id:days[12]}));
  home.storage(lastKey);
  assert.match(last.href,/dia-12\/$/);
  browser.blocked='read';
  home.storage(null);
  assert.equal(last.hidden,true);
  assert.equal(last.href,undefined);
  const tab=lesson({user:'A'},browser);
  await tab.settle();
  await tab.el('[data-marcar]').onclick();
  assert.equal(tab.el('progress').value,1);
  assert.equal(values.get(key),JSON.stringify({[days[0]]:true}));
});

test('depois de concluir a última aula, o botão volta à primeira que ficou para trás',async()=>{
  const values=new Map([[key,JSON.stringify(Object.fromEntries(days.filter((_,i)=>![3,9,30].includes(i)).map(d=>[d,true])))]]);
  const end=lesson({day:30},{values});
  await end.el('[data-marcar]').onclick();
  assert.match(end.el('#continuar').href,/\/dia\/dia-3\/$/);
  assert.equal(end.el('#continuar').textContent,'Ir para o Dia 3');
});

test('#321 o painel 31/31 acompanha a última marcação e a desmarcação na aula e na abertura',async()=>{
  const values=new Map([[key,JSON.stringify(Object.fromEntries(days.filter((_,i)=>i!==6).map(d=>[d,true])))]]);
  const tab=lesson({day:6},{values});
  const home=lesson({landing:true},{values});
  const mark=tab.el('[data-marcar]');
  for(const complete of [true,false,true]) {
    await mark.onclick();
    home.storage(key);
    for(const page of [tab,home]) assert.equal(page.el('#curso-concluido').hidden,!complete);
    assert.equal(tab.el('#continuar').hidden,true);
    assert.equal(home.el('#continuar').hidden,complete);
    if(!complete) assert.equal(home.el('#continuar').textContent,'Continuar no Dia 6');
    assert.equal(tab.el('#continuar').href,undefined);
    assert.equal(mark.disabled,false);
    checkAction(mark,complete);
  }
  const account=lesson({landing:true});
  days.forEach((_,i)=>account.lessons.add(i+1));
  assert.equal(account.el('#certificado-emitir').hidden,true);
  assert.equal(account.el('#certificado-entrar').hidden,false);
  await account.change('A');
  assert.equal(account.el('#curso-concluido').hidden,false);
  assert.equal(account.el('#certificado-emitir').hidden,false);
  assert.equal(account.el('#certificado-entrar').hidden,true);
  await account.change('B');
  assert.equal(account.el('#curso-concluido').hidden,true);
});

test('#321 a abertura espera ready, recupera o login e só aponta a próxima aula da conta atual',async()=>{
  const s=lesson({landing:true,ready:()=>new Promise(()=>{})});
  const next=s.el('#continuar');
  assert.equal(s.el('.mapa').hidden,true);
  assert.equal(next.href,'#aulas');
  await s.advance(30000);
  assert.match(s.el('#estado-login').textContent,/tente de novo/i);
  assert.equal(s.el('.mapa').hidden,false);
  s.lessons.add(1);
  await s.change('A');
  assert.match(next.href,/dia-1\/$/);
  await s.change('B');
  assert.match(next.href,/dia-0\/$/);
  assert.equal(s.el('#estado-login').textContent,'');
});

test('#321 botão de progresso distingue carregamento, falha, marcação e desmarcação',async()=>{
  const ready=deferred<boolean>();
  const browser:Browser={values:new Map(),blocked:'read'};
  const s=lesson({ready:()=>ready.promise},browser);
  const mark=s.el('[data-marcar]');
  assert.equal(mark.textContent,'Carregando progresso…');
  assert.equal(mark.disabled,true);
  assert.equal(mark['aria-busy'],'true');
  ready.resolve(true);
  await flush();
  assert.equal(mark.textContent,'Progresso indisponível');
  assert.equal(mark.disabled,true);
  assert.equal(mark['aria-busy'],'false');
  assert.equal('aria-pressed' in mark,false);
  browser.blocked=undefined;
  await s.el('#tentar-aula').onclick();
  for(const complete of [false,true,false,true]){
    assert.equal(mark.disabled,false);
    checkAction(mark,complete);
    await mark.onclick();
    assert.match(s.el('#estado-aula').textContent,complete?/Aula desmarcada/:/Aula salva/);
  }
});

test('#321 salvar a mesma trilha anuncia de novo e respeita a seleção seguinte',async()=>{
  const s=diaZero();
  s.choose('comercial');
  s.save();
  assert.match(s.status(),/Trilha salva/);
  s.save();
  assert.equal(s.status(),'');
  await s.advance(150);
  assert.match(s.status(),/Trilha salva/);
  s.save();
  s.choose('produto-ops');
  await s.advance(150);
  assert.match(s.status(),/Salvar minha trilha/);
});

test('#321 copiar duas vezes repete a confirmação sem inserir avisos no texto',async()=>{
  const copies:string[]=[];
  const s=lesson({prompt:true,clipboard:{async writeText(text){copies.push(text);}}});
  await s.copy.onclick();
  assert.equal(s.copyStatus.textContent,'Prompt copiado.');
  await s.copy.onclick();
  assert.equal(s.copyStatus.textContent,'');
  await s.advance(150);
  assert.equal(s.copyStatus.textContent,'Prompt copiado.');
  assert.deepEqual(copies,['Texto do exercício','Texto do exercício']);
});

test('#321 copiar aponta só o campo vazio e conserva as instruções literais',async()=>{
  const copies:string[]=[];
  const s=lesson({prompt:true,field:{value:'',placeholder:'[seu cargo]',label:'Cargo'},
                  clipboard:{async writeText(text){copies.push(text);}}});
  assert.equal(s.input!.hidden,false);
  await s.copy.onclick();
  assert.match(s.copyStatus.textContent,/copiado.*preencha.*cargo/i);
  assert.doesNotMatch(s.copyStatus.textContent,/ordem/);
  s.input!.value=' Analista ';
  await s.copy.onclick();
  assert.equal(s.copyStatus.textContent,'Prompt copiado.');
  assert.deepEqual(copies,['Sou [seu cargo]. [Mantenha a ordem.]','Sou Analista. [Mantenha a ordem.]']);
});

test('#321 o botão de copiar só aparece conectado e orienta a seleção se faltar acesso à área de transferência',async()=>{
  const s=lesson({prompt:true});
  assert.equal(s.manual.hidden,true);
  assert.equal(s.copy.type,'button');
  assert.equal(s.copy.textContent,'Copiar prompt');
  await s.copy.onclick();
  assert.match(s.copyStatus.textContent,/selecione.*copie/i);
  await s.copy.onclick();
  assert.equal(s.copyStatus.textContent,'');
  await s.advance(150);
  assert.match(s.copyStatus.textContent,/selecione.*copie/i);
});

test('#321 uma verificação anterior sem token no formulário permite tentar de novo',async()=>{
  const s=lesson();
  let callbacks:any;
  s.window.turnstile={render(_:any,settings:any){callbacks=settings;return 'test';},remove(){}};
  s.intersect(true);
  callbacks.callback();
  await s.el('#email-curso').onsubmit({preventDefault(){}});
  await s.advance(60000);
  assert.match(s.el('.emails [role=status]').textContent,/não consegui.*tente de novo/i);
  assert.equal(s.calls.length,0);
});

test('#321 uma fila ilegível não vira zero nem é substituída por uma marcação',async()=>{
  for (const raw of ['{','false','{"version":2,"scope":"anonymous","progress":{},"pending":[]}',
    '{"version":2,"scope":"anonymous","progress":{},"pending":{"outra":null}}']) {
    const values=new Map([[key,raw]]);
    const s=lesson({},{values});
    assert.equal(s.el('[data-marcar]').disabled,true);
    assert.doesNotMatch(s.el('#contagem').textContent,/^0/);
    await s.el('[data-marcar]').onclick();
    assert.equal(values.get(key),raw);
  }
});

test('#321 falha ao reservar mantém a conta visível e recupera o lote sem publicar nada antes de gravá-lo',async()=>{
  const browser:Browser={values:new Map([[key,JSON.stringify({[days[0]]:true})]]),blocked:'write'};
  const s=lesson({},browser);
  s.lessons.add(2);
  await s.change('A');
  assert.deepEqual(s.calls,['Bearer A/GET/NaN']);
  assert.equal(s.el('progress').value,1);
  assert.match(s.el('#estado-aula').textContent,/navegador/i);
  assert.equal(s.el('#tentar-aula').hidden,false);
  browser.blocked=undefined;
  await s.el('#tentar-aula').onclick();
  assert.equal(s.el('progress').value,2);
  assert.equal(s.calls.at(-1),'Bearer A/POST/1');
  assert.equal(browser.values.has(key),false);
});

test('#321 confirmação e cancelamento limpam o endereço antes de habilitar a ação e só enviam pelo clique',async()=>{
  for (const opcao of ['confirmar','unsubscribe']) {
    const button:any={hidden:true};
    const status={textContent:''}, manual={hidden:false};
    const main={dataset:{opcao},querySelector:(sel:string)=>sel==='button'?button:sel==='[data-manual]'?manual:status};
    const document={querySelector:()=>main};
    const calls:string[]=[];
    const location={hash:'#teste=sim',search:'?teste=sim',pathname:'/curso/',replace:()=>calls.push('voltar')};
    const history={replaceState(_:any,__:any,path:string){assert.equal(button.hidden,true);calls.push(path);}};
    const fetch=async(url:string,req:any)=>{
      assert.equal(req.credentials,'omit');
      assert.equal(req.referrerPolicy,'no-referrer');
      assert.equal(req.method,'POST');
      assert.equal(req.body.get('teste'),'sim');
      calls.push(url.split('/').at(-1)!);
      return Response.json({created:false});
    };
    vm.runInNewContext(src,{document,location,history,fetch,URLSearchParams,AbortController,setTimeout,clearTimeout});
    assert.deepEqual(calls,['/curso/']);
    assert.equal(button.hidden,false);
    assert.equal(manual.hidden,true);
    await button.onclick();
    if(opcao==='confirmar') assert.deepEqual(calls,['/curso/','confirmar','voltar']);
    else {
      assert.deepEqual(calls,['/curso/','descadastro']);
      assert.equal(button.hidden,true);
      assert.match(status.textContent,/não receberá/i);
    }
  }
});

const AVISO_CONTA = 'A conta deste login mudou e a alteração não foi salva. Confira os dados antes de tentar de novo.';

// Um login cujo destino no servidor muda de conta-1 para conta-2 depois de aberta a página.
function mudanca(antes:number[], depois:number[], browser?:Browser) {
  const srv = {conta:'conta-1', emails:false, aulas:{'conta-1':antes,'conta-2':depois} as Record<string,number[]>, falha:false};
  const s:ReturnType<typeof lesson> = lesson({request:(m,b)=>{
    if (m==='GET') return Promise.resolve(srv.falha ? new Response(null,{status:503})
      : Response.json({conta:srv.conta,aulas:srv.aulas[srv.conta],emails:srv.emails}));
    // Como no navegador: o botão desabilitado perde o foco para o body.
    if (s.focus()?.disabled) s.body.focus();
    if (s.contas.at(-1)!==m+'/'+srv.conta) return Promise.resolve(Response.json({ok:false,codigo:'conta_mudou',erro:'do servidor'},{status:409}));
    const n=Number(b.get('aula')), aulas=srv.aulas[srv.conta];
    if (m==='PUT') return Promise.resolve(Response.json({emails:srv.emails=b.get('emails')==='1'}));
    srv.aulas[srv.conta]=m==='DELETE'?aulas.filter(a=>a!==n):[...aulas,n];
    return Promise.resolve(m==='DELETE'?new Response(null,{status:204}):Response.json({created:false}));
  }},browser);
  return {s,srv};
}

test('#350 marcar, desmarcar, sincronizar e mudar emails levam a conta lida; a leitura não leva',async()=>{
  const {s}=mudanca([],[],{values:new Map([[key,JSON.stringify({[days[1]]:true})]])});
  await s.change('A');
  await s.el('[data-marcar]').onclick();
  await s.el('[data-marcar]').onclick();
  await s.el('#preferencia').onclick();
  assert.deepEqual(s.contas,['GET/sem conta','POST/conta-1','POST/conta-1','DELETE/conta-1','PUT/conta-1']);
  assert.ok(!s.forms.some(f=>f.toString().includes('conta-1')));
  assert.ok(!(s.localStorage.getItem(key) ?? '').includes('conta-1'));
});

test('#350 conta mudou ao marcar ou desmarcar: relê, mostra a conta atual, avisa e não reenvia',async()=>{
  for (const remove of [false,true]) {
    const {s,srv}=mudanca(remove?[1]:[],remove?[1,2]:[2,3]);
    await s.change('A');
    srv.conta='conta-2';
    const mark=s.el('[data-marcar]');
    mark.focus();
    await mark.onclick();
    assert.deepEqual(s.contas,['GET/sem conta',(remove?'DELETE':'POST')+'/conta-1','GET/sem conta']);
    assert.equal(s.el('progress').value,2);
    checkAction(mark,remove);
    assert.equal(s.el('#estado-aula').textContent,AVISO_CONTA);
    assert.equal(s.el('#tentar-aula').hidden,true);
    assert.equal(mark.disabled,false);
    assert.equal(s.focus(),mark);
    await mark.onclick();
    assert.equal(s.contas.at(-1),(remove?'DELETE':'POST')+'/conta-2');
    assert.equal(s.el('progress').value,remove?1:3);
  }
});

test('#350 conta mudou ao sincronizar: a fila fica guardada e só vai para a conta atual se a pessoa pedir',async()=>{
  const browser:Browser={values:new Map([[key,JSON.stringify({[days[1]]:true,[days[2]]:true})]])};
  const wait=deferred<Response>();
  let conta='conta-1';
  const s=lesson({request:m=>m==='GET'?Promise.resolve(Response.json({conta,aulas:conta==='conta-1'?[]:[9],emails:false}))
    :conta==='conta-1'?wait.promise:undefined},browser);
  const p=s.change('A');
  await s.settle();
  conta='conta-2';
  wait.resolve(Response.json({codigo:'conta_mudou'},{status:409}));
  await p;
  assert.deepEqual(s.contas,['GET/sem conta','POST/conta-1','GET/sem conta']);
  assert.equal(s.el('progress').value,1);
  assert.equal(s.el('#estado-aula').textContent,AVISO_CONTA);
  assert.deepEqual(Object.values(JSON.parse(browser.values.get(key)!).pending),[{[days[1]]:true,[days[2]]:true}]);
  assert.equal(s.el('#tentar-aula').hidden,false);
  s.el('#tentar-aula').focus();
  await s.el('#tentar-aula').onclick();
  assert.deepEqual(s.contas.slice(3),['GET/sem conta','POST/conta-2','POST/conta-2']);
  assert.equal(s.el('progress').value,3);
  assert.equal(browser.values.has(key),false);
});

test('#350 opção de email distingue a conta que mudou da recusa genérica',async()=>{
  const {s,srv}=mudanca([],[4]);
  await s.change('A');
  srv.conta='conta-2';
  srv.emails=true;
  const opt=s.el('#preferencia');
  opt.focus();
  await opt.onclick();
  assert.deepEqual(s.contas,['GET/sem conta','PUT/conta-1','GET/sem conta']);
  assert.equal(s.el('.emails [role=status]').textContent,AVISO_CONTA);
  assert.match(opt.textContent,/parar/i);
  assert.equal(s.el('progress').value,1);
  assert.equal(s.focus(),opt);
  for (const body of [null,'{}','{"codigo":"outro"}']) {
    const g=lesson({request:m=>m==='PUT'?Promise.resolve(new Response(body,{status:409})):undefined});
    await g.change('A');
    await g.el('#preferencia').onclick();
    assert.match(g.el('.emails [role=status]').textContent,/Não consegui ativar os emails para esta conta/);
    assert.deepEqual(g.contas,['GET/sem conta','PUT/conta-teste']);
  }
});

test('#350 409 sem conta_mudou ao marcar mantém a falha comum, sem reler',async()=>{
  const s=lesson({request:m=>m==='POST'?Promise.resolve(new Response(null,{status:409})):undefined});
  await s.change('A');
  await s.el('[data-marcar]').onclick();
  assert.match(s.el('#estado-aula').textContent,/não consegui marcar/i);
  assert.deepEqual(s.contas,['GET/sem conta','POST/conta-teste']);
});

test('#350 releitura que falha volta a ler sem reenviar e ainda avisa que nada foi salvo',async()=>{
  const {s,srv}=mudanca([],[2]);
  await s.change('A');
  srv.conta='conta-2';
  srv.falha=true;
  await s.el('[data-marcar]').onclick();
  assert.match(s.el('#estado-aula').textContent,/não consegui carregar/i);
  srv.falha=false;
  await s.el('#tentar-aula').onclick();
  assert.deepEqual(s.contas,['GET/sem conta','POST/conta-1','GET/sem conta','GET/sem conta']);
  assert.equal(s.el('#estado-aula').textContent,AVISO_CONTA);
  assert.equal(s.el('progress').value,1);
});

test('#350 leitura sem a conta é falha; leitura antiga que chega tarde não vai na gravação seguinte',async()=>{
  for (const conta of [null,'',7]) {
    const s=lesson({request:m=>m==='GET'?Promise.resolve(Response.json({conta,aulas:[],emails:false})):undefined});
    await s.change('A');
    assert.match(s.el('#estado-aula').textContent,/não consegui carregar/i);
    assert.equal(s.el('[data-marcar]').disabled,true);
  }
  const antiga=deferred<Response>();
  const s=lesson({request:(m,_,auth)=>m!=='GET'?undefined:auth==='Bearer A'?antiga.promise
    :Promise.resolve(Response.json({conta:'conta-b',aulas:[],emails:false}))});
  const a=s.change('A');
  await flush();
  await s.change('B');
  antiga.resolve(Response.json({conta:'conta-a',aulas:[1],emails:false}));
  await a;
  await s.el('[data-marcar]').onclick();
  assert.equal(s.contas.at(-1),'POST/conta-b');
});

test('#350 operação antiga não puxa o foco nem escreve aviso depois de trocar de conta e voltar',async()=>{
  for (const [sel,recusa] of [['[data-marcar]',false],['[data-marcar]',true],['#preferencia',true]] as const) {
    const gravacao=deferred<Response>(), releitura=deferred<Response>();
    let leituras=0;
    const s=lesson({request:m=>m!=='GET'?gravacao.promise:++leituras===2 && recusa?releitura.promise:undefined});
    await s.change('A');
    const botao=s.el(sel);
    botao.focus();
    const p=botao.onclick();
    await flush();
    const conflito=Response.json({codigo:'conta_mudou'},{status:409});
    // Sem recusa, a troca acontece durante a gravação; com recusa, durante a releitura.
    if (recusa) { gravacao.resolve(conflito); await flush(); }
    await s.change('B');
    await s.change('A');
    s.body.focus();
    if (recusa) releitura.resolve(Response.json({aulas:[],emails:false}));
    else gravacao.resolve(Response.json({created:false}));
    await p;
    assert.equal(s.focus(),s.body,sel+recusa);
    assert.equal(s.el('.emails [role=status]').textContent,'');
  }
});

test('#350 "Tentar de novo" recusado devolve o foco à aula, salvo se a pessoa trocou de conta e voltou',async()=>{
  for (const troca of [false,true]) {
    const recusa=deferred<Response>();
    let posts=0;
    const s=lesson({request:m=>m!=='POST'?undefined:++posts===1?Promise.resolve(new Response(null,{status:503})):recusa.promise});
    await s.change('A');
    await s.el('[data-marcar]').onclick();
    const retry=s.el('#tentar-aula');
    retry.focus();
    const p=retry.onclick();
    await flush();
    if (troca) { await s.change('B'); await s.change('A'); s.body.focus(); }
    recusa.resolve(Response.json({codigo:'conta_mudou'},{status:409}));
    await p;
    assert.equal(posts,2);
    assert.equal(s.focus(),troca?s.body:s.el('[data-marcar]'));
  }
});
