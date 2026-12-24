// Área logada /conta/ (issue #284, cortes 1, 3, 4 e 5): restaura sessão via window.guifavAuthGate, lê e salva perfil no D1
// (GET|PUT /conta/perfil), envia pedido de remoção LGPD (POST /conta/lgpd-remocao) com modal acessível, gerencia artigos
// salvos (GET|PUT|DELETE /conta/salvos + /blog/catalogo.json com busca, filtros, lido/não lido e Desfazer), acompanha
// progresso nos cursos (GET /curso/progresso), emite, baixa e compartilha os certificados de conclusão
// (GET|POST|PATCH /conta/certificados, #305), lê a edição mais recente do AI Intelligence Radar (/radar/rss.xml via
// DOMParser seguro), envia materiais por email (GET /conta/materiais e POST /conta/material) e gerencia preferências de
// email (GET|PUT /conta/emails) e une contas de emails diferentes (GET|POST|DELETE /conta/vinculos).
// Cada gravação leva no cabeçalho a conta que as leituras devolveram, exceto material e emails (#350).
// O email principal exibido no perfil vem de GET /conta/perfil; o email de login usado em Materiais e Emails vem de GET /conta/vinculos (nunca de auth.js).
(function () {
  var d = document;
  var w = window;
  var API_BASE = 'https://insights.guifav.dev';
  var PERFIL_URL = API_BASE + '/conta/perfil';
  var VINCULOS_URL = API_BASE + '/conta/vinculos';
  var LGPD_URL = API_BASE + '/conta/lgpd-remocao';
  var SALVOS_URL = API_BASE + '/conta/salvos';
  var CURSO_PROGRESSO_URL = API_BASE + '/curso/progresso?curso=';
  var CERTIFICADOS_URL = API_BASE + '/conta/certificados';
  var LINKEDIN_SHARE_URL = 'https://www.linkedin.com/sharing/share-offsite/';
  var MATERIAL_URL = API_BASE + '/conta/material';
  var MATERIAIS_URL = API_BASE + '/conta/materiais';
  var EMAILS_URL = API_BASE + '/conta/emails';
  var CATALOGO_URL = '/blog/catalogo.json';
  var RADAR_RSS_URL = '/radar/rss.xml';
  var PERFIL_NOTA_KEY = 'guifav_conta_perfil_nota_dispensada';
  var ORIGIN_KEY = 'site_origin_v1';
  var CONSENT_TTL_MS = 31536e6;
  var CID_RE = /^\d{1,20}\.\d{1,20}$/;
  var SID_RE = /^\d{1,20}$/;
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
  var MESES_LONGOS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  var MATERIAL_IDS = [
    'livro-desbloqueando-a-inteligencia-artificial',
    'planilha-custos-ia',
    'mapa-decisao-ia'
  ];
  var SUTSKEVER_AULAS = [
    ['01-cs231n', 'CS231n'],
    ['02-alexnet', 'AlexNet'],
    ['03-resnet', 'ResNet'],
    ['04-identity-mappings', 'Identity Mappings'],
    ['05-convolucoes-dilatadas', 'Convoluções dilatadas'],
    ['06-rnn-de-caracteres', 'RNN de caracteres'],
    ['07-lstm', 'LSTM'],
    ['08-regularizacao-de-rnn', 'Regularização de RNN'],
    ['09-deep-speech-2', 'Deep Speech 2'],
    ['10-atencao-de-bahdanau', 'Atenção de Bahdanau'],
    ['11-pointer-networks', 'Pointer Networks'],
    ['12-order-matters', 'Order Matters'],
    ['13-neural-turing-machines', 'Neural Turing Machines'],
    ['14-transformer', 'Transformer'],
    ['15-raciocinio-relacional', 'Raciocínio relacional'],
    ['16-rnn-relacional', 'RNN relacional'],
    ['17-passagem-de-mensagens', 'Passagem de mensagens'],
    ['18-complexidade-de-kolmogorov', 'Complexidade de Kolmogorov'],
    ['19-principio-mdl', 'Princípio MDL'],
    ['20-redes-simples', 'Redes simples'],
    ['21-vae-com-perdas', 'VAE com perdas'],
    ['22-complexodinamica', 'Complexodinâmica'],
    ['23-automato-do-cafe', 'Autômato do café'],
    ['24-gpipe', 'GPipe'],
    ['25-leis-de-escala', 'Leis de escala'],
    ['26-multiplos-tokens', 'Múltiplos tokens'],
    ['27-busca-densa-dpr', 'Busca densa (DPR)'],
    ['28-rag', 'RAG'],
    ['29-perdidos-no-meio', 'Perdidos no meio'],
    ['30-superinteligencia', 'Superinteligência']
  ];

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
  var loginEl = d.getElementById('conta-login');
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
  var lgpdModalListas = d.getElementById('lgpd-modal-listas');
  var lgpdModalStatus = d.getElementById('lgpd-modal-status');
  var lgpdCancelBtn = d.getElementById('lgpd-cancelar');
  var lgpdConfirmBtn = d.getElementById('lgpd-confirmar');
  var vinculosBlocoEl = d.getElementById('vinculos-bloco');
  var vinculosErrEl = d.getElementById('vinculos-erro-load');
  var vinculosErrMsgEl = d.getElementById('vinculos-erro-msg');
  var vinculosReloadBtn = d.getElementById('vinculos-recarregar');
  var vinculosLoadingEl = d.getElementById('vinculos-carregando');
  var vinculosListEl = d.getElementById('vinculos-lista');
  var vinculosFormEl = d.getElementById('vinculos-form');
  var vinculosInput = d.getElementById('vinculos-novo-email');
  var vinculosAddBtn = d.getElementById('vinculos-adicionar');
  var vinculosStatusEl = d.getElementById('vinculos-status');
  var vinculosLimiteEl = d.getElementById('vinculos-limite');
  var vinculoModal = d.getElementById('vinculo-remover-modal');
  var vinculoModalBox = d.getElementById('vinculo-remover-box');
  var vinculoModalEmail = d.getElementById('vinculo-remover-email');
  var vinculoModalEmail2 = d.getElementById('vinculo-remover-email-2');
  var vinculoModalPrincipal = d.getElementById('vinculo-remover-principal');
  var vinculoModalStatus = d.getElementById('vinculo-remover-status');
  var vinculoCancelBtn = d.getElementById('vinculo-remover-cancelar');
  var vinculoConfirmBtn = d.getElementById('vinculo-remover-confirmar');
  var toastEl = d.getElementById('conta-toast');
  var toastMsgEl = d.getElementById('conta-toast-msg');
  var toastUndoBtn = d.getElementById('conta-toast-undo');

  // Aba Início (#inicio)
  var inicioPanel = d.getElementById('p-inicio');
  var inicioPerfilNotaEl = d.getElementById('inicio-perfil-nota');
  var inicioPerfilNotaMsgEl = d.getElementById('inicio-perfil-nota-msg');
  var inicioPerfilAgoraNaoBtn = d.getElementById('inicio-perfil-agora-nao');
  var inicioCursoLoadingEl = d.getElementById('inicio-curso-carregando');
  var inicioCursoListEl = d.getElementById('inicio-curso-lista');
  var inicioCursoEmptyEl = d.getElementById('inicio-curso-vazio');
  var inicioCursoErrEl = d.getElementById('inicio-curso-erro');
  var inicioRadarLoadingEl = d.getElementById('inicio-radar-carregando');
  var inicioRadarListEl = d.getElementById('inicio-radar-lista');
  var inicioRadarErrEl = d.getElementById('inicio-radar-erro');
  var inicioSalvosLoadingEl = d.getElementById('inicio-salvos-carregando');
  var inicioSalvosListEl = d.getElementById('inicio-salvos-lista');
  var inicioSalvosEmptyEl = d.getElementById('inicio-salvos-vazio');
  var inicioSalvosErrEl = d.getElementById('inicio-salvos-erro');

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

  // Aba Cursos (#cursos)
  var cursosPanel = d.getElementById('p-cursos');
  var certModal = d.getElementById('cert-modal');
  var certModalBox = d.getElementById('cert-modal-box');
  var certModalTitulo = d.getElementById('cert-modal-titulo');
  var certModalSub = d.getElementById('cert-modal-sub');
  var certModalForm = d.getElementById('cert-modal-form');
  var certNomeInput = d.getElementById('cert-nome-input');
  var certModalAviso = d.getElementById('cert-modal-aviso');
  var certModalStatus = d.getElementById('cert-modal-status');
  var certModalCancelBtn = d.getElementById('cert-modal-cancelar');
  var certModalConfirmBtn = d.getElementById('cert-modal-confirmar');
  var linkedinModal = d.getElementById('linkedin-modal');
  var linkedinModalBox = d.getElementById('linkedin-modal-box');
  var linkedinModalForm = d.getElementById('linkedin-modal-form');
  var linkedinPostTexto = d.getElementById('linkedin-post-texto');
  var linkedinPostCount = d.getElementById('linkedin-post-count');
  var linkedinPreviewImg = d.getElementById('linkedin-preview-img');
  var linkedinModalStatus = d.getElementById('linkedin-modal-status');
  var linkedinModalFecharBtn = d.getElementById('linkedin-modal-fechar');
  var linkedinModalFallbackLink = d.getElementById('linkedin-modal-fallback');
  var linkedinModalConfirmBtn = d.getElementById('linkedin-modal-confirmar');
  var certPrintSheet = d.getElementById('cert-print-sheet');

  // Aba Materiais e ferramentas (#materiais)
  var materiaisPanel = d.getElementById('p-materiais');
  var materiaisIntroEl = d.getElementById('materiais-intro');
  var materiaisEmailEl = d.getElementById('materiais-email');
  var materiaisPerfilErrEl = d.getElementById('materiais-perfil-erro');
  var materiaisPerfilReloadBtn = d.getElementById('materiais-perfil-recarregar');
  var materiaisErrEl = d.getElementById('materiais-erro-load');
  var materiaisReloadBtn = d.getElementById('materiais-recarregar');

  // Aba Emails e Radar (#emails)
  var emailsPanel = d.getElementById('p-emails');
  var emailsIntroEl = d.getElementById('emails-intro');
  var emailsEmailEl = d.getElementById('emails-email');
  var emailsPerfilErrEl = d.getElementById('emails-perfil-erro');
  var emailsPerfilReloadBtn = d.getElementById('emails-perfil-recarregar');
  var emailsErrEl = d.getElementById('emails-erro-load');
  var emailsErrMsgEl = d.getElementById('emails-erro-msg');
  var emailsReloadBtn = d.getElementById('emails-recarregar');
  var emailsBlockedEl = d.getElementById('emails-bloqueado');
  var emailsLoadingEl = d.getElementById('emails-carregando');
  var emailsListEl = d.getElementById('emails-lista');
  var emailsFootEl = d.getElementById('emails-foot');
  var swRadarEl = d.getElementById('sw-radar');
  var swEiEl = d.getElementById('sw-ei');

  // Interruptor rápido do Radar na aba Início (independente do estado do RSS)
  var inicioRadarSwEl = d.getElementById('sw-radar-inicio');
  var inicioRadarSwLabelEl = d.getElementById('inicio-radar-sw-label');
  var inicioRadarSwRetryBtn = d.getElementById('inicio-radar-sw-retry');

  var gate = null;
  var gateTimer = null;
  var sessionSeq = 0;
  var profileReqSeq = 0;
  var loadedUid = null;
  var profileLoaded = false;
  var profileLoading = false;
  var profileError = false;
  var currentProfile = { email: '', name: '', role: '', company: '', company_website: '' };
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
  var salvosState = 'idle'; // idle | loading | loaded | error
  var salvosItems = [];
  var salvosBusy = {};
  var catalogoMap = null;
  var catalogoPromise = null;

  var cursos = [
    { prefix: 'sutskever', slug: 'sutskever-30', title: 'Sutskever 30', aulas: SUTSKEVER_AULAS },
    { prefix: 'chatgpt', slug: 'chatgpt-no-dia-a-dia', title: 'ChatGPT no dia a dia',
      aulas: Array.from({ length: 31 }, function (_, day) {
        // O Dia 0 e os Dias 1 a 7 pertencem à primeira semana. A quarta vai até o Dia 30.
        return ['dia/week-' + Math.min(4, Math.max(1, Math.ceil(day / 7))) + '-day-' + day, 'Dia ' + day];
      }) }
  ];
  cursos.forEach(function (curso) {
    curso.root = '/cursos/' + curso.slug + '/';
    curso.request = 0;
    curso.state = 'idle';
    curso.el = function (suffix) { return d.getElementById('curso-' + curso.prefix + '-' + suffix); };
  });

  var certReqSeq = 0;
  var certLoadedUid = null;
  var certLoading = false;
  var certState = 'idle'; // idle | loading | loaded | error
  var certList = [];
  var certPaginaBtns = {}; // botão de tirar do ar ou republicar, por código
  var certLinkedinAtivo = false;
  var certBusy = {};
  var certModalMode = null; // null | { type: 'emit', curso: string } | { type: 'rename', cert: object }
  var certModalSending = false;
  var certModalFocusOrigin = null;
  var linkedinModalCert = null;
  var linkedinModalPngBlob = null;
  var linkedinModalPngUrl = '';
  var linkedinModalSending = false;
  var linkedinModalCancelar = null; // enquanto espera a autorização na janela do LinkedIn
  var linkedinModalFocusOrigin = null;

  var radarReqSeq = 0;
  var radarState = 'idle'; // idle | loading | loaded | error
  var radarItem = null;

  var materiaisReqSeq = 0;
  var materiaisLoadedUid = null;
  var materiaisLoading = false;
  var materiaisState = 'idle'; // idle | loading | loaded | error
  var materiaisDownloads = {};
  var materiaisBusy = {};
  var materiaisSent = {};

  var emailsReqSeq = 0;
  var emailsLoadedUid = null;
  var emailsLoading = false;
  var emailsState = 'idle'; // idle | loading | loaded | error
  var emailsData = null;
  var emailsDirty = false;
  var emailsErrorMsg = '';
  var emailsMutOp = null;

  // Conta que a tela mostra, como o servidor a devolve em cada leitura. Fica só na memória e volta no cabeçalho das
  // gravações: se o login já resolve para outra conta, o servidor recusa (409 conta_mudou) em vez de gravar nela (#350).
  var contaTela = '';
  var ROTAS_SEM_CONTA = [MATERIAL_URL, EMAILS_URL];
  var CONTA_MUDOU_MSG = 'A conta deste login mudou e a alteração não foi salva. Confira os dados antes de tentar de novo.';
  var CONTA_RELIDA_MSG = 'A conta deste login mudou. Os dados na tela foram atualizados.';

  var VINCULO_MAX_ADICIONAIS = 3;
  var vinculosReqSeq = 0;
  var vinculosLoadedUid = null;
  var vinculosLoading = false;
  var vinculosState = 'idle'; // idle | loading | loaded | error
  var vinculosData = null;
  var vinculosErrorMsg = '';
  var vinculosAdding = false;
  var vinculosRemoving = false;
  var gravacoesPendentes = [];
  var GRAVACAO_ESPERA_MS = 15000;
  var vinculoRemoveTarget = '';
  var vinculoLastFocus = null;

  function setHidden(el, hide) {
    if (el) el.hidden = Boolean(hide);
  }

  function clearChildren(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function sessionGet(key) {
    try { return w.sessionStorage ? w.sessionStorage.getItem(key) : null; } catch (e) { return null; }
  }

  function sessionSet(key, val) {
    try { if (w.sessionStorage) w.sessionStorage.setItem(key, val); } catch (e) { /* ignora */ }
  }

  function perfilNotaKey(uid) {
    return PERFIL_NOTA_KEY + ':' + String(uid || '');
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
    // O aviso pode citar um email: escondido, não fica no DOM depois de sair ou trocar de conta.
    if (toastMsgEl) toastMsgEl.textContent = '';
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
    if (inicioPanel) return 'inicio';
    if (salvosPanel) return 'salvos';
    return 'perfil';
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
    if (!gate || !gate.logged() || !loadedUid) return;
    if (chosen === 'inicio') {
      renderPerfilNota();
      loadCursos(loadedUid);
      if (certLoadedUid !== loadedUid && !certLoading) loadCertificados(loadedUid);
      if (radarState === 'idle') loadRadar();
      if (salvosLoadedUid !== loadedUid && !salvosLoading) loadSalvos(loadedUid);
      if (emailsLoadedUid !== loadedUid && !emailsLoading && (emailsState === 'idle' || emailsDirty)) loadEmails(loadedUid);
    } else if (chosen === 'salvos') {
      if (salvosLoadedUid !== loadedUid && !salvosLoading) loadSalvos(loadedUid);
    } else if (chosen === 'cursos') {
      loadCursos(loadedUid);
      if (certLoadedUid !== loadedUid && !certLoading) loadCertificados(loadedUid);
    } else if (chosen === 'materiais') {
      syncProfileDependentTabs();
      if (isProfileTabsReady() && materiaisLoadedUid !== loadedUid && !materiaisLoading) loadMateriais(loadedUid);
    } else if (chosen === 'emails') {
      syncProfileDependentTabs();
      if (isProfileTabsReady() && emailsLoadedUid !== loadedUid && !emailsLoading && (emailsState === 'idle' || emailsDirty)) loadEmails(loadedUid);
    }
  }

  function parseJsonSafe(res) {
    if (!res || typeof res.json !== 'function') return Promise.resolve(null);
    return Promise.resolve(res.json()).catch(function () { return null; });
  }

  function temConta(data) {
    return Boolean(data && typeof data.conta === 'string' && data.conta);
  }

  // Chamada só com a leitura já conferida (mesma sessão e pedido atual). A primeira define a conta da tela; uma leitura
  // de outra conta não entra ao lado dos dados da anterior: a tela relê tudo.
  function conferirConta(data, uid) {
    if (!contaTela) contaTela = data.conta;
    if (data.conta === contaTela) return true;
    relerConta(uid);
    showToast(CONTA_RELIDA_MSG);
    return false;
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

  function formatLongDatePt(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return '';
    var dt = new Date(raw.trim());
    if (isNaN(dt.getTime())) return '';
    return dt.getUTCDate() + ' de ' + MESES_LONGOS[dt.getUTCMonth()] + ' de ' + dt.getUTCFullYear();
  }

  // ---- Faixa de perfil incompleto (#inicio) ----

  function renderPerfilNota() {
    if (!inicioPerfilNotaEl) return;
    if (!profileLoaded || !loadedUid || sessionGet(perfilNotaKey(loadedUid)) === '1') {
      setHidden(inicioPerfilNotaEl, true);
      return;
    }
    var missRole = !String(currentProfile.role || '').trim();
    var missCompany = !String(currentProfile.company || '').trim();
    if (!missRole && !missCompany) {
      setHidden(inicioPerfilNotaEl, true);
      return;
    }
    var falta = (missRole && missCompany) ? 'cargo e empresa' : (missRole ? 'cargo' : 'empresa');
    if (inicioPerfilNotaMsgEl) {
      inicioPerfilNotaMsgEl.textContent = 'Seu perfil está incompleto: falta ' + falta + '.';
    }
    setHidden(inicioPerfilNotaEl, false);
  }

  // ---- Progresso de cursos em #inicio e #cursos ----

  function summarizeCurso(curso, data) {
    var total = curso.aulas.length;
    var inscrito = Boolean(data && data.inscrito);
    var rawAulas = (data && Array.isArray(data.aulas)) ? data.aulas : [];
    var done = {};
    var count = 0;
    for (var i = 0; i < rawAulas.length; i++) {
      var n = Number(rawAulas[i]);
      if (n >= 1 && n <= total && Math.floor(n) === n && !done[n]) {
        done[n] = true;
        count += 1;
      }
    }
    var started = count > 0 || inscrito;
    var nextNum = null;
    var nextAula = null;
    for (var j = 1; j <= total; j++) {
      if (!done[j]) {
        nextNum = j;
        nextAula = curso.aulas[j - 1];
        break;
      }
    }
    var completed = count >= total;
    var href = (!completed && nextAula) ? curso.root + nextAula[0] + '/' : curso.root;
    var pct = Math.round((count / total) * 100);
    return {
      started: started,
      count: count,
      total: total,
      pct: pct,
      nextNum: nextNum,
      nextAula: nextAula,
      completed: completed,
      href: href
    };
  }

  function appendCurso(curso, summary) {
    var li = d.createElement('li');
    li.setAttribute('class', 'conta-row');

    var left = d.createElement('div');
    var titleDiv = d.createElement('div');
    titleDiv.setAttribute('class', 'conta-row-t');
    titleDiv.textContent = curso.title;
    left.appendChild(titleDiv);

    var metaDiv = d.createElement('div');
    metaDiv.setAttribute('class', 'conta-row-m');
    if (summary.completed) {
      metaDiv.textContent = 'Curso concluído \u00B7 ' + summary.total + ' de ' + summary.total + ' aulas';
    } else {
      var nextLabel = 'Próxima: ' + (curso.prefix === 'chatgpt' ? summary.nextAula[1] :
        'Aula ' + summary.nextNum + ', ' + summary.nextAula[1]);
      metaDiv.textContent = nextLabel + ' \u00B7 ' + summary.count + ' de ' + summary.total + ' aulas';
    }
    left.appendChild(metaDiv);

    var barWrap = d.createElement('div');
    barWrap.setAttribute('class', 'conta-bar');
    barWrap.setAttribute('aria-hidden', 'true');
    var barFill = d.createElement('i');
    barFill.setAttribute('style', 'width:' + summary.pct + '%');
    barWrap.appendChild(barFill);
    left.appendChild(barWrap);

    var act = d.createElement('div');
    act.setAttribute('class', 'conta-row-act');
    if (summary.completed && certState === 'loaded') {
      var certLink = d.createElement('a');
      certLink.setAttribute('class', 'conta-btn btn-primary');
      certLink.setAttribute('href', '#cursos');
      certLink.textContent = certsDoCurso(curso.slug).length ? 'Ver certificado' : 'Emitir certificado';
      act.appendChild(certLink);
    }
    var cta = d.createElement('a');
    cta.setAttribute('class', summary.completed ? 'conta-btn' : 'conta-btn btn-primary');
    cta.setAttribute('href', summary.href);
    cta.textContent = summary.completed ? 'Rever curso' : 'Continuar';
    act.appendChild(cta);

    li.appendChild(left);
    li.appendChild(act);
    inicioCursoListEl.appendChild(li);
  }

  function renderCursosProgress() {
    var pending = false;
    var failed = false;
    var started = false;
    clearChildren(inicioCursoListEl);
    cursos.forEach(function (curso) {
      var summary = curso.summary;
      var loading = curso.state === 'loading';
      var error = curso.state === 'error';
      pending = pending || loading;
      failed = failed || error;
      var show = Boolean(summary && summary.started);
      if (show) {
        started = true;
        if (inicioCursoListEl) appendCurso(curso, summary);
      }
      if (!cursosPanel) return;
      var el = curso.el;
      setHidden(el('carregando'), !loading);
      setHidden(el('erro'), !error);
      setHidden(el('recarregar'), !error);
      setHidden(el('prog'), !show);
      if (el('bar')) el('bar').setAttribute('style', 'width:' + (show ? summary.pct : 0) + '%');
      if (el('texto')) el('texto').textContent = show
        ? (summary.completed ? 'Curso concluído · ' : '') + summary.count + ' de ' + summary.total + ' aulas'
        : '';
      var cta = el('cta');
      if (cta) {
        cta.setAttribute('class', show && !summary.completed ? 'conta-btn btn-primary' : 'conta-btn');
        cta.setAttribute('href', show ? summary.href : curso.root);
        cta.textContent = show ? (summary.completed ? 'Rever curso' : 'Continuar') : 'Começar';
        setHidden(cta, !summary);
      }
      renderCertificados(curso, summary);
    });
    setHidden(inicioCursoLoadingEl, !pending);
    setHidden(inicioCursoErrEl, !failed);
    setHidden(inicioCursoListEl, !started);
    setHidden(inicioCursoEmptyEl, started || failed || !cursos.every(function (c) { return c.state === 'loaded'; }));
  }

  // ---- Certificados de conclusão (#305), um bloco por curso em #cursos ----

  function certHelper() {
    return w.guifavCertificado || null;
  }

  function certsDoCurso(slug) {
    return certList.filter(function (cert) { return cert && cert.curso === slug; });
  }

  function makeCertBtn(label, primary, onClick) {
    var btn = d.createElement('button');
    btn.setAttribute('type', 'button');
    btn.setAttribute('class', primary ? 'conta-btn btn-primary' : 'conta-btn');
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function makeCertLnk(label, onClick) {
    var btn = d.createElement('button');
    btn.setAttribute('type', 'button');
    btn.setAttribute('class', 'conta-lnk');
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function renderCertificados(curso, summary) {
    var slot = curso.el('cert');
    if (!slot) return;
    clearChildren(slot);
    var certs = certsDoCurso(curso.slug);
    // Quem já emitiu continua com o certificado à mão mesmo se o progresso não carregar.
    if (!summary && certs.length === 0) {
      setHidden(slot, true);
      return;
    }

    if (certs.length === 0 && !summary.completed) {
      var falta = summary.total - summary.count;
      var msgFalta = d.createElement('div');
      msgFalta.setAttribute('class', 'conta-row-m');
      msgFalta.textContent = summary.count === 0
        ? 'Conclua as ' + summary.total + ' aulas para emitir o certificado.'
        : falta === 1
          ? 'Falta 1 aula para emitir o certificado.'
          : 'Faltam ' + falta + ' aulas para emitir o certificado.';
      slot.appendChild(msgFalta);
      setHidden(slot, false);
      return;
    }

    if (certs.length === 0 && certState !== 'loaded' && certState !== 'error') {
      var loadingMsg = d.createElement('div');
      loadingMsg.setAttribute('class', 'conta-row-m');
      loadingMsg.textContent = 'Verificando certificado...';
      slot.appendChild(loadingMsg);
      setHidden(slot, false);
      return;
    }

    if (certs.length === 0 && certState === 'error') {
      var errWrap = d.createElement('div');
      errWrap.setAttribute('class', 'conta-cert-acts');
      var errTxt = d.createElement('span');
      errTxt.setAttribute('class', 'conta-row-m');
      errTxt.textContent = 'Não foi possível carregar seu certificado agora.';
      errWrap.appendChild(errTxt);
      errWrap.appendChild(makeCertBtn('Tentar novamente', false, function () {
        if (loadedUid) loadCertificados(loadedUid);
      }));
      slot.appendChild(errWrap);
      setHidden(slot, false);
      return;
    }

    if (certs.length === 0) {
      var emitWrap = d.createElement('div');
      emitWrap.setAttribute('class', 'conta-cert-acts');
      emitWrap.appendChild(makeCertBtn('Emitir certificado', true, function (e) {
        openCertModal({ type: 'emit', curso: curso.slug, titulo: curso.title }, e && e.currentTarget);
      }));
      var emitHint = d.createElement('span');
      emitHint.setAttribute('class', 'conta-row-m');
      emitHint.textContent = 'Você concluiu as ' + summary.total + ' aulas e já pode emitir seu certificado.';
      emitWrap.appendChild(emitHint);
      slot.appendChild(emitWrap);
      setHidden(slot, false);
      return;
    }

    var helper = certHelper();
    for (var i = 0; i < certs.length; i++) {
      (function (cert) {
        var busy = Boolean(certBusy[cert.codigo]);
        var card = d.createElement('div');
        card.setAttribute('class', 'conta-cert-card');

        var meta = d.createElement('div');
        meta.setAttribute('class', 'conta-cert-meta');
        var nomeStrong = d.createElement('strong');
        nomeStrong.textContent = cert.nome;
        meta.appendChild(nomeStrong);
        meta.appendChild(d.createTextNode(' \u00B7 Concluído em ' + cert.concluido_em_sp + ' \u00B7 '));
        meta.appendChild(d.createTextNode(cert.publico ? 'Página pública ativa' : 'Fora do ar'));
        card.appendChild(meta);

        var urlEl = d.createElement('div');
        urlEl.setAttribute('class', 'conta-cert-url');
        urlEl.textContent = cert.url;
        card.appendChild(urlEl);

        var acts = d.createElement('div');
        acts.setAttribute('class', 'conta-cert-acts');

        var pngBtn = makeCertBtn('Baixar certificado', true, function () {
          if (!helper) return;
          pngBtn.disabled = true;
          helper.baixarCertificadoPng(cert, d, w).catch(function () {
            showToast('Não foi possível gerar a imagem agora. Tente salvar em PDF.');
          }).finally(function () {
            pngBtn.disabled = false;
          });
        });
        pngBtn.disabled = busy;
        acts.appendChild(pngBtn);

        var pdfBtn = makeCertBtn('Salvar em PDF', false, function () {
          if (!helper || !certPrintSheet) return;
          helper.imprimirCertificadoPdf(cert, certPrintSheet, d, w);
        });
        pdfBtn.disabled = busy;
        acts.appendChild(pdfBtn);

        if (certLinkedinAtivo && cert.publico) {
          var pubBtn = makeCertBtn('Publicar no LinkedIn', false, function (e) {
            openLinkedinModal(cert, e && e.currentTarget);
          });
          pubBtn.disabled = busy;
          acts.appendChild(pubBtn);
        } else if (helper && cert.publico) {
          var shareLink = d.createElement('a');
          shareLink.setAttribute('class', 'conta-btn');
          shareLink.setAttribute('href', helper.linkedinShareFallbackUrl(cert));
          shareLink.setAttribute('target', '_blank');
          shareLink.setAttribute('rel', 'noopener');
          shareLink.textContent = 'Compartilhar no LinkedIn';
          acts.appendChild(shareLink);
        }

        if (helper && cert.publico) {
          var addLink = d.createElement('a');
          addLink.setAttribute('class', 'conta-btn');
          addLink.setAttribute('href', helper.linkedinAddToProfileUrl(cert));
          addLink.setAttribute('target', '_blank');
          addLink.setAttribute('rel', 'noopener');
          addLink.textContent = 'Adicionar ao perfil do LinkedIn';
          acts.appendChild(addLink);
        }

        card.appendChild(acts);

        var links = d.createElement('div');
        links.setAttribute('class', 'conta-cert-links');

        if (cert.publico) {
          var openPub = d.createElement('a');
          openPub.setAttribute('class', 'conta-more');
          openPub.setAttribute('href', cert.url);
          openPub.setAttribute('target', '_blank');
          openPub.setAttribute('rel', 'noopener');
          openPub.textContent = 'Abrir página pública';
          links.appendChild(openPub);
        }

        var editBtn = makeCertLnk('Editar nome', function (e) {
          openCertModal({ type: 'rename', cert: cert }, e && e.currentTarget);
        });
        editBtn.disabled = busy;
        links.appendChild(editBtn);

        var toggleBtn = makeCertLnk(cert.publico ? 'Tirar do ar (despublicar)' : 'Publicar página novamente', function () {
          toggleCertPublico(cert);
        });
        toggleBtn.disabled = busy;
        certPaginaBtns[cert.codigo] = toggleBtn;
        links.appendChild(toggleBtn);

        card.appendChild(links);
        slot.appendChild(card);
      })(certs[i]);
    }

    setHidden(slot, false);
  }

  // O bloco é refeito a cada mudança: sem isto o foco do teclado cairia no início da página.
  function focusCertificado(slug) {
    cursos.forEach(function (curso) {
      var slot = curso.slug === slug ? curso.el('cert') : null;
      var btn = slot && typeof slot.querySelector === 'function' ? slot.querySelector('button') : null;
      if (btn && typeof btn.focus === 'function') btn.focus();
    });
  }

  function clearCertState() {
    certReqSeq += 1;
    certLoadedUid = null;
    certLoading = false;
    certState = 'idle';
    certList = [];
    certPaginaBtns = {};
    certLinkedinAtivo = false;
    certBusy = {};
    closeCertModal(false);
    closeLinkedinModal(false);
    // Tira do HTML o nome e o link de quem saiu, inclusive da folha que o navegador imprime.
    if (certPrintSheet) clearChildren(certPrintSheet);
    renderCursosProgress();
  }

  function loadCertificados(uid) {
    if (!inicioPanel && !cursosPanel) return;
    var reqSeq = ++certReqSeq;
    var seq = sessionSeq;
    certLoading = true;
    certState = 'loading';
    renderCursosProgress();

    if (!gate || typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') {
      certLoading = false;
      certState = 'error';
      renderCursosProgress();
      return;
    }

    Promise.resolve(gate.idToken()).then(function (token) {
      if (reqSeq !== certReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        certState = 'error';
        renderCursosProgress();
        return;
      }
      return w.fetch(CERTIFICADOS_URL, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token }
      }).then(function (res) {
        if (reqSeq !== certReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (reqSeq !== certReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
          if (!res || !res.ok || !temConta(data) || !Array.isArray(data.certificados)) {
            certState = 'error';
            renderCursosProgress();
            return;
          }
          if (!conferirConta(data, uid)) return;
          certList = data.certificados;
          certLinkedinAtivo = Boolean(data.linkedin_publicacao_ativa);
          certLoadedUid = uid;
          certState = 'loaded';
          renderCursosProgress();
        });
      });
    }).catch(function () {
      if (reqSeq !== certReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      certState = 'error';
      renderCursosProgress();
    }).finally(function () {
      if (reqSeq === certReqSeq && seq === sessionSeq) {
        certLoading = false;
        if (certState === 'loading') {
          certState = 'error';
          renderCursosProgress();
        }
      }
    });
  }

  function setCertModalStatus(msg) {
    if (!certModalStatus) return;
    certModalStatus.textContent = msg || '';
    certModalStatus.hidden = !msg;
  }

  function prefillNomeCertificado() {
    var n = (currentProfile && typeof currentProfile.name === 'string' && currentProfile.name.trim())
      ? currentProfile.name.trim()
      : '';
    if (!n && gate && typeof gate.displayName === 'function') {
      var dn = gate.displayName();
      if (typeof dn === 'string' && dn.indexOf('@') < 0) n = dn.trim();
    }
    return n;
  }

  function openCertModal(mode, originEl) {
    if (!certModal || !mode) return;
    certModalMode = mode;
    certModalFocusOrigin = originEl || d.activeElement;
    setCertModalStatus('');
    if (mode.type === 'rename' && mode.cert) {
      if (certModalTitulo) certModalTitulo.textContent = 'Editar nome no certificado';
      if (certModalSub) certModalSub.textContent = 'O endereço público do certificado continua o mesmo.';
      if (certNomeInput) certNomeInput.value = mode.cert.nome || '';
      if (certModalAviso) certModalAviso.hidden = true;
      if (certModalConfirmBtn) certModalConfirmBtn.textContent = 'Salvar nome';
    } else {
      if (certModalTitulo) certModalTitulo.textContent = 'Emitir certificado';
      if (certModalSub) certModalSub.textContent = 'Confira como seu nome aparecerá no certificado do curso ' + mode.titulo + '.';
      var nomePrefill = prefillNomeCertificado();
      if (certNomeInput) certNomeInput.value = nomePrefill;
      if (certModalAviso) certModalAviso.hidden = false;
      if (certModalConfirmBtn) certModalConfirmBtn.textContent = 'Emitir certificado';
      if (nomePrefill.length > 120) {
        setCertModalStatus('O nome do seu perfil passa de 120 caracteres. Encurte antes de emitir.');
      }
    }
    certModalSending = false;
    if (certModalCancelBtn) certModalCancelBtn.disabled = false;
    if (certModalConfirmBtn) certModalConfirmBtn.disabled = false;
    setHidden(certModal, false);
    setBackgroundInert(true);
    if (certNomeInput && typeof certNomeInput.focus === 'function') certNomeInput.focus();
    else if (certModalBox && typeof certModalBox.focus === 'function') certModalBox.focus();
  }

  function closeCertModal(restoreFocus) {
    if (!certModal || certModal.hidden) return;
    setHidden(certModal, true);
    setBackgroundInert(false);
    certModalMode = null;
    certModalSending = false;
    if (certNomeInput) certNomeInput.value = '';
    setCertModalStatus('');
    var origin = certModalFocusOrigin;
    certModalFocusOrigin = null;
    if (restoreFocus && origin && typeof origin.focus === 'function' && d.contains(origin)) {
      origin.focus();
    }
  }

  function upsertCertInList(cert) {
    if (!cert || !cert.codigo) return;
    var found = false;
    for (var i = 0; i < certList.length; i++) {
      if (certList[i] && certList[i].codigo === cert.codigo) {
        certList[i] = cert;
        found = true;
        break;
      }
    }
    if (!found) certList.push(cert);
  }

  function onSubmitCertModal(e) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (certModalSending || !certModalMode || !gate || !gate.logged()) return;
    var helper = certHelper();
    var rawNome = certNomeInput ? String(certNomeInput.value || '') : '';
    var vNome = helper ? helper.validarNome(rawNome) : { ok: rawNome.trim().length >= 2 && rawNome.trim().length <= 120, nome: rawNome.trim(), erro: 'Informe um nome entre 2 e 120 caracteres.' };
    if (!vNome.ok) {
      setCertModalStatus(vNome.erro);
      if (certNomeInput && typeof certNomeInput.focus === 'function') certNomeInput.focus();
      return;
    }

    var seq = sessionSeq;
    var uid = loadedUid;
    var mode = certModalMode;
    certModalSending = true;
    if (certModalCancelBtn) certModalCancelBtn.disabled = true;
    if (certModalConfirmBtn) certModalConfirmBtn.disabled = true;
    setCertModalStatus('');

    Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        setCertModalStatus('Sua sessão expirou. Entre novamente.');
        return;
      }
      var isRename = mode.type === 'rename' && mode.cert;
      var url = isRename ? CERTIFICADOS_URL + '/' + encodeURIComponent(mode.cert.codigo) : CERTIFICADOS_URL;
      var method = isRename ? 'PATCH' : 'POST';
      var body = isRename ? { nome: vNome.nome } : { curso: mode.curso, nome: vNome.nome };

      return enviarGravacao(url, {
        method: method,
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      }).then(function (res) {
        if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
          if (res && res.ok && data && data.certificado) {
            upsertCertInList(data.certificado);
            certState = 'loaded';
            closeCertModal(false);
            renderCursosProgress();
            focusCertificado(data.certificado.curso);
            showToast(isRename ? 'Nome atualizado no certificado.' : 'Certificado emitido.');
            return;
          }
          setCertModalStatus((data && data.erro) || 'Não foi possível concluir agora. Tente novamente.');
        });
      });
    }).catch(function () {
      if (seq !== sessionSeq || uid !== loadedUid) return;
      setCertModalStatus('Falha de conexão. Tente novamente.');
    }).finally(function () {
      if (seq === sessionSeq && uid === loadedUid) {
        certModalSending = false;
        if (certModalCancelBtn) certModalCancelBtn.disabled = false;
        if (certModalConfirmBtn) certModalConfirmBtn.disabled = false;
      }
    });
  }

  function toggleCertPublico(cert) {
    if (!cert || !cert.codigo || certBusy[cert.codigo] || !gate || !gate.logged()) return;
    var seq = sessionSeq;
    var uid = loadedUid;
    var novoPublico = !cert.publico;
    certBusy[cert.codigo] = true;
    renderCursosProgress();

    Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        showToast('Sua sessão expirou. Entre novamente.');
        return;
      }
      return enviarGravacao(CERTIFICADOS_URL + '/' + encodeURIComponent(cert.codigo), {
        method: 'PATCH',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ publico: novoPublico })
      }).then(function (res) {
        if (seq !== sessionSeq || uid !== loadedUid) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== sessionSeq || uid !== loadedUid) return;
          if (res && res.ok && data && data.certificado) {
            upsertCertInList(data.certificado);
            showToast(novoPublico ? 'Página pública do certificado ativada.' : 'Certificado tirado do ar.');
          } else {
            showToast((data && data.erro) || 'Não foi possível atualizar o certificado.');
          }
        });
      });
    }).catch(function () {
      if (seq === sessionSeq && uid === loadedUid) showToast('Falha de conexão ao atualizar o certificado.');
    }).finally(function () {
      if (seq === sessionSeq && uid === loadedUid) {
        delete certBusy[cert.codigo];
        renderCursosProgress();
        // O botão clicado foi refeito. Devolve o foco, a menos que a pessoa já tenha ido para outro controle.
        var novo = certPaginaBtns[cert.codigo];
        if (novo && (!d.activeElement || d.activeElement === d.body)) novo.focus();
      }
    });
  }

  function setLinkedinModalStatus(msg, kind) {
    if (!linkedinModalStatus) return;
    linkedinModalStatus.textContent = msg || '';
    linkedinModalStatus.setAttribute('class', 'conta-modal-status' + (kind ? ' is-' + kind : ''));
    linkedinModalStatus.hidden = !msg;
  }

  function updateLinkedinCounter() {
    if (!linkedinPostTexto || !linkedinPostCount) return;
    var len = String(linkedinPostTexto.value || '').length;
    linkedinPostCount.textContent = len + ' / 3.000 caracteres';
  }

  // Na espera o botão é "Cancelar". Durante o envio ele fica desabilitado, porque o post já não pode ser interrompido.
  function setLinkedinModalEspera(cancelar) {
    linkedinModalCancelar = cancelar;
    if (linkedinModalFecharBtn) {
      linkedinModalFecharBtn.textContent = cancelar ? 'Cancelar' : 'Fechar';
      linkedinModalFecharBtn.disabled = linkedinModalSending && !cancelar;
    }
  }

  function dismissLinkedinModal() {
    if (linkedinModalCancelar) linkedinModalCancelar();
    else if (!linkedinModalSending) closeLinkedinModal(true);
  }

  function openLinkedinModal(cert, originEl) {
    var helper = certHelper();
    if (!linkedinModal || !helper || !cert) return;
    linkedinModalCert = cert;
    linkedinModalPngBlob = null;
    if (linkedinModalPngUrl && w.URL && typeof w.URL.revokeObjectURL === 'function') {
      w.URL.revokeObjectURL(linkedinModalPngUrl);
      linkedinModalPngUrl = '';
    }
    linkedinModalFocusOrigin = originEl || d.activeElement;
    linkedinModalSending = false;
    setLinkedinModalEspera(null);
    if (linkedinModalConfirmBtn) linkedinModalConfirmBtn.disabled = true;
    if (linkedinPostTexto) linkedinPostTexto.value = helper.postSugeridoLinkedin(cert);
    updateLinkedinCounter();
    if (linkedinModalFallbackLink) {
      linkedinModalFallbackLink.setAttribute('href', helper.linkedinShareFallbackUrl(cert));
    }
    if (linkedinPreviewImg) linkedinPreviewImg.removeAttribute('src');
    setLinkedinModalStatus('Gerando prévia da imagem...', '');
    setHidden(linkedinModal, false);
    setBackgroundInert(true);
    if (linkedinPostTexto && typeof linkedinPostTexto.focus === 'function') linkedinPostTexto.focus();
    else if (linkedinModalBox && typeof linkedinModalBox.focus === 'function') linkedinModalBox.focus();

    helper.renderCertificadoPng(cert, d).then(function (blob) {
      if (!linkedinModal || linkedinModal.hidden || linkedinModalCert !== cert) return;
      linkedinModalPngBlob = blob;
      if (w.URL && typeof w.URL.createObjectURL === 'function' && linkedinPreviewImg) {
        linkedinModalPngUrl = w.URL.createObjectURL(blob);
        linkedinPreviewImg.setAttribute('src', linkedinModalPngUrl);
      }
      setLinkedinModalStatus('', '');
      if (linkedinModalConfirmBtn) linkedinModalConfirmBtn.disabled = false;
    }).catch(function () {
      if (!linkedinModal || linkedinModal.hidden || linkedinModalCert !== cert) return;
      setLinkedinModalStatus('Não foi possível gerar a imagem PNG agora. Use o compartilhamento comum.', 'err');
    });
  }

  function closeLinkedinModal(restoreFocus) {
    if (!linkedinModal || linkedinModal.hidden) return;
    setHidden(linkedinModal, true);
    setBackgroundInert(false);
    linkedinModalCert = null;
    linkedinModalPngBlob = null;
    linkedinModalSending = false;
    // Sair da conta com a janela do LinkedIn aberta encerra a espera: a autorização não pode servir à conta seguinte.
    var cancelar = linkedinModalCancelar;
    setLinkedinModalEspera(null);
    if (cancelar) cancelar();
    if (linkedinPostTexto) {
      linkedinPostTexto.value = '';
      linkedinPostTexto.readOnly = false;
    }
    if (linkedinModalFallbackLink) linkedinModalFallbackLink.setAttribute('href', LINKEDIN_SHARE_URL);
    if (linkedinModalPngUrl && w.URL && typeof w.URL.revokeObjectURL === 'function') {
      w.URL.revokeObjectURL(linkedinModalPngUrl);
      linkedinModalPngUrl = '';
    }
    if (linkedinPreviewImg) linkedinPreviewImg.removeAttribute('src');
    setLinkedinModalStatus('', '');
    var origin = linkedinModalFocusOrigin;
    linkedinModalFocusOrigin = null;
    if (restoreFocus && origin && typeof origin.focus === 'function' && d.contains(origin)) {
      origin.focus();
    }
  }

  function onSubmitLinkedinModal(e) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    var helper = certHelper();
    if (linkedinModalSending || !linkedinModalCert || !linkedinModalPngBlob || !helper || !gate || !gate.logged()) return;
    var texto = linkedinPostTexto ? String(linkedinPostTexto.value || '').trim() : '';
    if (!texto || texto.length > helper.TEXTO_MAX) {
      setLinkedinModalStatus('O texto deve ter entre 1 e 3.000 caracteres.', 'err');
      if (linkedinPostTexto && typeof linkedinPostTexto.focus === 'function') linkedinPostTexto.focus();
      return;
    }

    var seq = sessionSeq;
    var uid = loadedUid;
    var cert = linkedinModalCert;
    linkedinModalSending = true;
    // O post sai com o texto deste clique: editar durante a espera daria a impressão de ter mudado a publicação.
    if (linkedinPostTexto) linkedinPostTexto.readOnly = true;
    if (linkedinModalConfirmBtn) linkedinModalConfirmBtn.disabled = true;
    setLinkedinModalEspera(null);
    setLinkedinModalStatus('Abrindo a janela do LinkedIn...', '');

    helper.publicarNoLinkedin({
      cert: cert,
      texto: texto,
      pngBlob: linkedinModalPngBlob,
      conta: contaTela,
      idToken: function () { return gate.idToken(); },
      aoAguardar: function (cancelar) {
        setLinkedinModalEspera(cancelar);
        setLinkedinModalStatus('Autorize na janela do LinkedIn. Se você fechou a janela, clique em Cancelar e tente de novo.', '');
        if (linkedinModalFecharBtn) linkedinModalFecharBtn.focus();
      },
      aoEnviar: function () {
        if (seq !== sessionSeq || uid !== loadedUid) return;
        setLinkedinModalEspera(null);
        setLinkedinModalStatus('Enviando a publicação...', '');
        if (linkedinModalBox) linkedinModalBox.focus();
      }
    }).then(function (res) {
      if (seq !== sessionSeq || uid !== loadedUid) return;
      if (res && res.ok) {
        closeLinkedinModal(true);
        showToast('Certificado publicado no LinkedIn.');
        return;
      }
      if (res && res.motivo === 'conta_mudou') {
        aoMudarConta(uid);
        return;
      }
      setLinkedinModalStatus((res && res.erro) || 'Não foi possível publicar no LinkedIn. Use o compartilhamento comum.',
        res && res.motivo === 'cancelado' ? '' : 'err');
    }).finally(function () {
      if (seq === sessionSeq && uid === loadedUid) {
        linkedinModalSending = false;
        if (linkedinPostTexto) linkedinPostTexto.readOnly = false;
        setLinkedinModalEspera(null);
        if (linkedinModalConfirmBtn && linkedinModalPngBlob) linkedinModalConfirmBtn.disabled = false;
      }
    });
  }

  function clearCursoState() {
    cursos.forEach(function (curso) {
      curso.request++;
      curso.state = 'idle';
      curso.summary = null;
    });
    renderCursosProgress();
  }

  function loadCursos(uid) {
    if (!inicioPanel && !cursosPanel) return;
    cursos.forEach(function (curso) {
      if (curso.state === 'idle' || curso.state === 'error') loadCursoProgresso(curso, uid);
    });
  }

  async function loadCursoProgresso(curso, uid) {
    var req = ++curso.request;
    var seq = sessionSeq;
    function current() {
      return req === curso.request && seq === sessionSeq && uid === loadedUid && gate && gate.logged()
        && (typeof gate.uid !== 'function' || gate.uid() === uid);
    }
    curso.state = 'loading';
    curso.summary = null;
    renderCursosProgress();
    try {
      var token = await gate.idToken();
      if (!current()) return;
      if (!token) throw new Error('token');
      var res = await w.fetch(CURSO_PROGRESSO_URL + curso.slug, {
        method: 'GET', headers: { Authorization: 'Bearer ' + token }
      });
      var data = await parseJsonSafe(res);
      if (!current()) return;
      if (!res || !res.ok || !temConta(data) || !Array.isArray(data.aulas)) throw new Error('progresso');
      if (!conferirConta(data, uid)) return;
      curso.summary = summarizeCurso(curso, data);
      curso.state = 'loaded';
    } catch (_) {
      if (!current()) return;
      curso.state = 'error';
    }
    renderCursosProgress();
  }

  // ---- AI Intelligence Radar de hoje (/radar/rss.xml, #inicio) ----

  function sanitizeRadarLink(raw) {
    if (typeof raw !== 'string') return '/radar/';
    var s = raw.trim();
    if (!s || /[\u0000-\u001F\u007F\s]/.test(s) || s.indexOf('\\') >= 0) return '/radar/';
    if (s.indexOf('//') === 0) return '/radar/';
    if (s.indexOf('https://guifav.dev/radar/') !== 0 && s.indexOf('/radar/') !== 0) return '/radar/';
    if (typeof w.URL === 'function') {
      try {
        var u = new w.URL(s, 'https://guifav.dev');
        if (u.origin !== 'https://guifav.dev') return '/radar/';
        if (u.pathname.indexOf('/radar/') !== 0) return '/radar/';
        return s;
      } catch (e) {
        return '/radar/';
      }
    }
    if (s.indexOf('..') >= 0) return '/radar/';
    return s;
  }

  function parseFirstRadarItem(xmlText) {
    if (typeof xmlText !== 'string' || !xmlText.trim() || typeof w.DOMParser !== 'function') return null;
    var doc;
    try {
      doc = new w.DOMParser().parseFromString(xmlText, 'application/xml');
    } catch (e) {
      return null;
    }
    if (!doc || typeof doc.getElementsByTagName !== 'function') return null;
    var parseErrs = doc.getElementsByTagName('parsererror');
    if (parseErrs && parseErrs.length > 0) return null;
    var items = doc.getElementsByTagName('item');
    if (!items || items.length === 0) return null;
    var first = items[0];
    var fields = { title: '', pubDate: '', description: '', link: '' };
    var nodes = first.childNodes || first.children || [];
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      if (!node || (typeof node.nodeType === 'number' && node.nodeType !== 1)) continue;
      var rawName = String(node.nodeName || node.tagName || '');
      if (rawName.indexOf(':') >= 0) continue; // ignora elementos com namespace como content:encoded
      var name = rawName.toLowerCase();
      if (name === 'title' && !fields.title) fields.title = String(node.textContent || '').trim();
      else if (name === 'pubdate' && !fields.pubDate) fields.pubDate = String(node.textContent || '').trim();
      else if (name === 'description' && !fields.description) fields.description = String(node.textContent || '').trim();
      else if (name === 'link' && !fields.link) fields.link = String(node.textContent || '').trim();
    }
    if (!fields.title) return null;
    return {
      title: fields.title,
      dateLabel: formatLongDatePt(fields.pubDate),
      description: fields.description,
      link: sanitizeRadarLink(fields.link)
    };
  }

  function renderRadar() {
    if (!inicioPanel) return;
    setHidden(inicioRadarLoadingEl, radarState !== 'loading');
    setHidden(inicioRadarErrEl, radarState !== 'error');
    if (radarState === 'loaded' && radarItem && inicioRadarListEl) {
      clearChildren(inicioRadarListEl);
      var li = d.createElement('li');
      li.setAttribute('class', 'conta-row');

      var wrap = d.createElement('div');
      if (radarItem.dateLabel) {
        var dateDiv = d.createElement('div');
        dateDiv.setAttribute('class', 'conta-row-m');
        dateDiv.textContent = radarItem.dateLabel;
        wrap.appendChild(dateDiv);
      }
      var titleDiv = d.createElement('div');
      titleDiv.setAttribute('class', 'conta-row-t');
      var link = d.createElement('a');
      link.setAttribute('href', radarItem.link);
      link.textContent = radarItem.title;
      titleDiv.appendChild(link);
      wrap.appendChild(titleDiv);

      if (radarItem.description) {
        var descDiv = d.createElement('div');
        descDiv.setAttribute('class', 'conta-row-m');
        descDiv.textContent = radarItem.description;
        wrap.appendChild(descDiv);
      }

      li.appendChild(wrap);
      inicioRadarListEl.appendChild(li);
      setHidden(inicioRadarListEl, false);
    } else {
      clearChildren(inicioRadarListEl);
      setHidden(inicioRadarListEl, true);
    }
    syncEmailsUi();
  }

  function loadRadar() {
    if (!inicioPanel || radarState === 'loading' || radarState === 'loaded') return;
    var reqSeq = ++radarReqSeq;
    radarState = 'loading';
    renderRadar();
    if (typeof w.fetch !== 'function') {
      radarState = 'error';
      renderRadar();
      return;
    }
    w.fetch(RADAR_RSS_URL, { method: 'GET' })
      .then(function (res) {
        if (reqSeq !== radarReqSeq) return null;
        if (!res || !res.ok || typeof res.text !== 'function') return null;
        return res.text();
      })
      .then(function (xmlText) {
        if (reqSeq !== radarReqSeq) return;
        var parsed = parseFirstRadarItem(xmlText);
        if (!parsed) {
          radarState = 'error';
          renderRadar();
          return;
        }
        radarItem = parsed;
        radarState = 'loaded';
        renderRadar();
      })
      .catch(function () {
        if (reqSeq !== radarReqSeq) return;
        radarState = 'error';
        renderRadar();
      })
      .finally(function () {
        if (reqSeq === radarReqSeq && radarState === 'loading') {
          radarState = 'error';
          renderRadar();
        }
      });
  }

  // ---- Materiais por email (#materiais) ----

  function consentGrantedLocal() {
    try {
      var raw = w.localStorage ? w.localStorage.getItem('consent-v1') : null;
      var c = JSON.parse(raw || 'null');
      var age = c && typeof c.t === 'number' ? Date.now() - c.t : -1;
      return Boolean(c && c.v === 'granted' && age >= 0 && age < CONSENT_TTL_MS);
    } catch (e) {
      return false;
    }
  }

  function readGaIdsForRequest() {
    if (typeof w.guifavGaIds === 'function') {
      try {
        var res = w.guifavGaIds();
        if (res && typeof res === 'object') {
          var cid = typeof res.ga_cid === 'string' && CID_RE.test(res.ga_cid) ? res.ga_cid : '';
          var sid = cid && typeof res.ga_sid === 'string' && SID_RE.test(res.ga_sid) ? res.ga_sid : '';
          return { ga_cid: cid, ga_sid: sid };
        }
      } catch (e) { /* segue fallback */ }
    }
    if (!consentGrantedLocal()) return { ga_cid: '', ga_sid: '' };
    var cookie = typeof d.cookie === 'string' ? d.cookie : '';
    var mCid = cookie.match(/(?:^|;\s*)_ga=GA\d+\.\d+\.(\d{1,20}\.\d{1,20})(?:;|$)/);
    var gaCid = mCid ? mCid[1] : '';
    if (!gaCid) return { ga_cid: '', ga_sid: '' };
    var mSid2 = cookie.match(/(?:^|;\s*)_ga_K7Y87QNCX8=GS2\.\d+\.s(\d{1,20})(?:\$|;|$)/);
    var mSid1 = mSid2 ? null : cookie.match(/(?:^|;\s*)_ga_K7Y87QNCX8=GS1\.\d+\.(\d{1,20})(?:\.|;|$)/);
    var gaSid = mSid2 ? mSid2[1] : (mSid1 ? mSid1[1] : '');
    return { ga_cid: gaCid, ga_sid: gaSid };
  }

  function readOriginForRequest() {
    var o = null;
    if (w.guifavOrigin && typeof w.guifavOrigin.current === 'function') {
      try { o = w.guifavOrigin.current(); } catch (e) { o = null; }
    }
    if (!o) {
      try {
        var raw = sessionGet(ORIGIN_KEY);
        if (raw) o = JSON.parse(raw);
      } catch (e) { o = null; }
    }
    if (!o || typeof o !== 'object') return {};
    var out = {};
    var keys = ['canal', 'fonte', 'utm_source', 'utm_medium', 'utm_campaign', 'entrada'];
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (typeof o[k] === 'string' && o[k]) out[k] = o[k];
    }
    return out;
  }

  function renderMateriaisBadges() {
    for (var i = 0; i < MATERIAL_IDS.length; i++) {
      var id = MATERIAL_IDS[i];
      var badge = d.getElementById('mat-badge-' + id);
      if (!badge) continue;
      var iso = materiaisDownloads[id];
      var shortDate = typeof iso === 'string' ? formatShortDate(iso) : '';
      if (shortDate) {
        badge.textContent = ' \u00B7 baixado em ' + shortDate;
        badge.hidden = false;
      } else {
        badge.textContent = '';
        badge.hidden = true;
      }
    }
  }

  function clearMateriaisState() {
    materiaisReqSeq += 1;
    materiaisLoadedUid = null;
    materiaisLoading = false;
    materiaisState = 'idle';
    materiaisDownloads = {};
    materiaisBusy = {};
    materiaisSent = {};
    setHidden(materiaisErrEl, true);
    if (materiaisEmailEl) materiaisEmailEl.textContent = '';
    renderMateriaisBadges();
    for (var i = 0; i < MATERIAL_IDS.length; i++) {
      var id = MATERIAL_IDS[i];
      var btn = d.getElementById('mat-btn-' + id);
      var st = d.getElementById('mat-status-' + id);
      if (btn) {
        btn.hidden = false;
        btn.disabled = !isProfileTabsReady();
        btn.textContent = btn.getAttribute('data-label') || 'Receber link por email';
      }
      if (st) {
        st.hidden = true;
        st.textContent = '';
        st.removeAttribute('tabindex');
        st.setAttribute('class', 'conta-mat-status');
      }
    }
  }

  function loadMateriais(uid) {
    if (!materiaisPanel) return;
    var reqSeq = ++materiaisReqSeq;
    var seq = sessionSeq;
    materiaisLoading = true;
    materiaisState = 'loading';
    setHidden(materiaisErrEl, true);

    if (!gate || typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') {
      materiaisLoading = false;
      materiaisState = 'error';
      setHidden(materiaisErrEl, !isProfileTabsReady());
      return;
    }

    Promise.resolve(gate.idToken()).then(function (token) {
      if (reqSeq !== materiaisReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        materiaisState = 'error';
        setHidden(materiaisErrEl, !isProfileTabsReady());
        return;
      }
      return w.fetch(MATERIAIS_URL, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token }
      }).then(function (res) {
        if (reqSeq !== materiaisReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (reqSeq !== materiaisReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
          if (res && res.ok && data && data.downloads && typeof data.downloads === 'object') {
            materiaisDownloads = data.downloads;
            materiaisLoadedUid = uid;
            materiaisState = 'loaded';
            setHidden(materiaisErrEl, true);
            renderMateriaisBadges();
            return;
          }
          materiaisState = 'error';
          setHidden(materiaisErrEl, !isProfileTabsReady());
        });
      });
    }).catch(function () {
      if (reqSeq !== materiaisReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      materiaisState = 'error';
      setHidden(materiaisErrEl, !isProfileTabsReady());
    }).finally(function () {
      if (reqSeq === materiaisReqSeq && seq === sessionSeq) {
        materiaisLoading = false;
        if (materiaisState === 'loading') {
          materiaisState = 'error';
          setHidden(materiaisErrEl, !isProfileTabsReady());
        }
      }
    });
  }

  function sendMaterial(materialId, btnEl) {
    if (!isProfileTabsReady() || !materialId || !btnEl || materiaisBusy[materialId] || materiaisSent[materialId] || !gate || !gate.logged()) return;
    if (typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') return;

    var seq = sessionSeq;
    var uid = loadedUid;
    var op = { seq: seq, uid: uid };
    var statusEl = d.getElementById('mat-status-' + materialId);
    var defaultLabel = btnEl.getAttribute('data-label') || 'Receber link por email';
    var hadFocus = Boolean(btnEl && d.activeElement === btnEl);
    var restoreFocus = function () {
      var active = d.activeElement;
      if (hadFocus && (!active || active === d.body || active === btnEl) && typeof btnEl.focus === 'function') {
        btnEl.focus();
      }
    };
    materiaisBusy[materialId] = op;
    btnEl.disabled = true;
    btnEl.textContent = 'Enviando...';
    if (statusEl) {
      statusEl.hidden = true;
      statusEl.textContent = '';
      statusEl.removeAttribute('tabindex');
      statusEl.setAttribute('class', 'conta-mat-status');
    }

    Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        btnEl.disabled = !isProfileTabsReady();
        btnEl.textContent = defaultLabel;
        if (statusEl) {
          statusEl.setAttribute('class', 'conta-mat-status is-err');
          statusEl.textContent = 'Sua sessão expirou. Entre novamente.';
          statusEl.hidden = false;
        }
        restoreFocus();
        return;
      }
      var payload = readOriginForRequest();
      payload.material = materialId;
      var gaIds = readGaIdsForRequest();
      if (gaIds.ga_cid) payload.ga_cid = gaIds.ga_cid;
      if (gaIds.ga_sid) payload.ga_sid = gaIds.ga_sid;
      return enviarGravacao(MATERIAL_URL, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      }).then(function (res) {
        if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
          if (res && res.ok) {
            var loginAddr = (vinculosData && vinculosData.login) || '';
            var okMsg = (data && typeof data.mensagem === 'string' && data.mensagem)
              ? data.mensagem
              : ('Enviamos o link para ' + (loginAddr || 'seu email') + '. Ele vale por 7 dias.');
            var active = d.activeElement;
            var shouldFocusStatus = active === btnEl || (hadFocus && (!active || active === d.body));
            if (statusEl) {
              statusEl.setAttribute('tabindex', '-1');
              statusEl.setAttribute('class', 'conta-mat-status is-ok');
              statusEl.textContent = okMsg;
              statusEl.hidden = false;
              if (shouldFocusStatus && typeof statusEl.focus === 'function') statusEl.focus();
            }
            materiaisSent[materialId] = true;
            btnEl.disabled = true;
            btnEl.hidden = true;
            return;
          }
          btnEl.disabled = !isProfileTabsReady();
          btnEl.textContent = defaultLabel;
          var errMsg = (data && typeof data.erro === 'string' && data.erro)
            ? data.erro
            : (res && res.status === 401
              ? 'Sua sessão expirou. Entre novamente.'
              : (res && res.status === 429
                ? 'Muitas requisições. Tente novamente em instantes.'
                : 'Não foi possível enviar o link agora. Tente novamente em instantes.'));
          if (statusEl) {
            statusEl.setAttribute('class', 'conta-mat-status is-err');
            statusEl.textContent = errMsg;
            statusEl.hidden = false;
          }
          restoreFocus();
        });
      });
    }).catch(function () {
      if (seq !== sessionSeq || uid !== loadedUid) return;
      btnEl.disabled = !isProfileTabsReady();
      btnEl.textContent = defaultLabel;
      if (statusEl) {
        statusEl.setAttribute('class', 'conta-mat-status is-err');
        statusEl.textContent = 'Não foi possível enviar o link agora. Confira sua conexão e tente novamente.';
        statusEl.hidden = false;
      }
      restoreFocus();
    }).finally(function () {
      if (seq === sessionSeq && uid === loadedUid && materiaisBusy[materialId] === op) {
        delete materiaisBusy[materialId];
      }
    });
  }

  // ---- Preferências de email (#emails e interruptor rápido em #inicio) ----

  function syncSwitchEl(btn, checked, pending, disabled, busy) {
    if (!btn) return;
    btn.setAttribute('aria-checked', checked ? 'true' : 'false');
    btn.disabled = Boolean(disabled);
    btn.setAttribute('class', pending ? 'conta-sw is-pending' : 'conta-sw');
    if (busy) btn.setAttribute('aria-busy', 'true');
    else btn.removeAttribute('aria-busy');
  }

  function syncEmailsUi() {
    var hasData = emailsState === 'loaded' && emailsData !== null;
    var isBlocked = hasData && Boolean(emailsData.bloqueado);
    var isPending = !hasData;
    var canToggle = hasData && !isBlocked && !emailsMutOp;
    var isBusy = emailsState === 'loading' || Boolean(emailsMutOp);
    var radarOn = hasData && !isBlocked && Boolean(emailsData.radar);
    var eiOn = hasData && !isBlocked && Boolean(emailsData.expert_insights);
    var emailsTabBlockedByProfile = !isProfileTabsReady();
    var emailsPanelVisible = Boolean(emailsPanel && !emailsPanel.hidden);

    setHidden(emailsLoadingEl, emailsState !== 'loading' || (emailsTabBlockedByProfile && emailsPanelVisible));
    setHidden(emailsErrEl, emailsTabBlockedByProfile || emailsState !== 'error');
    if (emailsErrMsgEl && emailsErrorMsg) emailsErrMsgEl.textContent = emailsErrorMsg;
    setHidden(emailsBlockedEl, emailsTabBlockedByProfile || !isBlocked);
    setHidden(emailsListEl, emailsTabBlockedByProfile || !hasData);
    setHidden(emailsFootEl, emailsTabBlockedByProfile);

    syncSwitchEl(swRadarEl, radarOn, isPending, emailsTabBlockedByProfile || !canToggle, isBusy);
    syncSwitchEl(swEiEl, eiOn, isPending, emailsTabBlockedByProfile || !canToggle, isBusy);

    if (inicioRadarSwEl) {
      syncSwitchEl(inicioRadarSwEl, radarOn, isPending, !canToggle, isBusy);
      setHidden(inicioRadarSwEl, !hasData || isBlocked);
    }
    if (inicioRadarSwLabelEl) {
      if (emailsState === 'idle' || emailsState === 'loading') {
        inicioRadarSwLabelEl.setAttribute('role', 'status');
        inicioRadarSwLabelEl.textContent = 'Verificando email...';
      } else if (emailsState === 'error') {
        inicioRadarSwLabelEl.setAttribute('role', 'alert');
        inicioRadarSwLabelEl.textContent = 'Email indisponível';
      } else if (isBlocked) {
        inicioRadarSwLabelEl.setAttribute('role', 'status');
        inicioRadarSwLabelEl.textContent = 'Email bloqueado';
      } else {
        inicioRadarSwLabelEl.removeAttribute('role');
        inicioRadarSwLabelEl.textContent = 'Receber às 7h por email';
      }
    }
    if (inicioRadarSwRetryBtn) {
      inicioRadarSwRetryBtn.hidden = emailsState !== 'error';
    }
  }

  function isProfileTabsReady() {
    return Boolean(
      profileLoaded
      && currentProfile.email
      && vinculosState === 'loaded'
      && vinculosData
      && typeof vinculosData.login === 'string'
      && vinculosData.login
    );
  }

  function syncProfileDependentTabs() {
    var ready = isProfileTabsReady();
    var showErr = Boolean(
      (profileError && !profileLoaded)
      || (vinculosState === 'error' && !vinculosLoading)
    );

    // O cabeçalho mostra o email principal; quem entrou por um adicional também vê com qual entrou.
    var porAdicional = ready && vinculosData.login !== vinculosData.principal;
    if (loginEl) loginEl.textContent = porAdicional ? 'Você entrou com ' + vinculosData.login : '';
    setHidden(loginEl, !porAdicional);

    if (materiaisEmailEl) materiaisEmailEl.textContent = ready ? vinculosData.login : '';
    if (emailsEmailEl) emailsEmailEl.textContent = ready ? vinculosData.login : '';
    setHidden(materiaisIntroEl, !ready);
    setHidden(materiaisPerfilErrEl, !showErr);
    setHidden(materiaisErrEl, !ready || materiaisState !== 'error');

    for (var i = 0; i < MATERIAL_IDS.length; i++) {
      var id = MATERIAL_IDS[i];
      var btn = d.getElementById('mat-btn-' + id);
      if (!btn) continue;
      if (materiaisSent[id]) {
        btn.hidden = true;
        btn.disabled = true;
      } else if (materiaisBusy[id]) {
        btn.disabled = true;
      } else {
        btn.disabled = !ready;
      }
    }

    setHidden(emailsIntroEl, !ready);
    setHidden(emailsPerfilErrEl, !showErr);
    syncEmailsUi();
  }

  function clearEmailsState() {
    emailsReqSeq += 1;
    emailsLoadedUid = null;
    emailsLoading = false;
    emailsState = 'idle';
    emailsData = null;
    emailsDirty = false;
    emailsErrorMsg = '';
    emailsMutOp = null;
    if (emailsEmailEl) emailsEmailEl.textContent = '';
    syncEmailsUi();
  }

  function invalidateEmailsCache(msg) {
    emailsLoadedUid = null;
    emailsData = null;
    emailsState = 'error';
    emailsDirty = true;
    emailsErrorMsg = msg;
  }

  function loadEmails(uid) {
    if (!emailsPanel && !inicioPanel) return;
    var reqSeq = ++emailsReqSeq;
    var seq = sessionSeq;
    emailsLoading = true;
    emailsDirty = false;
    emailsState = 'loading';
    emailsErrorMsg = '';
    syncEmailsUi();

    if (!gate || typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') {
      emailsLoading = false;
      emailsData = null;
      emailsState = 'error';
      emailsErrorMsg = 'Não foi possível verificar suas preferências de email neste navegador.';
      syncEmailsUi();
      return;
    }

    Promise.resolve(gate.idToken()).then(function (token) {
      if (reqSeq !== emailsReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        emailsLoadedUid = null;
        emailsData = null;
        emailsState = 'error';
        emailsErrorMsg = 'Sua sessão expirou. Entre novamente.';
        syncEmailsUi();
        return;
      }
      return w.fetch(EMAILS_URL, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token }
      }).then(function (res) {
        if (reqSeq !== emailsReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (reqSeq !== emailsReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
          if (!res || !res.ok || !data || typeof data.expert_insights !== 'boolean' || typeof data.radar !== 'boolean') {
            emailsLoadedUid = null;
            emailsData = null;
            emailsState = 'error';
            emailsErrorMsg = (data && typeof data.erro === 'string' && data.erro)
              ? data.erro
              : (res && res.status === 401
                ? 'Sua sessão expirou. Entre novamente.'
                : 'Não foi possível verificar suas preferências de email agora.');
            syncEmailsUi();
            return;
          }
          emailsData = {
            expert_insights: Boolean(data.expert_insights),
            radar: Boolean(data.radar),
            bloqueado: Boolean(data.bloqueado)
          };
          emailsLoadedUid = uid;
          emailsDirty = false;
          emailsState = 'loaded';
          emailsErrorMsg = '';
          syncEmailsUi();
        });
      });
    }).catch(function () {
      if (reqSeq !== emailsReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      emailsLoadedUid = null;
      emailsData = null;
      emailsState = 'error';
      emailsErrorMsg = 'Não foi possível verificar suas preferências de email agora. Confira sua conexão e tente novamente.';
      syncEmailsUi();
    }).finally(function () {
      if (reqSeq === emailsReqSeq && seq === sessionSeq) {
        emailsLoading = false;
        if (emailsState === 'loading') {
          emailsLoadedUid = null;
          emailsData = null;
          emailsState = 'error';
          emailsErrorMsg = 'Não foi possível verificar suas preferências de email agora.';
          syncEmailsUi();
        }
      }
    });
  }

  function toggleEmail(lista, triggerBtn) {
    if ((triggerBtn === swRadarEl || triggerBtn === swEiEl) && !isProfileTabsReady()) return;
    if (emailsMutOp || emailsState !== 'loaded' || !emailsData || emailsData.bloqueado || !gate || !gate.logged()) return;
    if (typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') return;

    var seq = sessionSeq;
    var uid = loadedUid;
    var op = { seq: seq, uid: uid };
    var nextAtivo = lista === 'radar' ? !emailsData.radar : !emailsData.expert_insights;
    var hadFocus = Boolean(triggerBtn && d.activeElement === triggerBtn);
    emailsMutOp = op;
    syncEmailsUi();

    var payload = readOriginForRequest();
    payload.lista = lista;
    payload.ativo = nextAtivo;

    Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        showToast('Sua sessão expirou. Entre novamente.');
        return;
      }
      return enviarGravacao(EMAILS_URL, {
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
          if (res && res.ok && data && typeof data.expert_insights === 'boolean' && typeof data.radar === 'boolean') {
            emailsData = {
              expert_insights: Boolean(data.expert_insights),
              radar: Boolean(data.radar),
              bloqueado: false
            };
            emailsDirty = false;
            if (lista === 'radar') {
              if (nextAtivo) {
                showToast(data.expert_insights_ligado_junto ? 'Radar ligado. Expert Insights também.' : 'Radar ligado.');
              } else {
                showToast('Radar desligado.');
              }
            } else {
              showToast(nextAtivo ? 'Expert Insights ligado.' : 'Expert Insights desligado.');
            }
            return;
          }
          if (res && res.status === 403 && data && data.bloqueado === true) {
            emailsData = { expert_insights: false, radar: false, bloqueado: true };
            showToast(
              (typeof data.erro === 'string' && data.erro)
                ? data.erro
                : 'Este email está bloqueado para envios no momento. Se quiser reativar, escreva para contact@guifav.dev.'
            );
            return;
          }
          var errMsg = (data && typeof data.erro === 'string' && data.erro)
            ? data.erro
            : (res && res.status === 401
              ? 'Sua sessão expirou. Entre novamente.'
              : (res && res.status === 429
                ? 'Muitas requisições. Tente novamente em instantes.'
                : 'Não foi possível atualizar sua preferência agora. Tente novamente em instantes.'));
          var isDeterministicClientErr = Boolean(
            res && (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 429)
          );
          if (!isDeterministicClientErr) {
            invalidateEmailsCache(errMsg);
          }
          showToast(errMsg);
        });
      });
    }).catch(function () {
      if (seq !== sessionSeq || uid !== loadedUid) return;
      var netMsg = 'Não foi possível atualizar sua preferência agora. Confira sua conexão e tente novamente.';
      invalidateEmailsCache(netMsg);
      showToast(netMsg);
    }).finally(function () {
      if (seq === sessionSeq && uid === loadedUid && emailsMutOp === op) {
        emailsMutOp = null;
      }
      if (seq === sessionSeq && uid === loadedUid && gate && gate.logged()) {
        syncEmailsUi();
        if (hadFocus) {
          var active = d.activeElement;
          var lostFocus = !active || active === d.body || active === triggerBtn;
          if (lostFocus) {
            if (triggerBtn && !triggerBtn.hidden && !triggerBtn.disabled && typeof triggerBtn.focus === 'function') {
              triggerBtn.focus();
            } else if (emailsState === 'error') {
              var retryTarget = triggerBtn === inicioRadarSwEl ? inicioRadarSwRetryBtn : emailsReloadBtn;
              if (retryTarget && !retryTarget.hidden && typeof retryTarget.focus === 'function') {
                retryTarget.focus();
              }
            }
          }
        }
      }
    });
  }

  // ---- Limpeza de estado pessoal ----

  function clearSalvosState() {
    salvosReqSeq += 1;
    salvosLoadedUid = null;
    salvosLoading = false;
    salvosState = 'idle';
    salvosItems = [];
    salvosBusy = {};
    clearChildren(salvosListEl);
    clearChildren(inicioSalvosListEl);
    if (salvosSearchEl) salvosSearchEl.value = '';
    if (salvosTopicEl) salvosTopicEl.value = '';
    if (salvosStatusEl) salvosStatusEl.value = '';
    setHidden(salvosErrEl, true);
    setHidden(salvosLoadingEl, true);
    setHidden(salvosFiltersEl, true);
    setHidden(salvosListEl, true);
    setHidden(salvosEmptyFilterEl, true);
    setHidden(salvosEmptyEl, true);
    setHidden(inicioSalvosLoadingEl, true);
    setHidden(inicioSalvosListEl, true);
    setHidden(inicioSalvosEmptyEl, true);
    setHidden(inicioSalvosErrEl, true);
  }

  function formatEmailListPt(emails) {
    if (!emails || emails.length === 0) return '';
    if (emails.length === 1) return emails[0];
    if (emails.length === 2) return emails[0] + ' e ' + emails[1];
    return emails.slice(0, -1).join(', ') + ' e ' + emails[emails.length - 1];
  }

  function syncLgpdModalEmails() {
    var emails = [];
    var seen = {};
    var add = function (raw) {
      if (typeof raw !== 'string') return;
      var s = raw.trim();
      if (!s || seen[s]) return;
      seen[s] = true;
      emails.push(s);
    };
    if (vinculosState === 'loaded' && vinculosData && vinculosData.principal) {
      add(vinculosData.principal);
      for (var i = 0; i < vinculosData.adicionais.length; i++) {
        add(vinculosData.adicionais[i].email);
      }
    }
    if (lgpdModalEmail) lgpdModalEmail.textContent = formatEmailListPt(emails);
    if (lgpdModalListas) lgpdModalListas.textContent = emails.length > 1 ? 'esses emails' : 'o email';
  }

  function syncLgpdModalState() {
    syncLgpdModalEmails();
    var ready = Boolean(vinculosState === 'loaded' && vinculosData && vinculosData.principal);
    if (lgpdConfirmBtn && !sendingLgpd) lgpdConfirmBtn.disabled = !ready;
    if (!lgpdModal || lgpdModal.hidden || sendingLgpd) return;
    if (ready) {
      setModalStatus('');
    } else if (vinculosLoading || vinculosState === 'loading') {
      setModalStatus('Carregando todos os emails da conta...');
    } else {
      setModalStatus('Não foi possível carregar todos os emails da conta para confirmar a remoção. Feche este aviso, clique em Tentar novamente na seção Emails da conta e tente outra vez.');
    }
  }

  function setVinculosFormStatus(msg, kind) {
    if (!vinculosStatusEl) return;
    vinculosStatusEl.textContent = msg || '';
    vinculosStatusEl.setAttribute('class', 'conta-status' + (kind ? ' is-' + kind : ''));
    vinculosStatusEl.hidden = !msg;
  }

  function setVinculoModalStatus(msg) {
    if (!vinculoModalStatus) return;
    vinculoModalStatus.textContent = msg || '';
    vinculoModalStatus.hidden = !msg;
  }

  function clearVinculosState() {
    vinculosReqSeq += 1;
    vinculosLoadedUid = null;
    vinculosLoading = false;
    vinculosState = 'idle';
    vinculosData = null;
    vinculosErrorMsg = '';
    vinculosAdding = false;
    vinculosRemoving = false;
    vinculoRemoveTarget = '';
    vinculoLastFocus = null;
    clearChildren(vinculosListEl);
    if (materiaisEmailEl) materiaisEmailEl.textContent = '';
    if (emailsEmailEl) emailsEmailEl.textContent = '';
    if (vinculosErrMsgEl) vinculosErrMsgEl.textContent = '';
    if (vinculoModalEmail) vinculoModalEmail.textContent = '';
    if (vinculoModalEmail2) vinculoModalEmail2.textContent = '';
    if (vinculoModalPrincipal) vinculoModalPrincipal.textContent = '';
    if (vinculosInput) vinculosInput.value = '';
    if (vinculosAddBtn) {
      vinculosAddBtn.disabled = false;
      vinculosAddBtn.textContent = 'Adicionar email';
    }
    setVinculosFormStatus('', '');
    setVinculoModalStatus('');
    setHidden(vinculosLoadingEl, true);
    setHidden(vinculosErrEl, true);
    setHidden(vinculosListEl, true);
    setHidden(vinculosFormEl, true);
    setHidden(vinculosLimiteEl, true);
  }

  function buildVinculoRow(email, metaParts, canRemove) {
    var li = d.createElement('li');
    li.setAttribute('class', 'conta-row');
    li.setAttribute('data-vinculo-email', email);

    var left = d.createElement('div');
    var titleDiv = d.createElement('div');
    titleDiv.setAttribute('class', 'conta-row-t');
    titleDiv.textContent = email;
    left.appendChild(titleDiv);

    if (metaParts.length > 0) {
      var metaDiv = d.createElement('div');
      metaDiv.setAttribute('class', 'conta-row-m');
      metaDiv.textContent = metaParts.join(' \u00B7 ');
      left.appendChild(metaDiv);
    }

    li.appendChild(left);

    if (canRemove) {
      var act = d.createElement('div');
      act.setAttribute('class', 'conta-row-act');
      var remBtn = d.createElement('button');
      remBtn.setAttribute('type', 'button');
      remBtn.setAttribute('class', 'conta-lnk sub');
      remBtn.setAttribute('data-action', 'remover-vinculo');
      remBtn.textContent = 'Remover';
      remBtn.disabled = vinculosRemoving;
      remBtn.addEventListener('click', function () {
        openVinculoModal(email, remBtn);
      });
      act.appendChild(remBtn);
      li.appendChild(act);
    }

    return li;
  }

  function renderVinculos() {
    if (!vinculosListEl) return;
    setHidden(vinculosLoadingEl, vinculosState !== 'loading');
    setHidden(vinculosErrEl, vinculosState !== 'error');
    if (vinculosErrMsgEl && vinculosErrorMsg) vinculosErrMsgEl.textContent = vinculosErrorMsg;

    if (vinculosState !== 'loaded' || !vinculosData) {
      clearChildren(vinculosListEl);
      setHidden(vinculosListEl, true);
      setHidden(vinculosFormEl, true);
      setHidden(vinculosLimiteEl, true);
      return;
    }

    clearChildren(vinculosListEl);
    var pMeta = ['Principal'];
    if (vinculosData.login === vinculosData.principal) pMeta.push('sessão atual');
    vinculosListEl.appendChild(buildVinculoRow(vinculosData.principal, pMeta, false));

    for (var i = 0; i < vinculosData.adicionais.length; i++) {
      var item = vinculosData.adicionais[i];
      var aMeta = ['Adicional'];
      if (item.email === vinculosData.login) aMeta.push('sessão atual');
      var shortDate = formatShortDate(item.confirmado_em);
      if (shortDate) aMeta.push('unido em ' + shortDate);
      vinculosListEl.appendChild(buildVinculoRow(item.email, aMeta, true));
    }

    setHidden(vinculosListEl, false);
    var atLimit = vinculosData.adicionais.length >= VINCULO_MAX_ADICIONAIS;
    setHidden(vinculosFormEl, atLimit);
    setHidden(vinculosLimiteEl, !atLimit);
  }

  function loadVinculos(uid) {
    var reqSeq = ++vinculosReqSeq;
    var seq = sessionSeq;
    vinculosLoading = true;
    vinculosState = 'loading';
    vinculosErrorMsg = '';
    vinculosData = null;
    if (materiaisEmailEl) materiaisEmailEl.textContent = '';
    if (emailsEmailEl) emailsEmailEl.textContent = '';
    syncLgpdModalState();
    renderVinculos();
    syncProfileDependentTabs();

    if (!gate || typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') {
      vinculosLoading = false;
      vinculosState = 'error';
      vinculosErrorMsg = 'Não foi possível carregar os emails da conta neste navegador.';
      syncLgpdModalState();
      renderVinculos();
      syncProfileDependentTabs();
      return Promise.resolve();
    }

    return Promise.resolve(gate.idToken()).then(function (token) {
      if (reqSeq !== vinculosReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        vinculosLoading = false;
        vinculosState = 'error';
        vinculosErrorMsg = 'Sua sessão expirou. Entre novamente.';
        syncLgpdModalState();
        renderVinculos();
        syncProfileDependentTabs();
        return;
      }
      return w.fetch(VINCULOS_URL, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token }
      }).then(function (res) {
        if (reqSeq !== vinculosReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (reqSeq !== vinculosReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
          var valid = Boolean(
            res
            && res.ok
            && temConta(data)
            && typeof data.principal === 'string'
            && data.principal.trim()
            && typeof data.login === 'string'
            && data.login.trim()
            && Array.isArray(data.adicionais)
          );
          if (!valid) {
            vinculosLoadedUid = null;
            vinculosData = null;
            vinculosLoading = false;
            vinculosState = 'error';
            vinculosErrorMsg = (data && typeof data.erro === 'string' && data.erro)
              ? data.erro
              : (res && res.status === 401
                ? 'Sua sessão expirou. Entre novamente.'
                : 'Não foi possível carregar os emails da conta agora.');
            syncLgpdModalState();
            renderVinculos();
            syncProfileDependentTabs();
            return;
          }
          if (!conferirConta(data, uid)) return;
          var adicionais = [];
          for (var i = 0; i < data.adicionais.length; i++) {
            var it = data.adicionais[i];
            if (it && typeof it.email === 'string' && it.email.trim()) {
              adicionais.push({
                email: it.email.trim(),
                confirmado_em: typeof it.confirmado_em === 'string' ? it.confirmado_em : ''
              });
            }
          }
          vinculosData = {
            principal: data.principal.trim(),
            login: data.login.trim(),
            adicionais: adicionais
          };
          vinculosLoadedUid = uid;
          vinculosLoading = false;
          vinculosState = 'loaded';
          vinculosErrorMsg = '';
          syncLgpdModalState();
          renderVinculos();
          syncProfileDependentTabs();
          if (profileLoaded && loggedEl && !loggedEl.hidden) {
            var tab = currentHashTab();
            if (tab === 'materiais' && isProfileTabsReady() && materiaisLoadedUid !== loadedUid && !materiaisLoading) {
              loadMateriais(loadedUid);
            } else if (tab === 'emails' && isProfileTabsReady() && emailsLoadedUid !== loadedUid && !emailsLoading && (emailsState === 'idle' || emailsDirty)) {
              loadEmails(loadedUid);
            }
          }
        });
      });
    }).catch(function () {
      if (reqSeq !== vinculosReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      vinculosLoadedUid = null;
      vinculosData = null;
      vinculosLoading = false;
      vinculosState = 'error';
      vinculosErrorMsg = 'Não foi possível carregar os emails da conta agora. Confira sua conexão e tente novamente.';
      syncLgpdModalState();
      renderVinculos();
      syncProfileDependentTabs();
    }).finally(function () {
      if (reqSeq === vinculosReqSeq && seq === sessionSeq) {
        vinculosLoading = false;
        if (vinculosState === 'loading' && uid === loadedUid && gate && gate.logged()) {
          vinculosLoadedUid = null;
          vinculosData = null;
          vinculosState = 'error';
          vinculosErrorMsg = 'Não foi possível carregar os emails da conta agora.';
          syncLgpdModalState();
          renderVinculos();
          syncProfileDependentTabs();
        }
      }
    });
  }

  function clearPersonalData() {
    contaTela = '';
    currentProfile = { email: '', name: '', role: '', company: '', company_website: '' };
    if (greetingEl) greetingEl.textContent = 'Minha conta';
    if (emailEl) emailEl.textContent = '';
    if (lgpdModalEmail) lgpdModalEmail.textContent = '';
    if (lgpdModalListas) lgpdModalListas.textContent = 'o email';
    if (nameInput) nameInput.value = '';
    if (roleInput) roleInput.value = '';
    if (companyInput) companyInput.value = '';
    if (siteInput) siteInput.value = '';
    if (emailInput) emailInput.value = '';
    setSaveStatus('', '');
    setModalStatus('');
    setHidden(loadErrEl, true);
    setHidden(inicioPerfilNotaEl, true);
    clearVinculosState();
    clearSalvosState();
    clearCursoState();
    clearCertState();
    clearMateriaisState();
    clearEmailsState();
    syncProfileDependentTabs();
    hideToast();
  }

  function setBackgroundInert(on) {
    if (!pageEl) return;
    pageEl.inert = Boolean(on);
    if (on) pageEl.setAttribute('aria-hidden', 'true');
    else pageEl.removeAttribute('aria-hidden');
  }

  function activeModal() {
    if (lgpdModal && !lgpdModal.hidden) return lgpdModal;
    if (vinculoModal && !vinculoModal.hidden) return vinculoModal;
    return null;
  }

  // Mantém o Tab dentro da janela aberta. `itens` vem na ordem em que aparecem na tela.
  function trapTab(e, box, itens) {
    var focusables = itens.filter(function (el) { return el && !el.disabled; });
    var active = d.activeElement;
    var alvo = null;
    if (focusables.length === 0) alvo = box;
    else if (focusables.length === 1) alvo = focusables[0];
    else if (focusables.indexOf(active) < 0) alvo = e.shiftKey ? focusables[focusables.length - 1] : focusables[0];
    else if (e.shiftKey && active === focusables[0]) alvo = focusables[focusables.length - 1];
    else if (!e.shiftKey && active === focusables[focusables.length - 1]) alvo = focusables[0];
    else return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    if (alvo && typeof alvo.focus === 'function') alvo.focus();
  }

  function closeModal(restoreFocus) {
    if (sendingLgpd) return;
    if (lgpdModal && !lgpdModal.hidden) {
      lgpdModal.hidden = true;
      lgpdModal.removeAttribute('aria-busy');
      if (!activeModal()) setBackgroundInert(false);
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
    if (!lgpdModal || !gate || !gate.logged() || activeModal()) return;
    lastFocus = d.activeElement || lgpdOpenBtn;
    lgpdModal.removeAttribute('aria-busy');
    if (lgpdCancelBtn) lgpdCancelBtn.disabled = false;
    lgpdModal.hidden = false;
    setBackgroundInert(true);
    if (loadedUid) {
      loadVinculos(loadedUid);
    } else {
      syncLgpdModalState();
    }
    if (lgpdCancelBtn && typeof lgpdCancelBtn.focus === 'function') lgpdCancelBtn.focus();
    else if (lgpdModalBox && typeof lgpdModalBox.focus === 'function') lgpdModalBox.focus();
  }

  function closeVinculoModal(restoreFocus) {
    if (vinculosRemoving) return;
    if (vinculoModal && !vinculoModal.hidden) {
      vinculoModal.hidden = true;
      vinculoModal.removeAttribute('aria-busy');
      if (vinculoConfirmBtn) vinculoConfirmBtn.disabled = false;
      if (vinculoCancelBtn) vinculoCancelBtn.disabled = false;
      if (!activeModal()) setBackgroundInert(false);
      setVinculoModalStatus('');
      vinculoRemoveTarget = '';
      if (vinculoModalEmail) vinculoModalEmail.textContent = '';
      if (vinculoModalEmail2) vinculoModalEmail2.textContent = '';
      if (vinculoModalPrincipal) vinculoModalPrincipal.textContent = '';
      if (restoreFocus !== false) {
        var target = vinculoLastFocus;
        vinculoLastFocus = null;
        var connected = Boolean(
          target
          && typeof target.focus === 'function'
          && (typeof target.isConnected === 'boolean'
            ? target.isConnected
            : Boolean(vinculosListEl && typeof vinculosListEl.contains === 'function' && vinculosListEl.contains(target)))
        );
        if (connected) {
          target.focus();
        } else if (vinculosInput && vinculosFormEl && !vinculosFormEl.hidden && typeof vinculosInput.focus === 'function') {
          vinculosInput.focus();
        } else if (nameInput && typeof nameInput.focus === 'function') {
          nameInput.focus();
        }
      } else {
        vinculoLastFocus = null;
      }
    }
  }

  function openVinculoModal(email, triggerBtn) {
    if (!vinculoModal || !gate || !gate.logged() || !email || vinculosRemoving || activeModal()) return;
    vinculoRemoveTarget = email;
    vinculoLastFocus = triggerBtn || d.activeElement || vinculosListEl;
    if (vinculoModalEmail) vinculoModalEmail.textContent = email;
    if (vinculoModalEmail2) vinculoModalEmail2.textContent = email;
    if (vinculoModalPrincipal) {
      vinculoModalPrincipal.textContent = (vinculosData && vinculosData.principal) || currentProfile.email || '';
    }
    setVinculoModalStatus('');
    vinculoModal.removeAttribute('aria-busy');
    if (vinculoConfirmBtn) vinculoConfirmBtn.disabled = false;
    if (vinculoCancelBtn) vinculoCancelBtn.disabled = false;
    vinculoModal.hidden = false;
    setBackgroundInert(true);
    if (vinculoCancelBtn && typeof vinculoCancelBtn.focus === 'function') vinculoCancelBtn.focus();
    else if (vinculoModalBox && typeof vinculoModalBox.focus === 'function') vinculoModalBox.focus();
  }

  function showOutState() {
    sessionSeq += 1;
    profileReqSeq += 1;
    loadedUid = null;
    profileLoaded = false;
    profileLoading = false;
    profileError = false;
    saving = false;
    sendingLgpd = false;
    vinculosRemoving = false;
    closeModal(false);
    closeVinculoModal(false);
    clearPersonalData();
    if (saveBtn) saveBtn.disabled = true;
    if (enterBtn) enterBtn.disabled = false;
    setHidden(loadingEl, true);
    setHidden(loggedEl, true);
    setHidden(outEl, false);
  }

  // ---- Artigos salvos (#salvos e bloco recente em #inicio) ----

  function normalizeSearch(s) {
    var str = String(s || '').trim().toLowerCase();
    if (typeof str.normalize === 'function') {
      try {
        str = str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      } catch (e) { /* ignora */ }
    }
    return str;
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
      if (ta !== tb) return tb < ta ? -1 : 1;
      var sa = String(a.slug || '');
      var sb = String(b.slug || '');
      return sa < sb ? -1 : (sa > sb ? 1 : 0);
    });
  }

  function buildRecentSavedRow(item) {
    var cat = (catalogoMap && catalogoMap[item.slug]) || null;
    var title = (cat && typeof cat.titulo === 'string' && cat.titulo) ? cat.titulo : fallbackTitle(item.slug);
    var href = (cat && typeof cat.caminho === 'string' && cat.caminho.indexOf('/blog/') === 0)
      ? cat.caminho
      : '/blog/' + encodeURIComponent(item.slug) + '/';
    var temas = itemTopics(cat);
    var metaParts = [];
    if (temas.length > 0) metaParts.push(TOPIC_LABELS[temas[0]]);
    if (cat && typeof cat.leituraMin === 'number' && cat.leituraMin > 0) metaParts.push(cat.leituraMin + ' min');

    var li = d.createElement('li');
    li.setAttribute('class', 'conta-row');
    li.setAttribute('data-slug', item.slug);

    var wrap = d.createElement('div');
    var titleDiv = d.createElement('div');
    titleDiv.setAttribute('class', 'conta-row-t');
    var link = d.createElement('a');
    link.setAttribute('href', href);
    link.textContent = title;
    titleDiv.appendChild(link);
    wrap.appendChild(titleDiv);

    if (metaParts.length > 0) {
      var metaDiv = d.createElement('div');
      metaDiv.setAttribute('class', 'conta-row-m');
      metaDiv.textContent = metaParts.join(' \u00B7 ');
      wrap.appendChild(metaDiv);
    }

    li.appendChild(wrap);
    return li;
  }

  function renderInicioSalvos() {
    if (!inicioPanel) return;
    setHidden(inicioSalvosLoadingEl, salvosState !== 'loading');
    setHidden(inicioSalvosErrEl, salvosState !== 'error');
    if (salvosState !== 'loaded') {
      clearChildren(inicioSalvosListEl);
      setHidden(inicioSalvosListEl, true);
      setHidden(inicioSalvosEmptyEl, true);
      return;
    }
    if (salvosItems.length === 0) {
      clearChildren(inicioSalvosListEl);
      setHidden(inicioSalvosListEl, true);
      setHidden(inicioSalvosEmptyEl, false);
      return;
    }
    setHidden(inicioSalvosEmptyEl, true);
    clearChildren(inicioSalvosListEl);
    var max = salvosItems.length < 3 ? salvosItems.length : 3;
    for (var i = 0; i < max; i++) {
      inicioSalvosListEl.appendChild(buildRecentSavedRow(salvosItems[i]));
    }
    setHidden(inicioSalvosListEl, false);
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
    renderInicioSalvos();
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
    salvosState = 'error';
    renderInicioSalvos();
    if (salvosErrMsgEl) salvosErrMsgEl.textContent = msg;
    setHidden(salvosLoadingEl, true);
    setHidden(salvosFiltersEl, true);
    setHidden(salvosListEl, true);
    setHidden(salvosEmptyFilterEl, true);
    setHidden(salvosEmptyEl, true);
    setHidden(salvosErrEl, false);
  }

  function loadSalvos(uid) {
    if (!salvosPanel && !inicioPanel) return;
    var reqSeq = ++salvosReqSeq;
    var seq = sessionSeq;
    salvosLoading = true;
    salvosState = 'loading';
    renderInicioSalvos();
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
        showSalvosError('Sua sessão expirou. Entre novamente.');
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
          if (!res || !res.ok || !temConta(data) || !Array.isArray(data.salvos)) {
            var errMsg = (data && typeof data.erro === 'string' && data.erro)
              ? data.erro
              : (res && res.status === 401
                ? 'Sua sessão expirou. Entre novamente.'
                : 'Não foi possível carregar seus artigos salvos agora.');
            showSalvosError(errMsg);
            return;
          }
          if (!conferirConta(data, uid)) return;
          salvosItems = sortSalvos(data.salvos);
          salvosLoadedUid = uid;
          salvosLoading = false;
          salvosState = 'loaded';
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
        if (salvosState === 'loading') {
          salvosState = 'error';
          renderInicioSalvos();
        }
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
        showToast('Sua sessão expirou. Entre novamente.');
        return;
      }
      return enviarGravacao(SALVOS_URL, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ slug: item.slug, read: nextRead, only_existing: true })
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
          if (res && res.status === 404) {
            salvosItems = salvosItems.filter(function (x) { return x.slug !== item.slug; });
            showToast('Este artigo já havia sido removido dos salvos.');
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
        showToast('Sua sessão expirou. Entre novamente.');
        return;
      }
      var payload = { slug: removed.slug, read: Boolean(removed.read) };
      if (typeof removed.saved_at === 'string' && removed.saved_at) {
        payload.saved_at = removed.saved_at;
      }
      return enviarGravacao(SALVOS_URL, {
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
          if (res && res.ok) {
            var serverItem = (data && data.salvo) || null;
            var restored = {
              slug: (serverItem && serverItem.slug) || removed.slug,
              read: serverItem ? Boolean(serverItem.read) : Boolean(removed.read),
              saved_at: (serverItem && serverItem.saved_at) || removed.saved_at,
              updated_at: (serverItem && serverItem.updated_at) || removed.updated_at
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
        showToast('Sua sessão expirou. Entre novamente.');
        return;
      }
      return enviarGravacao(SALVOS_URL + '?slug=' + encodeURIComponent(item.slug), {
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
    profileLoading = false;
    profileError = true;
    if (saveBtn) saveBtn.disabled = true;
    if (loadErrMsgEl) loadErrMsgEl.textContent = msg;
    setHidden(loadErrEl, false);
    setHidden(inicioPerfilNotaEl, true);
    setHidden(loadingEl, true);
    setHidden(outEl, true);
    setHidden(loggedEl, false);
    syncProfileDependentTabs();
    showTab(currentHashTab());
  }

  function loadProfile(uid) {
    var reqSeq = ++profileReqSeq;
    var seq = sessionSeq;
    loadedUid = uid;
    profileLoaded = false;
    profileLoading = true;
    profileError = false;
    if (saveBtn) saveBtn.disabled = true;
    setHidden(loadErrEl, true);
    setSaveStatus('', '');
    updateGreeting('');
    syncProfileDependentTabs();

    if (!gate || typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') {
      showProfileError('Não foi possível carregar seu perfil neste navegador.');
      return;
    }

    Promise.resolve(gate.idToken()).then(function (token) {
      if (reqSeq !== profileReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        showProfileError('Sua sessão expirou. Entre novamente.');
        return;
      }
      return w.fetch(PERFIL_URL, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token }
      }).then(function (res) {
        if (reqSeq !== profileReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (reqSeq !== profileReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
          if (!res || !res.ok || !temConta(data) || typeof data.email !== 'string' || !data.email.trim()) {
            var errMsg = (data && typeof data.erro === 'string' && data.erro)
              ? data.erro
              : (res && res.status === 401
                ? 'Sua sessão expirou. Entre novamente.'
                : 'Não foi possível carregar seu perfil agora.');
            showProfileError(errMsg);
            return;
          }
          if (!conferirConta(data, uid)) return;
          currentProfile = {
            email: data.email.trim(),
            name: typeof data.name === 'string' ? data.name : '',
            role: typeof data.role === 'string' ? data.role : '',
            company: typeof data.company === 'string' ? data.company : '',
            company_website: typeof data.company_website === 'string' ? data.company_website : ''
          };
          if (emailEl) emailEl.textContent = currentProfile.email;
          if (emailInput) emailInput.value = currentProfile.email;
          syncLgpdModalEmails();
          var prefillName = '';
          if (data.updated_at === null && !currentProfile.name && gate && typeof gate.displayName === 'function') {
            var dn = gate.displayName();
            if (typeof dn === 'string') {
              var cleanDn = dn.replace(/[\u0000-\u001F\u007F]+/g, ' ').trim().replace(/\s+/g, ' ');
              if (cleanDn && cleanDn.indexOf('@') < 0) prefillName = cleanDn.slice(0, 200).trim();
            }
          }
          if (nameInput) nameInput.value = currentProfile.name || prefillName;
          if (roleInput) roleInput.value = currentProfile.role;
          if (companyInput) companyInput.value = currentProfile.company;
          if (siteInput) siteInput.value = currentProfile.company_website;
          updateGreeting(currentProfile.name);
          profileLoaded = true;
          profileLoading = false;
          profileError = false;
          if (saveBtn) saveBtn.disabled = false;
          setHidden(loadErrEl, true);
          setHidden(loadingEl, true);
          setHidden(outEl, true);
          setHidden(loggedEl, false);
          syncProfileDependentTabs();
          renderPerfilNota();
          showTab(currentHashTab());
        });
      });
    }).catch(function () {
      if (reqSeq !== profileReqSeq || seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      showProfileError('Não foi possível carregar seu perfil agora. Confira sua conexão e tente novamente.');
    }).finally(function () {
      if (reqSeq === profileReqSeq && seq === sessionSeq) {
        profileLoading = false;
        if (!profileLoaded && !profileError && uid === loadedUid && gate && gate.logged()) {
          showProfileError('Não foi possível carregar seu perfil agora.');
        }
      }
    });
  }

  function syncSession() {
    if (!gate || !gate.logged()) {
      showOutState();
      return;
    }
    setEnterStatus('');
    var uid = typeof gate.uid === 'function' ? gate.uid() : '__logged__';
    if (uid && uid === loadedUid) {
      if (profileLoaded) {
        setHidden(loadingEl, true);
        setHidden(outEl, true);
        setHidden(loggedEl, false);
        showTab(currentHashTab());
        return;
      }
      if (profileLoading) {
        return;
      }
    }
    if (uid !== loadedUid) {
      sessionSeq += 1;
      profileReqSeq += 1;
      loadedUid = uid;
      profileLoaded = false;
      profileLoading = false;
      profileError = false;
      saving = false;
      sendingLgpd = false;
      vinculosRemoving = false;
      closeModal(false);
      closeVinculoModal(false);
      clearPersonalData();
    }
    // Remoção do próprio login em andamento: quem relê a conta é o desfecho dela.
    if (vinculosRemoving) return;
    if (!profileLoaded && !profileLoading) loadProfile(uid);
    if (vinculosState !== 'loaded' && !vinculosLoading) loadVinculos(uid);
  }

  function vinculoErroMsg(data, status) {
    if (data && typeof data.erro === 'string' && data.erro) return data.erro;
    var code = data && typeof data.codigo === 'string' ? data.codigo : '';
    if (code === 'email_invalido') return 'Informe um endereço de email válido.';
    if (code === 'ja_na_conta') return 'Este email já faz parte desta conta.';
    if (code === 'limite') return 'Você já atingiu o limite de 3 emails adicionais.';
    if (code === 'muitos_pedidos') return 'Muitos pedidos nas últimas 24 horas. Aguarde antes de pedir outro.';
    if (code === 'envio') return 'Não foi possível enviar o email de confirmação agora. Tente novamente em instantes.';
    if (status === 401) return 'Sua sessão expirou. Entre novamente.';
    if (status === 429) return 'Muitas requisições. Tente novamente em instantes.';
    return 'Não foi possível enviar o pedido agora. Tente novamente em instantes.';
  }

  function onSubmitVinculo(e) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (vinculosAdding || vinculosState !== 'loaded' || !gate || !gate.logged()) return;
    if (typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') return;

    var rawEmail = vinculosInput ? String(vinculosInput.value || '').trim().toLowerCase() : '';
    if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(rawEmail)) {
      setVinculosFormStatus('Informe um endereço de email válido.', 'err');
      if (vinculosInput && typeof vinculosInput.focus === 'function') vinculosInput.focus();
      return;
    }

    var seq = sessionSeq;
    var uid = loadedUid;
    vinculosAdding = true;
    if (vinculosAddBtn) {
      vinculosAddBtn.disabled = true;
      vinculosAddBtn.textContent = 'Enviando...';
    }
    setVinculosFormStatus('Enviando pedido...', '');

    Promise.resolve(gate.idToken()).then(function (token) {
      if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        setVinculosFormStatus('Sua sessão expirou. Entre novamente.', 'err');
        return;
      }
      return enviarGravacao(VINCULOS_URL, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ email: rawEmail })
      }).then(function (res) {
        if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
          if (res && res.ok) {
            if (vinculosInput) vinculosInput.value = '';
            setVinculosFormStatus(
              'Se o endereço puder ser unido, enviamos um link de confirmação para ele. O link é de uso único e vale por 1 hora.',
              'ok'
            );
            return;
          }
          setVinculosFormStatus(vinculoErroMsg(data, res ? res.status : 0), 'err');
        });
      });
    }).catch(function () {
      if (seq !== sessionSeq || uid !== loadedUid) return;
      setVinculosFormStatus('Não foi possível enviar o pedido agora. Confira sua conexão e tente novamente.', 'err');
    }).finally(function () {
      if (seq !== sessionSeq || uid !== loadedUid) return;
      vinculosAdding = false;
      if (vinculosAddBtn) {
        vinculosAddBtn.disabled = false;
        vinculosAddBtn.textContent = 'Adicionar email';
      }
    });
  }

  // Gravações já enviadas e ainda sem resposta. Remover o próprio login troca a conta por trás da mesma sessão:
  // uma gravação que chegasse ao servidor depois da remoção cairia na conta recém-separada.
  function enviarGravacao(url, init) {
    var seq = sessionSeq;
    var uid = loadedUid;
    if (ROTAS_SEM_CONTA.indexOf(url) < 0) {
      init.headers['x-conta-esperada'] = contaTela;
    }
    var envio = Promise.resolve(w.fetch(url, init));
    var fim = function () {
      var i = gravacoesPendentes.indexOf(envio);
      if (i >= 0) gravacoesPendentes.splice(i, 1);
    };
    gravacoesPendentes.push(envio);
    envio.then(fim, fim);
    return envio.then(function (res) {
      if (!res || res.status !== 409) return res;
      return parseJsonSafe(res).then(function (data) {
        // A sessão muda aqui: quem pediu a gravação para sozinho, sem reenviar.
        if (data && data.codigo === 'conta_mudou' && seq === sessionSeq && uid === loadedUid) aoMudarConta(uid);
        return { ok: false, status: 409, json: function () { return Promise.resolve(data); } };
      });
    });
  }

  // O servidor recusou a gravação porque a conta deste login já não é a da tela.
  function aoMudarConta(uid) {
    var proprioLogin = vinculosRemoving && vinculosData && vinculoRemoveTarget === vinculosData.login;
    if (proprioLogin) {
      recarregarAposRemocao(uid, vinculoRemoveTarget, CONTA_MUDOU_MSG);
      return;
    }
    relerConta(uid);
    showToast(CONTA_MUDOU_MSG);
    var aba = typeof d.querySelector === 'function' ? d.querySelector('.conta-tabs a[aria-current="page"]') : null;
    if (aba && typeof aba.focus === 'function') aba.focus();
  }

  // true quando todas terminaram; false se alguma passou do prazo (aí a remoção não é enviada).
  function esperarGravacoes() {
    if (!gravacoesPendentes.length) return Promise.resolve(true);
    return new Promise(function (resolve) {
      var timer = setTimeout(function () { resolve(false); }, GRAVACAO_ESPERA_MS);
      var nada = function () {};
      Promise.all(gravacoesPendentes.map(function (p) { return p.then(nada, nada); })).then(function () {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  // Limpa a tela e relê perfil e vínculos da mesma sessão; "Salvar" só volta com o perfil confirmado.
  function relerConta(uid) {
    sessionSeq += 1;
    profileReqSeq += 1;
    profileLoaded = false;
    profileLoading = false;
    profileError = false;
    saving = false;
    sendingLgpd = false;
    vinculosRemoving = false;
    if (saveBtn) saveBtn.disabled = true;
    clearPersonalData();
    closeModal(true);
    closeVinculoModal(true);
    loadProfile(uid);
    return loadVinculos(uid);
  }

  // Depois de tentar remover o próprio login, só o servidor sabe qual é a conta atual: a remoção pode ter valido
  // mesmo sem resposta.
  function recarregarAposRemocao(uid, targetEmail, errMsg) {
    var okMsg = 'Email removido. Você está agora na conta separada de ' + targetEmail + ', sem os dados unidos.';
    var releitura = relerConta(uid);
    var seq = sessionSeq;
    if (!errMsg) showToast(okMsg);
    releitura.then(function () {
      if (!errMsg || seq !== sessionSeq || uid !== loadedUid) return;
      if (vinculosState === 'loaded' && vinculosData && vinculosData.principal === targetEmail) showToast(okMsg);
      else if (vinculosState === 'loaded' && vinculosFormEl && !vinculosFormEl.hidden) setVinculosFormStatus(errMsg, 'err');
      else showToast(errMsg);
    });
  }

  function onConfirmVinculoRemover() {
    if (vinculosRemoving || !vinculoRemoveTarget || !gate || !gate.logged()) return;
    if (typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') return;

    var targetEmail = vinculoRemoveTarget;
    var proprioLogin = Boolean(vinculosData && targetEmail === vinculosData.login);
    if (proprioLogin) {
      // Invalida já as gravações que ainda esperam o token e fecha o "Salvar" até a conta ser relida.
      sessionSeq += 1;
      profileReqSeq += 1;
      profileLoaded = false;
      if (saveBtn) saveBtn.disabled = true;
    }
    var seq = sessionSeq;
    var uid = loadedUid;
    var falhar = function (msg) {
      if (proprioLogin) recarregarAposRemocao(uid, targetEmail, msg);
      else setVinculoModalStatus(msg);
    };
    vinculosRemoving = true;
    if (vinculoModal) vinculoModal.setAttribute('aria-busy', 'true');
    if (vinculoConfirmBtn) vinculoConfirmBtn.disabled = true;
    if (vinculoCancelBtn) vinculoCancelBtn.disabled = true;
    if (vinculoModalBox && typeof vinculoModalBox.focus === 'function') vinculoModalBox.focus();
    setVinculoModalStatus('');

    Promise.resolve(proprioLogin ? esperarGravacoes() : true).then(function (livre) {
      if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!livre) throw new Error('gravação pendente');
      return gate.idToken();
    }).then(function (token) {
      if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
      if (!token) {
        falhar('Sua sessão expirou. Entre novamente.');
        return;
      }
      return enviarGravacao(VINCULOS_URL, {
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ email: targetEmail })
      }).then(function (res) {
        if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
        return parseJsonSafe(res).then(function (data) {
          if (seq !== sessionSeq || uid !== loadedUid || !gate || !gate.logged()) return;
          if (res && res.ok) {
            if (proprioLogin) {
              recarregarAposRemocao(uid, targetEmail, '');
              return;
            }
            vinculosRemoving = false;
            if (vinculoModal) vinculoModal.removeAttribute('aria-busy');
            if (vinculoConfirmBtn) vinculoConfirmBtn.disabled = false;
            if (vinculoCancelBtn) vinculoCancelBtn.disabled = false;
            if (vinculosData && Array.isArray(vinculosData.adicionais)) {
              vinculosData.adicionais = vinculosData.adicionais.filter(function (it) {
                return it.email !== targetEmail;
              });
            }
            syncLgpdModalState();
            renderVinculos();
            closeVinculoModal(true);
            showToast('Email adicional removido.');
            return;
          }
          var errMsg = (data && typeof data.erro === 'string' && data.erro)
            ? data.erro
            : (res && res.status === 401
              ? 'Sua sessão expirou. Entre novamente.'
              : 'Não foi possível remover o email agora. Tente novamente em instantes.');
          falhar(errMsg);
        });
      });
    }).catch(function () {
      if (seq !== sessionSeq || uid !== loadedUid) return;
      falhar('Não foi possível remover o email agora. Confira sua conexão e tente novamente.');
    }).finally(function () {
      if (seq !== sessionSeq || uid !== loadedUid) return;
      vinculosRemoving = false;
      if (vinculoModal) vinculoModal.removeAttribute('aria-busy');
      if (vinculoConfirmBtn) vinculoConfirmBtn.disabled = false;
      if (vinculoCancelBtn) vinculoCancelBtn.disabled = false;
      if (vinculoModal && !vinculoModal.hidden && vinculoCancelBtn && typeof vinculoCancelBtn.focus === 'function') {
        vinculoCancelBtn.focus();
      }
    });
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
        setSaveStatus('Sua sessão expirou. Entre novamente.', 'err');
        return;
      }
      return enviarGravacao(PERFIL_URL, {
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
            if (typeof data.name === 'string') {
              currentProfile.name = data.name;
              if (nameInput) nameInput.value = data.name;
            }
            if (typeof data.role === 'string') {
              currentProfile.role = data.role;
              if (roleInput) roleInput.value = data.role;
            }
            if (typeof data.company === 'string') {
              currentProfile.company = data.company;
              if (companyInput) companyInput.value = data.company;
            }
            if (typeof data.company_website === 'string') {
              currentProfile.company_website = data.company_website;
              if (siteInput) siteInput.value = data.company_website;
            }
            updateGreeting(currentProfile.name);
            renderPerfilNota();
            setSaveStatus('Perfil salvo.', 'ok');
            showToast('Perfil salvo.');
            return;
          }
          var errMsg = (data && typeof data.erro === 'string' && data.erro)
            ? data.erro
            : (res && res.status === 401
              ? 'Sua sessão expirou. Entre novamente.'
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
    if (sendingLgpd || vinculosState !== 'loaded' || !vinculosData || !gate || !gate.logged()) return;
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
        setModalStatus('Sua sessão expirou. Entre novamente.');
        return;
      }
      return enviarGravacao(LGPD_URL, {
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
              ? 'Sua sessão expirou. Entre novamente.'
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
      if (lgpdConfirmBtn) lgpdConfirmBtn.disabled = !(vinculosState === 'loaded' && vinculosData);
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
        setEnterStatus('O login está disponível apenas em guifav.dev.');
        return;
      }
      enterBtn.disabled = true;
      setEnterStatus('Abrindo o login...');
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

  if (inicioPerfilAgoraNaoBtn) {
    inicioPerfilAgoraNaoBtn.addEventListener('click', function () {
      if (loadedUid) sessionSet(perfilNotaKey(loadedUid), '1');
      var active = d.activeElement;
      var focusInsideNota = Boolean(
        active && inicioPerfilNotaEl && (
          active === inicioPerfilAgoraNaoBtn
          || active === inicioPerfilNotaEl
          || (typeof inicioPerfilNotaEl.contains === 'function' && inicioPerfilNotaEl.contains(active))
        )
      );
      if (focusInsideNota) {
        var tabInicio = typeof d.querySelector === 'function'
          ? d.querySelector('.conta-tabs a[data-tab="inicio"]')
          : null;
        if (tabInicio && typeof tabInicio.focus === 'function') {
          tabInicio.focus();
        } else if (greetingEl && typeof greetingEl.focus === 'function') {
          greetingEl.setAttribute('tabindex', '-1');
          greetingEl.focus();
        }
      }
      setHidden(inicioPerfilNotaEl, true);
    });
  }

  cursos.forEach(function (curso) {
    var retry = curso.el('recarregar');
    if (retry) retry.addEventListener('click', function () {
      if (!gate || !gate.logged()) return;
      var uid = typeof gate.uid === 'function' ? gate.uid() : '__logged__';
      if (uid !== loadedUid) {
        syncSession();
        return;
      }
      loadCursoProgresso(curso, uid);
      if (certState === 'error' || certLoadedUid !== uid) loadCertificados(uid);
    });
  });

  function retryLoadProfile() {
    if (!gate || !gate.logged()) return;
    var uid = typeof gate.uid === 'function' ? gate.uid() : '__logged__';
    if (uid !== loadedUid) {
      syncSession();
      return;
    }
    if (!profileLoaded && !profileLoading) loadProfile(uid);
    if (vinculosState !== 'loaded' && !vinculosLoading) loadVinculos(uid);
  }

  if (materiaisReloadBtn) {
    materiaisReloadBtn.addEventListener('click', function () {
      if (!gate || !gate.logged() || !isProfileTabsReady()) return;
      var uid = typeof gate.uid === 'function' ? gate.uid() : '__logged__';
      if (uid !== loadedUid) {
        syncSession();
        return;
      }
      loadMateriais(uid);
    });
  }

  for (var mIdx = 0; mIdx < MATERIAL_IDS.length; mIdx++) {
    (function (matId) {
      var btn = d.getElementById('mat-btn-' + matId);
      if (btn) {
        btn.addEventListener('click', function () {
          sendMaterial(matId, btn);
        });
      }
    })(MATERIAL_IDS[mIdx]);
  }

  if (reloadBtn) reloadBtn.addEventListener('click', retryLoadProfile);
  if (materiaisPerfilReloadBtn) materiaisPerfilReloadBtn.addEventListener('click', retryLoadProfile);
  if (emailsPerfilReloadBtn) emailsPerfilReloadBtn.addEventListener('click', retryLoadProfile);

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

  if (emailsReloadBtn) {
    emailsReloadBtn.addEventListener('click', function () {
      if (!gate || !gate.logged() || !isProfileTabsReady()) return;
      var uid = typeof gate.uid === 'function' ? gate.uid() : '__logged__';
      if (uid !== loadedUid) {
        syncSession();
        return;
      }
      loadEmails(uid);
    });
  }

  if (inicioRadarSwRetryBtn) {
    inicioRadarSwRetryBtn.addEventListener('click', function () {
      if (!gate || !gate.logged()) return;
      var uid = typeof gate.uid === 'function' ? gate.uid() : '__logged__';
      if (uid !== loadedUid) {
        syncSession();
        return;
      }
      loadEmails(uid);
    });
  }

  if (inicioRadarSwEl) {
    inicioRadarSwEl.addEventListener('click', function () {
      toggleEmail('radar', inicioRadarSwEl);
    });
  }

  if (swRadarEl) {
    swRadarEl.addEventListener('click', function () {
      toggleEmail('radar', swRadarEl);
    });
  }

  if (swEiEl) {
    swEiEl.addEventListener('click', function () {
      toggleEmail('expert_insights', swEiEl);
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
  if (vinculosFormEl) vinculosFormEl.addEventListener('submit', onSubmitVinculo);
  if (vinculosReloadBtn) {
    vinculosReloadBtn.addEventListener('click', function () {
      if (!gate || !gate.logged()) return;
      var uid = typeof gate.uid === 'function' ? gate.uid() : '__logged__';
      if (uid !== loadedUid) {
        syncSession();
        return;
      }
      if (!vinculosLoading) loadVinculos(uid);
    });
  }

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

  if (vinculoCancelBtn) vinculoCancelBtn.addEventListener('click', function () { closeVinculoModal(true); });
  if (vinculoConfirmBtn) vinculoConfirmBtn.addEventListener('click', onConfirmVinculoRemover);

  if (vinculoModal) {
    vinculoModal.addEventListener('click', function (e) {
      if (e && e.target === vinculoModal) closeVinculoModal(true);
    });
  }

    if (certModalForm) certModalForm.addEventListener('submit', onSubmitCertModal);
    if (certModalCancelBtn) certModalCancelBtn.addEventListener('click', function () { closeCertModal(true); });
    if (certModal) {
      certModal.addEventListener('click', function (e) {
        if (e && e.target === certModal && !certModalSending) closeCertModal(true);
      });
    }

    if (linkedinPostTexto) linkedinPostTexto.addEventListener('input', updateLinkedinCounter);
    if (linkedinModalForm) linkedinModalForm.addEventListener('submit', onSubmitLinkedinModal);
    if (linkedinModalFecharBtn) linkedinModalFecharBtn.addEventListener('click', dismissLinkedinModal);
    if (linkedinModal) {
      linkedinModal.addEventListener('click', function (e) {
        if (e && e.target === linkedinModal && !linkedinModalSending) closeLinkedinModal(true);
      });
    }

    d.addEventListener('keydown', function (e) {
      if (!e) return;
      if (certModal && !certModal.hidden) {
        if (e.key === 'Escape' && !certModalSending) {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          closeCertModal(true);
        } else if (e.key === 'Tab') {
          trapTab(e, certModalBox, [certNomeInput, certModalCancelBtn, certModalConfirmBtn]);
        }
        return;
      }
      if (linkedinModal && !linkedinModal.hidden) {
        if (e.key === 'Escape') {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          dismissLinkedinModal();
        } else if (e.key === 'Tab') {
          trapTab(e, linkedinModalBox, [linkedinPostTexto, linkedinModalFecharBtn, linkedinModalFallbackLink, linkedinModalConfirmBtn]);
        }
        return;
      }
    var openDlg = activeModal();
    if (!openDlg && e.key === 'Escape' && toastEl && !toastEl.hidden && toastHasFocus()) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      var expireCb = toastOnExpire;
      hideToast();
      if (typeof expireCb === 'function') expireCb();
      return;
    }
    if (!openDlg) return;
    var isVinculoDlg = openDlg === vinculoModal;
    var cancelBtn = isVinculoDlg ? vinculoCancelBtn : lgpdCancelBtn;
    var confirmBtn = isVinculoDlg ? vinculoConfirmBtn : lgpdConfirmBtn;
    var boxEl = isVinculoDlg ? vinculoModalBox : lgpdModalBox;
    if (e.key === 'Escape') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (isVinculoDlg) closeVinculoModal(true);
      else closeModal(true);
    } else if (e.key === 'Tab') {
      trapTab(e, boxEl, [cancelBtn, confirmBtn]);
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
