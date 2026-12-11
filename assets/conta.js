// Área logada /conta/ (issue #284, corte 1): restaura sessão via window.guifavAuthGate, lê e salva perfil no D1
// (GET|PUT /conta/perfil) e envia pedido de remoção LGPD (POST /conta/lgpd-remocao) com modal acessível.
// O email exibido na página vem exclusivamente do retorno autenticado de GET /conta/perfil (nunca de auth.js).
(function () {
  var d = document;
  var w = window;
  var API_BASE = 'https://insights.guifav.dev';
  var PERFIL_URL = API_BASE + '/conta/perfil';
  var LGPD_URL = API_BASE + '/conta/lgpd-remocao';
  var GATE_WAIT_MS = 5000;
  var TOAST_MS = 4500;

  var mainEl = d.getElementById('conta-main');
  if (!mainEl) return;

  var pageEl = d.getElementById('conta-page');
  var loadingEl = d.getElementById('conta-carregando');
  var outEl = d.getElementById('conta-fora');
  var loggedEl = d.getElementById('conta-logado');
  var enterBtn = d.getElementById('conta-entrar');
  var enterStatusEl = d.getElementById('conta-entrar-status');
  var greetingEl = d.getElementById('conta-saudacao');
  var emailEl = d.getElementById('conta-email');
  var loadErrEl = d.getElementById('perfil-erro-load');
  var loadErrMsgEl = d.getElementById('perfil-erro-msg');
  var reloadBtn = d.getElementById('perfil-recarregar');
  var formEl = d.getElementById('perfil-form');
  var nameInput = d.getElementById('f-nome');
  var roleInput = d.getElementById('f-cargo');
  var companyInput = d.getElementById('f-emp');
  var siteInput = d.getElementById('f-site');
  var emailInput = d.getElementById('f-email');
  var saveBtn = d.getElementById('perfil-salvar');
  var saveStatusEl = d.getElementById('perfil-status');
  var signOutBtn = d.getElementById('conta-sair');
  var lgpdOpenBtn = d.getElementById('lgpd-abrir');
  var lgpdModal = d.getElementById('lgpd-modal');
  var lgpdModalBox = d.getElementById('lgpd-modal-box');
  var lgpdModalEmail = d.getElementById('lgpd-modal-email');
  var lgpdModalStatus = d.getElementById('lgpd-modal-status');
  var lgpdCancelBtn = d.getElementById('lgpd-cancelar');
  var lgpdConfirmBtn = d.getElementById('lgpd-confirmar');
  var toastEl = d.getElementById('conta-toast');

  var gate = null;
  var gateTimer = null;
  var loadSeq = 0;
  var loadedUid = null;
  var profileLoaded = false;
  var saving = false;
  var sendingLgpd = false;
  var lastFocus = null;
  var toastTimer = null;

  function setHidden(el, hide) {
    if (el) el.hidden = Boolean(hide);
  }

  function showToast(msg) {
    if (!toastEl || !msg) return;
    toastEl.textContent = msg;
    toastEl.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.hidden = true;
      toastTimer = null;
    }, TOAST_MS);
  }

  function setSaveStatus(msg, kind) {
    if (!saveStatusEl) return;
    saveStatusEl.textContent = msg || '';
    saveStatusEl.setAttribute('class', 'conta-status' + (kind ? ' is-' + kind : ''));
  }

  function setEnterStatus(msg) {
    if (!enterStatusEl) return;
    enterStatusEl.textContent = msg || '';
    enterStatusEl.hidden = !msg;
  }

  function setModalStatus(msg) {
    if (!lgpdModalStatus) return;
    lgpdModalStatus.textContent = msg || '';
    lgpdModalStatus.hidden = !msg;
  }

  function firstWordSafe(str) {
    if (typeof str !== 'string') return '';
    var s = str.trim();
    if (!s) return '';
    var part = s.split(/\s+/)[0] || '';
    if (!part || part.indexOf('@') >= 0) return '';
    return part.slice(0, 24);
  }

  function updateGreeting(profileName) {
    if (!greetingEl) return;
    var first = firstWordSafe(profileName);
    if (!first && gate && typeof gate.firstName === 'function') {
      var fn = gate.firstName();
      if (typeof fn === 'string' && fn && fn !== 'Conta') first = firstWordSafe(fn);
    }
    greetingEl.textContent = first ? 'Olá, ' + first : 'Olá';
  }

  function currentHashTab() {
    var h = (w.location && typeof w.location.hash === 'string') ? w.location.hash.replace(/^#/, '') : '';
    return h || 'perfil';
  }

  function showTab(id) {
    var panels = typeof d.querySelectorAll === 'function' ? d.querySelectorAll('.conta-panel') : [];
    var tabs = typeof d.querySelectorAll === 'function' ? d.querySelectorAll('.conta-tabs a[data-tab]') : [];
    var chosen = d.getElementById('p-' + id) ? id : 'perfil';
    for (var i = 0; i < panels.length; i++) {
      panels[i].hidden = panels[i].getAttribute('id') !== 'p-' + chosen;
    }
    for (var j = 0; j < tabs.length; j++) {
      if (tabs[j].getAttribute('data-tab') === chosen) tabs[j].setAttribute('aria-current', 'page');
      else tabs[j].removeAttribute('aria-current');
    }
  }

  function clearPersonalData() {
    if (greetingEl) greetingEl.textContent = 'Minha conta';
    if (emailEl) emailEl.textContent = '';
    if (lgpdModalEmail) lgpdModalEmail.textContent = '';
    if (nameInput) nameInput.value = '';
    if (roleInput) roleInput.value = '';
    if (companyInput) companyInput.value = '';
    if (siteInput) siteInput.value = '';
    if (emailInput) emailInput.value = '';
    setSaveStatus('', '');
    setModalStatus('');
    setHidden(loadErrEl, true);
  }

  function setBackgroundInert(on) {
    if (!pageEl) return;
    pageEl.inert = Boolean(on);
    if (on) pageEl.setAttribute('aria-hidden', 'true');
    else pageEl.removeAttribute('aria-hidden');
  }

  function closeModal(restoreFocus) {
    if (sendingLgpd) return;
    if (lgpdModal && !lgpdModal.hidden) {
      lgpdModal.hidden = true;
      lgpdModal.removeAttribute('aria-busy');
      setBackgroundInert(false);
      setModalStatus('');
      if (restoreFocus !== false) {
        var target = lastFocus || lgpdOpenBtn;
        lastFocus = null;
        if (target && typeof target.focus === 'function') target.focus();
      } else {
        lastFocus = null;
      }
    }
  }

  function openModal() {
    if (!lgpdModal || !gate || !gate.logged()) return;
    lastFocus = d.activeElement || lgpdOpenBtn;
    setModalStatus('');
    lgpdModal.removeAttribute('aria-busy');
    lgpdModal.hidden = false;
    setBackgroundInert(true);
    if (lgpdCancelBtn && typeof lgpdCancelBtn.focus === 'function') lgpdCancelBtn.focus();
    else if (lgpdModalBox && typeof lgpdModalBox.focus === 'function') lgpdModalBox.focus();
  }

  function showOutState() {
    loadSeq += 1;
    loadedUid = null;
    profileLoaded = false;
    saving = false;
    sendingLgpd = false;
    closeModal(false);
    clearPersonalData();
    if (saveBtn) saveBtn.disabled = true;
    if (enterBtn) enterBtn.disabled = false;
    setHidden(loadingEl, true);
    setHidden(loggedEl, true);
    setHidden(outEl, false);
  }

  function parseJsonSafe(res) {
    if (!res || typeof res.json !== 'function') return Promise.resolve(null);
    return Promise.resolve(res.json()).catch(function () { return null; });
  }

  function showProfileError(msg) {
    profileLoaded = false;
    if (saveBtn) saveBtn.disabled = true;
    if (loadErrMsgEl) loadErrMsgEl.textContent = msg;
    setHidden(loadErrEl, false);
    setHidden(loadingEl, true);
    setHidden(outEl, true);
    setHidden(loggedEl, false);
    showTab(currentHashTab());
  }

  function loadProfile(uid) {
    var seq = ++loadSeq;
    loadedUid = uid;
    profileLoaded = false;
    if (saveBtn) saveBtn.disabled = true;
    setHidden(loadErrEl, true);
    setSaveStatus('', '');
    updateGreeting('');

    if (!gate || typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') {
      showProfileError('Não foi possível carregar seu perfil neste navegador.');
      return;
    }

    Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== loadSeq || !gate || !gate.logged()) return;
      if (!token) {
        showProfileError('Sua sessão expirou. Entre novamente com Google.');
        return;
      }
      return w.fetch(PERFIL_URL, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token }
      }).then(function (res) {
        if (seq !== loadSeq || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== loadSeq || !gate || !gate.logged()) return;
          if (!res || !res.ok || !data || typeof data.email !== 'string') {
            var errMsg = (data && typeof data.erro === 'string' && data.erro)
              ? data.erro
              : (res && res.status === 401
                ? 'Sua sessão expirou. Entre novamente com Google.'
                : 'Não foi possível carregar seu perfil agora.');
            showProfileError(errMsg);
            return;
          }
          if (emailEl) emailEl.textContent = data.email;
          if (emailInput) emailInput.value = data.email;
          if (lgpdModalEmail) lgpdModalEmail.textContent = data.email;
          if (nameInput) nameInput.value = typeof data.name === 'string' ? data.name : '';
          if (roleInput) roleInput.value = typeof data.role === 'string' ? data.role : '';
          if (companyInput) companyInput.value = typeof data.company === 'string' ? data.company : '';
          if (siteInput) siteInput.value = typeof data.company_website === 'string' ? data.company_website : '';
          updateGreeting(data.name || '');
          profileLoaded = true;
          if (saveBtn) saveBtn.disabled = false;
          setHidden(loadErrEl, true);
          setHidden(loadingEl, true);
          setHidden(outEl, true);
          setHidden(loggedEl, false);
          showTab(currentHashTab());
        });
      });
    }).catch(function () {
      if (seq !== loadSeq || !gate || !gate.logged()) return;
      showProfileError('Não foi possível carregar seu perfil agora. Confira sua conexão e tente novamente.');
    });
  }

  function syncSession() {
    if (!gate || !gate.logged()) {
      showOutState();
      return;
    }
    setEnterStatus('');
    var uid = typeof gate.uid === 'function' ? gate.uid() : '__logged__';
    if (uid && uid === loadedUid && profileLoaded) {
      setHidden(loadingEl, true);
      setHidden(outEl, true);
      setHidden(loggedEl, false);
      showTab(currentHashTab());
      return;
    }
    if (uid !== loadedUid) clearPersonalData();
    loadProfile(uid);
  }

  function onSubmitProfile(e) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (saving || !profileLoaded || !gate || !gate.logged()) return;
    if (typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') return;

    var seq = loadSeq;
    saving = true;
    if (saveBtn) saveBtn.disabled = true;
    setSaveStatus('Salvando...', '');

    var payload = {
      name: nameInput ? String(nameInput.value || '') : '',
      role: roleInput ? String(roleInput.value || '') : '',
      company: companyInput ? String(companyInput.value || '') : '',
      company_website: siteInput ? String(siteInput.value || '') : ''
    };

    Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== loadSeq || !gate || !gate.logged()) return;
      if (!token) {
        setSaveStatus('Sua sessão expirou. Entre novamente com Google.', 'err');
        return;
      }
      return w.fetch(PERFIL_URL, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      }).then(function (res) {
        if (seq !== loadSeq || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== loadSeq || !gate || !gate.logged()) return;
          if (res && res.ok && data) {
            if (nameInput && typeof data.name === 'string') nameInput.value = data.name;
            if (roleInput && typeof data.role === 'string') roleInput.value = data.role;
            if (companyInput && typeof data.company === 'string') companyInput.value = data.company;
            if (siteInput && typeof data.company_website === 'string') siteInput.value = data.company_website;
            updateGreeting(data.name || '');
            setSaveStatus('Perfil salvo.', 'ok');
            showToast('Perfil salvo.');
            return;
          }
          var errMsg = (data && typeof data.erro === 'string' && data.erro)
            ? data.erro
            : (res && res.status === 401
              ? 'Sua sessão expirou. Entre novamente com Google.'
              : 'Não foi possível salvar agora. Tente novamente em instantes.');
          setSaveStatus(errMsg, 'err');
        });
      });
    }).catch(function () {
      if (seq !== loadSeq) return;
      setSaveStatus('Não foi possível salvar agora. Tente novamente em instantes.', 'err');
    }).finally(function () {
      saving = false;
      if (saveBtn && profileLoaded && gate && gate.logged()) saveBtn.disabled = false;
    });
  }

  function onConfirmLgpd() {
    if (sendingLgpd || !gate || !gate.logged()) return;
    if (typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') return;

    var seq = loadSeq;
    sendingLgpd = true;
    if (lgpdModal) lgpdModal.setAttribute('aria-busy', 'true');
    if (lgpdConfirmBtn) lgpdConfirmBtn.disabled = true;
    if (lgpdCancelBtn) lgpdCancelBtn.disabled = true;
    if (lgpdModalBox && typeof lgpdModalBox.focus === 'function') lgpdModalBox.focus();
    setModalStatus('');

    Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== loadSeq || !gate || !gate.logged()) return;
      if (!token) {
        setModalStatus('Sua sessão expirou. Entre novamente com Google.');
        return;
      }
      return w.fetch(LGPD_URL, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token }
      }).then(function (res) {
        if (seq !== loadSeq || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== loadSeq || !gate || !gate.logged()) return;
          if (res && res.ok) {
            var okMsg = (data && typeof data.mensagem === 'string' && data.mensagem)
              ? data.mensagem
              : 'Pedido recebido. Você receberá a confirmação por email em até 15 dias.';
            sendingLgpd = false;
            if (lgpdModal) lgpdModal.removeAttribute('aria-busy');
            if (lgpdConfirmBtn) lgpdConfirmBtn.disabled = false;
            if (lgpdCancelBtn) lgpdCancelBtn.disabled = false;
            closeModal(true);
            showToast(okMsg);
            return;
          }
          var errMsg = (data && typeof data.erro === 'string' && data.erro)
            ? data.erro
            : (res && res.status === 401
              ? 'Sua sessão expirou. Entre novamente com Google.'
              : 'Não foi possível enviar seu pedido agora. Tente novamente ou escreva para contact@guifav.dev.');
          setModalStatus(errMsg);
        });
      });
    }).catch(function () {
      if (seq !== loadSeq) return;
      setModalStatus('Não foi possível enviar seu pedido agora. Tente novamente ou escreva para contact@guifav.dev.');
    }).finally(function () {
      sendingLgpd = false;
      if (lgpdModal) lgpdModal.removeAttribute('aria-busy');
      if (lgpdConfirmBtn) lgpdConfirmBtn.disabled = false;
      if (lgpdCancelBtn) lgpdCancelBtn.disabled = false;
      if (lgpdModal && !lgpdModal.hidden && lgpdCancelBtn && typeof lgpdCancelBtn.focus === 'function') {
        lgpdCancelBtn.focus();
      }
    });
  }

  function bindGate(g) {
    if (gate || !g) return;
    gate = g;
    if (gateTimer) {
      clearTimeout(gateTimer);
      gateTimer = null;
    }
    var readyPromise = typeof gate.ready === 'function'
      ? Promise.resolve(gate.ready())
      : Promise.resolve(Boolean(typeof gate.logged === 'function' && gate.logged()));
    readyPromise.then(syncSession, syncSession);
  }

  if (enterBtn) {
    enterBtn.addEventListener('click', function () {
      if (!gate || typeof gate.require !== 'function') {
        setEnterStatus('O login com Google está disponível apenas em guifav.dev.');
        return;
      }
      enterBtn.disabled = true;
      setEnterStatus('Abrindo o login com o Google...');
      Promise.resolve(gate.require()).then(function (ok) {
        if (ok) {
          setEnterStatus('');
          syncSession();
        } else {
          setEnterStatus('O login não foi concluído. Tente de novo.');
          enterBtn.disabled = false;
        }
      }, function () {
        setEnterStatus('O login não foi concluído. Tente de novo.');
        enterBtn.disabled = false;
      });
    });
  }

  if (reloadBtn) {
    reloadBtn.addEventListener('click', function () {
      if (!gate || !gate.logged()) return;
      var uid = typeof gate.uid === 'function' ? gate.uid() : '__logged__';
      loadProfile(uid);
    });
  }

  if (formEl) formEl.addEventListener('submit', onSubmitProfile);

  if (signOutBtn) {
    signOutBtn.addEventListener('click', function () {
      if (gate && typeof gate.signOut === 'function') {
        gate.signOut();
        return;
      }
      var menuSignOut = typeof d.querySelector === 'function'
        ? d.querySelector('#guifav-auth-menu button[role="menuitem"]')
        : null;
      if (menuSignOut && typeof menuSignOut.click === 'function') {
        menuSignOut.click();
        return;
      }
      showToast('Use o menu da conta no topo da página para sair.');
    });
  }

  if (lgpdOpenBtn) lgpdOpenBtn.addEventListener('click', openModal);
  if (lgpdCancelBtn) lgpdCancelBtn.addEventListener('click', function () { closeModal(true); });
  if (lgpdConfirmBtn) lgpdConfirmBtn.addEventListener('click', onConfirmLgpd);

  if (lgpdModal) {
    lgpdModal.addEventListener('click', function (e) {
      if (e && e.target === lgpdModal) closeModal(true);
    });
  }

  d.addEventListener('keydown', function (e) {
    if (!e || !lgpdModal || lgpdModal.hidden) return;
    if (e.key === 'Escape') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      closeModal(true);
    } else if (e.key === 'Tab') {
      var focusables = [];
      if (lgpdCancelBtn && !lgpdCancelBtn.disabled) focusables.push(lgpdCancelBtn);
      if (lgpdConfirmBtn && !lgpdConfirmBtn.disabled) focusables.push(lgpdConfirmBtn);
      if (focusables.length === 0) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (lgpdModalBox && typeof lgpdModalBox.focus === 'function') lgpdModalBox.focus();
        return;
      }
      if (focusables.length === 1) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof focusables[0].focus === 'function') focusables[0].focus();
        return;
      }
      var active = d.activeElement;
      if (focusables.indexOf(active) < 0) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        (e.shiftKey ? focusables[focusables.length - 1] : focusables[0]).focus();
      } else if (e.shiftKey && active === focusables[0]) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        focusables[focusables.length - 1].focus();
      } else if (!e.shiftKey && active === focusables[focusables.length - 1]) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        focusables[0].focus();
      }
    }
  });

  if (typeof w.addEventListener === 'function') {
    w.addEventListener('guifav-auth-gate', function () {
      if (w.guifavAuthGate) bindGate(w.guifavAuthGate);
    });
    w.addEventListener('guifav-auth-change', function () {
      if (!gate && w.guifavAuthGate) bindGate(w.guifavAuthGate);
      else syncSession();
    });
    w.addEventListener('hashchange', function () {
      if (gate && gate.logged()) showTab(currentHashTab());
    });
  }

  if (w.guifavAuthGate) {
    bindGate(w.guifavAuthGate);
  } else {
    gateTimer = setTimeout(function () {
      gateTimer = null;
      if (!gate) showOutState();
    }, GATE_WAIT_MS);
  }
})();
