// Executa o script real de uma aula com armazenamento e sessão controlados.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../../assets/curso-texto.js', import.meta.url),'utf8');
const key = 'academia-da-ia/progress/v1';
const days = Array.from({length:31},(_,i)=>'dia-'+i);

function site(legacy: boolean, emailStatus = 200) {
  const progress = Object.fromEntries(days.slice(0,10).map(id => [id,true]));
  const values = new Map([[key,JSON.stringify(legacy ? progress : {version:2,scope:'anonymous',progress})]]);
  const localStorage = {
    getItem: (k:string) => values.get(k) || null,
    setItem: (k:string,v:string) => values.set(k,v),
    removeItem: (k:string) => values.delete(k),
  };
  const elements = new Map<string,any>();
  const document = {
    querySelector: (sel:string) => {
      if (sel==='#diagnostico') return null;
      if (!elements.has(sel)) elements.set(sel,{
        ...document, dataset:{dias:days.join(' '),marcar:'1'}, reset(){}, addEventListener(){}, setAttribute(){},
      });
      return elements.get(sel);
    },
    querySelectorAll: () => [],
  };
  let user: string|null = null;
  let fail = true;
  let signups = 0;
  const events = new Map<string,()=>Promise<void>>();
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
    change: async (id:string|null)=>{user=id;await events.get('guifav-auth-change')!();},
    retry: ()=>{fail=false;return document.querySelector('#tentar').onclick();},
  };
}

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
