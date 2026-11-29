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

  function syncHint() {
    if (hint) hint.hidden = logged() || loginMarked();
  }

  // Promise<boolean>: true com a conta do site; false quando o login não termina ou o gatilho não chega.
  function requireLogin() {
    var g = w.guifavAuthGate;
    if (g && typeof g.require === 'function') {
      return Promise.resolve(g.require()).then(function (ok) { return ok === true; }, function () { return false; });
    }
    return new Promise(function (resolve) {
      var done = false;
      function finish(v) {
        if (done) return;
        done = true;
        resolve(v);
      }
      w.addEventListener('guifav-auth-gate', function () {
        var g2 = w.guifavAuthGate;
        if (!g2 || typeof g2.require !== 'function') return finish(false);
        Promise.resolve(g2.require()).then(function (ok) { finish(ok === true); }, function () { finish(false); });
      });
      setTimeout(function () { finish(false); }, GATE_WAIT_MS);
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
      syncHint();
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

  var materials = d.querySelectorAll('a[data-aula-material]');
  for (var j = 0; j < materials.length; j++) {
    (function (a) {
      a.addEventListener('click', function (e) {
        if (logged()) return; // logado: o link abre como sempre (aba nova)
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        var href = a.getAttribute('href') || '';
        if (!/^https:\/\//.test(href)) return;
        withLogin(function () { w.location.assign(href); });
      });
    })(materials[j]);
  }

  var list = d.querySelector('details.aula-lista');
  if (list && typeof w.matchMedia === 'function' && w.matchMedia('(max-width: 900px)').matches) {
    list.removeAttribute('open');
  }

  syncHint();
  w.addEventListener('guifav-auth-gate', syncHint);
  w.addEventListener('storage', syncHint);
})();
