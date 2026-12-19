// ChatGPT no dia a dia (#306). A leitura é aberta. O estado de uma conta
// só pode ser atualizado pelas respostas recebidas durante aquela sessão.
(function () {
  'use strict';
  const slug = 'chatgpt-no-dia-a-dia';
  const base = '/cursos/' + slug + '/';
  const api = 'https://insights.guifav.dev/curso/';
  const key = name => 'academia-da-ia/' + name + '/v1';
  const one = (sel, el = document) => el.querySelector(sel);
  const all = (sel, el = document) => Array.from(el.querySelectorAll(sel));
  const main = one('.curso-texto');
  if (!main) return;
  const signupKey = 'inscricao-' + slug;

  // Nenhum rastreador nas páginas assinadas. Tirar o endereço do histórico
  // antes do primeiro pedido. Somente a confirmação pelo botão faz o POST.
  if (main.dataset.opcao) {
    const entrar = main.dataset.opcao === 'confirmar';
    const body = new URLSearchParams(entrar ? location.hash.slice(1) : location.search);
    history.replaceState(null, '', location.pathname);
    const botao = one('button', main);
    const estado = one('[role=status]', main);
    botao.disabled = false;
    botao.onclick = async function () {
      botao.disabled = true;
      try {
        const r = await fetch(api + (entrar ? 'confirmar' : 'descadastro'),
          { method: 'POST', body, credentials: 'omit', referrerPolicy: 'no-referrer' });
        if (!r.ok) throw new Error();
        if (entrar) {
          const result = await r.json();
          if (result.created === true) {
            try { sessionStorage.setItem(signupKey, 'email'); } catch (_) {}
          }
          location.replace(base + '#confirmado');
        } else {
          estado.textContent = 'Você não receberá mais emails deste curso.';
          botao.hidden = true;
        }
      } catch (_) {
        estado.textContent = entrar ? 'Não consegui confirmar. Peça um novo link na página do curso.'
          : 'Não consegui fazer o descadastro. Tente de novo pelo link do email.';
        botao.disabled = false;
      }
    };
    return;
  }

  function read(name) {
    try {
      const value = JSON.parse(localStorage.getItem(key(name)));
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch (_) { return {}; }
  }
  function write(name, value) {
    try {
      if (value) localStorage.setItem(key(name), JSON.stringify(value));
      else localStorage.removeItem(key(name));
      return true;
    } catch (_) { return false; }
  }

  const slots = all('[data-slot]');
  const updateSlots = () => {
    const data = read('slots');
    slots.forEach(input => input.value = typeof data[input.dataset.slot] === 'string' ? data[input.dataset.slot] : '');
  };
  updateSlots();
  slots.forEach(input => input.oninput = () => {
    const slot = input.dataset.slot;
    slots.filter(other => other.dataset.slot === slot && other !== input).forEach(other => other.value = input.value);
    write('slots', { ...read('slots'), [slot]: input.value });
  });
  all('[data-copy]').forEach(btn => btn.onclick = async () => {
    const node = one('.prompt-body', btn.parentElement).cloneNode(true);
    all('input', node).forEach(input => input.replaceWith(input.value.trim() || input.placeholder));
    const status = one('[role=status]', btn.parentElement);
    try {
      await navigator.clipboard.writeText(node.textContent);
      status.textContent = 'Prompt copiado.';
    } catch (_) {
      status.textContent = 'Selecione o texto do prompt e copie pelo menu do navegador.';
    }
  });

  const tabs = all('[role=tab]', main);
  function selectTab(i) {
    tabs.forEach((tab, n) => {
      tab.tabIndex = n === i ? 0 : -1;
      tab.setAttribute('aria-selected', String(n === i));
      document.getElementById(tab.getAttribute('aria-controls')).hidden = n !== i;
    });
  }
  if (tabs.length) {
    selectTab(0);
    tabs[0].parentElement.hidden = false;
    tabs.forEach((tab, i) => {
      tab.onclick = () => selectTab(i);
      tab.onkeydown = e => {
        const index = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (typeof index !== 'number') return;
        e.preventDefault();
        const dest = (index + tabs.length) % tabs.length;
        selectTab(dest);
        tabs[dest].focus();
      };
    });
  }

  const diag = one('#diagnostico');
  const choice = diag && one('select', diag);
  const result = diag && one('#resultado', diag);
  const tracks = ['people-heavy', 'produto-ops', 'comercial'];
  const reminder = 'Para guardar a escolha, clique em “Salvar minha trilha”.';
  let draft = '';

  function profile({track} = read('profile'), otherTab = false) {
    const saved = tracks.includes(track) ? track : '';
    all('[data-for]').forEach(el => el.hidden = !!saved && !el.dataset.for.split(' ').includes(saved));
    if (!diag) return;
    // Uma mudança em outra aba atualiza as dicas sem substituir uma escolha em edição.
    if (draft === saved) draft = '';
    choice.value = draft || saved;
    const notice = otherTab && draft ? 'A trilha mudou em outra aba. Mantive sua seleção aqui. ' : '';
    result.textContent = draft ? notice + reminder : saved ? 'Trilha salva neste navegador.' : '';
  }
  profile();
  if (diag) {
    choice.onchange = () => {
      draft = choice.value;
      result.textContent = draft ? reminder : 'Escolha uma trilha.';
    };
    diag.onsubmit = e => {
      e.preventDefault();
      const track = choice.value;
      if (!tracks.includes(track)) return;
      draft = track;
      const stored = write('profile', {track}) && read('profile');
      if (!stored || stored.track !== track || Object.keys(stored).length !== 1) {
        result.textContent = 'Não consegui confirmar se a trilha ficou salva. ' +
          'Confira se o navegador permite salvar dados e tente de novo. Você pode continuar sem salvar.';
        return;
      }
      draft = '';
      profile(stored);
    };
    diag.hidden = false;
  }
  window.addEventListener('pageshow', e => {
    if (e.persisted) profile();
  });

  function origem() {
    // A origem do curso segue a mesma escolha e validade do login do site.
    try {
      const c = JSON.parse(localStorage.getItem('consent-v1'));
      if (c?.v !== 'granted' || !Number.isFinite(c.t)) return {};
      const age = Date.now() - c.t;
      if (age < 0 || age >= 365 * 86400000) return {};
      return window.guifavOrigin?.current() || {};
    } catch (_) { return {}; }
  }
  function form(data) {
    const o = origem();
    const fields = new URLSearchParams(data);
    for (const [name, value] of Object.entries({ origem_canal: o.canal, origem_fonte: o.fonte, origem_entrada: o.entrada,
      utm_source: o.utm_source, utm_medium: o.utm_medium, utm_campaign: o.utm_campaign })) {
      if (typeof value === 'string' && value.length <= 200) fields.set(name, value);
    }
    return fields;
  }
  function signup(method) {
    const o = origem();
    const label = /^[a-z_]{1,32}$/;
    const params = { method, origin_channel: label.test(o.canal || '') ? o.canal : 'desconhecida' };
    if (label.test(o.fonte || '')) params.origin_source = o.fonte;
    try { window.gtag?.('event', 'course_signup', params); } catch (_) {}
  }
  if (location.hash === '#confirmado') {
    one('.emails [role=status]').textContent = 'Email confirmado. Você vai receber as aulas por email.';
    try {
      if (sessionStorage.getItem(signupKey) === 'email') {
        sessionStorage.removeItem(signupKey);
        signup('email');
      }
    } catch (_) {}
  }

  const ids = main.dataset.dias.split(' ');
  const gate = () => window.guifavAuthGate;
  const uid = () => gate()?.uid() || null;
  const mark = one('[data-marcar]');
  const status = one('#estado');
  const entrar = one('#entrar');
  const retry = one('#tentar');
  const opt = one('#preferencia');
  const mail = one('#email-curso');
  let done = new Set();
  let emails = false;
  let generation = 0;
  let busy = false;
  let owner = null;

  function lessons(map) {
    return new Set(ids.flatMap((id, n) => map && map[id] === true ? [n+1] : []));
  }
  function local() {
    const value = read('progress');
    return lessons(value.version === 2 ? value.scope === 'anonymous' && value.progress : value);
  }
  function pending() {
    const value = read('progress');
    return value.version === 2 && value.pending && typeof value.pending === 'object' ? value.pending : {};
  }
  // A fila contém apenas marcações feitas sem login neste navegador.
  // Elas continuam visíveis aqui até a confirmação, mas só a conta que
  // iniciou o lote pode enviá-las. Nunca copiar a projeção para progress.
  function anonymous() {
    const visible = local();
    for (const queue of Object.values(pending())) {
      for (const n of lessons(queue)) visible.add(n);
    }
    return visible;
  }
  function toggleLocal(aula, remove) {
    const current = local();
    const queues = pending();
    if (remove) {
      current.delete(aula);
      // Uma desmarcação anônima cancela só a marcação local não enviada.
      // O progresso que já está no servidor nunca é alterado sem login.
      for (const [account,queue] of Object.entries(queues)) {
        if (!queue?.[ids[aula-1]]) continue;
        delete queue[ids[aula-1]];
        if (!Object.keys(queue).length) delete queues[account];
      }
    } else current.add(aula);
    return persist(current,queues);
  }
  function serialize(set) {
    return Object.fromEntries(Array.from(set, n => [ids[n-1], true]));
  }
  function persist(set, queues = pending()) {
    return write('progress', set.size || Object.keys(queues).length
      ? {version:2, scope:'anonymous', progress:serialize(set), pending:queues} : null);
  }
  // Reservar o lote para a primeira conta. Se a sincronização falhar ou
  // mudar a sessão, só essa conta pode retomar as aulas que faltaram.
  async function claim(session) {
    if (!local().size && !Object.keys(pending()).length) return null;
    const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(slug + '/' + owner));
    if (session !== generation || owner !== uid()) throw new Error();
    const account = Array.from(new Uint8Array(hash),b => b.toString(16).padStart(2,'0')).join('');
    const queues = pending();
    const batch = new Set([...lessons(queues[account]), ...local()]);
    if (!batch.size) return null;
    queues[account] = serialize(batch);
    if (!persist(new Set(),queues)) throw new Error();
    return account;
  }
  function acknowledge(account,aula) {
    const queues = pending();
    if (!queues[account]) return;
    delete queues[account][ids[aula-1]];
    if (!Object.keys(queues[account]).length) delete queues[account];
    if (!persist(local(),queues)) throw new Error();
  }

  function paint() {
    one('#contagem').textContent = done.size + ' de 31 aulas concluídas';
    one('progress',main).value = done.size;
    all('[data-ponto]').forEach(el => el.classList.toggle('completo',done.has(Number(el.dataset.ponto))));
    all('[data-aula]').forEach(a => one('.feito',a).hidden = !done.has(Number(a.dataset.aula)));
    const next = one('#continuar');
    if (next) {
      const first = ids.findIndex((id,n) => !done.has(n+1));
      next.href = first === -1 ? '#aulas' : base + 'dia/' + ids[first] + '/';
      next.textContent = first === -1 ? 'Rever as aulas' : (done.size ? 'Continuar no Dia ' + first : 'Começar pelo Dia 0');
    }
    if (mark) {
      const completed = done.has(Number(mark.dataset.marcar));
      mark.setAttribute('aria-pressed',String(completed));
      mark.textContent = completed ? 'Desmarcar aula' : 'Marcar como concluída';
      mark.disabled = busy || !retry.hidden;
    }
    opt.hidden = !owner;
    opt.disabled = busy || !retry.hidden;
    opt.textContent = emails ? 'Parar de receber as aulas' : 'Receber as aulas por email';
    mail.hidden = !!owner;
    entrar.hidden = !!owner;
  }

  async function request(session, endpoint, method, body) {
    const token = await gate().idToken();
    if (!token || session !== generation || owner !== uid()) throw new Error();
    const response = await fetch(api + endpoint, {
      method, body, credentials: 'omit', headers: {Authorization: 'Bearer ' + token},
    });
    if (session !== generation || owner !== uid()) throw new Error();
    if (!response.ok) throw new Error('Falha na solicitação', {cause: response.status});
    const data = response.status === 204 ? {} : await response.json();
    if (session !== generation || owner !== uid()) throw new Error();
    if (data.created === true) signup('google');
    return data;
  }

  function failure() {
    retry.hidden = false;
    status.textContent = 'Não consegui sincronizar o progresso. Tente de novo.';
  }

  async function sync() {
    const session = ++generation;
    const previous = owner;
    owner = uid();
    if (previous !== owner) {
      one('.emails [role=status]').textContent = '';
      mail.reset();
    }
    done = owner ? local() : anonymous();
    emails = false;
    retry.hidden = true;
    busy = !!owner;
    paint();
    if (!owner) {
      status.textContent = 'Sem login, o progresso fica neste navegador. Entre para salvar na sua conta.';
      return;
    }
    status.textContent = 'Sincronizando as aulas…';
    try {
      const account = await claim(session);
      if (session !== generation || owner !== uid()) return;
      const batch = lessons(account && pending()[account]);
      done = new Set(batch);
      paint();
      const data = await request(session,'progresso?curso=' + slug,'GET');
      done = new Set([...data.aulas, ...batch]);
      emails = data.emails;
      for (const aula of batch) {
        if (!pending()[account]?.[ids[aula-1]]) continue;
        await request(session,'progresso','POST',form({curso:slug, aula, sincronizar:1}));
        acknowledge(account,aula);
      }
      status.textContent = 'Progresso salvo na sua conta.';
    } catch (_) {
      if (session === generation) failure();
    } finally {
      if (session === generation) { busy = false; paint(); }
    }
  }

  if (mark) mark.onclick = async function () {
    if (busy || owner !== uid()) return;
    const session = generation;
    const aula = Number(mark.dataset.marcar);
    const remove = done.has(aula);
    busy = true;
    paint();
    try {
      if (owner) await request(session,'progresso',remove ? 'DELETE' : 'POST',form({curso:slug,aula}));
      if (remove) done.delete(aula); else done.add(aula);
      if (!owner && !toggleLocal(aula,remove)) status.textContent = 'Seu navegador não conseguiu salvar o progresso.';
    } catch (_) {
      if (session === generation) failure();
    } finally {
      if (session === generation) { busy = false; paint(); }
    }
  };
  retry.onclick = sync;
  entrar.onclick = async function () {
    if (!gate()) {
      status.textContent = 'O login ainda está carregando. Tente de novo em instantes.';
      return;
    }
    if (await gate().require() && owner !== uid()) sync();
  };
  window.addEventListener('guifav-auth-change',sync);
  window.addEventListener('guifav-auth-gate',() => gate().ready().then(() => {
    if (uid() !== owner) sync();
  }));
  window.addEventListener('storage',e => {
    if (e.key === key('slots')) updateSlots();
    if (e.key === key('profile') || e.key === null) profile(read('profile'), true);
    if (e.key === key('progress') && !owner) { done = anonymous(); paint(); }
  });
  sync();

  const message = one('.emails [role=status]');
  opt.onclick = async () => {
    if (busy || !owner || owner !== uid()) return;
    const session = generation;
    busy = true;
    paint();
    try {
      const data = await request(session,'emails','PUT',form({emails:emails ? '0' : '1'}));
      emails = data.emails;
      message.textContent = emails ? 'Você vai receber as aulas por email.' : 'Envio de aulas interrompido.';
    } catch (error) {
      // O 409 pode ter várias causas, inclusive bloqueio. Não revelar o
      // motivo nem induzir a pessoa a repetir a mesma solicitação.
      if (session === generation) message.textContent = error.cause === 409
        ? 'Não consegui ativar os emails para esta conta. Se precisar de ajuda, escreva para contact@guifav.dev.'
        : 'Não consegui alterar sua opção. Tente de novo.';
    } finally {
      if (session === generation) { busy = false; paint(); }
    }
  };

  const challenge = one('[data-turnstile]',mail);
  let widget;
  function loadChallenge() {
    if (challenge.dataset.loading) return;
    challenge.dataset.loading = 'true';
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.onload = () => {
      widget = window.turnstile.render(challenge, { sitekey: challenge.dataset.turnstile, size: 'flexible' });
    };
    script.onerror = () => {
      delete challenge.dataset.loading;
      message.textContent = 'Não consegui carregar a verificação. Tente de novo.';
    };
    document.head.appendChild(script);
  }
  mail.addEventListener('focusin',loadChallenge);
  mail.onsubmit = async e => {
    e.preventDefault();
    const btn = one('button',mail);
    const body = form(new FormData(mail));
    if (!body.get('cf-turnstile-response')) {
      loadChallenge();
      message.textContent = 'Aguarde a verificação e tente de novo.';
      return;
    }
    btn.disabled = true;
    try {
      const r = await fetch(api+'emails',{method:'POST',body,credentials:'omit'});
      if (!r.ok) throw new Error();
      message.textContent = 'Se o endereço puder receber as aulas, você receberá um link de confirmação válido por 48 horas.';
      mail.reset();
    } catch (_) {
      message.textContent = 'Não consegui enviar o pedido. Tente de novo.';
    } finally {
      btn.disabled = false;
      if (widget !== undefined) window.turnstile.reset(widget);
    }
  };
})();
