// Página de aula dos cursos em vídeo (curso Sutskever 30, issue #221).
//
// - Player com fachada: a página mostra a miniatura e um botão; o iframe do YouTube (youtube-nocookie.com) só entra
//   depois do clique e do login. Nada do YouTube carrega antes disso.
// - Login no clique (decisão do Gui na #221): o player, os capítulos e o material da aula pedem a conta Google do site
//   pelo window.guifavAuthGate do /assets/auth.js. Quem já está logado passa direto (logged() na hora, sem esperar);
//   sem conta, require() abre o login e, com ele concluído, a ação segue (o vídeo abre; o material abre nesta aba,
//   porque o navegador bloqueia uma aba nova aberta depois de uma espera). Login fechado ou que falhou: nada abre e a
//   página diz o que aconteceu.
// - O auth.js chega depois do load (track.js). Clique antes disso espera o evento guifav-auth-gate por até
//   GATE_WAIT_MS; sem o gatilho (bloqueador, prévia local), nada abre.
// - Capítulos: cada botão com data-t (segundos) abre o vídeo naquele ponto.
// - Dica do login (#aula-login): some para quem está logado ou tem a marca de login do auth.js neste navegador.
// - Link do material: o HTML traz o endereço da origem (busca, leitor sem JavaScript); com o script, sem conta o href
//   vira o endereço desta página (clique do meio, menu de contexto e "copiar link" não levam ao arquivo) e o endereço
//   real fica em data-aula-href até o login. O gatilho é uma porta do site, não proteção do arquivo, que é público na
//   origem (1A).
// - A dica e o link acompanham o login e a saída feitos nesta aba (evento guifav-auth-change do auth.js) e em outra
//   aba (storage).
// - Lista das aulas: aberta no desktop, fechada no celular (largura até 900 px).
(function () {
  var d = document;
  var w = window;
  var GATE_WAIT_MS = 10000;
  var VIDEO_RE = /^[A-Za-z0-9_-]{11}$/;
  var MSG_OPENING = 'Abrindo o login com o Google...';
  var MSG_FAILED = 'O login não foi concluído. Tente de novo.';

  var player = d.getElementById('aula-player');
  if (!player) return;
  var videoId = player.getAttribute('data-video') || '';
  if (!VIDEO_RE.test(videoId)) return;
  var status = d.getElementById('aula-status');
  var hint = d.getElementById('aula-login');
  var busy = false;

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

  var materials = d.querySelectorAll('a[data-aula-material]');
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
      action();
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
        action();
      } else {
        setStatus(MSG_FAILED);
      }
    });
  }

  function loadVideo(start) {
    var t = Math.max(0, Math.floor(Number(start) || 0));
    var f = d.createElement('iframe');
    f.setAttribute('src', 'https://www.youtube-nocookie.com/embed/' + videoId + '?autoplay=1&rel=0' + (t ? '&start=' + t : ''));
    f.setAttribute('title', player.getAttribute('data-titulo') || 'Aula');
    f.setAttribute('allow', 'autoplay; encrypted-media; picture-in-picture; fullscreen');
    f.setAttribute('allowfullscreen', '');
    f.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    while (player.firstChild) player.removeChild(player.firstChild);
    player.appendChild(f);
  }

  var play = player.querySelector('button');
  if (play) {
    play.addEventListener('click', function () {
      withLogin(function () { loadVideo(0); });
    });
  }

  var chapters = d.querySelectorAll('[data-aula-capitulo]');
  for (var i = 0; i < chapters.length; i++) {
    (function (b) {
      b.addEventListener('click', function () {
        withLogin(function () {
          loadVideo(b.getAttribute('data-t'));
          if (typeof player.scrollIntoView === 'function') player.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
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
          return;
        }
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        if (!/^https:\/\//.test(href)) return;
        withLogin(function () { w.location.assign(href); });
      });
      // Clique do meio: sem conta, não abre nada (o href já é esta página); pede o login como o clique normal.
      a.addEventListener('auxclick', function (e) {
        if (!e || e.button !== 1 || logged()) return;
        if (typeof e.preventDefault === 'function') e.preventDefault();
        var href = materialHref(a);
        if (!/^https:\/\//.test(href)) return;
        withLogin(function () { w.location.assign(href); });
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
})();
