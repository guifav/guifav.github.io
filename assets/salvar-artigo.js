// Botão "Salvar artigo" / "Salvo" nos posts do blog (/blog/<slug>/, issue #284 corte 3).
// Integra com window.guifavAuthGate (/assets/auth.js) e GET|PUT|DELETE https://insights.guifav.dev/conta/salvos.
// - Visitante deslogado: nenhuma chamada à API ao abrir o post; clicar abre o login Google e, concluído, salva o artigo.
// - Visitante logado: consulta GET /conta/salvos uma vez por carga da página e por uid para marcar "Salvo"; clicar alterna
//   entre salvar (PUT) e remover (DELETE) com botão desabilitado durante o envio e feedback claro de erro (ex.: 409 limite 500).
// - A gravação leva a conta que a leitura devolveu (#350): sem ela, lê antes; se a conta mudou, o servidor recusa e o botão relê.
(function () {
  var d = document;
  var w = window;
  var SALVOS_URL = 'https://insights.guifav.dev/conta/salvos';
  var SLUG_RE = /^[a-z0-9][a-z0-9-]{0,179}$/;
  var GATE_WAIT_MS = 10000;
  var SESSAO_MSG = 'Sua sessão expirou. Entre novamente.';

  var btn = typeof d.getElementById === 'function' ? d.getElementById('guifav-save-article') : null;
  if (!btn) return;
  var slug = (btn.getAttribute('data-save-article') || '').trim();
  if (!SLUG_RE.test(slug)) return;
  var msgEl = typeof d.getElementById === 'function' ? d.getElementById('guifav-save-status') : null;

  var gate = null;
  var saved = false;
  var busy = false;
  var loadedUid = null;
  var conta = ''; // conta do estado mostrado no botão, só na memória
  var activeMutUid = null;
  var needsReconcile = false;
  var loadSeq = 0;

  function paint(isSaved) {
    saved = Boolean(isSaved);
    btn.setAttribute('aria-pressed', saved ? 'true' : 'false');
    btn.textContent = saved ? 'Salvo' : 'Salvar artigo';
  }

  function setMsg(text, kind) {
    if (!msgEl) return;
    msgEl.textContent = text || '';
    msgEl.hidden = !text;
    msgEl.setAttribute('class', 'post-save-msg' + (kind ? ' is-' + kind : ''));
  }

  function currentUid() {
    if (!gate || typeof gate.logged !== 'function' || !gate.logged()) return null;
    return typeof gate.uid === 'function' ? (gate.uid() || '__logged__') : '__logged__';
  }

  function parseJsonSafe(res) {
    if (!res || typeof res.json !== 'function') return Promise.resolve(null);
    return Promise.resolve(res.json()).catch(function () { return null; });
  }

  // Resolve com a mensagem de sessão vencida, quando for o caso. Quem precisa da conta confere `conta` depois.
  function loadSavedState(uid) {
    conta = '';
    if (!gate || typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') return Promise.resolve('');
    var seq = ++loadSeq;
    loadedUid = uid;
    return Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== loadSeq || currentUid() !== uid) return;
      if (!token) {
        loadedUid = null;
        return SESSAO_MSG;
      }
      return w.fetch(SALVOS_URL, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token }
      }).then(function (res) {
        if (seq !== loadSeq || currentUid() !== uid) return;
        if (!res || !res.ok) {
          loadedUid = null;
          return res && res.status === 401 ? SESSAO_MSG : '';
        }
        return parseJsonSafe(res).then(function (data) {
          if (seq !== loadSeq || currentUid() !== uid) return;
          if (!data || typeof data.conta !== 'string' || !data.conta) {
            loadedUid = null;
            return;
          }
          conta = data.conta;
          var list = data && Array.isArray(data.salvos) ? data.salvos : [];
          var found = false;
          for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].slug === slug) {
              found = true;
              break;
            }
          }
          paint(found);
        });
      });
    }).catch(function () {
      if (seq === loadSeq && currentUid() === uid) loadedUid = null;
    });
  }

  function syncAuth() {
    var uid = currentUid();
    if (!uid) {
      loadSeq += 1;
      loadedUid = null;
      conta = '';
      paint(false);
      setMsg('', '');
      if (busy) needsReconcile = true;
      return;
    }
    if (busy) {
      // Troca de conta durante uma operação pendente: invalida sequência e estado da conta anterior
      // imediatamente e agenda reconciliação (GET da nova conta) ao liberar o botão em finishBusy().
      if (uid !== loadedUid && uid !== activeMutUid) {
        loadSeq += 1;
        loadedUid = null;
        conta = '';
        paint(false);
        setMsg('', '');
        needsReconcile = true;
      }
      return;
    }
    setMsg('', '');
    if (uid !== loadedUid) {
      paint(false);
      loadSavedState(uid);
    }
  }

  function bindGate(g) {
    if (gate || !g) return;
    gate = g;
    var readyPromise = typeof gate.ready === 'function'
      ? Promise.resolve(gate.ready())
      : Promise.resolve(Boolean(typeof gate.logged === 'function' && gate.logged()));
    readyPromise.then(syncAuth, syncAuth);
  }

  function waitForGate() {
    if (gate) return Promise.resolve(gate);
    if (w.guifavAuthGate) {
      bindGate(w.guifavAuthGate);
      return Promise.resolve(gate);
    }
    if (typeof w.addEventListener !== 'function') return Promise.resolve(null);
    return new Promise(function (resolve) {
      var done = false;
      var finish = function (g) {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (typeof w.removeEventListener === 'function') w.removeEventListener('guifav-auth-gate', onGate);
        if (g) bindGate(g);
        resolve(gate || g || null);
      };
      var onGate = function () { finish(w.guifavAuthGate || null); };
      var timer = setTimeout(function () { finish(w.guifavAuthGate || null); }, GATE_WAIT_MS);
      w.addEventListener('guifav-auth-gate', onGate);
    });
  }

  function mutate(action) {
    if (!gate || typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') {
      setMsg('Não foi possível conectar agora. Tente novamente.', 'err');
      return Promise.resolve();
    }
    var uid = currentUid();
    if (!uid) {
      setMsg(SESSAO_MSG, 'err');
      paint(false);
      return Promise.resolve();
    }
    activeMutUid = uid;
    needsReconcile = false;
    if (loadedUid === uid && conta) return enviar(action, uid);
    return loadSavedState(uid).then(function (erro) {
      if (currentUid() !== uid) return;
      if (conta) return enviar(action, uid);
      setMsg(erro || falhaMsg(action), 'err');
    });
  }

  function falhaMsg(action) {
    return action === 'delete'
      ? 'Não foi possível remover agora. Tente novamente.'
      : 'Não foi possível salvar agora. Tente novamente.';
  }

  function enviar(action, uid) {
    var seq = ++loadSeq;
    return Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== loadSeq || currentUid() !== uid) return;
      if (!token) {
        setMsg(SESSAO_MSG, 'err');
        return;
      }
      var url = action === 'delete' ? SALVOS_URL + '?slug=' + encodeURIComponent(slug) : SALVOS_URL;
      var init = action === 'delete'
        ? { method: 'DELETE', headers: { Authorization: 'Bearer ' + token, 'x-conta-esperada': conta } }
        : {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
            'x-conta-esperada': conta
          },
          body: JSON.stringify({ slug: slug })
        };
      return w.fetch(url, init).then(function (res) {
        if (seq !== loadSeq || currentUid() !== uid) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== loadSeq || currentUid() !== uid) return;
          if (res && res.ok) {
            loadedUid = uid;
            paint(action !== 'delete');
            setMsg('', '');
            return;
          }
          if (res && res.status === 409 && data && data.codigo === 'conta_mudou') {
            // Mostra o estado da conta atual e espera um novo clique, sem repetir a gravação.
            paint(false);
            var releitura = loadSavedState(uid);
            var releituraSeq = loadSeq;
            return releitura.then(function () {
              if (releituraSeq !== loadSeq || currentUid() !== uid) return;
              setMsg('A conta deste login mudou e a alteração não foi salva. Confira os dados antes de tentar de novo.', 'err');
            });
          }
          var errMsg = (data && typeof data.erro === 'string' && data.erro)
            ? data.erro
            : (res && res.status === 401
              ? SESSAO_MSG
              : falhaMsg(action));
          setMsg(errMsg, 'err');
        });
      });
    }).catch(function () {
      if (seq !== loadSeq || currentUid() !== uid) return;
      setMsg(falhaMsg(action), 'err');
    });
  }

  function finishBusy() {
    var prevMutUid = activeMutUid;
    var shouldReconcile = needsReconcile || (prevMutUid !== null && currentUid() !== prevMutUid);
    busy = false;
    activeMutUid = null;
    needsReconcile = false;
    btn.disabled = false;
    if (shouldReconcile) syncAuth();
  }

  btn.addEventListener('click', function () {
    if (busy) return;
    busy = true;
    activeMutUid = null;
    needsReconcile = false;
    btn.disabled = true;
    setMsg('', '');

    waitForGate().then(function (g) {
      if (!g || typeof g.require !== 'function') {
        setMsg('O login está disponível apenas em guifav.dev.', 'err');
        return;
      }
      if (!currentUid()) {
        setMsg('Abrindo o login...', '');
        return Promise.resolve(g.require()).then(function (ok) {
          if (!ok || !currentUid()) {
            setMsg('O login não foi concluído. Tente de novo.', 'err');
            paint(false);
            return;
          }
          setMsg('', '');
          return mutate('put');
        }, function () {
          setMsg('O login não foi concluído. Tente de novo.', 'err');
          paint(false);
        });
      }
      return mutate(saved ? 'delete' : 'put');
    }).then(finishBusy, finishBusy);
  });

  if (typeof w.addEventListener === 'function') {
    w.addEventListener('guifav-auth-gate', function () {
      if (w.guifavAuthGate) bindGate(w.guifavAuthGate);
    });
    w.addEventListener('guifav-auth-change', function () {
      if (!gate && w.guifavAuthGate) bindGate(w.guifavAuthGate);
      else syncAuth();
    });
  }

  if (w.guifavAuthGate) {
    bindGate(w.guifavAuthGate);
  }
})();
