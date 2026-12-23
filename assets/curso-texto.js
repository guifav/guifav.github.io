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

  function within(promise, ms = 15000, controller) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller?.abort();
        reject(new Error('Tempo esgotado'));
      }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function send(endpoint, options) {
    const controller = new AbortController();
    return within(fetch(api + endpoint, {...options, credentials:'omit', signal:controller.signal}),
      15000, controller);
  }

  // Nenhum rastreador nas páginas assinadas. Tirar o endereço do histórico
  // antes do primeiro pedido. Somente a confirmação pelo botão faz o POST.
  if (main.dataset.opcao) {
    const entrar = main.dataset.opcao === 'confirmar';
    const body = new URLSearchParams(entrar ? location.hash.slice(1) : location.search);
    history.replaceState(null, '', location.pathname);
    const botao = one('button', main);
    const estado = one('[role=status]', main);
    botao.onclick = async function () {
      botao.disabled = true;
      estado.textContent = 'Enviando seu pedido…';
      try {
        const r = await send(entrar ? 'confirmar' : 'descadastro',
          { method: 'POST', body, referrerPolicy: 'no-referrer' });
        if (!r.ok) throw new Error();
        if (entrar) {
          const result = await within(r.json());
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
    botao.hidden = false;
    one('[data-manual]',main).hidden = true;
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

  // Dar tempo ao leitor de tela de perceber a remoção antes de repetir a mensagem.
  const pendingNotice = new WeakMap();
  function announce(region, text) {
    clearTimeout(pendingNotice.get(region));
    pendingNotice.delete(region);
    if (text && region.textContent === text) {
      region.textContent = '';
      pendingNotice.set(region, setTimeout(() => {
        pendingNotice.delete(region);
        region.textContent = text;
      }, 80));
    } else region.textContent = text;
  }

  const slots = all('[data-slot]');
  const updateSlots = () => {
    const data = read('slots');
    slots.forEach(input => input.value = typeof data[input.dataset.slot] === 'string' ? data[input.dataset.slot] : '');
  };
  updateSlots();
  slots.forEach(input => {
    input.previousElementSibling.remove();
    input.hidden = false;
  });
  slots.forEach(input => input.oninput = () => {
    const slot = input.dataset.slot;
    slots.filter(other => other.dataset.slot === slot && other !== input).forEach(other => other.value = input.value);
    write('slots', { ...read('slots'), [slot]: input.value });
  });
  all('.prompt-body',main).forEach(body => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-copy','');
    btn.textContent = 'Copiar prompt';
    const status = one('[role=status]',body.parentElement);
    btn.onclick = async () => {
      const node = body.cloneNode(true);
      const missing = new Set();
      all('[data-slot]', node).forEach(input => {
        const value = input.value.trim();
        if (!value) missing.add(input.getAttribute('aria-label'));
        input.replaceWith(value || input.placeholder);
      });
      try {
        await navigator.clipboard.writeText(node.textContent);
        const fields = Array.from(missing, label => '“' + label + '”').join(' e ');
        announce(status, 'Prompt copiado.' + (fields ? ' Preencha ' + fields + ' antes de enviar.' : ''));
      } catch (_) {
        announce(status, 'Selecione o texto do prompt e copie pelo menu do navegador.');
      }
    };
    body.after(btn);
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
    selectTab(0);
    tabs[0].parentElement.hidden = false;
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
    announce(result, draft ? notice + reminder : saved ? 'Trilha salva neste navegador.' : '');
  }
  profile();
  if (diag) {
    choice.onchange = () => {
      draft = choice.value;
      announce(result, draft ? reminder : 'Escolha uma trilha.');
    };
    diag.onsubmit = e => {
      e.preventDefault();
      const track = choice.value;
      if (!tracks.includes(track)) return;
      draft = track;
      const stored = write('profile', {track}) && read('profile');
      if (!stored || stored.track !== track || Object.keys(stored).length !== 1) {
        announce(result, 'Não consegui confirmar se a trilha ficou salva. ' +
          'Confira se o navegador permite salvar dados e tente de novo. Você pode continuar sem salvar.');
        return;
      }
      draft = '';
      profile(stored);
    };
    diag.hidden = false;
  }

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
    const params = { origin_channel: label.test(o.canal || '') ? o.canal : 'desconhecida' };
    if (method) params.method = method;
    if (label.test(o.fonte || '')) params.origin_source = o.fonte;
    try { window.gtag?.('event', 'course_signup', params); } catch (_) {}
  }
  let hasMailResult = location.hash === '#confirmado';
  if (hasMailResult) {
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
  const resume = one('#retomar');
  const next = one('#continuar');
  const completedCourse = one('#curso-concluido');
  const issueCertificate = one('#certificado-emitir');
  const loginForCertificate = one('#certificado-entrar');
  const status = one('#estado');
  const entrar = one('#entrar');
  const retry = one('#tentar');
  const opt = one('#preferencia');
  const mail = one('#email-curso');
  const count = one('#contagem');
  const bar = one('progress',main);
  const feedback = one('#estado-aula');
  const retryLesson = one('#tentar-aula');
  const loginStatus = one('#estado-login');
  const message = one('.emails [role=status]');
  const invite = one('#convite');
  const hosted = location.hostname === 'guifav.dev';
  let done = null;
  let emails = false;
  let generation = 0;
  let busy = true;
  let owner = null;
  // Conta do progresso na tela, como o servidor a devolve (#350). Só na memória.
  let conta = '';
  const accountChanged = 'A conta deste login mudou e a alteração não foi salva. Confira os dados antes de tentar de novo.';
  let repeat = null;
  let loginAttempt = 0;
  let unreadOwner = null;
  const reserving = new Map();

  function lessons(map) {
    return new Set(ids.flatMap((id, n) => map && map[id] === true ? [n+1] : []));
  }

  // Uma leitura bloqueada não é um curso vazio. Cada alteração parte de uma
  // única leitura e conserva as filas das demais contas, inclusive ao apagar.
  function snapshot() {
    const value = JSON.parse(localStorage.getItem(key('progress')) ?? '{}');
    const object = item => item && typeof item === 'object' && !Array.isArray(item);
    if (!object(value)) throw new Error();
    if (value.version === undefined) return {local:lessons(value), queues:{}};
    const {pending:queues = {}} = value;
    if (value.version !== 2 || value.scope !== 'anonymous' || !object(value.progress) ||
        !object(queues) || !Object.values(queues).every(object)) throw new Error();
    return {local:lessons(value.progress), queues};
  }
  function anonymous({local, queues}) {
    for (const queue of Object.values(queues)) {
      for (const n of lessons(queue)) local.add(n);
    }
    return local;
  }
  function serialize(set) {
    return Object.fromEntries(Array.from(set, n => [ids[n-1], true]));
  }
  function persist(local, queues) {
    const value = local.size || Object.keys(queues).length
      ? {version:2, scope:'anonymous', progress:serialize(local), pending:queues} : null;
    if (!write('progress',value) ||
        localStorage.getItem(key('progress')) !== (value ? JSON.stringify(value) : null)) throw new Error();
  }
  function toggleLocal(aula, remove) {
    const {local, queues} = snapshot();
    if (remove) {
      local.delete(aula);
      // Uma desmarcação anônima cancela só a marcação local não enviada.
      for (const [account,queue] of Object.entries(queues)) {
        if (!queue?.[ids[aula-1]]) continue;
        delete queue[ids[aula-1]];
        if (!Object.keys(queue).length) delete queues[account];
      }
    } else local.add(aula);
    persist(local,queues);
    if (remove) reserving.delete(aula);
    return anonymous({local,queues});
  }

  function current(session) {
    return session === generation && owner === uid();
  }
  async function accountKey(id) {
    const hash = await within(crypto.subtle.digest('SHA-256',new TextEncoder().encode(slug + '/' + id)));
    return Array.from(new Uint8Array(hash),b => b.toString(16).padStart(2,'0')).join('');
  }

  // A visita pertence à navegação. Marcar uma aula ou trocar de conta
  // não muda a página que a pessoa abriu naquele navegador.
  let visitPending = !!mark;
  let sessionKnown = false;
  let lastKey = null;
  let last = -1;
  const lessonUrl = n => base + 'dia/' + ids[n] + '/';

  function navigation() {
    if (resume) {
      resume.hidden = last < 0;
      if (last < 0) {
        resume.removeAttribute('href');
        resume.textContent = '';
      } else {
        resume.href = lessonUrl(last);
        resume.textContent = 'Voltar à última aula aberta · Dia ' + last;
      }
    }
    // Na aula, o botão só aparece depois da conclusão e segue adiante a
    // partir dela. Quem pulou uma aula volta a ela só quando o resto acabar.
    const here = mark ? Number(mark.dataset.marcar) : 0;
    const pending = done ? ids.flatMap((_,n) => done.has(n+1) ? [] : [n]) : [];
    const first = pending.find(n => n >= here) ?? pending[0] ?? -1;
    completedCourse.hidden = done?.size !== ids.length;
    next.hidden = mark ? first < 0 || !done.has(here) : first < 0 && !!done;
    if (first < 0 || next.hidden) {
      if (next.hidden) next.removeAttribute('href');
      else next.href = '#aulas';
      next.textContent = next.hidden ? '' : 'Escolher aula';
      return;
    }
    next.href = lessonUrl(first);
    next.textContent = mark ? 'Ir para o Dia ' + first
      : last < 0 && !done.size ? 'Começar pelo Dia 0' : 'Continuar no Dia ' + first;
  }

  function visit() {
    if (!visitPending || !lastKey || owner !== uid() ||
        document.prerendering || document.visibilityState !== 'visible') return;
    visitPending = false;
    const id = ids[Number(mark.dataset.marcar)-1];
    if (id) write(lastKey,{id});
  }

  function readLast() {
    last = lastKey && owner === uid() ? ids.indexOf(read(lastKey).id) : -1;
    navigation();
  }

  async function prepareVisit(session) {
    lastKey = null;
    last = -1;
    // Sem confirmação da sessão ou sem a chave derivada, não usar o
    // espaço anônimo como alternativa para uma conta.
    if (!sessionKnown || (!resume && !visitPending)) return;
    let scope;
    try { scope = owner ? await accountKey(owner) : 'anonymous'; }
    catch (_) { return; }
    if (!current(session)) return;
    lastKey = 'last/' + scope;
    if (resume) readLast();
    else visit();
  }

  function readForSync() {
    let stored;
    try { stored = snapshot(); } catch (error) {
      if (!owner) throw error;
      // Até conseguir ler o lote, guardar a primeira conta só nesta página.
      unreadOwner ??= owner;
      return;
    }
    // A primeira leitura pode ocorrer após sair da conta. Reservar só as
    // aulas já presentes, antes de incluir novas marcações anônimas.
    const id = unreadOwner ?? owner;
    unreadOwner = null;
    if (id) {
      for (const aula of stored.local) {
        if (!reserving.has(aula)) reserving.set(aula,id);
      }
    }
    return stored;
  }
  // Gravar a reserva antes do GET. Se a escrita falhar, a reserva em
  // memória continua impedindo que outra conta assuma as mesmas aulas.
  async function claim(session) {
    const owners = new Set([owner,...reserving.values()]);
    const keys = new Map(await Promise.all([...owners].map(async id => [id,await accountKey(id)])));
    if (!current(session)) throw new Error();
    const account = keys.get(owner);
    const {local,queues} = snapshot();
    // Na troca durante o hash, persistir também a reserva anterior, sem
    // projetá-la na nova conta. O disco recebe só as chaves derivadas.
    for (const [aula,id] of reserving) {
      if (!local.delete(aula)) continue;
      const target = keys.get(id);
      queues[target] ||= {};
      queues[target][ids[aula-1]] = true;
    }
    if (reserving.size) persist(local,queues);
    reserving.clear();
    return {account,batch:lessons(queues[account])};
  }
  function acknowledge(account,aula) {
    const {local,queues} = snapshot();
    if (!queues[account]) return;
    delete queues[account][ids[aula-1]];
    if (!Object.keys(queues[account]).length) delete queues[account];
    persist(local,queues);
  }

  // Uma falha de leitura local permite tentar de novo e seguir usando a conta.
  function unreadQueue() {
    return !!(owner && done && unreadOwner);
  }
  function retryAction() {
    return repeat || (unreadQueue() ? sync : null);
  }
  function markBlocked(completed) {
    // A fila ainda pode conter a mesma aula e marcá-la de novo após o DELETE.
    return busy || !!repeat || !done || (completed && unreadQueue());
  }

  function paint() {
    const loaded = done !== null;
    count.textContent = loaded ? done.size + ' de ' + ids.length + ' aulas concluídas'
      : busy ? 'Carregando progresso…' : 'Progresso indisponível';
    if (loaded) bar.value = done.size;
    else bar.removeAttribute('value');
    bar.hidden = !loaded && !busy;
    const map = one('.mapa',main);
    if (map) map.hidden = !loaded;
    all('[data-ponto]').forEach(el => el.classList.toggle('completo',!!done?.has(Number(el.dataset.ponto))));
    all('[data-aula]').forEach(a => one('.feito',a).hidden = !done?.has(Number(a.dataset.aula)));
    navigation();
    retry.hidden = !retryAction();
    if (mark) {
      const completed = done?.has(Number(mark.dataset.marcar));
      if (completed) mark.setAttribute('data-concluida','');
      else mark.removeAttribute('data-concluida');
      mark.textContent = !loaded ? count.textContent : completed ? 'Desmarcar aula' : 'Marcar como concluída';
      mark.disabled = markBlocked(completed);
      mark.setAttribute('aria-busy',String(busy));
      retryLesson.hidden = retry.hidden;
    }
    entrar.hidden = !!owner || (!hosted && !gate());
    // O certificado sai do progresso salvo na conta, conferido pelo Worker.
    issueCertificate.hidden = !owner;
    loginForCertificate.hidden = !!owner;
    const offer = loaded && !repeat && !emails && done.size < ids.length;
    invite.hidden = !offer;
    opt.hidden = !owner || !(offer || emails);
    opt.disabled = busy || (!!repeat && !emails);
    opt.textContent = emails ? 'Parar de receber as aulas' : 'Receber as aulas por email';
    showForm(!owner && offer);
  }

  function report(text, detail = text) {
    if (feedback) {
      status.textContent = text;
      announce(feedback, detail);
    } else announce(status, text);
  }

  function reportProgress(text) {
    if (unreadQueue()) {
      text += ' Não consegui ler as aulas salvas neste navegador.';
      text += mark && done.has(Number(mark.dataset.marcar))
        ? ' Antes de desmarcar, use “Tentar de novo” para sincronizar.' : ' Tente de novo.';
    }
    report(text);
  }

  // Ao desabilitar um botão, o navegador pode devolver o foco ao body.
  // Respeitar quem já seguiu para outro controle enquanto esperava.
  function focusAfter(button, target) {
    if (button && (document.activeElement === button || document.activeElement === document.body)) target.focus();
  }

  async function request(session, endpoint, method, body) {
    const auth = gate();
    const canCreate = method === 'POST' || method === 'PUT';
    const result = canCreate && auth.idTokenResult
      ? await within(auth.idTokenResult())
      : {token: await within(auth.idToken())};
    if (!result?.token || !current(session)) throw new Error();
    const headers = {Authorization:'Bearer ' + result.token};
    if (method !== 'GET') headers['x-conta-esperada'] = conta;
    const response = await send(endpoint,{method,body,headers});
    if (!current(session)) throw new Error();
    if (!response.ok) {
      const error = new Error('Falha na solicitação', {cause: response.status});
      // Só o 409 com este código diz que o login passou a outra conta.
      if (response.status === 409) {
        const refusal = await within(response.json()).catch(() => null);
        error.accountChanged = refusal?.codigo === 'conta_mudou';
      }
      throw error;
    }
    const data = response.status === 204 ? {} : await within(response.json());
    if (!current(session)) throw new Error();
    if (canCreate && data.created === true) {
      const provider = result.signInProvider;
      signup(provider === 'google.com' ? 'google' : provider === 'oidc.linkedin' ? 'linkedin' : null);
    }
    return data;
  }

  // Com um aviso, só lê: a gravação recusada e a fila esperam a pessoa ver a conta atual.
  async function sync(notice = '') {
    const session = ++generation;
    const previous = owner;
    owner = uid();
    if (previous !== owner) {
      if (session > 1) visitPending = false;
      loginAttempt++;
      entrar.disabled = false;
      loginStatus.textContent = '';
      hasMailResult = false;
      message.textContent = '';
      mail.reset();
    }
    done = null;
    conta = '';
    emails = false;
    repeat = null;
    busy = true;
    prepareVisit(session);
    // A leitura anônima é síncrona. Pintar o estado intermediário ocultaria
    // o formulário e invalidaria um envio ainda elegível.
    if (owner) {
      report('', 'Carregando progresso…');
      paint();
    }
    let batch, account, reservationFailed = false;
    try {
      const stored = readForSync();
      if (!owner) {
        done = anonymous(stored);
        report('Sem login, o progresso fica neste navegador.' +
          (hosted ? ' Entre para salvar na sua conta.' : ''), '');
        return;
      }
      if (stored && (stored.local.size || Object.keys(stored.queues).length)) {
        try { ({account,batch} = await claim(session)); }
        catch (_) { reservationFailed = true; }
        if (!current(session)) return;
      }
      const data = await request(session,'progresso?curso=' + slug,'GET');
      if (!current(session)) return;
      if (!Array.isArray(data.aulas) || typeof data.conta !== 'string' || !data.conta || typeof data.emails !== 'boolean' ||
          !data.aulas.every(n => Number.isInteger(n) && n >= 1 && n <= ids.length)) throw new Error();
      const remote = new Set(data.aulas);
      conta = data.conta;
      done = new Set([...remote, ...(!notice && batch || [])]);
      emails = data.emails;
      if (!stored) {
        reportProgress(notice || 'Carreguei sua conta.');
        return;
      }
      if (notice) {
        if (reservationFailed || batch?.size) repeat = sync;
        report(notice);
        return;
      }
      if (reservationFailed) {
        repeat = sync;
        report('Carreguei sua conta. Para sincronizar as aulas deste navegador, permita salvar dados e tente de novo.');
        return;
      }
      if (batch?.size) {
        paint();
        let index = 0;
        for (const aula of batch) {
          index++;
          if (!snapshot().queues[account]?.[ids[aula-1]]) {
            if (!remote.has(aula)) done.delete(aula);
            continue;
          }
          report('Sincronizando aula ' + index + ' de ' + batch.size + '…');
          // A resposta pode ter se perdido depois de o servidor gravar.
          if (!remote.has(aula)) {
            await request(session,'progresso','POST',form({curso:slug, aula, sincronizar:1}));
            if (!current(session)) return;
          }
          acknowledge(account,aula);
        }
      }
      report('Progresso salvo na sua conta.',
        batch?.size ? 'Aulas sincronizadas com sua conta.' : '');
    } catch (error) {
      if (!current(session)) return;
      if (error.accountChanged) return reread();
      repeat = notice ? () => sync(notice) : sync;
      report(!owner ? 'Não consegui ler seu progresso neste navegador. Confira se ele permite salvar dados e tente de novo.'
        : done ? 'Não consegui sincronizar todas as aulas. Tente de novo para enviar as que faltam.'
        : 'Não consegui carregar seu progresso. Tente de novo.');
    } finally {
      if (current(session)) {
        busy = false;
        paint();
      } else if (session === generation) sync();
    }
  }

  // Devolve a sessão da releitura: o foco e o aviso só valem se ela ainda for a atual.
  async function reread() {
    const work = sync(accountChanged);
    const session = generation;
    await work;
    return session;
  }

  async function save(aula, remove) {
    const session = generation;
    repeat = null;
    busy = true;
    report(remove ? 'Desmarcando aula…' : 'Salvando aula…');
    paint();
    try {
      if (owner) {
        await request(session,'progresso',remove ? 'DELETE' : 'POST',form({curso:slug,aula}));
        if (!current(session)) return;
        if (remove) done.delete(aula); else done.add(aula);
      } else done = toggleLocal(aula,remove);
      reportProgress((remove ? 'Aula desmarcada' : 'Aula salva') + (owner ? ' na sua conta.' : ' neste navegador.'));
    } catch (error) {
      if (!current(session)) return;
      if (error.accountChanged) return reread();
      repeat = () => save(aula,remove);
      report((remove ? 'Não consegui desmarcar a aula.' : 'Não consegui marcar a aula como concluída.') +
        (owner ? '' : ' Confira se o navegador permite salvar dados.') + ' Tente de novo.');
    } finally {
      if (current(session)) {
        busy = false;
        paint();
      } else if (session === generation) sync();
    }
  }

  if (mark) mark.onclick = async () => {
    const aula = Number(mark.dataset.marcar);
    const remove = done?.has(aula);
    if (markBlocked(remove) || owner !== uid()) return;
    const focused = document.activeElement === mark;
    const started = generation;
    const session = await save(aula,remove) ?? started;
    if (focused && current(session)) focusAfter(mark,retryAction() ? retryLesson : mark);
  };
  for (const button of [retry, retryLesson]) {
    if (!button) continue;
    button.onclick = async () => {
      const action = retryAction();
      if (busy || !action || owner !== uid()) return;
      const focused = document.activeElement === button;
      const work = action();
      const started = generation;
      const session = await work ?? started;
      if (focused && current(session)) focusAfter(button,retryAction() ? button : button === retry ? count : mark);
    };
  }

  // O track.js carrega auth.js depois do load no domínio público. O evento
  // acelera o início, mas a publicação do gate e a do uid também valem por si.
  function waitFor(readValue, ms) {
    let timer;
    const result = new Promise(resolve => {
      function check() {
        const value = readValue();
        if (value) resolve(value);
        else timer = setTimeout(check,100);
      }
      check();
    });
    return within(result,ms).finally(() => clearTimeout(timer));
  }

  function authChanged() {
    const first = !sessionKnown;
    sessionKnown = true;
    if (!generation || owner !== uid()) return sync();
    if (first) prepareVisit(generation);
  }
  const gateTimeout = 'Não consegui carregar o login. Tente de novo ou recarregue a página.';
  let activeGate;
  async function hydrate() {
    const auth = gate();
    if (!auth || activeGate === auth) return;
    activeGate = auth;
    try {
      // ready() pode aguardar o IndexedDB, o SDK e a primeira sessão.
      if (auth.ready) await within(auth.ready(),25000);
      if (loginStatus.textContent === gateTimeout) loginStatus.textContent = '';
    } catch (_) {
      if (!uid()) {
        if (!entrar.disabled) loginStatus.textContent = 'Não consegui verificar seu login. Tente de novo.';
        if (!generation) return sync();
        return;
      }
    }
    return authChanged();
  }

  entrar.onclick = async () => {
    if (entrar.disabled || entrar.hidden) return;
    const attempt = ++loginAttempt;
    const restoreFocus = document.activeElement === entrar || document.activeElement === document.body;
    entrar.disabled = true;
    loginStatus.textContent = 'Carregando o login…';
    try {
      const auth = gate() || await waitFor(gate,10000);
      if (attempt !== loginAttempt) return;
      loginStatus.textContent = 'Conclua o login com Google ou LinkedIn.';
      if (!await within(auth.require(),60000)) throw new Error();
      if (attempt !== loginAttempt) return;
      if (!uid()) await waitFor(uid,10000);
      if (attempt === loginAttempt) await authChanged();
    } catch (_) {
      if (attempt === loginAttempt) {
        if (uid()) await authChanged();
        else loginStatus.textContent = 'O login não foi concluído. Tente de novo quando quiser.';
      }
    } finally {
      if (attempt === loginAttempt) {
        entrar.disabled = false;
        // Ao fechar, o provedor pode manter o foco até a próxima atualização da tela.
        const active = document.activeElement;
        if (restoreFocus && !entrar.hidden &&
            (active === document.body || active?.closest('.guifav-auth-backdrop[hidden]'))) entrar.focus();
      }
    }
  };
  window.addEventListener('guifav-auth-change',authChanged);
  window.addEventListener('guifav-auth-gate',hydrate);
  window.addEventListener('storage',e => {
    if (e.key === key('slots')) updateSlots();
    if (e.key === key('profile') || e.key === null) profile(read('profile'), true);
    if ((e.key === key('progress') || e.key === null) && generation && !owner) sync();
    if (resume && lastKey && (e.key === key(lastKey) || e.key === null)) readLast();
  });
  document.addEventListener('visibilitychange',visit);
  document.addEventListener('prerenderingchange',visit);
  window.addEventListener('pagehide',() => {
    visitPending = false;
    lastKey = null;
    last = -1;
    navigation();
  });
  window.addEventListener('pageshow',e => {
    if (!e.persisted) return;
    visitPending = !!mark;
    profile();
    if (generation) sync();
  });

  opt.onclick = async () => {
    if (opt.disabled || opt.hidden || !owner || owner !== uid()) return;
    const session = generation;
    const focused = document.activeElement === opt;
    busy = true;
    message.textContent = 'Salvando sua opção…';
    paint();
    try {
      const data = await request(session,'emails','PUT',form({emails:emails ? '0' : '1'}));
      if (!current(session)) return;
      if (typeof data.emails !== 'boolean') throw new Error();
      emails = data.emails;
      message.textContent = emails ? 'Você vai receber as aulas por email.' : 'Envio de aulas interrompido.';
    } catch (error) {
      if (current(session) && error.accountChanged) {
        if (!current(await reread())) return;
        message.textContent = accountChanged;
        if (focused) focusAfter(opt,opt.hidden ? message : opt);
        return;
      }
      // Os outros 409 podem ter várias causas. Não revelar o motivo da recusa.
      if (current(session)) message.textContent = error.cause === 409
        ? 'Não consegui ativar os emails para esta conta. Se precisar de ajuda, escreva para contact@guifav.dev.'
        : 'Não consegui alterar sua opção. Tente de novo.';
    } finally {
      if (current(session)) {
        busy = false;
        paint();
        if (focused) focusAfter(opt,opt.hidden ? message : opt);
      } else if (session === generation) sync();
    }
  };

  const challenge = one('[data-turnstile]',mail);
  const submit = one('button',mail);
  let observer, widget, script, timer;
  let verification = 0;
  let formSession = 0;
  const waiting = 'Aguarde a verificação e tente de novo.';
  const verificationError = 'Não consegui carregar a verificação. Tente de novo pelo botão de receber as aulas.';

  function clearChallenge() {
    verification++;
    clearTimeout(timer);
    if (script) script.remove();
    script = null;
    if (widget !== undefined) {
      try { window.turnstile.remove(widget); } catch (_) {}
      widget = undefined;
    }
  }

  function showForm(visible) {
    if (mail.hidden === !visible) return;
    mail.hidden = !visible;
    if (!visible) {
      formSession++;
      observer?.disconnect();
      clearChallenge();
      if (submit.disabled || message.textContent === waiting || message.textContent === verificationError) {
        message.textContent = '';
      }
      submit.disabled = false;
      return;
    }
    if (window.IntersectionObserver) {
      observer = new window.IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) loadChallenge();
      });
      observer.observe(mail);
    }
  }

  function loadChallenge() {
    if (mail.hidden || script || widget !== undefined || submit.disabled) return;
    observer?.disconnect();
    const attempt = ++verification;
    function failed() {
      if (attempt !== verification) return;
      clearChallenge();
      if (!submit.disabled && !hasMailResult) message.textContent = verificationError;
      return true;
    }
    function render() {
      if (attempt !== verification) return;
      clearTimeout(timer);
      script = null;
      timer = setTimeout(failed,45000);
      try {
        const id = window.turnstile.render(challenge, {
          sitekey:challenge.dataset.turnstile, size:'flexible',
          'error-callback':failed,
          'timeout-callback':failed,
          callback:() => {
            if (attempt !== verification) return;
            clearTimeout(timer);
            timer = null;
            if (message.textContent === waiting || message.textContent === verificationError) {
              message.textContent = 'Verificação concluída. Você já pode enviar o pedido.';
            }
          },
        });
        if (attempt === verification) widget = id;
        if (id === undefined) failed();
      } catch (_) { failed(); }
    }
    if (window.turnstile) return render();
    script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.onload = render;
    script.onerror = failed;
    timer = setTimeout(failed,15000);
    document.head.appendChild(script);
  }
  mail.addEventListener('focusin',loadChallenge);
  mail.onsubmit = async e => {
    e.preventDefault();
    if (mail.hidden || submit.disabled) return;
    const body = form(new FormData(mail));
    if (!body.get('cf-turnstile-response')) {
      hasMailResult = false;
      message.textContent = waiting;
      // O token pode ter expirado entre a verificação e o envio.
      if (widget !== undefined && !timer) clearChallenge();
      loadChallenge();
      return;
    }
    const session = formSession;
    submit.disabled = true;
    message.textContent = 'Enviando seu pedido…';
    try {
      const r = await send('emails',{method:'POST',body});
      if (session !== formSession) return;
      if (!r.ok) throw new Error();
      message.textContent = 'Se o endereço puder receber as aulas, você receberá um link de confirmação válido por 48 horas.';
      mail.reset();
    } catch (_) {
      if (session === formSession) message.textContent = 'Não consegui enviar o pedido. Tente de novo.';
    } finally {
      if (session === formSession) {
        // A renovação automática pode falhar mesmo depois de reset() retornar.
        hasMailResult = true;
        submit.disabled = false;
        if (widget !== undefined) {
          try { window.turnstile.reset(widget); } catch (_) { clearChallenge(); }
        }
      }
    }
  };

  // Só trocar a orientação estática depois de ligar os controles.
  paint();
  one('.progresso').hidden = false;
  if (mark) one('.concluir').hidden = false;
  all('[data-manual]',main).forEach(el => el.hidden = true);
  if (gate()) hydrate();
  else if (!hosted) authChanged();
  else waitFor(gate,10000).then(hydrate,() => {
    if (generation || activeGate) return;
    if (!entrar.disabled) loginStatus.textContent = gateTimeout;
    sync();
  });
})();
