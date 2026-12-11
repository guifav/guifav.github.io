// Área logada /conta/ (issue #284, cortes 1 e 3): restaura sessão via window.guifavAuthGate, lê e salva perfil no D1
// (GET|PUT /conta/perfil), envia pedido de remoção LGPD (POST /conta/lgpd-remocao) com modal acessível, e gerencia
// artigos salvos (GET|PUT|DELETE /conta/salvos + /blog/catalogo.json com busca, filtros, lido/não lido e Desfazer).
// O email exibido na página vem exclusivamente do retorno autenticado de GET /conta/perfil (nunca de auth.js).
(function () {
  var d = document;
  var w = window;
  var API_BASE = 'https://insights.guifav.dev';
  var PERFIL_URL = API_BASE + '/conta/perfil';
  var LGPD_URL = API_BASE + '/conta/lgpd-remocao';
  var SALVOS_URL = API_BASE + '/conta/salvos';
  var CATALOGO_URL = '/blog/catalogo.json';
  var GATE_WAIT_MS = 5000;
  var TOAST_MS = 4500;
  var UNDO_TOAST_MS = 6000;
  var TOPIC_LABELS = {
    'ia-sobre-dados-da-empresa': 'IA sobre os dados da empresa',
    'custos-e-modelos-de-ia': 'Custos, ROI e escolha de modelo',
    'agentes-de-ia': 'Agentes de IA em produção',
    'implantacao-de-ia': 'Implantação de IA'
  };
  var MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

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
  var toastMsgEl = d.getElementById('conta-toast-msg');
  var toastUndoBtn = d.getElementById('conta-toast-undo');

  // Aba Artigos salvos (#salvos)
  var salvosPanel = d.getElementById('p-salvos');
  var salvosErrEl = d.getElementById('salvos-erro-load');
  var salvosErrMsgEl = d.getElementById('salvos-erro-msg');
  var salvosReloadBtn = d.getElementById('salvos-recarregar');
  var salvosLoadingEl = d.getElementById('salvos-carregando');
  var salvosFiltersEl = d.getElementById('salvos-filtros');
  var salvosSearchEl = d.getElementById('salvos-busca');
  var salvosTopicEl = d.getElementById('salvos-tema');
  var salvosStatusEl = d.getElementById('salvos-status');
  var salvosListEl = d.getElementById('salvos-lista');
  var salvosEmptyFilterEl = d.getElementById('salvos-vazio-filtro');
  var salvosEmptyEl = d.getElementById('salvos-vazio');

  var gate = null;
  var gateTimer = null;
  var sessionSeq = 0;
  var profileReqSeq = 0;
  var loadedUid = null;
  var profileLoaded = false;
  var saving = false;
  var sendingLgpd = false;
  var lastFocus = null;
  var toastTimer = null;
  var toastUndoAction = null;
  var toastOnExpire = null;
  var toastDurationMs = TOAST_MS;
  var toastPaused = false;

  var salvosReqSeq = 0;
  var salvosLoadedUid = null;
  var salvosLoading = false;
  var salvosItems = [];
  var salvosBusy = {};
  var catalogoMap = null;
  var catalogoPromise = null;

  function setHidden(el, hide) {
    if (el) el.hidden = Boolean(hide);
  }

  function toastContains(node) {
    if (!toastEl || !node) return false;
    if (node === toastEl || node === toastUndoBtn || node === toastMsgEl) return true;
    return typeof toastEl.contains === 'function' ? toastEl.contains(node) : false;
  }

  function toastHasFocus() {
    return Boolean(toastEl && !toastEl.hidden && toastContains(d.activeElement));
  }

  function clearToastTimer() {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
  }

  function startToastTimer() {
    clearToastTimer();
    if (!toastEl || toastEl.hidden || toastPaused) return;
    toastTimer = setTimeout(function () {
      var hadFocus = toastHasFocus();
      var expireCb = toastOnExpire;
      hideToast();
      if (hadFocus && typeof expireCb === 'function') expireCb();
    }, toastDurationMs);
  }

  function pauseToastTimer() {
    toastPaused = true;
    clearToastTimer();
  }

  function resumeToastTimer() {
    toastPaused = false;
    if (toastEl && !toastEl.hidden) startToastTimer();
  }

  function hideToast() {
    toastUndoAction = null;
    toastOnExpire = null;
    toastPaused = false;
    clearToastTimer();
    if (toastUndoBtn) toastUndoBtn.hidden = true;
    if (toastEl) toastEl.hidden = true;
  }

  function showToast(msg, onUndo, opts) {
    if (!toastEl || !msg) return;
    if (toastMsgEl) toastMsgEl.textContent = msg;
    else toastEl.textContent = msg;
    toastUndoAction = typeof onUndo === 'function' ? onUndo : null;
    toastOnExpire = opts && typeof opts.onExpire === 'function' ? opts.onExpire : null;
    toastDurationMs = toastUndoAction ? UNDO_TOAST_MS : TOAST_MS;
    toastPaused = false;
    if (toastUndoBtn) toastUndoBtn.hidden = !toastUndoAction;
    toastEl.hidden = false;
    if (toastUndoAction && opts && opts.focusUndo && toastUndoBtn && typeof toastUndoBtn.focus === 'function') {
      toastUndoBtn.focus();
    }
    if (toastHasFocus()) pauseToastTimer();
    else startToastTimer();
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

  function defaultTab() {
    return salvosPanel ? 'salvos' : 'perfil';
  }

  function currentHashTab() {
    var h = (w.location && typeof w.location.hash === 'string') ? w.location.hash.replace(/^#/, '') : '';
    return h || defaultTab();
  }

  function showTab(id) {
    var panels = typeof d.querySelectorAll === 'function' ? d.querySelectorAll('.conta-panel') : [];
    var tabs = typeof d.querySelectorAll === 'function' ? d.querySelectorAll('.conta-tabs a[data-tab]') : [];
    var chosen = d.getElementById('p-' + id) ? id : defaultTab();
    for (var i = 0; i < panels.length; i++) {
      panels[i].hidden = panels[i].getAttribute('id') !== 'p-' + chosen;
    }
    for (var j = 0; j < tabs.length; j++) {
      if (tabs[j].getAttribute('data-tab') === chosen) tabs[j].setAttribute('aria-current', 'page');
      else tabs[j].removeAttribute('aria-current');
    }
    if (chosen === 'salvos' && gate && gate.logged() && loadedUid && salvosLoadedUid !== loadedUid && !salvosLoading) {
      loadSalvos(loadedUid);
    }
  }

  function clearChildren(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function clearSalvosState() {
    salvosReqSeq += 1;
    salvosLoadedUid = null;
    salvosLoading = false;
    salvosItems = [];
    salvosBusy = {};
    clearChildren(salvosListEl);
    if (salvosSearchEl) salvosSearchEl.value = '';
    if (salvosTopicEl) salvosTopicEl.value = '';
    if (salvosStatusEl) salvosStatusEl.value = '';
    setHidden(salvosErrEl, true);
    setHidden(salvosLoadingEl, true);
    setHidden(salvosFiltersEl, true);
    setHidden(salvosListEl, true);
    setHidden(salvosEmptyFilterEl, true);
    setHidden(salvosEmptyEl, true);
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
    clearSalvosState();
    hideToast();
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
    if (lgpdConfirmBtn) lgpdConfirmBtn.disabled = false;
    if (lgpdCancelBtn) lgpdCancelBtn.disabled = false;
    lgpdModal.hidden = false;
    setBackgroundInert(true);
    if (lgpdCancelBtn && typeof lgpdCancelBtn.focus === 'function') lgpdCancelBtn.focus();
    else if (lgpdModalBox && typeof lgpdModalBox.focus === 'function') lgpdModalBox.focus();
  }

  function showOutState() {
    sessionSeq += 1;
    profileReqSeq += 1;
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

  // ---- Artigos salvos (#salvos) ----

  function normalizeSearch(s) {
    var str = String(s || '').trim().toLowerCase();
    if (typeof str.normalize === 'function') {
      try {
        str = str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      } catch (e) { /* ignora */ }
    }
    return str;
  }

  function formatShortDate(iso) {
    if (typeof iso !== 'string' || iso.length < 10) return '';
    var m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return '';
    var year = Number(m[1]);
    var month = Number(m[2]);
    var day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return '';
    var label = day + ' ' + MESES[month - 1];
    var nowYear = new Date().getUTCFullYear();
    if (year !== nowYear) label += ' ' + year;
    return label;
  }

  function fallbackTitle(slug) {
    var s = String(slug || '').replace(/-/g, ' ').trim();
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Artigo';
  }

  function itemTopics(cat) {
    if (!cat || !Array.isArray(cat.temas)) return [];
    var out = [];
    for (var i = 0; i < cat.temas.length; i++) {
      var id = cat.temas[i];
      if (typeof id === 'string' && Object.prototype.hasOwnProperty.call(TOPIC_LABELS, id)) {
        out.push(id);
      }
    }
    return out;
  }

  function loadCatalogo() {
    if (catalogoMap) return Promise.resolve(catalogoMap);
    if (catalogoPromise) return catalogoPromise;
    if (typeof w.fetch !== 'function') return Promise.resolve({});
    catalogoPromise = w.fetch(CATALOGO_URL, { method: 'GET' })
      .then(function (res) {
        if (!res || !res.ok) return null;
        return parseJsonSafe(res);
      })
      .then(function (data) {
        if (!data || !Array.isArray(data.posts)) {
          catalogoPromise = null;
          return {};
        }
        var map = {};
        for (var i = 0; i < data.posts.length; i++) {
          var p = data.posts[i];
          if (!p || typeof p !== 'object') continue;
          var slug = typeof p.slug === 'string' && p.slug ? p.slug : '';
          if (!slug && typeof p.caminho === 'string') {
            var m = p.caminho.match(/^\/blog\/([a-z0-9][a-z0-9-]*)\/$/);
            if (m) slug = m[1];
          }
          if (slug) map[slug] = p;
        }
        catalogoMap = map;
        return map;
      })
      .catch(function () {
        catalogoPromise = null;
        return {};
      });
    return catalogoPromise;
  }

  function sortSalvos(items) {
    return items.slice().sort(function (a, b) {
      var ta = String(a.saved_at || '');
      var tb = String(b.saved_at || '');
      if (ta !== tb) return tb.localeCompare(ta);
      return String(a.slug || '').localeCompare(String(b.slug || ''));
    });
  }

  function buildSavedRow(item) {
    var cat = (catalogoMap && catalogoMap[item.slug]) || null;
    var title = (cat && typeof cat.titulo === 'string' && cat.titulo) ? cat.titulo : fallbackTitle(item.slug);
    var href = (cat && typeof cat.caminho === 'string' && cat.caminho.indexOf('/blog/') === 0)
      ? cat.caminho
      : '/blog/' + encodeURIComponent(item.slug) + '/';
    var temas = itemTopics(cat);
    var metaParts = [];
    if (temas.length > 0) metaParts.push(TOPIC_LABELS[temas[0]]);
    if (cat && typeof cat.leituraMin === 'number' && cat.leituraMin > 0) metaParts.push(cat.leituraMin + ' min');
    if (item.read) {
      metaParts.push('lido');
    } else {
      var shortDate = formatShortDate(item.saved_at);
      if (shortDate) metaParts.push('salvo em ' + shortDate);
    }

    var li = d.createElement('li');
    li.setAttribute('class', 'conta-row');
    li.setAttribute('data-slug', item.slug);
    li.setAttribute('data-read', item.read ? '1' : '0');

    var left = d.createElement('div');
    var titleDiv = d.createElement('div');
    titleDiv.setAttribute('class', 'conta-row-t');
    var link = d.createElement('a');
    link.setAttribute('href', href);
    link.textContent = title;
    titleDiv.appendChild(link);
    left.appendChild(titleDiv);

    if (metaParts.length > 0) {
      var metaDiv = d.createElement('div');
      metaDiv.setAttribute('class', 'conta-row-m');
      metaDiv.textContent = metaParts.join(' \u00B7 ');
      left.appendChild(metaDiv);
    }

    var act = d.createElement('div');
    act.setAttribute('class', 'conta-row-act');

    var toggleBtn = d.createElement('button');
    toggleBtn.setAttribute('type', 'button');
    toggleBtn.setAttribute('class', 'conta-lnk');
    toggleBtn.setAttribute('data-action', 'toggle-read');
    toggleBtn.textContent = item.read ? 'Marcar como não lido' : 'Marcar como lido';
    toggleBtn.disabled = Boolean(salvosBusy[item.slug]);
    toggleBtn.addEventListener('click', function () {
      toggleSalvoRead(item);
    });
    act.appendChild(toggleBtn);

    var removeBtn = d.createElement('button');
    removeBtn.setAttribute('type', 'button');
    removeBtn.setAttribute('class', 'conta-lnk sub');
    removeBtn.setAttribute('data-action', 'remove');
    removeBtn.textContent = 'Remover';
    removeBtn.disabled = Boolean(salvosBusy[item.slug]);
    removeBtn.addEventListener('click', function () {
      removeSalvo(item);
    });
    act.appendChild(removeBtn);

    li.appendChild(left);
    li.appendChild(act);
    return li;
  }

  function matchesSalvoFilters(item, queryNorm, topicFilter, statusFilter) {
    if (statusFilter === '0' && item.read) return false;
    if (statusFilter === '1' && !item.read) return false;
    var cat = (catalogoMap && catalogoMap[item.slug]) || null;
    var temas = itemTopics(cat);
    if (topicFilter === 'outros') {
      if (temas.length > 0) return false;
    } else if (topicFilter) {
      if (temas.indexOf(topicFilter) < 0) return false;
    }
    if (queryNorm) {
      var hay = [
        item.slug,
        cat && cat.titulo ? cat.titulo : fallbackTitle(item.slug),
        cat && cat.resumo ? cat.resumo : ''
      ];
      for (var i = 0; i < temas.length; i++) hay.push(TOPIC_LABELS[temas[i]]);
      if (normalizeSearch(hay.join(' ')).indexOf(queryNorm) < 0) return false;
    }
    return true;
  }

  function renderSalvos() {
    if (!salvosPanel || !salvosListEl) return;
    setHidden(salvosLoadingEl, true);
    setHidden(salvosErrEl, true);

    if (salvosItems.length === 0) {
      clearChildren(salvosListEl);
      setHidden(salvosFiltersEl, true);
      setHidden(salvosListEl, true);
      setHidden(salvosEmptyFilterEl, true);
      setHidden(salvosEmptyEl, false);
      return;
    }

    setHidden(salvosEmptyEl, true);
    setHidden(salvosFiltersEl, false);

    var q = salvosSearchEl ? normalizeSearch(salvosSearchEl.value) : '';
    var topic = salvosTopicEl ? String(salvosTopicEl.value || '') : '';
    var status = salvosStatusEl ? String(salvosStatusEl.value || '') : '';

    clearChildren(salvosListEl);
    var shown = 0;
    for (var i = 0; i < salvosItems.length; i++) {
      if (!matchesSalvoFilters(salvosItems[i], q, topic, status)) continue;
      salvosListEl.appendChild(buildSavedRow(salvosItems[i]));
      shown += 1;
    }

    setHidden(salvosListEl, shown === 0);
    setHidden(salvosEmptyFilterEl, shown > 0);
  }

  function showSalvosError(msg) {
    salvosLoading = false;
    salvosLoadedUid = null;
    if (salvosErrMsgEl) salvosErrMsgEl.textContent = msg;
    setHidden(salvosLoadingEl, true);
    setHidden(salvosFiltersEl, true);
    setHidden(salvosListEl, true);
    setHidden(salvosEmptyFilterEl, true);
    setHidden(salvosEmptyEl, true);
    setHidden(salvosErrEl, false);
  }

  function loadSalvos(uid) {
    if (!salvosPanel) return;
    var reqSeq = ++salvosReqSeq;
    var seq = sessionSeq;
    salvosLoading = true;
    setHidden(salvosErrEl, true);
    setHidden(salvosFiltersEl, true);
    setHidden(salvosListEl, true);
    setHidden(salvosEmptyFilterEl, true);
    setHidden(salvosEmptyEl, true);
    setHidden(salvosLoadingEl, false);

    if (!gate || typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') {
      showSalvosError('Não foi possível carregar seus artigos salvos neste navegador.');
      return;
    }

    Promise.resolve(gate.idToken()).then(function (token) {
      if (reqSeq !== salvosReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        showSalvosError('Sua sessão expirou. Entre novamente com Google.');
        return;
      }
      return Promise.all([
        w.fetch(SALVOS_URL, {
          method: 'GET',
          headers: { Authorization: 'Bearer ' + token }
        }),
        loadCatalogo()
      ]).then(function (pair) {
        if (reqSeq !== salvosReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        var res = pair[0];
        return parseJsonSafe(res).then(function (data) {
          if (reqSeq !== salvosReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
          if (!res || !res.ok || !data || !Array.isArray(data.salvos)) {
            var errMsg = (data && typeof data.erro === 'string' && data.erro)
              ? data.erro
              : (res && res.status === 401
                ? 'Sua sessão expirou. Entre novamente com Google.'
                : 'Não foi possível carregar seus artigos salvos agora.');
            showSalvosError(errMsg);
            return;
          }
          salvosItems = sortSalvos(data.salvos);
          salvosLoadedUid = uid;
          salvosLoading = false;
          renderSalvos();
        });
      });
    }).catch(function () {
      if (reqSeq !== salvosReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      showSalvosError('Não foi possível carregar seus artigos salvos agora. Confira sua conexão e tente novamente.');
    }).finally(function () {
      if (reqSeq === salvosReqSeq && seq === sessionSeq) {
        salvosLoading = false;
        setHidden(salvosLoadingEl, true);
      }
    });
  }

  function getSalvosRows() {
    if (!salvosListEl) return [];
    if (salvosListEl.children) return salvosListEl.children;
    return [];
  }

  function findSalvoRow(slug) {
    var rows = getSalvosRows();
    for (var i = 0; i < rows.length; i++) {
      if (rows[i] && typeof rows[i].getAttribute === 'function' && rows[i].getAttribute('data-slug') === slug) {
        return { row: rows[i], index: i };
      }
    }
    return null;
  }

  function collectNodes(root, out) {
    if (!root) return out;
    out.push(root);
    var kids = root.children || [];
    for (var i = 0; i < kids.length; i++) collectNodes(kids[i], out);
    return out;
  }

  function findRowControl(row, action) {
    var nodes = collectNodes(row, []);
    var link = null;
    var firstEnabledBtn = null;
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (!n || typeof n.getAttribute !== 'function') continue;
      if (action && n.getAttribute('data-action') === action && !n.disabled) return n;
      if (!firstEnabledBtn && n.getAttribute('data-action') && !n.disabled) firstEnabledBtn = n;
      if (!link && n.getAttribute('href')) link = n;
    }
    return firstEnabledBtn || link;
  }

  function setRowBusyInPlace(slug, isBusy) {
    var found = findSalvoRow(slug);
    if (!found) return;
    var nodes = collectNodes(found.row, []);
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      if (n && typeof n.getAttribute === 'function' && n.getAttribute('data-action')) {
        n.disabled = Boolean(isBusy);
      }
    }
  }

  function rowContainsActive(row) {
    var active = d.activeElement;
    if (!row || !active) return false;
    var nodes = collectNodes(row, []);
    return nodes.indexOf(active) >= 0;
  }

  function focusSavedControl(slug, action) {
    var found = findSalvoRow(slug);
    if (!found) return false;
    var target = findRowControl(found.row, action);
    if (target && typeof target.focus === 'function') {
      target.focus();
      return true;
    }
    return false;
  }

  function focusAfterRemoval(prevIndex) {
    var rows = getSalvosRows();
    if (rows.length > 0 && salvosListEl && !salvosListEl.hidden) {
      var idx = prevIndex < rows.length ? prevIndex : rows.length - 1;
      if (idx < 0) idx = 0;
      var target = findRowControl(rows[idx], 'toggle-read');
      if (target && typeof target.focus === 'function') {
        target.focus();
        return;
      }
    }
    if (salvosSearchEl && salvosFiltersEl && !salvosFiltersEl.hidden && typeof salvosSearchEl.focus === 'function') {
      salvosSearchEl.focus();
      return;
    }
    if (salvosEmptyEl && !salvosEmptyEl.hidden) {
      var emptyNodes = collectNodes(salvosEmptyEl, []);
      for (var i = 0; i < emptyNodes.length; i++) {
        if (emptyNodes[i] && typeof emptyNodes[i].getAttribute === 'function' && emptyNodes[i].getAttribute('href') && typeof emptyNodes[i].focus === 'function') {
          emptyNodes[i].focus();
          return;
        }
      }
    }
    if (salvosSearchEl && typeof salvosSearchEl.focus === 'function') salvosSearchEl.focus();
  }

  function toggleSalvoRead(item) {
    if (!item || salvosBusy[item.slug] || !gate || !gate.logged()) return;
    if (typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') return;

    var seq = sessionSeq;
    var uid = loadedUid;
    var op = { seq: seq, uid: uid };
    var nextRead = !item.read;
    var foundBefore = findSalvoRow(item.slug);
    var prevIndex = foundBefore ? foundBefore.index : 0;
    var hadFocus = Boolean(foundBefore && rowContainsActive(foundBefore.row));
    salvosBusy[item.slug] = op;
    setRowBusyInPlace(item.slug, true);

    Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        showToast('Sua sessão expirou. Entre novamente com Google.');
        return;
      }
      return w.fetch(SALVOS_URL, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ slug: item.slug, read: nextRead })
      }).then(function (res) {
        if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
          if (res && res.ok) {
            var updated = data && data.salvo ? data.salvo : null;
            for (var i = 0; i < salvosItems.length; i++) {
              if (salvosItems[i].slug === item.slug) {
                salvosItems[i] = {
                  slug: item.slug,
                  read: updated ? Boolean(updated.read) : nextRead,
                  saved_at: (updated && updated.saved_at) || salvosItems[i].saved_at,
                  updated_at: (updated && updated.updated_at) || salvosItems[i].updated_at
                };
                break;
              }
            }
            return;
          }
          var errMsg = (data && typeof data.erro === 'string' && data.erro)
            ? data.erro
            : 'Não foi possível atualizar o artigo agora.';
          showToast(errMsg);
        });
      });
    }).catch(function () {
      if (seq !== sessionSeq || uid !== loadedUid) return;
      showToast('Não foi possível atualizar o artigo agora.');
    }).finally(function () {
      if (seq === sessionSeq && uid === loadedUid && salvosBusy[item.slug] === op) {
        delete salvosBusy[item.slug];
      }
      if (seq === sessionSeq && uid === loadedUid && gate && gate.logged()) {
        var activeBefore = d.activeElement;
        var currentFound = findSalvoRow(item.slug);
        var focusOnRowOrLost = !activeBefore || activeBefore === d.body || Boolean(currentFound && rowContainsActive(currentFound.row));
        renderSalvos();
        if (hadFocus && focusOnRowOrLost) {
          if (!focusSavedControl(item.slug, 'toggle-read')) focusAfterRemoval(prevIndex);
        }
      }
    });
  }

  function restoreSalvo(removed, seq, uid, prevIndex) {
    if (!removed || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
    if (typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') return;
    if (salvosBusy[removed.slug]) return;

    var op = { seq: seq, uid: uid };
    var restoredOk = false;
    salvosBusy[removed.slug] = op;
    Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        showToast('Sua sessão expirou. Entre novamente com Google.');
        return;
      }
      return w.fetch(SALVOS_URL, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ slug: removed.slug, read: Boolean(removed.read) })
      }).then(function (res) {
        if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
          if (res && res.ok) {
            var restored = (data && data.salvo) || {
              slug: removed.slug,
              read: Boolean(removed.read),
              saved_at: removed.saved_at,
              updated_at: removed.updated_at
            };
            var exists = false;
            for (var i = 0; i < salvosItems.length; i++) {
              if (salvosItems[i].slug === restored.slug) {
                salvosItems[i] = restored;
                exists = true;
                break;
              }
            }
            if (!exists) salvosItems.push(restored);
            salvosItems = sortSalvos(salvosItems);
            restoredOk = true;
            showToast('Artigo restaurado.');
            return;
          }
          var errMsg = (data && typeof data.erro === 'string' && data.erro)
            ? data.erro
            : 'Não foi possível desfazer a remoção agora.';
          showToast(errMsg);
        });
      });
    }).catch(function () {
      if (seq !== sessionSeq || uid !== loadedUid) return;
      showToast('Não foi possível desfazer a remoção agora.');
    }).finally(function () {
      if (seq === sessionSeq && uid === loadedUid && salvosBusy[removed.slug] === op) {
        delete salvosBusy[removed.slug];
      }
      if (seq === sessionSeq && uid === loadedUid && gate && gate.logged()) {
        renderSalvos();
        if (restoredOk) {
          if (!focusSavedControl(removed.slug, 'toggle-read')) focusAfterRemoval(prevIndex);
        } else {
          focusAfterRemoval(prevIndex);
        }
      }
    });
  }

  function removeSalvo(item) {
    if (!item || salvosBusy[item.slug] || !gate || !gate.logged()) return;
    if (typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') return;

    var seq = sessionSeq;
    var uid = loadedUid;
    var op = { seq: seq, uid: uid };
    var foundBefore = findSalvoRow(item.slug);
    var prevIndex = foundBefore ? foundBefore.index : 0;
    var hadFocus = Boolean(foundBefore && rowContainsActive(foundBefore.row));
    var removedOk = false;
    var snapshot = {
      slug: item.slug,
      read: Boolean(item.read),
      saved_at: item.saved_at,
      updated_at: item.updated_at
    };
    salvosBusy[item.slug] = op;
    setRowBusyInPlace(item.slug, true);

    Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        showToast('Sua sessão expirou. Entre novamente com Google.');
        return;
      }
      return w.fetch(SALVOS_URL + '?slug=' + encodeURIComponent(item.slug), {
        method: 'DELETE',
        headers: { Authorization: 'Bearer ' + token }
      }).then(function (res) {
        if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
          if (res && res.ok) {
            salvosItems = salvosItems.filter(function (x) { return x.slug !== item.slug; });
            removedOk = true;
            return;
          }
          var errMsg = (data && typeof data.erro === 'string' && data.erro)
            ? data.erro
            : 'Não foi possível remover o artigo agora.';
          showToast(errMsg);
        });
      });
    }).catch(function () {
      if (seq !== sessionSeq || uid !== loadedUid) return;
      showToast('Não foi possível remover o artigo agora.');
    }).finally(function () {
      if (seq === sessionSeq && uid === loadedUid && salvosBusy[item.slug] === op) {
        delete salvosBusy[item.slug];
      }
      if (seq === sessionSeq && uid === loadedUid && gate && gate.logged()) {
        renderSalvos();
        if (removedOk) {
          showToast('Artigo removido.', function () {
            restoreSalvo(snapshot, seq, uid, prevIndex);
          }, {
            focusUndo: true,
            onExpire: function () {
              if (seq === sessionSeq && uid === loadedUid && gate && gate.logged()) {
                focusAfterRemoval(prevIndex);
              }
            }
          });
        } else if (hadFocus) {
          focusSavedControl(item.slug, 'remove');
        }
      }
    });
  }

  // ---- Perfil e LGPD (#perfil) ----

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
    var reqSeq = ++profileReqSeq;
    var seq = sessionSeq;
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
      if (reqSeq !== profileReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        showProfileError('Sua sessão expirou. Entre novamente com Google.');
        return;
      }
      return w.fetch(PERFIL_URL, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token }
      }).then(function (res) {
        if (reqSeq !== profileReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (reqSeq !== profileReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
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
      if (reqSeq !== profileReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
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
    if (uid !== loadedUid) {
      sessionSeq += 1;
      profileReqSeq += 1;
      loadedUid = uid;
      profileLoaded = false;
      saving = false;
      sendingLgpd = false;
      closeModal(false);
      clearPersonalData();
    }
    loadProfile(uid);
  }

  function onSubmitProfile(e) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (saving || !profileLoaded || !gate || !gate.logged()) return;
    if (typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') return;

    var seq = sessionSeq;
    var uid = loadedUid;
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
      if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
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
        if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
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
      if (seq !== sessionSeq || uid !== loadedUid) return;
      setSaveStatus('Não foi possível salvar agora. Tente novamente em instantes.', 'err');
    }).finally(function () {
      if (seq !== sessionSeq || uid !== loadedUid) return;
      saving = false;
      if (saveBtn && profileLoaded && gate && gate.logged()) saveBtn.disabled = false;
    });
  }

  function onConfirmLgpd() {
    if (sendingLgpd || !gate || !gate.logged()) return;
    if (typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') return;

    var seq = sessionSeq;
    var uid = loadedUid;
    sendingLgpd = true;
    if (lgpdModal) lgpdModal.setAttribute('aria-busy', 'true');
    if (lgpdConfirmBtn) lgpdConfirmBtn.disabled = true;
    if (lgpdCancelBtn) lgpdCancelBtn.disabled = true;
    if (lgpdModalBox && typeof lgpdModalBox.focus === 'function') lgpdModalBox.focus();
    setModalStatus('');

    Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        setModalStatus('Sua sessão expirou. Entre novamente com Google.');
        return;
      }
      return w.fetch(LGPD_URL, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token }
      }).then(function (res) {
        if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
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
      if (seq !== sessionSeq || uid !== loadedUid) return;
      setModalStatus('Não foi possível enviar seu pedido agora. Tente novamente ou escreva para contact@guifav.dev.');
    }).finally(function () {
      if (seq !== sessionSeq || uid !== loadedUid) return;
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
      if (uid !== loadedUid) {
        syncSession();
        return;
      }
      loadProfile(uid);
    });
  }

  if (salvosReloadBtn) {
    salvosReloadBtn.addEventListener('click', function () {
      if (!gate || !gate.logged()) return;
      var uid = typeof gate.uid === 'function' ? gate.uid() : '__logged__';
      if (uid !== loadedUid) {
        syncSession();
        return;
      }
      loadSalvos(uid);
    });
  }

  if (salvosSearchEl) salvosSearchEl.addEventListener('input', renderSalvos);
  if (salvosTopicEl) {
    salvosTopicEl.addEventListener('change', renderSalvos);
    salvosTopicEl.addEventListener('input', renderSalvos);
  }
  if (salvosStatusEl) {
    salvosStatusEl.addEventListener('change', renderSalvos);
    salvosStatusEl.addEventListener('input', renderSalvos);
  }

  if (toastUndoBtn) {
    toastUndoBtn.addEventListener('click', function () {
      var fn = toastUndoAction;
      hideToast();
      if (typeof fn === 'function') fn();
    });
    toastUndoBtn.addEventListener('focus', pauseToastTimer);
    toastUndoBtn.addEventListener('blur', function (e) {
      var next = e && e.relatedTarget;
      if (!toastContains(next)) resumeToastTimer();
    });
  }

  if (toastEl) {
    toastEl.addEventListener('focusin', pauseToastTimer);
    toastEl.addEventListener('focusout', function (e) {
      var next = e && e.relatedTarget;
      if (!toastContains(next)) resumeToastTimer();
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
    if (!e) return;
    if ((!lgpdModal || lgpdModal.hidden) && e.key === 'Escape' && toastEl && !toastEl.hidden && toastHasFocus()) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      var expireCb = toastOnExpire;
      hideToast();
      if (typeof expireCb === 'function') expireCb();
      return;
    }
    if (!lgpdModal || lgpdModal.hidden) return;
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
