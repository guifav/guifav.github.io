// Executa o script real de uma aula com armazenamento e sessão controlados.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../../assets/curso-texto.js', import.meta.url),'utf8');
const key = 'academia-da-ia/progress/v1';
const profileKey = 'academia-da-ia/profile/v1';
const tracks = ['people-heavy', 'produto-ops', 'comercial'];
const days = Array.from({length:31},(_,i)=>'dia-'+i);

type Browser = { values: Map<string,string>; blocked?: 'read' | 'write' | 'silent' };

function site(legacy: boolean, emailStatus = 200, browser?: Browser, diagnostic = false) {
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
    removeItem: (k:string) => values.delete(k),
  };
  const tips = tracks.map(track => ({dataset:{for:track},hidden:false}));
  const elements = new Map<string,any>();
  const document = {
    querySelector: (sel:string) => {
      if (sel==='#diagnostico' && !diagnostic) return null;
      if (!elements.has(sel)) elements.set(sel,{
        ...document, dataset:{dias:days.join(' '),marcar:'1'}, reset(){}, addEventListener(){}, setAttribute(){},
        hidden:sel==='#diagnostico', value:'', textContent:'',
      });
      return elements.get(sel);
    },
    querySelectorAll: (sel:string) => sel==='[data-for]' ? tips : [],
  };
  let user: string|null = null;
  let fail = true;
  let signups = 0;
  const events = new Map<string,(event?:any)=>Promise<void>>();
  const window = {
    addEventListener: (name:string,fn:()=>Promise<void>)=>events.set(name,fn),
    guifavOrigin:{current:()=>({canal:'busca', fonte:'google', utm_medium:'busca', entrada:'/cursos/'})},
    guifavAuthGate:{uid:()=>user,idToken:async()=>user},
    gtag: (_:string,event:string)=>{if(event==='course_signup') signups++;},
  };
  const calls: string[] = [];
  const forms: URLSearchParams[] = [];
  const lessons = new Set<number>();
  const fetch = async (_:string,req:any) => {
    if (req.body) forms.push(req.body);
    const n = Number(req.body?.get('aula'));
    calls.push([req.headers.Authorization,req.method,n].join('/'));
    if (req.method==='GET') return Response.json({aulas:user==='A'?[...lessons]:[],emails:false});
    if (req.method==='PUT') return Response.json({emails:emailStatus===200},{status:emailStatus});
    if (req.method==='DELETE') { lessons.delete(n); return new Response(null,{status:204}); }
    if (fail && n===4) return new Response(null,{status:503});
    lessons.add(n);
    return Response.json({created:lessons.size===1});
  };
  vm.runInNewContext(src,{window,document,location:{hash:''},localStorage,crypto,TextEncoder,URLSearchParams,fetch});
  return {
    localStorage, calls, forms, lessons, signups:()=>signups, el:document.querySelector,
    visible:()=>tips.filter(t=>!t.hidden).map(t=>t.dataset.for),
    storage:(key:string|null)=>events.get('storage')!({key}),
    restore:()=>events.get('pageshow')!({persisted:true}),
    change: async (id:string|null)=>{user=id;await events.get('guifav-auth-change')!();},
    retry: ()=>{fail=false;return document.querySelector('#tentar').onclick();},
  };
}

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
