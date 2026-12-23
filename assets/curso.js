// Página de aula dos cursos em vídeo (curso Sutskever 30, issue #221; atualização 3A).
//
// - Player aberto (solução 3A): cada aula já traz no HTML o iframe do YouTube (youtube-nocookie.com, com enablejsapi=1)
//   para que qualquer visitante assista direto e os buscadores validem a página de vídeo. A abertura do curso segue com
//   a capa estática (#curso-capa), sem iframe.
// - Capítulos: cada botão com data-t (segundos) abre o vídeo naquele ponto sem exigir login (se a pessoa já estiver
//   logada, também registra a inscrição no curso).
// - Login no material da aula e progresso: o material da aula pede a conta Google do site pelo window.guifavAuthGate do
//   /assets/auth.js. Quem já está logado passa direto (logged() na hora, sem esperar); sem conta, require() abre o login
//   e, com ele concluído, o material abre nesta aba (porque o navegador bloqueia uma aba nova aberta depois de uma espera).
//   Login fechado ou que falhou: nada abre e a página diz o que aconteceu.
// - O auth.js chega depois do load (track.js). Clique no material antes disso espera o evento guifav-auth-gate por até
//   GATE_WAIT_MS; sem o gatilho (bloqueador, prévia local), nada abre.
// - Dica do login (#aula-login): some para quem está logado ou tem a marca de login do auth.js neste navegador.
// - Link do material: o HTML traz o endereço da origem (busca, leitor sem JavaScript); com o script, sem conta o href
//   vira o endereço desta página (clique do meio, menu de contexto e "copiar link" não levam ao arquivo) e o endereço
//   real fica em data-aula-href até o login. O gatilho é uma porta do site, não proteção do arquivo, que é público na
//   origem (1A).
// - A dica e o link acompanham o login e a saída feitos nesta aba (evento guifav-auth-change do auth.js) e em outra
//   aba (storage).
// - Lista das aulas: aberta no desktop, fechada no celular (largura até 900 px).
// - Progresso (#221, parte 2; decisões 1A, 2A e 4B do Gui), só com data-curso e data-aula válidos no player:
//   - inscrição: quando a pessoa está logada, a primeira reprodução do vídeo, clique em capítulo ou abertura do material
//     manda aula=0 ao POST /curso/progresso do insights.guifav.dev, com o ID token do site (window.guifavAuthGate.idToken);
//   - aula assistida: o iframe vai com enablejsapi=1 e a página ouve as mensagens do player
//     (só de www.youtube-nocookie.com e só desse iframe). Conta a união dos trechos vistos, e cada mensagem soma
//     no máximo o que o relógio andou desde a anterior (na velocidade do player): pular, arrastar ou microsaltos não
//     somam, e rever o mesmo trecho não soma de novo. Com a união em 80% da duração, a aula vai
//     uma vez ao POST (sem retentativa; 409, curso removido a pedido, não marca nada). Pausa ou carregamento recomeça a contagem
//     no tempo seguinte; sem conta nada é enviado; entrar, sair ou trocar de conta zera a medição e descarta a leitura
//     pendente; o material aberto nesta aba depois do login espera a inscrição sair (até 2 s);
//   - logado, a página lê o GET /curso/progresso e marca as aulas assistidas na lista (classe assistida e
//     " (assistida)" para leitor de tela), mostra "Aula assistida" na aula aberta e "N de M aulas assistidas" no
//     topo do curso. Sem conta, ou depois de sair, nada disso aparece. Troca de conta lê de novo.
//   - conta (#350): cada envio leva a conta que a leitura do progresso devolveu e espera por ela. Se o servidor responder
//     409 conta_mudou, a página relê o progresso e não reenvia nada: o que foi visto antes não vale para a outra conta.
// - Abertura do curso (decisão do Gui de 30/11): capa estática (#curso-capa, com data-curso) no lugar do player. Lá o
//   script só lê o progresso da pessoa logada (lista e contador); sem vídeo, sem inscrição e sem ouvir mensagens.
(function () {
  var d = document;
  var w = window;
  var GATE_WAIT_MS = 10000;
  var VIDEO_RE = /^[A-Za-z0-9_-]{11}$/;
  var MSG_OPENING = 'Abrindo o login...';
  var MSG_FAILED = 'O login não foi concluído. Tente de novo.';
  var PROGRESS_URL = 'https://insights.guifav.dev/curso/progresso';
  var CERTIFICADOS_URL = 'https://insights.guifav.dev/conta/certificados';
  var YT_ORIGIN = 'https://www.youtube-nocookie.com';
  var CURSO_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
  var AULA_RE = /^[1-9][0-9]{0,2}$/;
  var WATCHED_FRACTION = 0.8;
  var LEAVE_WAIT_MS = 2000;

  var player = d.getElementById('aula-player');
  var capa = player ? null : d.getElementById('curso-capa');
  if (!player && !capa) return;
  var videoId = player ? player.getAttribute('data-video') || '' : '';
  if (player && !VIDEO_RE.test(videoId)) return;
  var status = d.getElementById('aula-status');
  var hint = d.getElementById('aula-login');
  var busy = false;
  var curso = (player || capa).getAttribute('data-curso') || '';
  var aulaAttr = player ? player.getAttribute('data-aula') || '' : '';
  var progressOn = CURSO_RE.test(curso) && (capa !== null || AULA_RE.test(aulaAttr));
  var aulaNum = progressOn ? Number(aulaAttr) : 0;
  var badge = d.getElementById('aula-assistida');
  var counter = d.getElementById('curso-progresso');
  var certEl = d.getElementById('curso-certificado');
  var eps = progressOn ? d.querySelectorAll('a[data-aula-num]') : [];
  var progressFor = null; // uid cujo progresso está na tela (ou sendo lido)
  var progressSeq = 0;
  var progressSession = 0; // muda a cada entrada, saída ou troca de conta (resetWatch); pedido de antes não sai nem vale depois
  var conta = ''; // conta do progresso na tela, como o servidor a devolve; só na memória
  var progressRead = null; // Promise da leitura em andamento
  var enrolled = false;
  var enrollDone = null; // Promise do POST da inscrição desta página, depois que ele sai
  var enrollWaiters = []; // quem espera a inscrição pedida antes de a conta chegar (popup recém-fechado)
  var watchedSent = false;

  function setStatus(text) {
    if (!status) return;
    status.textContent = text || '';
    status.hidden = !text;
  }

  function logged() {
    var g = w.guifavAuthGate;
    try {
      return Boolean(g && typeof g.logged === 'function' && g.logged());
    } catch (e) {
      return false;
    }
  }

  // Marca de login que o auth.js grava neste navegador (a mesma que o <head> lê): só decide se a dica do login aparece,
  // nunca libera o vídeo ou o material, que dependem do gatilho.
  function loginMarked() {
    try {
      var g = JSON.parse(w.localStorage.getItem('heating-login-v1') || 'null');
      var n = Date.now();
      return Boolean(g && typeof g.t === 'number' && n - g.t >= 0 && n - g.t < 31536e6);
    } catch (e) {
      return false;
    }
  }

  var materials = player ? d.querySelectorAll('a[data-aula-material]') : [];
  for (var k = 0; k < materials.length; k++) {
    var orig = materials[k].getAttribute('href') || '';
    if (/^https:\/\//.test(orig)) materials[k].setAttribute('data-aula-href', orig);
  }

  function materialHref(a) {
    return a.getAttribute('data-aula-href') || '';
  }

  function syncAuth() {
    var on = logged();
    if (hint) hint.hidden = on || loginMarked();
    // Login feito por outro caminho (Entrar, One Tap, outra aba) apaga o aviso de uma tentativa anterior que falhou.
    if (on && !busy) setStatus('');
    for (var i = 0; i < materials.length; i++) {
      var real = materialHref(materials[i]);
      if (!real) continue;
      materials[i].setAttribute('href', on ? real : w.location.pathname);
    }
    syncProgress(on);
  }

  // ---- Progresso (inscrição, aulas assistidas e o que a pessoa vê) ----

  function gateCall(name) {
    var g = w.guifavAuthGate;
    try {
      return g && typeof g[name] === 'function' ? g[name]() : null;
    } catch (e) {
      return null;
    }
  }

  // Promise<string|null>: o ID token da conta atual do site, ou null.
  function idToken() {
    return Promise.resolve(gateCall('idToken')).then(function (t) {
      return typeof t === 'string' && t ? t : null;
    }, function () { return null; });
  }

  // Promise<{status}>: a resposta do pedido, ou { status: 0 } sem token, sem fetch, com falha de rede ou se a sessão
  // mudou no caminho.
  function progressFetch(method, aula) {
    if (typeof w.fetch !== 'function') return Promise.resolve({ status: 0 });
    var session = progressSession;
    return idToken().then(function (token) {
      if (!token || session !== progressSession) return { status: 0 };
      var init = { method: method, headers: { Authorization: 'Bearer ' + token } };
      var url = PROGRESS_URL + '?curso=' + curso;
      if (method === 'POST') {
        init.keepalive = true;
        url = PROGRESS_URL;
        init.headers['x-conta-esperada'] = conta;
        init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
        init.body = 'curso=' + curso + '&aula=' + aula;
      }
      return w.fetch(url, init);
    }).then(function (res) { return session === progressSession ? res : { status: 0 }; }, function () { return { status: 0 }; });
  }

  // Envia com a conta do progresso na tela; sem ela, espera a leitura em andamento ou lê de novo.
  function progressPost(aula) {
    var session = progressSession;
    var pronta = conta ? Promise.resolve() : (progressRead || loadProgress());
    return pronta.then(function () {
      if (!conta || session !== progressSession) return { status: 0 };
      return progressFetch('POST', aula).then(function (res) {
        if (!res || res.status !== 409 || typeof res.json !== 'function') return res;
        return res.json().then(function (body) {
          if (body && body.codigo === 'conta_mudou' && session === progressSession) {
            dropAccount();
            loadProgress();
          }
          return res;
        }, function () { return res; });
      });
    });
  }

  // O login passou a outra conta: some da tela o progresso da anterior e a medição recomeça, sem nova inscrição sozinha.
  function dropAccount() {
    resetWatch();
    enrolled = true;
    enrollDone = Promise.resolve();
    conta = '';
    showProgress([]);
  }

  // Um envio só, sem retentativa: se falhar, a aula volta na próxima vez que for assistida.
  function sendProgress(aula, done) {
    progressPost(aula).then(function (res) {
      if (res && res.status === 204 && done) done();
    });
  }

  // 1A: a primeira ação liberada pelo login nesta página inscreve (o servidor ignora a repetição). Devolve uma Promise
  // que resolve com o POST respondido. Logo depois do popup a conta ainda pode não ter chegado ao gatilho: a inscrição
  // fica pendente e sai quando a conta chegar (syncProgress).
  function enroll() {
    if (!progressOn) return Promise.resolve();
    var uid = gateCall('uid');
    // A conta pode chegar ao gatilho antes do evento: o envio só vale com o progresso dela na tela.
    if (typeof uid === 'string' && uid && uid !== progressFor) syncProgress(true);
    if (enrolled) return enrollDone;
    if (typeof uid !== 'string' || !uid) {
      return new Promise(function (r) { enrollWaiters.push(r); });
    }
    enrolled = true;
    enrollDone = progressPost(0).then(function () {}, function () {});
    var ws = enrollWaiters;
    enrollWaiters = [];
    enrollDone.then(function () { for (var i = 0; i < ws.length; i++) ws[i](); });
    return enrollDone;
  }

  // Material depois do login: abre nesta aba, e a navegação cancelaria a inscrição em andamento. Espera o POST
  // (ou a conta chegar) por até LEAVE_WAIT_MS.
  function leaveTo(href, pending) {
    var gone = false;
    function go() {
      if (gone) return;
      gone = true;
      w.location.assign(href);
    }
    w.setTimeout(go, LEAVE_WAIT_MS);
    pending.then(go, go);
  }

  function showProgress(aulas) {
    var seen = {};
    var n = 0;
    for (var i = 0; i < aulas.length; i++) {
      var a = aulas[i];
      if (typeof a === 'number' && a >= 1 && a % 1 === 0 && !seen[a]) { seen[a] = true; n++; }
    }
    for (var j = 0; j < eps.length; j++) {
      var ep = eps[j];
      var on = seen[Number(ep.getAttribute('data-aula-num'))] === true;
      var cls = (ep.getAttribute('class') || '').split(' ').filter(function (c) { return c && c !== 'assistida'; });
      if (on) cls.push('assistida');
      ep.setAttribute('class', cls.join(' '));
      var sr = ep.querySelector('.sr-assistida');
      if (on && !sr) {
        sr = d.createElement('span');
        sr.setAttribute('class', 'sr-assistida');
        sr.textContent = ' (assistida)';
        ep.appendChild(sr);
      } else if (!on && sr) {
        ep.removeChild(sr);
      }
    }
    if (badge) badge.hidden = !seen[aulaNum];
    if (counter) {
      counter.textContent = n ? n + ' de ' + eps.length + ' aulas assistidas' : '';
      counter.hidden = !n;
    }
    renderCertBanner(n);
  }

  function clearCertBanner() {
    if (!certEl) return;
    while (certEl.firstChild) certEl.removeChild(certEl.firstChild);
    certEl.hidden = true;
  }

  function makeLink(cls, href, text, external) {
    var a = d.createElement('a');
    a.setAttribute('class', cls);
    a.setAttribute('href', href);
    if (external) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener');
    }
    a.textContent = text;
    return a;
  }

  function renderCertBanner(n) {
    if (!certEl) return;
    clearCertBanner();
    if (!progressFor || !eps.length) return;
    var restantes = eps.length - n;
    if (restantes > 0) {
      var info = d.createElement('span');
      info.textContent = restantes === 1
        ? 'Falta 1 aula para liberar o certificado.'
        : 'Faltam ' + restantes + ' aulas para liberar o certificado.';
      certEl.appendChild(info);
      certEl.hidden = false;
      return;
    }

    var seq = progressSeq;
    var uid = progressFor;
    idToken().then(function (token) {
      if (seq !== progressSeq || uid !== progressFor || !token || typeof w.fetch !== 'function') return null;
      return w.fetch(CERTIFICADOS_URL, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token }
      }).then(function (res) {
        if (!res || !res.ok || typeof res.json !== 'function') return null;
        return res.json();
      }, function () { return null; });
    }).then(function (data) {
      if (seq !== progressSeq || uid !== progressFor) return;
      if (data && data.conta && data.conta !== conta) {
        dropAccount();
        loadProgress();
        return;
      }
      clearCertBanner();
      var certs = (data && Array.isArray(data.certificados))
        ? data.certificados.filter(function (c) { return c && c.curso === curso; })
        : [];
      var msg = d.createElement('span');
      if (certs.length > 0) {
        msg.textContent = 'Certificado emitido.';
        certEl.appendChild(msg);
        certEl.appendChild(makeLink('btn btn-primary', '/conta/#cursos', 'Ver e publicar certificado', false));
        if (certs[0].publico && certs[0].url) {
          certEl.appendChild(makeLink('btn', certs[0].url, 'Abrir página pública', true));
        }
      } else {
        msg.textContent = 'Curso concluído.';
        certEl.appendChild(msg);
        certEl.appendChild(makeLink('btn btn-primary', '/conta/#cursos', 'Emitir certificado', false));
      }
      certEl.hidden = false;
    });
  }

  function syncProgress(on) {
    if (!progressOn) return;
    var uid = on ? gateCall('uid') : null;
    if (typeof uid !== 'string' || !uid) uid = null;
    if (uid === progressFor) return;
    // Entrou, saiu ou trocou de conta: a leitura pendente e o que foi visto e enviado não valem para a conta nova.
    progressSeq += 1;
    var waiting = enrollWaiters.length > 0;
    resetWatch();
    conta = '';
    progressRead = null;
    progressFor = uid;
    showProgress([]);
    if (!uid) {
      enrollWaiters = [];
      return;
    }
    loadProgress();
    if (waiting) enroll();
  }

  function loadProgress() {
    progressSeq += 1;
    var seq = progressSeq;
    progressRead = progressFetch('GET').then(function (res) {
      if (seq !== progressSeq || !res || res.status !== 200 || typeof res.json !== 'function') return null;
      return res.json();
    }).then(function (body) {
      if (seq !== progressSeq) return;
      progressRead = null;
      if (!body || !Array.isArray(body.aulas) || typeof body.conta !== 'string' || !body.conta) return;
      if (conta && body.conta !== conta) dropAccount();
      conta = body.conta;
      showProgress(body.aulas);
    }, function () { if (seq === progressSeq) progressRead = null; });
    return progressRead;
  }

  function markWatched() {
    var uid = gateCall('uid');
    if (watchedSent || typeof uid !== 'string' || !uid || uid !== progressFor) return;
    watchedSent = true;
    sendProgress(aulaNum, function () {
      // Só marca na tela se a mesma conta continua logada e o progresso na tela é dela.
      if (uid === gateCall('uid') && uid === progressFor) {
        if (badge) badge.hidden = false;
        loadProgress();
      }
    });
  }

  // Zera a medição (o vídeo continua no estado em que está; o próximo tempo do player recomeça a contagem).
  function resetWatch() {
    progressSession += 1;
    enrolled = false;
    enrollDone = null;
    watchedSent = false;
    if (covered) covered = [];
    coveredCount = 0;
    lastT = null;
  }

  // 2A: cobertura do vídeo como união de trechos vistos ([início, fim] em segundos, ordenados e sem sobreposição), a partir das mensagens do player (infoDelivery).
  var frame = null;
  var covered = null;
  var coveredCount = 0;
  var durS = 0;

  // Junta [a, b] à união e devolve o comprimento novo da união; rever um trecho já visto não soma.
  function addSpan(a, b) {
    var out = [];
    var total = 0;
    var placed = false;
    for (var i = 0; i < covered.length; i++) {
      var c = covered[i];
      if (c[1] < a) out.push(c);
      else if (c[0] > b) {
        if (!placed) { out.push([a, b]); placed = true; }
        out.push(c);
      } else {
        a = Math.min(a, c[0]);
        b = Math.max(b, c[1]);
      }
    }
    if (!placed) out.push([a, b]);
    covered = out;
    for (var j = 0; j < out.length; j++) total += out[j][1] - out[j][0];
    return total;
  }
  var lastT = null;
  var lastWall = 0;
  var lastPlaying = false;
  var heard = false;
  var rate = 1;
  var listenTimer = null;

  function stopListen() {
    if (listenTimer !== null) {
      w.clearTimeout(listenTimer);
      listenTimer = null;
    }
  }

  function apiEnabled() {
    var origin = (w.location && w.location.origin) || '';
    return progressOn && /^https:\/\/[a-z0-9.-]+$/.test(origin);
  }

  function onPlayerMessage(e) {
    if (!frame || !e || e.origin !== YT_ORIGIN || e.source !== frame.contentWindow) return;
    var msg = e.data;
    if (typeof msg === 'string') {
      try { msg = JSON.parse(msg); } catch (x) { return; }
    }
    if (!msg || (msg.event !== 'infoDelivery' && msg.event !== 'initialDelivery' && msg.event !== 'onReady')) return;
    heard = true;
    stopListen();
    var info = msg.info && typeof msg.info === 'object' ? msg.info : {};
    var dur = Number(info.duration);
    if (!covered && dur > 0 && isFinite(dur)) {
      covered = [];
      durS = dur;
    }
    var playing = 'playerState' in info ? info.playerState === 1 : lastPlaying;
    if (playing && logged() && gateCall('uid')) enroll();
    if (typeof info.currentTime === 'number' && isFinite(info.currentTime)) {
      var t = info.currentTime;
      var now = Date.now();
      if (Number(info.playbackRate) > 0 && isFinite(Number(info.playbackRate))) rate = Number(info.playbackRate);
      if (covered && lastT !== null && t > lastT) {
        // O crédito nunca passa do tempo de relógio desde a mensagem anterior (na velocidade do player): pulo,
        // arrasto ou microsaltos somam no máximo o que o relógio andou.
        // Conta só a união do que foi visto: pedaços de segundo e reprises não viram tempo novo.
        var end = Math.min(t, lastT + ((now - lastWall) / 1000) * rate, durS);
        if (end > Math.max(lastT, 0)) coveredCount = addSpan(Math.max(lastT, 0), end);
      }
      lastT = t;
      lastWall = now;
    } else if (Number(info.playbackRate) > 0 && isFinite(Number(info.playbackRate))) {
      rate = Number(info.playbackRate);
    }
    // Pausa ou carregamento: o relógio corre sem o vídeo; a contagem recomeça no primeiro tempo depois de voltar.
    if (!playing) lastT = null;
    lastPlaying = playing;
    if (covered && durS && coveredCount >= durS * WATCHED_FRACTION) markWatched();
  }

  function listen(f, tries) {
    stopListen();
    if (heard || f !== frame || tries >= 10 || !f.contentWindow || typeof f.contentWindow.postMessage !== 'function') return;
    f.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 'aula-' + aulaNum, channel: 'widget' }), YT_ORIGIN);
    listenTimer = w.setTimeout(function () { listen(f, tries + 1); }, 1000);
  }

  function watch(f, immediate) {
    stopListen();
    frame = f;
    heard = false;
    lastT = null;
    lastPlaying = false;
    rate = 1;
    f.addEventListener('load', function () { listen(f, 0); });
    if (immediate) listen(f, 0);
  }

  // Promise<boolean>: true com a conta do site; false quando o login não termina ou o gatilho não chega.
  function requireLogin() {
    var g = w.guifavAuthGate;
    if (g && typeof g.require === 'function') {
      return Promise.resolve(g.require()).then(function (ok) { return ok === true; }, function () { return false; });
    }
    return new Promise(function (resolve) {
      var done = false;
      var timer = null;
      function finish(v) {
        if (done) return;
        done = true;
        resolve(v);
      }
      // O prazo vale só para o gatilho chegar: chegou, o tempo do popup (senha, 2FA) é da pessoa.
      function onGate() {
        clearTimeout(timer);
        w.removeEventListener('guifav-auth-gate', onGate);
        var g2 = w.guifavAuthGate;
        if (!g2 || typeof g2.require !== 'function') return finish(false);
        Promise.resolve(g2.require()).then(function (ok) { finish(ok === true); }, function () { finish(false); });
      }
      w.addEventListener('guifav-auth-gate', onGate);
      timer = setTimeout(function () {
        w.removeEventListener('guifav-auth-gate', onGate);
        finish(false);
      }, GATE_WAIT_MS);
    });
  }

  // Executa a ação na hora para quem já está logado; senão, pede o login e só executa com ele concluído.
  function withLogin(action) {
    if (logged()) {
      setStatus('');
      action(enroll());
      return;
    }
    if (busy) return;
    busy = true;
    setStatus(MSG_OPENING);
    requireLogin().then(function (ok) {
      busy = false;
      syncAuth();
      if (ok) {
        setStatus('');
        action(enroll());
      } else {
        setStatus(MSG_FAILED);
      }
    });
  }

  function loadVideo(start) {
    var t = Math.max(0, Math.floor(Number(start) || 0));
    var f = d.createElement('iframe');
    var origin = (w.location && w.location.origin) || '';
    var api = apiEnabled();
    f.setAttribute('src', YT_ORIGIN + '/embed/' + videoId + '?autoplay=1&rel=0' + (t ? '&start=' + t : '')
      + (api ? '&enablejsapi=1&origin=' + encodeURIComponent(origin) : ''));
    f.setAttribute('title', player.getAttribute('data-titulo') || 'Aula');
    f.setAttribute('allow', 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen');
    f.setAttribute('allowfullscreen', '');
    f.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    while (player.firstChild) player.removeChild(player.firstChild);
    player.appendChild(f);
    // A cobertura continua entre capítulos do mesmo vídeo (o iframe troca, o vídeo é o mesmo).
    if (api) watch(f, false);
  }

  var initialFrame = player ? player.querySelector('iframe') : null;
  if (initialFrame && apiEnabled()) watch(initialFrame, true);

  var chapters = player ? d.querySelectorAll('[data-aula-capitulo]') : [];
  for (var i = 0; i < chapters.length; i++) {
    (function (b) {
      b.addEventListener('click', function () {
        loadVideo(b.getAttribute('data-t'));
        if (logged() && gateCall('uid')) enroll();
        if (typeof player.scrollIntoView === 'function') player.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    })(chapters[i]);
  }

  for (var j = 0; j < materials.length; j++) {
    (function (a) {
      a.addEventListener('click', function (e) {
        var href = materialHref(a);
        if (logged()) {
          // logado: o link abre como sempre (aba nova), com o endereço real mesmo que a resposta do login seja recente
          if (href) a.setAttribute('href', href);
          enroll();
          return;
        }
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        if (!/^https:\/\//.test(href)) return;
        withLogin(function (pending) { leaveTo(href, pending); });
      });
      // Clique do meio: sem conta, não abre nada (o href já é esta página); pede o login como o clique normal.
      a.addEventListener('auxclick', function (e) {
        if (!e || e.button !== 1) return;
        if (logged()) {
          enroll();
          return;
        }
        if (typeof e.preventDefault === 'function') e.preventDefault();
        var href = materialHref(a);
        if (!/^https:\/\//.test(href)) return;
        withLogin(function (pending) { leaveTo(href, pending); });
      });
    })(materials[j]);
  }

  var list = d.querySelector('details.aula-lista');
  if (list && typeof w.matchMedia === 'function' && w.matchMedia('(max-width: 900px)').matches) {
    list.removeAttribute('open');
  }

  syncAuth();
  w.addEventListener('guifav-auth-gate', syncAuth);
  w.addEventListener('guifav-auth-change', syncAuth);
  w.addEventListener('storage', syncAuth);
  if (progressOn && player) w.addEventListener('message', onPlayerMessage);
})();
