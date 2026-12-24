// Login com Google One Tap, conta no menu superior e user_id no GA4 (épico #197, corte 2).
// Carregado pelo assets/track.js (em idle no restante do site e imediatamente em /conta/), só em guifav.dev e nunca
// em prévias locais ou em /admin. O curso em texto usa o login só para salvar o progresso e escolher os emails.
//
// - Nada do Google (Firebase SDK em gstatic.com nem GIS em accounts.google.com) carrega antes de:
//   (a) o banner de cookies ter sido respondido (granted ou denied), (b) haver sessão Firebase salva
//   no IndexedDB (firebaseLocalStorageDb / firebaseLocalStorage), ou (c) clique em "Entrar com Google" ou no player
//   ou no material de uma aula de curso (gatilho window.guifavAuthGate, #221).
//   No ChatGPT no dia a dia, responder ao banner por si só não carrega o Firebase.
//   A caixa de login já oferece os dois provedores e dispensa o One Tap.
//   initializeAuth sem popupRedirectResolver evita apis.google.com/js/api.js no carregamento (Safari/iOS/celular);
//   browserPopupRedirectResolver vai só no signInWithPopup (clique em Entrar).
// - Compartilha o app [DEFAULT] e o tenant guifav-dev-g6dp4 com o curso (mesma origem): quem entrou no curso
//   já aparece logado aqui. Sessões de outro tenant são ignoradas.
// - Google One Tap (GIS): só para quem não está logado, só depois que o visitante respondeu ao banner de
//   cookies (consent-v1 válido, granted ou denied), e nunca em /privacidade/, /termos/, /conta/ nem 404.
// - Vínculo (heating-link-v1 no localStorage, 365 dias por uid): todo login liga o vínculo, sem aviso nem interruptor
//   (decisão do Gui em 28/11). Só fica desligado quando o /identidade responde 409 (oposição registrada para o email,
//   marcada com o: 1): aí o login não liga de novo enquanto a marca valer. O GA4 só identifica (user_id,
//   heating-uid-v1, auth_identified) depois de o /identidade confirmar o vínculo neste navegador (s: 1): quem pediu
//   oposição nunca é identificado antes de uma confirmação. Num navegador já confirmado antes da oposição, a sessão
//   seguinte só identifica depois de um novo POST ok nesta aba (marca de envio na sessionStorage, que o <head> também
//   exige antes de mandar o user_id guardado).
// - Todo login com o vínculo ligado envia POST https://insights.guifav.dev/identidade com o ID token uma vez por sessão
//   e por uid, com ou sem o aceite dos cookies; a origem da visita só vai junto com consent-v1 granted.
// - Só com as 3 condições (logado no tenant, consent-v1 granted e heating-link-v1 granted para o uid):
//   mantém heating-uid-v1 = {uid, t} no localStorage com validade deslizante de 30 min (renovada a cada página
//   depois de confirmar as 3 condições, sem nunca ultrapassar heating-link-v1; lida pelo snippet do <head> antes
//   do gtag('config')), nega ad_storage/ad_user_data/ad_personalization (mantendo analytics_storage granted),
//   desliga sinais de anúncio no GA4, grava user_id e envia auth_identified uma vez por sessão.
// - Quando qualquer condição deixa de valer (ou em outra aba via evento storage): apaga heating-uid-v1,
//   envia gtag('set', { user_id: null }) e nada mais é enviado. Os anúncios só voltam a granted se consent-v1
//   continuar granted e o vínculo (heating-link-v1) não estiver ligado neste navegador: com o vínculo ligado,
//   nenhuma visita deste navegador alimenta anúncio (snippet do <head>, consent.js e este arquivo).
// - Antes de o Firebase responder, só uma revogação explícita (banner Não, vínculo desligado) apaga ou concede algo.
// - A conta fica no menu superior, logo depois do botão de tema (#theme-toggle): "Entrar" para quem não está logado e a
//   foto da conta Google (ou a inicial do nome) para quem está, com o menu da conta (Minha conta, Artigos salvos
//   e Sair da conta). Página sem esse menu não mostra botão; o One Tap continua valendo nela (salvo exclusões acima).
// - Gatilho dos cursos (#221): window.guifavAuthGate.logged() diz na hora se há conta do tenant; require() devolve uma
//   Promise que resolve true com a conta (esperando o Firebase restaurar uma sessão salva por até GATE_RESOLVE_MS, ou
//   abrindo o popup do login) e false quando a pessoa fecha o popup ou o SDK não carrega. O evento guifav-auth-gate
//   avisa a página quando o gatilho existe (o auth.js chega tarde, depois do load).
// - Botões da caixa de login (#346): símbolos oficiais em /assets/login/ e a combinação clara do Google nos dois temas e
//   nos dois botões. "Usada por último" (#347): guifav-last-login-v1 guarda só google ou linkedin, gravado depois de um
//   login concluído nesta página (popup, One Tap ou LinkedIn). Clique, cancelamento, falha e sessão restaurada não gravam.
//   Google usado para vincular um LinkedIn pendente conta como Google: foi por ele que a pessoa entrou.
// - Nunca acessa nem envia email; nunca chama clarity('identify'); mascara botão e menu no Clarity.
//   Falha em silêncio se o Firebase ou o GIS não carregarem.
(function () {
  var d = document;
  var w = window;
  var loc = w.location;
  if (!loc || loc.hostname !== 'guifav.dev') return;
  var initialPath = String(loc.pathname || '/');
  if (initialPath === '/admin' || initialPath.indexOf('/admin/') === 0) return;
  var loginOnDemand = /^\/cursos\/chatgpt-no-dia-a-dia(?:\/|$)/.test(initialPath);

  var FIREBASE_CONFIG = {
    apiKey: 'AIzaSyC16_hENAEO4CH6hHDcbFA9St8P1oLdYgI',
    authDomain: 'guifav.dev',
    projectId: 'mindapps',
    messagingSenderId: '486000748530',
    appId: '1:486000748530:web:bcd94317a7e48bf0c4ad6b'
  };
  var TENANT_ID = 'guifav-dev-g6dp4';
  var GOOGLE_CLIENT_ID = '486000748530-fj4un9nf6q94dcfjkttbrb87v026eboi.apps.googleusercontent.com';
  var FIREBASE_APP_URL = 'https://www.gstatic.com/firebasejs/12.12.1/firebase-app.js';
  var FIREBASE_AUTH_URL = 'https://www.gstatic.com/firebasejs/12.12.1/firebase-auth.js';
  var GIS_URL = 'https://accounts.google.com/gsi/client';
  var IDENTITY_URL = 'https://insights.guifav.dev/identidade';
  var LINKEDIN_LOGIN = true;
  var LINKEDIN_CHANNEL = 'guifav-linkedin-oauth';
  var LINKEDIN_AUTH_URL = 'https://insights.guifav.dev/linkedin/autorizar';
  var LINKEDIN_ENTER_URL = 'https://insights.guifav.dev/linkedin/entrar';
  var LINKEDIN_ATTEMPT_MS = 10 * 60 * 1000;
  var IDB_NAME = 'firebaseLocalStorageDb';
  var IDB_STORE = 'firebaseLocalStorage';
  var IDB_USER_KEY = 'firebase:authUser:' + FIREBASE_CONFIG.apiKey + ':[DEFAULT]';

  var CONSENT_KEY = 'consent-v1';
  var LINK_KEY = 'heating-link-v1';
  var UID_KEY = 'heating-uid-v1';
  var LOGIN_KEY = 'heating-login-v1';
  var LAST_LOGIN_KEY = 'guifav-last-login-v1';
  var IDENTIFIED_PREFIX = 'guifav_auth_identified:';
  // v2 (#206): o auth.js antigo marcava o envio sem a origem; o atual manda uma vez de novo na mesma aba, já com ela.
  var IDENTITY_SENT_PREFIX = 'guifav_identidade_sent_v2:';
  // 409 recebido nesta aba para o uid (sessionStorage): a chave heating-link-v1 guarda um uid só, então a troca de conta
  // apagaria a marca de oposição; esta marca por uid garante que a aba nunca repete o POST de quem tem oposição.
  var IDENTITY_OPPOSED_PREFIX = 'guifav_identidade_oposicao_v1:';
  var ONE_TAP_SUPPRESSED_KEY = 'guifav_one_tap_suppressed';
  var TTL_MS = 365 * 24 * 3600 * 1000;
  var UID_TTL_MS = 30 * 60 * 1000;
  var UID_RE = /^[0-9A-Za-z]{1,128}$/;

  var NO_ONE_TAP_PREFIXES = ['/privacidade', '/termos', '/404', '/conta'];
  // Foto da conta Google: só https em lh3.googleusercontent.com, o endereço citado na política de privacidade (o que o
  // Firebase devolve para contas Google); qualquer outro vira a inicial do nome.
  var PHOTO_HOST_RE = /^lh3\.googleusercontent\.com$/;

  var fbAuth = null;
  var authInstance = null;
  var firebasePromise = null;
  var currentUser = null;
  var authResolved = false;
  var activeUid = null;
  var headSentUid = false;
  // Envios do /identidade em andamento, por uid (troca de conta A -> B -> A não pode abrir um segundo POST para A).
  var identityInFlight = {};
  var oneTapStarted = false;
  var menuOpen = false;
  var menuFocusIdx = -1;
  // Espera máxima pela primeira resposta do Firebase antes de o gatilho do curso abrir o popup (#221).
  var GATE_RESOLVE_MS = 4000;
  // Prazo para o SDK do Firebase carregar quando um login espera por ele (botão Entrar ou gatilho do curso). Não vale para
  // o popup: com o SDK carregado, o tempo de login (senha, 2FA) é da pessoa.
  var GATE_SDK_MS = 15000;
  // Login pelo popup em andamento (botão Entrar ou gatilho do curso): um só por vez, os pedidos seguintes esperam o mesmo.
  var popupPromise = null;
  // Caixa de escolha de provedor (Google / LinkedIn, #304): uma só por vez.
  var loginBoxPromise = null;
  var loginBoxResolve = null;
  var loginBoxOpen = false;
  var boxOwnsLogin = false;
  var boxBusySigningIn = false;
  var boxCheckingEmailVerified = false;
  var boxPrevFocus = null;
  var boxFromCourseHeader = false;
  var pendingLinkedinCred = null;
  var linkedinAttemptSeq = 0;
  var linkedinChannel = null;
  var linkedinTimer = null;
  // Quem espera a primeira resposta do Firebase nesta página (gatilho do curso, #221).
  var resolvedWaiters = [];
  // Detecção inicial da sessão salva no IndexedDB. Enquanto corre, o gatilho espera por ela
  // antes de abrir o popup, para não pedir login a quem já está logado e só não teve o Firebase carregado ainda.
  var sessionProbe = null;
  var uidTimer = null;

  var rootEl = null;
  var triggerBtn = null;
  var menuEl = null;
  var menuNameEl = null;
  var accountLink = null;
  var savedLink = null;
  var signOutBtn = null;
  var boxOverlayEl = null;
  var boxDialogEl = null;
  var boxGoogleBtn = null;
  var boxLinkedinBtn = null;
  var boxGoogleLast = null;
  var boxLinkedinLast = null;
  var boxRetryBtn = null;
  var boxCancelBtn = null;
  var boxStatusEl = null;

  function logWarn(msg) {
    try {
      if (w.console && typeof w.console.warn === 'function') w.console.warn('guifav-auth: ' + msg);
    } catch (e) { /* ignora */ }
  }

  function sendGtag() {
    try {
      if (typeof w.gtag === 'function') w.gtag.apply(w, arguments);
    } catch (e) { /* ignora */ }
  }

  function validAge(t, ttlMs) {
    if (typeof t !== 'number' || !isFinite(t)) return false;
    var age = Date.now() - t;
    return age >= 0 && age < (ttlMs || TTL_MS);
  }

  function readConsent() {
    try {
      var c = JSON.parse(w.localStorage.getItem(CONSENT_KEY) || 'null');
      if (c && (c.v === 'granted' || c.v === 'denied') && validAge(c.t, TTL_MS)) return c.v;
    } catch (e) { /* sem storage ou valor quebrado */ }
    return null;
  }

  function readHeatingLinkEntry(uid) {
    if (!uid) return null;
    try {
      var c = JSON.parse(w.localStorage.getItem(LINK_KEY) || 'null');
      if (c && (c.v === 'granted' || c.v === 'denied') && c.uid === uid && validAge(c.t, TTL_MS)) return c;
    } catch (e) { /* sem storage ou valor quebrado */ }
    return null;
  }

  function readHeatingLink(uid) {
    var entry = readHeatingLinkEntry(uid);
    return entry ? entry.v : null;
  }

  // Vínculo do login ligado neste navegador (qualquer uid, 365 dias): enquanto valer, nenhuma página alimenta
  // anúncio (mesma regra do snippet do <head> e do consent.js), mesmo antes de o Firebase confirmar a sessão.
  function linkGrantedInBrowser() {
    try {
      var c = JSON.parse(w.localStorage.getItem(LINK_KEY) || 'null');
      return Boolean(c && c.v === 'granted' && typeof c.uid === 'string' && UID_RE.test(c.uid) && validAge(c.t, TTL_MS));
    } catch (e) { return false; }
  }

  // Marca de sessão logada (só o instante, sem uid nem email), lida pelo snippet do <head> e pelo consent.js antes de o
  // Firebase responder: sessão logada nunca alimenta anúncio (desenho do #197, item 4). Sai no logout.
  function loginMarkedInBrowser() {
    try {
      var g = JSON.parse(w.localStorage.getItem(LOGIN_KEY) || 'null');
      return Boolean(g && validAge(g.t, TTL_MS));
    } catch (e) { return false; }
  }

  function writeLoginMark() {
    try { w.localStorage.setItem(LOGIN_KEY, JSON.stringify({ t: Date.now() })); } catch (e) { /* sem storage */ }
  }

  function removeLoginMark() {
    try { if (w.localStorage.getItem(LOGIN_KEY) !== null) w.localStorage.removeItem(LOGIN_KEY); } catch (e) { /* sem storage */ }
  }

  function readLastLogin() {
    try {
      var v = w.localStorage.getItem(LAST_LOGIN_KEY);
      return v === 'google' || v === 'linkedin' ? v : null;
    } catch (e) { return null; }
  }

  // Só com a conta devolvida pelo próprio login: a sessão que o Firebase restaura no meio não diz por onde a pessoa entrou.
  function rememberLogin(provider, res) {
    if (!validTenantUser(res && res.user)) return;
    try { w.localStorage.setItem(LAST_LOGIN_KEY, provider); } catch (e) { /* sem storage */ }
  }

  // Anúncio fica negado neste navegador com sessão logada (confirmada agora ou marcada) ou com o vínculo ligado.
  function adsBlockedInBrowser() {
    return validTenantUser(currentUser) || loginMarkedInBrowser() || linkGrantedInBrowser();
  }

  // Volta ao consentimento comum (cookies aceitos, sem sessão logada nem vínculo): anúncios e sinais de novo ligados.
  function restoreAdSignals() {
    sendGtag('consent', 'update', { ad_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted' });
    sendGtag('set', 'allow_google_signals', true);
    sendGtag('set', 'allow_ad_personalization_signals', true);
  }

  function denyAdSignals() {
    sendGtag('consent', 'update', { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' });
    sendGtag('set', 'allow_google_signals', false);
    sendGtag('set', 'allow_ad_personalization_signals', false);
  }

  function writeHeatingLink(uid, v, opposed, confirmed) {
    if (!uid || (v !== 'granted' && v !== 'denied')) return;
    var entry = { v: v, t: Date.now(), uid: uid };
    if (v === 'denied' && opposed) entry.o = 1;
    if (v === 'granted' && confirmed) entry.s = 1;
    try {
      w.localStorage.setItem(LINK_KEY, JSON.stringify(entry));
    } catch (e) { /* sem storage */ }
  }

  // Vínculo confirmado pelo servidor neste navegador (POST /identidade ok para o uid): só então o GA4 identifica.
  // A confirmação vale só nesta aba: s: 1 de uma sessão anterior não basta, porque a oposição pode ter sido registrada
  // depois dela (rodada 2 do #212). A marca de envio da sessão (POST /identidade ok nesta aba) é exigida junto, a mesma
  // que o trecho do <head> confere antes de mandar o user_id guardado.
  function linkConfirmed(uid) {
    var entry = readHeatingLinkEntry(uid);
    return Boolean(entry && entry.v === 'granted' && entry.s === 1 && sessionGet(IDENTITY_SENT_PREFIX + uid) === '1');
  }

  function markLinkConfirmed(uid) {
    if (readHeatingLink(uid) === 'granted' && !linkConfirmed(uid)) writeHeatingLink(uid, 'granted', false, true);
  }

  // Todo login liga o vínculo. A única marca que segura é a da oposição (409 do /identidade, com o: 1); uma marca
  // "denied" sem ela vem do interruptor que existia até 28/11 e também passa a ligado.
  function ensureLink(uid) {
    var entry = readHeatingLinkEntry(uid);
    if (entry && entry.o === 1) return;
    if (sessionGet(IDENTITY_OPPOSED_PREFIX + uid) === '1') {
      writeHeatingLink(uid, 'denied', true);
      return;
    }
    if (entry && entry.v === 'granted') return;
    writeHeatingLink(uid, 'granted');
  }

  function readHeatingUid() {
    try {
      var u = JSON.parse(w.localStorage.getItem(UID_KEY) || 'null');
      if (u && typeof u.uid === 'string' && UID_RE.test(u.uid) && validAge(u.t, UID_TTL_MS)) return u.uid;
    } catch (e) { /* sem storage ou valor quebrado */ }
    return null;
  }

  function hasRawHeatingUid() {
    try { return w.localStorage.getItem(UID_KEY) !== null; } catch (e) { return false; }
  }

  function writeHeatingUid(uid) {
    if (!uid || !UID_RE.test(uid)) return;
    if (!validTenantUser(currentUser) || currentUser.uid !== uid || readConsent() !== 'granted') return;
    var link = readHeatingLinkEntry(uid);
    if (!link || link.v !== 'granted' || link.s !== 1) return;
    var now = Date.now();
    var maxT = link.t + TTL_MS - UID_TTL_MS;
    var t = now < maxT ? now : maxT;
    try {
      w.localStorage.setItem(UID_KEY, JSON.stringify({ uid: uid, t: t }));
    } catch (e) { /* sem storage */ }
  }

  function removeHeatingUid() {
    if (!hasRawHeatingUid()) return;
    try {
      w.localStorage.removeItem(UID_KEY);
    } catch (e) { /* sem storage */ }
  }

  // Fim da validade de heating-uid-v1 (ms) quando a chave é válida; null quando ausente, vencida ou quebrada.
  function storedUidExpiry() {
    try {
      var u = JSON.parse(w.localStorage.getItem(UID_KEY) || 'null');
      if (u && typeof u.uid === 'string' && UID_RE.test(u.uid) && validAge(u.t, UID_TTL_MS)) return u.t + UID_TTL_MS;
    } catch (e) { /* sem storage ou valor quebrado */ }
    return null;
  }

  function cancelUidExpiry() {
    if (uidTimer === null) return;
    try { if (typeof w.clearTimeout === 'function') w.clearTimeout(uidTimer); } catch (e) { /* ignora */ }
    uidTimer = null;
  }

  // Página mantida aberta: no vencimento de heating-uid-v1 o user_id só continua se o Firebase já confirmou as 3
  // condições para o mesmo uid (aí a chave é renovada, sem passar do heating-link-v1); senão a chave sai e o GA4
  // recebe user_id: null. Também roda quando a aba volta a ficar visível (temporizador atrasado em segundo plano).
  function scheduleUidExpiry() {
    cancelUidExpiry();
    if (activeUid === null && !headSentUid) return;
    var exp = storedUidExpiry();
    if (exp === null) {
      checkUidExpiry();
      return;
    }
    if (typeof w.setTimeout !== 'function') return;
    var delay = exp - Date.now();
    uidTimer = w.setTimeout(checkUidExpiry, delay > 0 ? delay : 0);
  }

  function checkUidExpiry() {
    uidTimer = null;
    if (activeUid === null && !headSentUid) return;
    var uid = activeUid !== null ? activeUid : headUid;
    if (uid !== null && readHeatingUid() === uid) {
      scheduleUidExpiry();
      return;
    }
    // writeHeatingUid só grava com o Firebase confirmando o mesmo uid, consent-v1 e heating-link-v1 granted.
    if (uid !== null) writeHeatingUid(uid);
    if (uid !== null && readHeatingUid() === uid) {
      scheduleUidExpiry();
      return;
    }
    clearUserId(true);
  }

  function sessionGet(key) {
    try { return w.sessionStorage.getItem(key); } catch (e) { return null; }
  }

  function sessionSet(key, val) {
    try { w.sessionStorage.setItem(key, val); } catch (e) { /* sem storage */ }
  }

  function sessionRemove(key) {
    try { w.sessionStorage.removeItem(key); } catch (e) { /* sem storage */ }
  }

  function isNoOneTapPath(pathname) {
    if (loginOnDemand) return true;
    var p = String(pathname || '/').toLowerCase();
    for (var i = 0; i < NO_ONE_TAP_PREFIXES.length; i++) {
      var pref = NO_ONE_TAP_PREFIXES[i];
      if (p === pref || p === pref + '.html' || p.indexOf(pref + '/') === 0) return true;
    }
    if (typeof d.title === 'string' && d.title.indexOf('Página não encontrada') === 0) return true;
    return false;
  }

  function firstName(user) {
    var name = user && typeof user.displayName === 'string' ? user.displayName.trim() : '';
    if (!name) return 'Conta';
    var part = name.split(/\s+/)[0] || 'Conta';
    if (part.indexOf('@') >= 0) return 'Conta';
    return part.slice(0, 24);
  }

  function fullName(user) {
    var raw = user && typeof user.displayName === 'string' ? user.displayName : '';
    var clean = raw.replace(/[\u0000-\u001F\u007F]+/g, ' ').trim().replace(/\s+/g, ' ');
    if (!clean || clean.indexOf('@') >= 0) return null;
    return clean.slice(0, 200).trim() || null;
  }

  function validTenantUser(user) {
    return Boolean(user && user.tenantId === TENANT_ID && typeof user.uid === 'string' && UID_RE.test(user.uid));
  }

  function clearUserId(removeStored) {
    var wasIdentified = activeUid !== null || headSentUid;
    cancelUidExpiry();
    activeUid = null;
    headSentUid = false;
    if (removeStored !== false) removeHeatingUid();
    sendGtag('set', { user_id: null });
    if (wasIdentified && readConsent() === 'granted' && !adsBlockedInBrowser()) restoreAdSignals();
  }

  // Envio do vínculo ao servidor: só logado no tenant e com o vínculo ligado para o uid, com ou sem os cookies aceitos.
  function canLink(uid) {
    return Boolean(validTenantUser(currentUser) && currentUser.uid === uid && readHeatingLink(uid) === 'granted');
  }

  // Origem da visita (a mesma que o track.js põe nos formulários), em campos urlencoded para o POST /identidade gravar
  // com a conversão do login. Só rótulos de listas fixas, sem URL, termo buscado nem identificador; o Worker revalida.
  // Padrões dos rótulos (os mesmos do Worker em workers/newsletter/src/origem.ts; lá também se confere a lista fixa de
  // canais e fontes): valor fora do padrão não sai do navegador.
  var ORIGIN_LABEL_RE = /^[a-z_]{1,32}$/;
  var ORIGIN_UTM_RE = /^[a-z0-9._-]{1,64}$/;
  var ORIGIN_PATH_RE = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]*$/;

  function originBody() {
    try {
      var o = w.guifavOrigin && typeof w.guifavOrigin.current === 'function' ? w.guifavOrigin.current() : null;
      if (!o || typeof o !== 'object') return '';
      var campos = [['origem_canal', o.canal, ORIGIN_LABEL_RE], ['origem_fonte', o.fonte, ORIGIN_LABEL_RE],
        ['utm_source', o.utm_source, ORIGIN_UTM_RE], ['utm_medium', o.utm_medium, ORIGIN_UTM_RE],
        ['utm_campaign', o.utm_campaign, ORIGIN_UTM_RE], ['origem_entrada', o.entrada, ORIGIN_PATH_RE]];
      var partes = [];
      for (var i = 0; i < campos.length; i++) {
        var v = campos[i][1];
        if (typeof v !== 'string' || !campos[i][2].test(v)) continue;
        if (campos[i][0] === 'origem_entrada' && v.length > 200) continue;
        partes.push(campos[i][0] + '=' + encodeURIComponent(v));
      }
      return partes.join('&');
    } catch (e) { return ''; }
  }

  // Sempre com corpo: o Worker só grava a conversão do login quando ele vem (a chamada sem corpo é de cliente antigo).
  // A origem da visita só vai com os cookies aceitos; sem o aceite, o login vai como origem desconhecida.
  function identityBody() {
    return (readConsent() === 'granted' && originBody()) || 'origem_canal=desconhecida';
  }

  function sendIdentity(user) {
    var uid = user.uid;
    if (sessionGet(IDENTITY_SENT_PREFIX + uid) === '1' || sessionGet(IDENTITY_OPPOSED_PREFIX + uid) === '1'
      || identityInFlight[uid] === true) return;
    if (typeof w.fetch !== 'function' || typeof user.getIdToken !== 'function') return;
    identityInFlight[uid] = true;
    Promise.resolve(user.getIdToken()).then(function (token) {
      if (!token || typeof token !== 'string') return;
      if (!canLink(uid) || sessionGet(IDENTITY_SENT_PREFIX + uid) === '1') return;
      var init = {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: identityBody()
      };
      return w.fetch(IDENTITY_URL, init).then(function (res) {
        if (res && res.ok) {
          sessionSet(IDENTITY_SENT_PREFIX + uid, '1');
          // Vínculo confirmado pelo servidor: agora o GA4 pode identificar (com os cookies aceitos).
          if (validTenantUser(currentUser) && currentUser.uid === uid && readHeatingLink(uid) === 'granted') {
            markLinkConfirmed(uid);
            syncIdentityState(false);
          }
        } else if (res && res.status === 409) {
          // Oposição registrada para este email (pedido por email, aplicado com --optout): a aba guarda o 409 deste uid
          // (vale mesmo se outra conta entrou no meio); com a conta ainda ativa, o vínculo desliga neste navegador com a
          // marca de oposição, o login não religa e o user_id sai.
          sessionSet(IDENTITY_OPPOSED_PREFIX + uid, '1');
          if (validTenantUser(currentUser) && currentUser.uid === uid) {
            writeHeatingLink(uid, 'denied', true);
            syncIdentityState(true);
          }
        } else {
          logWarn('identidade nao registrada');
        }
      });
    }).catch(function () {
      logWarn('falha ao enviar identidade');
    }).finally(function () {
      delete identityInFlight[uid];
    });
  }

  function syncIdentityState(forceClear, skipUidWrite) {
    var linked = validTenantUser(currentUser) && readHeatingLink(currentUser.uid) === 'granted';
    // Envio já aceito nesta aba (marca de sessão) vale como confirmação, inclusive para a marca gravada antes do s: 1.
    if (linked && sessionGet(IDENTITY_SENT_PREFIX + currentUser.uid) === '1') markLinkConfirmed(currentUser.uid);
    if (linked && linkConfirmed(currentUser.uid) && readConsent() === 'granted') {
      var uid = currentUser.uid;
      if (!skipUidWrite) writeHeatingUid(uid);
      sendGtag('consent', 'update', { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' });
      sendGtag('set', 'allow_google_signals', false);
      sendGtag('set', 'allow_ad_personalization_signals', false);
      sendGtag('set', { user_id: uid });
      activeUid = uid;
      headSentUid = false;
      scheduleUidExpiry();
      if (sessionGet(IDENTIFIED_PREFIX + uid) !== '1') {
        sendGtag('event', 'auth_identified');
        sessionSet(IDENTIFIED_PREFIX + uid, '1');
      }
      sendIdentity(currentUser);
      return;
    }
    // Logado com o vínculo ainda não confirmado, ou sem os cookies aceitos: o vínculo vai ao servidor (o login vira
    // contato) e o GA4 não recebe user_id. A resposta ok confirma e chama esta função de novo.
    if (linked) sendIdentity(currentUser);
    // Antes de o Firebase responder, sem revogação explícita (banner Não ou vínculo desligado), nada é apagado nem
    // concedido: o uid do <head> e os anúncios negados continuam até o onAuthStateChanged decidir.
    if (!authResolved && !forceClear) return;
    removeHeatingUid();
    if (activeUid !== null || headSentUid || forceClear) {
      clearUserId(false);
    }
  }

  function injectStyles() {
    if (!d.head || typeof d.createElement !== 'function') return;
    if (typeof d.getElementById === 'function' && d.getElementById('guifav-auth-style')) return;
    var style = d.createElement('style');
    style.setAttribute('id', 'guifav-auth-style');
    style.textContent = [
      '.guifav-auth{position:relative;display:inline-flex;align-items:center}',
      '.guifav-auth[hidden]{display:none}',
      '.guifav-auth-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap}',
      '.guifav-auth-btn.is-user{padding:2px;border-radius:999px;width:30px;height:30px}',
      '.guifav-auth-avatar{display:block;width:24px;height:24px;border-radius:50%;object-fit:cover}',
      '.guifav-auth-initial{display:flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:50%;background:var(--hl,#FFBE00);color:#171717;font-weight:700;font-size:12px}',
      '.guifav-auth-btn:focus-visible,.guifav-auth-item:focus-visible{outline:2px solid var(--hl-text,#8a6400);outline-offset:2px}',
      '.guifav-auth-menu{position:absolute;top:calc(100% + 8px);right:0;z-index:900;min-width:200px;max-width:calc(100vw - 32px);padding:8px;border:1px solid var(--border,#e5e5e5);border-radius:12px;background:var(--bg-card,#fff);color:var(--text,#171717);box-shadow:var(--shadow,0 12px 32px rgba(0,0,0,.18));display:flex;flex-direction:column;gap:4px}',
      '.guifav-auth-menu[hidden]{display:none}',
      '.guifav-auth-name{padding:6px 10px 8px;font-size:12px;color:var(--text-secondary,#525252);border-bottom:1px solid var(--border,#e5e5e5);margin-bottom:4px}',
      '.guifav-auth-menu .guifav-auth-item{display:flex;align-items:center;width:100%;padding:9px 10px;border:0;border-radius:8px;background:transparent;color:var(--text,#171717);font:500 13px/1.35 inherit;text-align:left;text-decoration:none;cursor:pointer}',
      '.guifav-auth-menu .guifav-auth-item:hover{background:var(--tag-bg,#f5f5f5);color:var(--text,#171717)}',
      '.guifav-auth-sep{height:1px;margin:4px 0;background:var(--border,#e5e5e5);border:0}',
      '.guifav-auth-backdrop{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.55)}',
      '.guifav-auth-backdrop[hidden]{display:none}',
      '.guifav-auth-dialog{width:100%;max-width:360px;padding:22px;border:1px solid var(--border,#e5e5e5);border-radius:14px;background:var(--bg-card,#fff);color:var(--text,#171717);box-shadow:var(--shadow,0 12px 32px rgba(0,0,0,.24));display:flex;flex-direction:column;gap:10px}',
      '.guifav-auth-dialog-title{margin:0 0 4px;font-size:18px;font-weight:700;line-height:1.25}',
      '.guifav-auth-provider-btn{display:flex;align-items:center;justify-content:center;width:100%;padding:10px 14px;border:1px solid var(--border,#d4d4d4);border-radius:8px;background:var(--bg,#fff);color:var(--text,#171717);font:600 14px/1.3 inherit;cursor:pointer}',
      '.guifav-auth-provider-btn[hidden]{display:none}',
      '.guifav-auth-provider-btn:disabled{opacity:.55;cursor:not-allowed}',
      // Só as letras de "Entrar com Google" e "Entrar com LinkedIn"; o navegador baixa quando a caixa abre.
      '@font-face{font-family:"Guifav Login";src:url(/assets/login/google-sans-500-botoes.woff2) format("woff2");font-weight:500;font-display:swap}',
      '.guifav-auth-option{display:flex;flex-direction:column;align-items:flex-start;gap:5px;width:100%}',
      '.guifav-auth-option+.guifav-auth-option{margin-top:2px}',
      '.guifav-auth-brand{display:flex;align-items:center;gap:10px;box-sizing:border-box;width:100%;min-height:44px;margin:0;padding:0 12px;border:1px solid #747775;border-radius:8px;background:#ffffff;color:#1f1f1f;font:500 14px/20px "Guifav Login",Inter,-apple-system,"Segoe UI",sans-serif;text-align:left;cursor:pointer}',
      '.guifav-auth-brand img{display:block;flex:none;width:20px;height:20px}',
      '.guifav-auth-brand:disabled{color:#747775;border-color:#c4c7c5;cursor:not-allowed}',
      '.guifav-auth-last{display:inline-block;padding:2px 8px;border-radius:6px;background:var(--tag-bg,#f5f5f5);color:var(--text,#171717);font-size:12px;font-weight:600;line-height:18px}',
      '.guifav-auth-last[hidden]{display:none}',
      '.guifav-auth-dialog-cancel{align-self:flex-end;margin-top:4px;padding:6px 10px;border:0;border-radius:6px;background:transparent;color:var(--text-secondary,#525252);font:500 13px/1.3 inherit;cursor:pointer}',
      '.guifav-auth-dialog-cancel:disabled{opacity:.45;cursor:not-allowed}',
      '.guifav-auth-dialog-status{min-height:1.3em;margin:2px 0 0;font-size:13px;line-height:1.4;color:var(--text-secondary,#525252)}',
      '.guifav-auth-dialog-status[hidden]{display:none}',
      '.guifav-auth-dialog-status.is-error{color:#b91c1c}',
      '[data-theme="dark"] .guifav-auth-dialog-status.is-error{color:#f87171}',
      '.guifav-auth-brand:focus-visible,.guifav-auth-provider-btn:focus-visible,.guifav-auth-dialog-cancel:focus-visible{outline:2px solid var(--hl-text,#8a6400);outline-offset:2px}'
    ].join('');
    d.head.appendChild(style);
  }

  function el(tag, attrs, parent) {
    var node = d.createElement(tag);
    for (var k in attrs) {
      if (Object.prototype.hasOwnProperty.call(attrs, k)) node.setAttribute(k, attrs[k]);
    }
    if (parent) parent.appendChild(node);
    return node;
  }

  function getMenuItems() {
    var items = [];
    if (accountLink) items.push(accountLink);
    if (savedLink) items.push(savedLink);
    if (signOutBtn) items.push(signOutBtn);
    return items;
  }

  function focusMenuItem(idx) {
    var items = getMenuItems();
    if (!items.length) return;
    var next = ((idx % items.length) + items.length) % items.length;
    menuFocusIdx = next;
    if (typeof items[next].focus === 'function') items[next].focus();
  }

  function setMenuOpen(open) {
    // Fechar o menu com o foco num item dele (Sair, logout em outra aba, troca de conta): o foco volta ao botão da conta.
    var active = d.activeElement;
    var focusInMenu = !open && Boolean(menuEl && active && typeof menuEl.contains === 'function' && menuEl.contains(active));
    menuOpen = Boolean(open);
    if (menuEl) menuEl.hidden = !menuOpen;
    if (triggerBtn) triggerBtn.setAttribute('aria-expanded', menuOpen ? 'true' : 'false');
    if (menuOpen) {
      focusMenuItem(0);
    } else {
      menuFocusIdx = -1;
      if (focusInMenu && triggerBtn && typeof triggerBtn.focus === 'function') triggerBtn.focus();
    }
  }

  function isExpectedAuthError(err) {
    var code = err && typeof err.code === 'string' ? err.code : '';
    return code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request';
  }

  function isLinkedinEnabled() {
    return Boolean(LINKEDIN_LOGIN);
  }

  function setBtnDisabled(btn, flag) {
    if (!btn) return;
    btn.disabled = Boolean(flag);
    if (flag) btn.setAttribute('disabled', '');
    else btn.removeAttribute('disabled');
  }

  function isBtnDisabled(btn) {
    return Boolean(!btn || btn.disabled || (typeof btn.getAttribute === 'function' && btn.getAttribute('disabled') !== null));
  }

  function setBoxStatus(msg, isError) {
    if (!boxStatusEl) return;
    boxStatusEl.textContent = msg || '';
    boxStatusEl.hidden = !msg;
    boxStatusEl.setAttribute('class', 'guifav-auth-dialog-status' + (isError ? ' is-error' : ''));
  }

  function updateBoxDisabled() {
    var sdkReady = Boolean(authInstance && fbAuth);
    setBtnDisabled(boxGoogleBtn, !sdkReady || boxBusySigningIn);
    setBtnDisabled(boxLinkedinBtn, !sdkReady || boxBusySigningIn);
    setBtnDisabled(boxCancelBtn, boxBusySigningIn);
  }

  function getBoxFocusable() {
    var candidates = [boxGoogleBtn, boxLinkedinBtn, boxRetryBtn, boxCancelBtn];
    var out = [];
    for (var i = 0; i < candidates.length; i++) {
      var b = candidates[i];
      if (b && !b.hidden && !isBtnDisabled(b)) out.push(b);
    }
    return out;
  }

  function cleanupLinkedinAttempt() {
    linkedinAttemptSeq += 1;
    if (linkedinTimer !== null) {
      try { if (typeof w.clearTimeout === 'function') w.clearTimeout(linkedinTimer); } catch (e) { /* ignora */ }
      linkedinTimer = null;
    }
    if (linkedinChannel) {
      try { if (typeof linkedinChannel.close === 'function') linkedinChannel.close(); } catch (e) { /* ignora */ }
      linkedinChannel = null;
    }
  }

  function randomLinkedinState() {
    var bytes = new Uint8Array(32);
    w.crypto.getRandomValues(bytes);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return w.btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function closeLoginBox(result) {
    if (!loginBoxOpen && !loginBoxPromise) return;
    cleanupLinkedinAttempt();
    pendingLinkedinCred = null;
    boxOwnsLogin = false;
    boxBusySigningIn = false;
    loginBoxOpen = false;
    // Ao ocultar a janela, o navegador pode devolver o foco ao body.
    var active = boxFromCourseHeader ? d.activeElement : null;
    if (boxOverlayEl) boxOverlayEl.hidden = true;
    active = active || d.activeElement;
    var prev = boxPrevFocus;
    boxPrevFocus = null;
    if (prev && typeof prev.focus === 'function' && (!active || (boxOverlayEl && typeof boxOverlayEl.contains === 'function' && boxOverlayEl.contains(active)))) {
      try { prev.focus(); } catch (e) { /* ignora */ }
    }
    var resolve = loginBoxResolve;
    loginBoxResolve = null;
    loginBoxPromise = null;
    if (typeof resolve === 'function') resolve(Boolean(result));
  }

  function boxRunGoogle() {
    if (boxBusySigningIn || !authInstance || !fbAuth) return;
    cleanupLinkedinAttempt();
    var pending = pendingLinkedinCred;
    boxBusySigningIn = true;
    boxOwnsLogin = true;
    updateBoxDisabled();
    setBoxStatus('', false);
    try {
      authInstance.tenantId = TENANT_ID;
      var provider = new fbAuth.GoogleAuthProvider();
      if (typeof provider.setCustomParameters === 'function') {
        provider.setCustomParameters({ prompt: 'select_account' });
      }
      Promise.resolve(fbAuth.signInWithPopup(authInstance, provider, fbAuth.browserPopupRedirectResolver)).then(function (res) {
        var u = validTenantUser(res && res.user) ? res.user : (validTenantUser(currentUser) ? currentUser : null);
        if (!u) {
          boxBusySigningIn = false;
          boxOwnsLogin = false;
          updateBoxDisabled();
          if (loginBoxOpen) setBoxStatus('O login com Google falhou. Tente de novo.', true);
          return;
        }
        sessionRemove(ONE_TAP_SUPPRESSED_KEY);
        rememberLogin('google', res);
        if (pending && pending.cred) {
          pendingLinkedinCred = null;
          var googleEmail = typeof u.email === 'string' ? u.email.trim().toLowerCase() : '';
          if (pending.email && googleEmail && googleEmail === pending.email && typeof fbAuth.linkWithCredential === 'function') {
            return Promise.resolve(fbAuth.linkWithCredential(u, pending.cred)).catch(function () {
              logWarn('falha ao vincular conta');
            }).then(function () {
              boxBusySigningIn = false;
              boxOwnsLogin = false;
              closeLoginBox(true);
            });
          }
          boxBusySigningIn = false;
          boxOwnsLogin = false;
          updateBoxDisabled();
          if (loginBoxOpen) {
            setBoxStatus('A conta Google usada tem outro email, então o LinkedIn não foi vinculado. Você continua conectado pelo Google.', true);
          }
          return;
        }
        boxBusySigningIn = false;
        boxOwnsLogin = false;
        closeLoginBox(true);
      }).catch(function (err) {
        boxBusySigningIn = false;
        boxOwnsLogin = false;
        updateBoxDisabled();
        if (validTenantUser(currentUser)) {
          closeLoginBox(true);
          return;
        }
        if (!isExpectedAuthError(err)) {
          logWarn('falha no login');
          if (loginBoxOpen) setBoxStatus('O login com Google falhou. Tente de novo.', true);
        }
      });
    } catch (e) {
      logWarn('falha no login');
      boxBusySigningIn = false;
      boxOwnsLogin = false;
      updateBoxDisabled();
      if (loginBoxOpen) setBoxStatus('O login com Google falhou. Tente de novo.', true);
    }
  }

  function signInLinkedin() {
    if (boxBusySigningIn || !authInstance || !fbAuth) return;
    cleanupLinkedinAttempt();
    pendingLinkedinCred = null;
    if (!w.crypto || typeof w.crypto.getRandomValues !== 'function' || typeof w.btoa !== 'function'
      || typeof w.BroadcastChannel !== 'function' || typeof w.open !== 'function') {
      setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
      return;
    }
    var mySeq = linkedinAttemptSeq;
    var expiresAt = Date.now() + LINKEDIN_ATTEMPT_MS;
    var state = randomLinkedinState();
    var ch = new w.BroadcastChannel(LINKEDIN_CHANNEL);
    linkedinChannel = ch;
    var url = LINKEDIN_AUTH_URL + '?finalidade=entrar&state=' + encodeURIComponent(state);

    var onMessage = function (ev) {
      var data = ev && ev.data;
      if (mySeq !== linkedinAttemptSeq || !loginBoxOpen || !data || data.tipo !== 'linkedin-oauth' || data.state !== state) {
        return;
      }
      if (Date.now() >= expiresAt) {
        cleanupLinkedinAttempt();
        setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
        return;
      }
      try { ch.postMessage({ tipo: 'linkedin-oauth-ok', state: state }); } catch (e) { /* ignora */ }
      if (linkedinChannel === ch) {
        try { if (typeof ch.close === 'function') ch.close(); } catch (e) { /* ignora */ }
        linkedinChannel = null;
      }
      var stopTimer = function () {
        if (linkedinTimer !== null) {
          try { if (typeof w.clearTimeout === 'function') w.clearTimeout(linkedinTimer); } catch (e) { /* ignora */ }
          linkedinTimer = null;
        }
      };

      if (data.error) {
        stopTimer();
        linkedinAttemptSeq += 1;
        if (data.error === 'user_cancelled_login' || data.error === 'user_cancelled_authorize') {
          setBoxStatus('Login cancelado no LinkedIn.', true);
        } else {
          setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
        }
        return;
      }

      if (typeof data.code !== 'string' || !data.code) {
        stopTimer();
        linkedinAttemptSeq += 1;
        setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
        return;
      }

      if (typeof w.fetch !== 'function') {
        stopTimer();
        linkedinAttemptSeq += 1;
        setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
        return;
      }

      setBoxStatus('Concluindo entrada com LinkedIn...', false);
      Promise.resolve(w.fetch(LINKEDIN_ENTER_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: data.code })
      })).then(function (res) {
        if (mySeq !== linkedinAttemptSeq || !loginBoxOpen) return;
        if (Date.now() >= expiresAt) {
          cleanupLinkedinAttempt();
          setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
          return;
        }
        if (res && res.status === 422) {
          stopTimer();
          linkedinAttemptSeq += 1;
          setBoxStatus('O LinkedIn não confirmou o seu email. Confirme o email lá ou entre com Google.', true);
          return;
        }
        if (!res || !res.ok || typeof res.json !== 'function') {
          stopTimer();
          linkedinAttemptSeq += 1;
          setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
          return;
        }
        return Promise.resolve(res.json()).then(function (payload) {
          if (mySeq !== linkedinAttemptSeq || !loginBoxOpen) return;
          if (Date.now() >= expiresAt) {
            cleanupLinkedinAttempt();
            setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
            return;
          }
          stopTimer();
          if (!payload || payload.ok !== true || typeof payload.id_token !== 'string' || !payload.id_token) {
            linkedinAttemptSeq += 1;
            setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
            return;
          }
          boxBusySigningIn = true;
          boxOwnsLogin = true;
          boxCheckingEmailVerified = true;
          updateBoxDisabled();
          setBoxStatus('Entrando...', false);
          authInstance.tenantId = TENANT_ID;
          var oauthProvider = new fbAuth.OAuthProvider('oidc.linkedin');
          var oauthCred = oauthProvider.credential({ idToken: payload.id_token });
          return Promise.resolve(fbAuth.signInWithCredential(authInstance, oauthCred)).then(function (credRes) {
            var u = validTenantUser(credRes && credRes.user) ? credRes.user : (validTenantUser(currentUser) ? currentUser : null);
            if (!u) {
              boxCheckingEmailVerified = false;
              boxBusySigningIn = false;
              boxOwnsLogin = false;
              updateBoxDisabled();
              if (loginBoxOpen) setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
              return;
            }
            if (u.emailVerified !== true) {
              var doSignOut = typeof fbAuth.signOut === 'function'
                ? Promise.resolve(fbAuth.signOut(authInstance)).catch(function () { logWarn('falha ao sair'); })
                : Promise.resolve();
              return doSignOut.then(function () {
                boxCheckingEmailVerified = false;
                boxBusySigningIn = false;
                boxOwnsLogin = false;
                updateBoxDisabled();
                if (loginBoxOpen) {
                  setBoxStatus('O LinkedIn não confirmou o seu email. Confirme o email lá ou entre com Google.', true);
                }
              });
            }
            boxCheckingEmailVerified = false;
            sessionRemove(ONE_TAP_SUPPRESSED_KEY);
            rememberLogin('linkedin', credRes);
            boxBusySigningIn = false;
            boxOwnsLogin = false;
            closeLoginBox(true);
          }, function (err) {
            boxCheckingEmailVerified = false;
            boxBusySigningIn = false;
            boxOwnsLogin = false;
            updateBoxDisabled();
            if (!loginBoxOpen) return;
            if (err && err.code === 'auth/account-exists-with-different-credential') {
              var errEmail = err.customData && typeof err.customData.email === 'string'
                ? err.customData.email.trim().toLowerCase()
                : '';
              pendingLinkedinCred = { cred: oauthCred, email: errEmail };
              setBoxStatus('Este email já tem conta Google. Clique em "Entrar com Google" para entrar e vincular.', false);
              return;
            }
            logWarn('falha no login');
            setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
          });
        }, function () {
          if (mySeq !== linkedinAttemptSeq || !loginBoxOpen) return;
          stopTimer();
          linkedinAttemptSeq += 1;
          setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
        });
      }).catch(function () {
        if (mySeq !== linkedinAttemptSeq || !loginBoxOpen) return;
        stopTimer();
        linkedinAttemptSeq += 1;
        setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
      });
    };

    if (typeof ch.addEventListener === 'function') {
      ch.addEventListener('message', onMessage);
    } else {
      ch.onmessage = onMessage;
    }

    var popup = null;
    try {
      popup = w.open(url, 'guifav-linkedin-oauth', 'width=540,height=680');
    } catch (e) {
      popup = null;
    }
    if (!popup) {
      cleanupLinkedinAttempt();
      setBoxStatus('O navegador bloqueou a janela do LinkedIn. Libere popups para guifav.dev e tente de novo.', true);
      return;
    }

    setBoxStatus('Conclua o login na janela do LinkedIn...', false);
    if (typeof w.setTimeout === 'function') {
      linkedinTimer = w.setTimeout(function () {
        if (mySeq !== linkedinAttemptSeq) return;
        cleanupLinkedinAttempt();
        if (loginBoxOpen && !boxBusySigningIn) {
          setBoxStatus('O login com LinkedIn falhou. Tente de novo ou entre com Google.', true);
        }
      }, LINKEDIN_ATTEMPT_MS);
    }
  }

  function loadFirebaseForBox() {
    var courseRetry = boxFromCourseHeader && !boxRetryBtn.hidden;
    var retryFocused = courseRetry && d.activeElement === boxRetryBtn;
    if (retryFocused) boxCancelBtn.focus();
    if (boxRetryBtn) boxRetryBtn.hidden = true;

    function showProviders() {
      setBoxStatus('', false);
      if (boxRetryBtn) boxRetryBtn.hidden = true;
      updateBoxDisabled();
      if (boxFromCourseHeader && d.activeElement !== boxCancelBtn) return;
      if (boxGoogleBtn && typeof boxGoogleBtn.focus === 'function') boxGoogleBtn.focus();
    }

    if (authInstance && fbAuth) {
      // O SDK pode ter terminado de carregar depois do prazo da tentativa anterior.
      if (courseRetry) showProviders();
      else updateBoxDisabled();
      return;
    }
    setBoxStatus('Carregando opções de login...', false);
    updateBoxDisabled();
    // Cada abertura tem seu próprio resolve. Ignore a resposta se a pessoa fechou e reabriu a janela.
    var courseRequest = boxFromCourseHeader ? loginBoxResolve : null;
    withDeadline(loadFirebase(), GATE_SDK_MS, false).then(function (ok) {
      if (!loginBoxOpen || (courseRequest && courseRequest !== loginBoxResolve)) return;
      if (validTenantUser(currentUser) && !boxOwnsLogin) {
        closeLoginBox(true);
        return;
      }
      if (ok && authInstance && fbAuth) {
        showProviders();
      } else {
        setBoxStatus(courseRetry
          ? 'Não foi possível carregar o login. Recarregue a página e tente entrar de novo.'
          : 'Não foi possível carregar o login. Tente novamente.', true);
        if (boxRetryBtn) boxRetryBtn.hidden = false;
        updateBoxDisabled();
        if (retryFocused && d.activeElement === boxCancelBtn) boxRetryBtn.focus();
      }
    });
  }

  // O selo fica fora do botão, que segue a diretriz de cada marca. O leitor de tela o recebe só pela descrição do botão.
  function addLoginOption(name, symbol, onClick) {
    var option = el('div', { 'class': 'guifav-auth-option' }, boxDialogEl);
    var last = el('span', { id: 'guifav-auth-last-' + name.toLowerCase(), 'class': 'guifav-auth-last', 'aria-hidden': 'true' }, option);
    last.textContent = 'Usada por último';
    last.hidden = true;
    var btn = el('button', { type: 'button', 'class': 'guifav-auth-brand' }, option);
    el('img', { src: symbol, alt: '', width: '20', height: '20' }, btn);
    el('span', {}, btn).textContent = 'Entrar com ' + name;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function showLastLogin() {
    var provider = readLastLogin();
    [['google', boxGoogleBtn, boxGoogleLast], ['linkedin', boxLinkedinBtn, boxLinkedinLast]].forEach(function (o) {
      o[2].hidden = o[0] !== provider;
      if (o[2].hidden) o[1].removeAttribute('aria-describedby');
      else o[1].setAttribute('aria-describedby', o[2].getAttribute('id'));
    });
  }

  function ensureLoginBox() {
    if (boxOverlayEl || !d.body) return;
    injectStyles();
    boxOverlayEl = el('div', { 'class': 'guifav-auth-backdrop', 'data-clarity-mask': 'true' }, d.body);
    boxOverlayEl.hidden = true;

    boxDialogEl = el('div', {
      'class': 'guifav-auth-dialog',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'guifav-auth-dialog-title',
      tabindex: '-1',
      'data-clarity-mask': 'true'
    }, boxOverlayEl);

    var titleEl = el('h2', { id: 'guifav-auth-dialog-title', 'class': 'guifav-auth-dialog-title' }, boxDialogEl);
    titleEl.textContent = 'Entrar';

    boxGoogleBtn = addLoginOption('Google', '/assets/login/google-g.png', boxRunGoogle);
    boxGoogleLast = boxGoogleBtn.parentNode.firstChild;
    boxLinkedinBtn = addLoginOption('LinkedIn', '/assets/login/linkedin-in.png', signInLinkedin);
    boxLinkedinLast = boxLinkedinBtn.parentNode.firstChild;

    boxRetryBtn = el('button', { type: 'button', 'class': 'guifav-auth-provider-btn' }, boxDialogEl);
    boxRetryBtn.textContent = 'Tentar novamente';
    boxRetryBtn.hidden = true;
    boxRetryBtn.addEventListener('click', loadFirebaseForBox);

    boxStatusEl = el('p', { 'class': 'guifav-auth-dialog-status', role: 'status' }, boxDialogEl);
    boxStatusEl.hidden = true;

    boxCancelBtn = el('button', { type: 'button', 'class': 'guifav-auth-dialog-cancel' }, boxDialogEl);
    boxCancelBtn.textContent = 'Cancelar';
    boxCancelBtn.addEventListener('click', function () {
      if (boxBusySigningIn) return;
      closeLoginBox(validTenantUser(currentUser));
    });

    boxOverlayEl.addEventListener('click', function (e) {
      if (boxBusySigningIn || !e || e.target !== boxOverlayEl) return;
      closeLoginBox(validTenantUser(currentUser));
    });

    d.addEventListener('keydown', function (e) {
      if (!loginBoxOpen || !e || typeof e.key !== 'string') return;
      if (e.key === 'Escape') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (!boxBusySigningIn) closeLoginBox(validTenantUser(currentUser));
        return;
      }
      if (e.key === 'Tab') {
        var focusable = getBoxFocusable();
        if (!focusable.length) {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          if (boxDialogEl && typeof boxDialogEl.focus === 'function') boxDialogEl.focus();
          return;
        }
        var active = d.activeElement;
        var idx = focusable.indexOf(active);
        if (e.shiftKey) {
          if (idx <= 0) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            focusable[focusable.length - 1].focus();
          } else {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            focusable[idx - 1].focus();
          }
        } else {
          if (idx < 0 || idx === focusable.length - 1) {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            focusable[0].focus();
          } else {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            focusable[idx + 1].focus();
          }
        }
      }
    });
  }

  function openLoginBox(origin) {
    if (validTenantUser(currentUser)) return Promise.resolve(true);
    if (loginBoxPromise) return loginBoxPromise;
    loginBoxPromise = new Promise(function (resolve) {
      loginBoxResolve = resolve;
      ensureLoginBox();
      if (!boxOverlayEl) {
        loginBoxResolve = null;
        loginBoxPromise = null;
        resolve(false);
        return;
      }
      boxFromCourseHeader = loginOnDemand && origin === triggerBtn;
      boxPrevFocus = boxFromCourseHeader ? triggerBtn : d.activeElement || null;
      pendingLinkedinCred = null;
      boxOwnsLogin = false;
      boxBusySigningIn = false;
      setBoxStatus('', false);
      if (boxRetryBtn) boxRetryBtn.hidden = true;
      showLastLogin();
      loginBoxOpen = true;
      boxOverlayEl.hidden = false;
      updateBoxDisabled();
      var focusable = getBoxFocusable();
      if (focusable.length && typeof focusable[0].focus === 'function') {
        focusable[0].focus();
      } else if (boxDialogEl && typeof boxDialogEl.focus === 'function') {
        boxDialogEl.focus();
      }
      loadFirebaseForBox();
    });
    return loginBoxPromise;
  }

  // Abre o login Google pelo popup. Devolve uma Promise que resolve true quando há conta do tenant no fim (popup ok ou
  // sessão que o Firebase restaurou ao carregar) e false quando a pessoa fecha o popup ou o login falha.
  function signInPopup() {
    if (popupPromise) return popupPromise;
    popupPromise = new Promise(function (resolve) {
      function run() {
        try {
          authInstance.tenantId = TENANT_ID;
          var provider = new fbAuth.GoogleAuthProvider();
          if (typeof provider.setCustomParameters === 'function') {
            provider.setCustomParameters({ prompt: 'select_account' });
          }
          Promise.resolve(fbAuth.signInWithPopup(authInstance, provider, fbAuth.browserPopupRedirectResolver)).then(function (res) {
            sessionRemove(ONE_TAP_SUPPRESSED_KEY);
            rememberLogin('google', res);
            resolve(validTenantUser(res && res.user) || validTenantUser(currentUser));
          }).catch(function (err) {
            if (!isExpectedAuthError(err)) logWarn('falha no login');
            // A sessão salva pode ter sido restaurada enquanto o popup estava aberto: aí a pessoa já tem conta.
            resolve(validTenantUser(currentUser));
          });
        } catch (e) {
          logWarn('falha no login');
          resolve(false);
        }
      }
      if (!authInstance || !fbAuth) {
        withDeadline(loadFirebase(), GATE_SDK_MS, false).then(function (ok) {
          if (!ok) return resolve(false);
          if (validTenantUser(currentUser)) return resolve(true);
          run();
        });
        return;
      }
      run();
    }).then(function (ok) {
      popupPromise = null;
      return ok;
    });
    return popupPromise;
  }

  // Resolve quando o Firebase dá a primeira resposta nesta página (ou na hora, se já deu), ou em GATE_RESOLVE_MS sem
  // resposta: quem chamou segue para o popup em vez de ficar parado. Só é chamada depois de o SDK carregar (gateRequire),
  // então não há caso de falha aqui: SDK que não carrega já resolve false no firebasePromise.
  function whenAuthResolved() {
    if (authResolved) return Promise.resolve();
    return new Promise(function (resolve) {
      resolvedWaiters.push(resolve);
      setTimeout(resolve, GATE_RESOLVE_MS);
    });
  }

  // A Promise p ou, se ela não terminar em ms, o valor de quem desistiu de esperar (p continua e termina sozinha).
  function withDeadline(p, ms, value) {
    return new Promise(function (resolve) {
      var timer = setTimeout(function () { resolve(value); }, ms);
      Promise.resolve(p).then(function (v) {
        clearTimeout(timer);
        resolve(v);
      }, function () {
        clearTimeout(timer);
        resolve(value);
      });
    });
  }

  // Avisa a página (ex.: o curso.js, para a dica do login e o link do material) a cada resposta do Firebase.
  function emitWindowEvent(name) {
    if (typeof w.dispatchEvent !== 'function' || typeof w.CustomEvent !== 'function') return;
    try {
      w.dispatchEvent(new w.CustomEvent(name));
    } catch (e) { /* ignora */ }
  }

  function notifyResolved() {
    var waiters = resolvedWaiters;
    resolvedWaiters = [];
    for (var i = 0; i < waiters.length; i++) waiters[i]();
  }

  // Gatilho de login dos cursos (#221 e #306). Cada página decide quando pedir a conta Google.
  // logged() responde na hora, sem carregar nada; require() devolve uma Promise que resolve true com a conta e false
  // quando a pessoa fecha o popup sem conta ou o SDK não carrega. Antes do popup, espera a detecção da sessão salva no
  // IndexedDB (até 4 s), o SDK do Firebase carregar (até 15 s) e a primeira resposta dele (até 4 s); com conta, não abre.
  // Não muda o vínculo nem o GA4: o login daqui segue o mesmo caminho do botão Entrar.
  function gateRequire() {
    if (validTenantUser(currentUser)) return Promise.resolve(true);
    // Detecção da sessão salva em curso: espera por ela, com prazo (IndexedDB que não responde não prende a página).
    if (!authResolved && !firebasePromise && sessionProbe) {
      return withDeadline(sessionProbe, GATE_RESOLVE_MS, null).then(gateAfterProbe);
    }
    return gateAfterProbe();
  }

  // Antes do popup, o gatilho sempre carrega o Firebase e espera a primeira resposta dele: uma sessão que o IndexedDB não
  // mostrou (navegador sem IndexedDB, sessão no localStorage) é restaurada e não pede login de novo. O botão Entrar
  // segue direto para o popup, como antes.
  function gateAfterProbe() {
    if (validTenantUser(currentUser)) return Promise.resolve(true);
    if (isLinkedinEnabled() && loginBoxPromise) return loginBoxPromise;
    if (popupPromise) return popupPromise;
    if (authResolved) return isLinkedinEnabled() ? openLoginBox() : signInPopup();
    return withDeadline(loadFirebase(), GATE_SDK_MS, false).then(function (ok) {
      if (!ok) return false;
      return whenAuthResolved().then(function () {
        if (validTenantUser(currentUser)) return true;
        return isLinkedinEnabled() ? openLoginBox() : signInPopup();
      });
    });
  }

  function gateReady() {
    if (authResolved) return Promise.resolve(validTenantUser(currentUser));
    if (!firebasePromise && sessionProbe) {
      return withDeadline(sessionProbe, GATE_RESOLVE_MS, null).then(function () {
        if (authResolved) return validTenantUser(currentUser);
        if (!firebasePromise) return validTenantUser(currentUser);
        return withDeadline(firebasePromise, GATE_SDK_MS, false).then(function (ok) {
          if (!ok) return false;
          return whenAuthResolved().then(function () { return validTenantUser(currentUser); });
        });
      });
    }
    if (firebasePromise) {
      return withDeadline(firebasePromise, GATE_SDK_MS, false).then(function (ok) {
        if (!ok) return false;
        return whenAuthResolved().then(function () { return validTenantUser(currentUser); });
      });
    }
    return Promise.resolve(validTenantUser(currentUser));
  }

  function performSignOut() {
    sessionSet(ONE_TAP_SUPPRESSED_KEY, '1');
    disableOneTapAutoSelect();
    setMenuOpen(false);
    clearUserId(true);
    if (authInstance && fbAuth && typeof fbAuth.signOut === 'function') {
      return Promise.resolve(fbAuth.signOut(authInstance)).catch(function () {
        logWarn('falha ao sair');
      });
    }
    return Promise.resolve();
  }

  function disableOneTapAutoSelect() {
    try {
      var id = w.google && w.google.accounts && w.google.accounts.id;
      if (id && typeof id.disableAutoSelect === 'function') id.disableAutoSelect();
    } catch (e) { /* ignora */ }
  }

  // Foto da conta Google, só de lh3.googleusercontent.com por https (PHOTO_HOST_RE); qualquer outra coisa vira a inicial do nome.
  function safePhotoUrl(user) {
    var raw = user && typeof user.photoURL === 'string' ? user.photoURL : '';
    if (!raw) return '';
    try {
      var u = new URL(raw);
      return u.protocol === 'https:' && PHOTO_HOST_RE.test(u.hostname) ? u.href : '';
    } catch (e) { return ''; }
  }

  function initialOf(user) {
    var name = firstName(user);
    return name === 'Conta' ? '?' : name.charAt(0).toUpperCase();
  }

  function fillTrigger(user) {
    while (triggerBtn.firstChild) triggerBtn.removeChild(triggerBtn.firstChild);
    var photo = safePhotoUrl(user);
    var initial = el('span', { 'class': 'guifav-auth-initial', 'aria-hidden': 'true' });
    initial.textContent = initialOf(user);
    if (!photo) {
      triggerBtn.appendChild(initial);
      return;
    }
    var img = el('img', {
      'class': 'guifav-auth-avatar',
      src: photo,
      alt: '',
      width: '24',
      height: '24',
      referrerpolicy: 'no-referrer',
      decoding: 'async'
    }, triggerBtn);
    img.addEventListener('error', function () {
      if (img.parentNode === triggerBtn) triggerBtn.replaceChild(initial, img);
    }, { once: true });
  }

  // A conta mora no menu superior, logo depois do botão de tema. Sem esse menu (página sem cabeçalho), não há botão.
  function headerSlot() {
    if (typeof d.getElementById !== 'function') return null;
    var theme = d.getElementById('theme-toggle');
    return theme && theme.parentNode ? theme : null;
  }

  function renderWidget() {
    if (!d.body) return;
    if (!rootEl) {
      var anchor = headerSlot();
      if (!anchor) return;
      injectStyles();
      rootEl = el('span', { 'class': 'guifav-auth', 'data-clarity-mask': 'true' });

      triggerBtn = el('button', { type: 'button', 'class': 'nav-btn guifav-auth-btn' }, rootEl);
      triggerBtn.addEventListener('click', function () {
        if (!currentUser) {
          if (isLinkedinEnabled()) openLoginBox(triggerBtn);
          else signInPopup();
          return;
        }
        setMenuOpen(!menuOpen);
      });

      // Painel que abre sob o botão: o nome fica fora do role="menu" (um menu ARIA só tem itens e separadores).
      menuEl = el('div', { 'class': 'guifav-auth-menu', 'data-clarity-mask': 'true' }, rootEl);
      menuEl.hidden = true;

      menuNameEl = el('div', { 'class': 'guifav-auth-name' }, menuEl);

      var menuList = el('div', { id: 'guifav-auth-menu', role: 'menu', 'aria-label': 'Conta' }, menuEl);

      accountLink = el('a', { href: '/conta/', 'class': 'guifav-auth-item', role: 'menuitem' }, menuList);
      accountLink.textContent = 'Minha conta';
      accountLink.addEventListener('click', function () { setMenuOpen(false); });

      savedLink = el('a', { href: '/conta/#salvos', 'class': 'guifav-auth-item', role: 'menuitem' }, menuList);
      savedLink.textContent = 'Artigos salvos';
      savedLink.addEventListener('click', function () { setMenuOpen(false); });

      el('div', { 'class': 'guifav-auth-sep', role: 'separator' }, menuList);

      signOutBtn = el('button', { type: 'button', 'class': 'guifav-auth-item', role: 'menuitem' }, menuList);
      signOutBtn.textContent = 'Sair da conta';
      signOutBtn.addEventListener('click', function () {
        performSignOut();
      });

      anchor.parentNode.insertBefore(rootEl, anchor.nextSibling);

      d.addEventListener('click', function (e) {
        if (!menuOpen || !rootEl) return;
        var t = e && e.target;
        if (t && typeof rootEl.contains === 'function' && rootEl.contains(t)) return;
        setMenuOpen(false);
      });

      d.addEventListener('keydown', function (e) {
        if (!e || typeof e.key !== 'string' || !menuOpen) return;
        var items = getMenuItems();
        var active = (d && d.activeElement) || (e && e.target);
        var idx = items.indexOf(active);
        if (idx < 0) idx = menuFocusIdx;
        if (e.key === 'Escape') {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          setMenuOpen(false);
          if (triggerBtn && typeof triggerBtn.focus === 'function') triggerBtn.focus();
        } else if (e.key === 'ArrowDown') {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          focusMenuItem(idx < 0 ? 0 : idx + 1);
        } else if (e.key === 'ArrowUp') {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          focusMenuItem(idx < 0 ? items.length - 1 : idx - 1);
        } else if (e.key === 'Home') {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          focusMenuItem(0);
        } else if (e.key === 'End') {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          focusMenuItem(items.length - 1);
        }
      });
    }

    if (currentUser) {
      var name = firstName(currentUser);
      fillTrigger(currentUser);
      triggerBtn.setAttribute('class', 'nav-btn guifav-auth-btn is-user');
      triggerBtn.setAttribute('aria-label', name + ', menu da conta');
      triggerBtn.setAttribute('title', name);
      triggerBtn.setAttribute('aria-haspopup', 'menu');
      triggerBtn.setAttribute('aria-controls', 'guifav-auth-menu');
      triggerBtn.setAttribute('aria-expanded', menuOpen ? 'true' : 'false');
      menuNameEl.textContent = 'Conectado como ' + name;
    } else {
      setMenuOpen(false);
      while (triggerBtn.firstChild) triggerBtn.removeChild(triggerBtn.firstChild);
      triggerBtn.textContent = 'Entrar';
      triggerBtn.setAttribute('class', 'nav-btn guifav-auth-btn');
      triggerBtn.setAttribute('aria-label', 'Entrar');
      triggerBtn.removeAttribute('title');
      triggerBtn.removeAttribute('aria-haspopup');
      triggerBtn.removeAttribute('aria-controls');
      triggerBtn.removeAttribute('aria-expanded');
      if (menuNameEl) menuNameEl.textContent = '';
    }
  }

  function cancelOneTap() {
    try {
      var id = w.google && w.google.accounts && w.google.accounts.id;
      if (id && typeof id.cancel === 'function') id.cancel();
    } catch (e) { /* ignora */ }
  }

  function initOneTap() {
    // Reconfere tudo na hora de abrir: o GIS pode terminar de carregar depois de um logout em outra aba (supressão),
    // de um login ou de uma mudança no banner. A página não muda sem recarregar (site estático); conferir o caminho
    // aqui é só defesa.
    if (currentUser || !authInstance || !fbAuth) return;
    if (sessionGet(ONE_TAP_SUPPRESSED_KEY) === '1' || isNoOneTapPath(loc.pathname) || readConsent() === null) {
      // Abortou por condição que pode mudar (banner sem resposta agora): rearma, e a próxima resposta ao banner tenta
      // de novo pelo maybeStartOneTap, que reconfere tudo (inclusive a supressão).
      oneTapStarted = false;
      return;
    }
    try {
      var id = w.google && w.google.accounts && w.google.accounts.id;
      if (!id || typeof id.initialize !== 'function' || typeof id.prompt !== 'function') return;

      id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        itp_support: true,
        cancel_on_tap_outside: false,
        callback: function (response) {
          if (!response || !response.credential) return;
          try {
            sessionRemove(ONE_TAP_SUPPRESSED_KEY);
            authInstance.tenantId = TENANT_ID;
            var cred = fbAuth.GoogleAuthProvider.credential(response.credential);
            Promise.resolve(fbAuth.signInWithCredential(authInstance, cred)).then(function (res) {
              rememberLogin('google', res);
            }).catch(function (err) {
              if (!isExpectedAuthError(err)) logWarn('falha no One Tap');
            });
          } catch (e) {
            logWarn('falha no One Tap');
          }
        }
      });

      id.prompt(function (notification) {
        try {
          if (!notification || typeof notification.isSkippedMoment !== 'function' || !notification.isSkippedMoment()) return;
          var reason = typeof notification.getSkippedReason === 'function' ? notification.getSkippedReason() : '';
          if (reason === 'user_cancel' || reason === 'tap_outside') {
            sessionSet(ONE_TAP_SUPPRESSED_KEY, '1');
          }
        } catch (e) { /* ignora */ }
      });
    } catch (e) {
      logWarn('falha no One Tap');
    }
  }

  function maybeStartOneTap() {
    if (!authResolved || currentUser || oneTapStarted) return;
    if (sessionGet(ONE_TAP_SUPPRESSED_KEY) === '1') return;
    if (isNoOneTapPath(loc.pathname)) return;
    if (readConsent() === null) return;

    oneTapStarted = true;
    if (w.google && w.google.accounts && w.google.accounts.id) {
      initOneTap();
      return;
    }
    var existing = typeof d.querySelector === 'function'
      ? d.querySelector('script[src="' + GIS_URL + '"]')
      : null;
    if (existing) {
      existing.addEventListener('load', initOneTap, { once: true });
      return;
    }
    var parent = d.head || d.body || d.documentElement;
    if (!parent || typeof d.createElement !== 'function') return;
    var s = d.createElement('script');
    s.setAttribute('src', GIS_URL);
    s.async = true;
    s.addEventListener('load', initOneTap, { once: true });
    s.addEventListener('error', function () {
      logWarn('GIS indisponivel');
    }, { once: true });
    parent.appendChild(s);
  }

  function hasSavedFirebaseSession() {
    // O SDK também persiste no localStorage quando o IndexedDB não está disponível.
    // Só o Firebase pode confirmar a sessão e o tenant.
    if (loginOnDemand) {
      try {
        var saved = w.localStorage.getItem(IDB_USER_KEY);
        if (saved && saved !== 'null') return Promise.resolve(true);
      } catch (e) { /* ainda pode haver sessão no IndexedDB */ }
    }
    return new Promise(function (resolve) {
      try {
        var idb = w.indexedDB;
        if (!idb || typeof idb.open !== 'function') {
          resolve(false);
          return;
        }
        var done = false;
        var finish = function (val, db) {
          if (done) return;
          done = true;
          try { if (db && typeof db.close === 'function') db.close(); } catch (e) { /* ignora */ }
          resolve(Boolean(val));
        };
        var req = idb.open(IDB_NAME);
        if (!req) {
          finish(false);
          return;
        }
        req.onupgradeneeded = function () {
          try {
            if (req.transaction && typeof req.transaction.abort === 'function') req.transaction.abort();
          } catch (e) { /* ignora */ }
          finish(false, req.result);
        };
        req.onerror = function () { finish(false); };
        req.onblocked = function () { finish(false); };
        req.onsuccess = function () {
          var db = req.result;
          try {
            var names = db && db.objectStoreNames;
            var hasStore = Boolean(
              names && (
                (typeof names.contains === 'function' && names.contains(IDB_STORE))
                || (typeof names.indexOf === 'function' && names.indexOf(IDB_STORE) >= 0)
              )
            );
            if (!hasStore) {
              finish(false, db);
              return;
            }
            var tx = db.transaction(IDB_STORE, 'readonly');
            tx.onerror = function () { finish(false, db); };
            var store = tx.objectStore(IDB_STORE);
            var getReq = store.get(IDB_USER_KEY);
            getReq.onerror = function () { finish(false, db); };
            getReq.onsuccess = function () {
              var res = getReq.result;
              var has = Boolean(res && (!Object.prototype.hasOwnProperty.call(res, 'value') || res.value));
              finish(has, db);
            };
          } catch (e) {
            finish(false, db);
          }
        };
      } catch (e) {
        resolve(false);
      }
    });
  }

  function loadFirebase() {
    if (authInstance && fbAuth) return Promise.resolve(true);
    if (firebasePromise) return firebasePromise;
    firebasePromise = Promise.all([import(FIREBASE_APP_URL), import(FIREBASE_AUTH_URL)]).then(function (mods) {
      var fbApp = mods[0];
      fbAuth = mods[1];
      var apps = typeof fbApp.getApps === 'function' ? fbApp.getApps() : [];
      var app = apps.length ? fbApp.getApp() : fbApp.initializeApp(FIREBASE_CONFIG);
      authInstance = fbAuth.initializeAuth(app, {
        persistence: [fbAuth.indexedDBLocalPersistence, fbAuth.browserLocalPersistence]
      });
      authInstance.tenantId = TENANT_ID;

      fbAuth.onAuthStateChanged(authInstance, function (user) {
        if (boxCheckingEmailVerified && validTenantUser(user) && user.emailVerified !== true) {
          return;
        }
        authResolved = true;
        // Notifica no fim deste turno, depois de currentUser e do menu refletirem a resposta.
        Promise.resolve().then(notifyResolved);
        if (validTenantUser(user)) {
          var wasLoggedIn = validTenantUser(currentUser);
          currentUser = user;
          writeLoginMark();
          ensureLink(user.uid);
          // Sessão logada nunca alimenta anúncio: com cookies aceitos e sem identificar agora (a identificação já nega),
          // nega na hora. Com cookies recusados os anúncios já estão negados e nada é coletado.
          if (!wasLoggedIn && readConsent() === 'granted' && !linkConfirmed(user.uid)) denyAdSignals();
          cancelOneTap();
          renderWidget();
          syncIdentityState(false);
          if (loginBoxOpen && !boxOwnsLogin) closeLoginBox(true);
        } else {
          var wasUser = currentUser !== null;
          // Marca de login ainda presente quando o Firebase responde sem usuário: houve sessão neste navegador e ela saiu
          // (por exemplo, logout em outra aba antes da primeira resposta daqui). Conta como saída, igual a wasUser.
          var hadSession = wasUser || loginMarkedInBrowser();
          var hadIdentity = wasUser || activeUid !== null || headSentUid;
          var hadAdsBlocked = adsBlockedInBrowser();
          currentUser = null;
          removeLoginMark();
          // Saiu aqui ou em outra aba (o Firebase propaga): o One Tap não reaparece nesta aba até um novo login.
          if (hadSession) sessionSet(ONE_TAP_SUPPRESSED_KEY, '1');
          renderWidget();
          syncIdentityState(hadIdentity);
          if (hadSession && hadAdsBlocked && readConsent() === 'granted' && !adsBlockedInBrowser()) restoreAdSignals();
          maybeStartOneTap();
        }
        emitWindowEvent('guifav-auth-change');
      });
      return true;
    }).catch(function () {
      firebasePromise = null;
      logWarn('Firebase indisponivel');
      return false;
    });
    return firebasePromise;
  }

  function shouldCheckSession() {
    var consent = readConsent();
    if (consent === null) return false;
    // Com a recusa, o UID é apagado sem o SDK. A marca de login ainda exige confirmar a sessão.
    return !loginOnDemand || loginMarkedInBrowser() || (consent === 'granted' && hasRawHeatingUid());
  }

  if (typeof w.addEventListener === 'function') {
    w.addEventListener('guifav-consent', function (e) {
      var detail = e && e.detail;
      // Fora do curso, a resposta ao banner basta mesmo se o navegador impedir a gravação.
      if (!loginOnDemand || shouldCheckSession()) loadFirebase();
      if (detail === 'granted') {
        // "Sim" com sessão confirmada nesta página, sem a marca ainda legível pelo consent.js (armazenamento bloqueado):
        // nega aqui também. O consent.js já nega com a marca ou o vínculo; a identificação, quando acontece agora, nega tudo.
        var identifyingNow = validTenantUser(currentUser) && linkConfirmed(currentUser.uid);
        if (validTenantUser(currentUser) && !loginMarkedInBrowser() && !linkGrantedInBrowser() && !identifyingNow) denyAdSignals();
        syncIdentityState(false);
        maybeStartOneTap();
      } else {
        syncIdentityState(true);
        maybeStartOneTap();
      }
    });

    w.addEventListener('storage', function (e) {
      var k = e ? e.key : null;
      if (k !== null && k !== CONSENT_KEY && k !== LINK_KEY && k !== UID_KEY && k !== LOGIN_KEY) return;
      // Outra aba entrou na conta ou ligou o vínculo: com cookies aceitos, os anúncios e sinais saem aqui também, sem
      // esperar o Firebase propagar (nem depender dele carregar).
      if ((k === LOGIN_KEY && loginMarkedInBrowser()) || (k === LINK_KEY && linkGrantedInBrowser())) {
        // A identificação desta aba já nega tudo; a condição só evita repetir a chamada.
        var identifiedHere = validTenantUser(currentUser) && linkConfirmed(currentUser.uid);
        if (readConsent() === 'granted' && !identifiedHere) denyAdSignals();
      } else if ((k === LOGIN_KEY || (k === LINK_KEY && activeUid === null && !headSentUid))
        && readConsent() === 'granted' && !adsBlockedInBrowser()) {
        // Outra aba saiu da conta (marca apagada) ou desligou o vínculo, e aqui não sobra sessão, marca nem vínculo:
        // volta ao consentimento comum sem depender do Firebase desta aba. Com user_id ativo, o clearUserId devolve.
        restoreAdSignals();
      }
      if (k === LOGIN_KEY) {
        // Marca apagada em outra aba = saída da conta neste navegador: o One Tap não reaparece nesta aba até um novo
        // login, mesmo que o Firebase daqui ainda não tenha respondido.
        if (!loginMarkedInBrowser()) {
          sessionSet(ONE_TAP_SUPPRESSED_KEY, '1');
          cancelOneTap();
        } else if (!firebasePromise) {
          // Outra aba entrou na conta: agora há sessão salva neste navegador (como numa página aberta depois do login),
          // então esta aba carrega o Firebase para refletir a conta, mesmo sem o aviso de cookies respondido.
          loadFirebase();
        }
        return;
      }
      if (shouldCheckSession()) loadFirebase();
      if (k === UID_KEY) {
        if (!authResolved) {
          // Antes de o Firebase responder: outra aba que renova o mesmo uid não muda nada; uid apagado, vencido ou
          // de outra pessoa é revogação feita lá (Sair, desligar, banner Não), e o user_id do <head> sai daqui também.
          var other = readHeatingUid();
          if ((other === null || (headUid !== null && other !== headUid)) && (activeUid !== null || headSentUid)) {
            clearUserId(false);
          } else if (headSentUid) {
            scheduleUidExpiry();
          }
          return;
        }
        // Chave apagada em outra aba limpa aqui também, mesmo com as 3 condições valendo nesta aba: pelo evento não dá
        // para distinguir "Sair" lá (que apaga a chave antes do signOut) de um vencimento sem o Firebase confirmar, e
        // renovar reidentificaria por instantes quem acabou de sair. A próxima página volta a identificar.
        if (!validTenantUser(currentUser) || readHeatingUid() !== currentUser.uid) {
          if (activeUid !== null || headSentUid) clearUserId(false);
        } else {
          syncIdentityState(false, true);
        }
        return;
      }
      if (validTenantUser(currentUser) && readConsent() === 'granted' && readHeatingLink(currentUser.uid) === 'granted') {
        syncIdentityState(false);
      } else {
        // Antes de o Firebase responder, só uma revogação de fato (cookies não aceitos, vínculo desligado) limpa;
        // a outra aba ligar o vínculo ou aceitar os cookies não apaga o uid do <head>.
        syncIdentityState(authResolved || readConsent() !== 'granted' || !linkGrantedInBrowser());
      }
      if (k === CONSENT_KEY || k === null) maybeStartOneTap();
    });
  }

  if (typeof d.addEventListener === 'function') {
    d.addEventListener('visibilitychange', function () {
      if (d.visibilityState === 'visible' && (activeUid !== null || headSentUid)) checkUidExpiry();
    });
  }

  // Lido pelo consent.js no "Sim" do banner: com sessão logada ou vínculo ligado, os anúncios continuam negados.
  w.guifavAuthIdentified = function () {
    return adsBlockedInBrowser();
  };

  // Supõe que o <head> mandou o user_id sempre que o heating-uid-v1 vale; o <head> também exige a marca de envio desta
  // aba, então numa aba nova isso só causa um user_id: null defensivo a mais (nunca identifica nem devolve anúncios).
  var headUid = readConsent() === 'granted' ? readHeatingUid() : null;
  headSentUid = headUid !== null;
  if (readConsent() !== 'granted') removeHeatingUid();
  if (headSentUid) scheduleUidExpiry();
  renderWidget();

  if (shouldCheckSession()) {
    loadFirebase();
  } else {
    sessionProbe = hasSavedFirebaseSession().then(function (has) {
      sessionProbe = null;
      if (has) loadFirebase();
    });
  }

  // Gatilho do curso publicado só aqui, depois de a detecção da sessão começar: um require() de dentro do ouvinte do
  // guifav-auth-gate (clique feito antes de o auth.js chegar) já encontra o Firebase ou a detecção em curso.
  w.guifavAuthGate = {
    logged: function () {
      return validTenantUser(currentUser);
    },
    require: gateRequire,
    ready: gateReady,
    signOut: performSignOut,
    firstName: function () {
      return validTenantUser(currentUser) ? firstName(currentUser) : null;
    },
    displayName: function () {
      return validTenantUser(currentUser) ? fullName(currentUser) : null;
    },
    // Progresso dos cursos (#221, parte 2): o uid da conta atual do tenant (troca de conta) e o ID token dela, que o
    // Worker verifica antes de gravar ou devolver o progresso. Sem conta do tenant: null.
    uid: function () {
      return validTenantUser(currentUser) ? currentUser.uid : null;
    },
    // Em uma conta vinculada, só o token da requisição identifica o provedor desta sessão.
    idTokenResult: function () {
      var u = currentUser;
      if (!validTenantUser(u)) return Promise.resolve(null);
      var result;
      if (typeof u.getIdTokenResult === 'function') {
        result = u.getIdTokenResult();
      } else if (typeof u.getIdToken === 'function') {
        result = Promise.resolve(u.getIdToken()).then(function (token) { return { token: token }; });
      } else {
        return Promise.resolve(null);
      }
      return Promise.resolve(result).then(function (r) {
        if (currentUser !== u || !validTenantUser(u) || !r || typeof r.token !== 'string' || !r.token) return null;
        return { token: r.token, signInProvider: r.signInProvider || null };
      }, function () { return null; });
    },
    idToken: function () {
      var u = validTenantUser(currentUser) ? currentUser : null;
      if (!u || typeof u.getIdToken !== 'function') return Promise.resolve(null);
      return Promise.resolve(u.getIdToken()).then(function (t) {
        return validTenantUser(currentUser) && currentUser.uid === u.uid && typeof t === 'string' && t ? t : null;
      }, function () { return null; });
    }
  };
  emitWindowEvent('guifav-auth-gate');
})();
