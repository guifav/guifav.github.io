// Consentimento de cookies (issue #68), compartilhado pela home, pelo portfólio e pelo blog.
//
// O padrão é negado: o script inline do GA4 de cada página chama gtag('consent','default', tudo 'denied')
// antes do config e, se o visitante já aceitou, gtag('consent','update', tudo 'granted'). É o Consent Mode
// avançado: sem aceite, o GA4 manda só sinais sem cookie e sem identificador. O Microsoft Clarity só carrega
// depois do aceite (window.guifavClarity, definido no script inline do Clarity).
//
// Este arquivo:
// - mostra o card de consentimento (texto explicativo, link para a política e botões Aceitar e Recusar; em
//   /privacidade/ aparece no rodapé e no ChatGPT no dia a dia ocupa espaço na própria página) enquanto não
//   há escolha válida;
// - grava a escolha em localStorage "consent-v1" ({v: "granted"|"denied", t: epoch ms}), válida por 365 dias;
// - Aceitar: consent update granted (se a sessão já está identificada, concede só analytics_storage e mantém
//   ad_storage/ad_user_data/ad_personalization negados) e carrega o Clarity; Recusar: consent update denied e apaga os
//   cookies do GA4 e do Clarity (se o Clarity já estava gravando, recarrega a página para ele parar);
// - qualquer link com data-consent-open (o "Cookies" do rodapé) reabre o card;
// - Escape fecha o card sem alterar nem gravar a escolha;
// - texto em português ou inglês conforme o idioma da página (e muda junto com o seletor de idioma).
// Sem localStorage, o banner aparece a cada página e nada é gravado; sem gtag, nada quebra.
(function () {
  var d = document;
  var KEY = 'consent-v1';
  var MAX_AGE = 365 * 24 * 3600 * 1000;
  var LINK_KEY = 'heating-link-v1';
  var LOGIN_KEY = 'heating-login-v1';
  var UID_RE = /^[0-9A-Za-z]{1,128}$/;
  var POLICY = '/privacidade/#cookies';
  var TEXT = {
    pt: {
      q: 'Usamos cookies para entender quais artigos, cursos e ferramentas realmente ajudam você.',
      yes: 'Aceitar',
      no: 'Recusar',
      policy: 'Política de privacidade'
    },
    en: {
      q: 'We use cookies to understand which articles, courses, and tools actually help you.',
      yes: 'Accept',
      no: 'Decline',
      policy: 'Privacy policy'
    }
  };
  var ALL = ['ad_storage', 'ad_user_data', 'ad_personalization', 'analytics_storage'];
  var banner = null;
  var parts = null; // q, policy, yes, no
  var isCourse = d.documentElement.getAttribute('data-curso-texto') === 'chatgpt-no-dia-a-dia';
  var isModal = false;
  var prevFocus = null;

  function read() {
    try {
      var c = JSON.parse(localStorage.getItem(KEY) || 'null');
      // Idade finita e não negativa: data futura ou Infinity (t: 1e400) nunca vale como escolha.
      if (c && (c.v === 'granted' || c.v === 'denied') && typeof c.t === 'number' && Date.now() - c.t >= 0 && Date.now() - c.t < MAX_AGE) return c.v;
    } catch (e) { /* sem storage ou valor quebrado: sem escolha */ }
    return null;
  }

  function write(v) {
    try { localStorage.setItem(KEY, JSON.stringify({ v: v, t: Date.now() })); } catch (e) { /* sem storage */ }
  }

  // #197 corte 2: navegador com o vínculo do login ligado (heating-link-v1 granted, 365 dias) nunca alimenta anúncio,
  // a mesma regra do snippet do <head>; o user_id em si é decidido pelo snippet e pelo auth.js.
  function hasHeatingLinkGranted() {
    try {
      var k = JSON.parse(localStorage.getItem(LINK_KEY) || 'null');
      if (k && k.v === 'granted' && typeof k.uid === 'string' && UID_RE.test(k.uid) && typeof k.t === 'number') {
        var age = Date.now() - k.t;
        return age >= 0 && age < MAX_AGE;
      }
    } catch (e) { /* sem storage ou valor quebrado */ }
    return false;
  }

  // Sessão logada (marca gravada pelo auth.js quando o Firebase confirma a conta, 365 dias): também nega anúncio.
  function hasLoginMark() {
    try {
      var g = JSON.parse(localStorage.getItem(LOGIN_KEY) || 'null');
      if (g && typeof g.t === 'number') {
        var age = Date.now() - g.t;
        return age >= 0 && age < MAX_AGE;
      }
    } catch (e) { /* sem storage ou valor quebrado */ }
    return false;
  }

  function isIdentified() {
    if (hasHeatingLinkGranted() || hasLoginMark()) return true;
    try {
      if (typeof window.guifavAuthIdentified === 'function' && window.guifavAuthIdentified()) return true;
    } catch (e) { /* ignora */ }
    return false;
  }

  function consent(v) {
    var o = {};
    var blocked = v === 'granted' && isIdentified();
    if (blocked) {
      o.ad_storage = 'denied';
      o.ad_user_data = 'denied';
      o.ad_personalization = 'denied';
      o.analytics_storage = 'granted';
    } else {
      for (var i = 0; i < ALL.length; i++) o[ALL[i]] = v;
    }
    if (typeof window.gtag !== 'function') return;
    window.gtag('consent', 'update', o);
    // No "Sim", os dois sinais de anúncio acompanham o consentimento na hora, sem depender do auth.js (carregado depois):
    // desligados com sessão logada ou vínculo ligado, ligados de novo no consentimento comum.
    if (v === 'granted') {
      window.gtag('set', 'allow_google_signals', !blocked);
      window.gtag('set', 'allow_ad_personalization_signals', !blocked);
    }
  }

  function clearCookies() {
    var names = (d.cookie || '').split(';').map(function (c) { return c.split('=')[0].trim(); });
    var host = location.hostname.replace(/\.$/, '');
    for (var i = 0; i < names.length; i++) {
      var n = names[i];
      if (!/^(_ga|_ga_.+|_gid|_gcl_.+|_clck|_clsk|CLID|MUID|_uetsid|_uetvid)$/.test(n)) continue;
      var past = n + '=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
      d.cookie = past;
      d.cookie = past + '; domain=' + host;
      d.cookie = past + '; domain=.' + host;
    }
  }

  function lang() { return /^en(?:-|$)/i.test(d.documentElement.lang || '') ? 'en' : 'pt'; }

  function paint() {
    if (!banner) return;
    var t = TEXT[lang()];
    parts.q.textContent = t.q;
    parts.policy.textContent = t.policy;
    parts.yes.textContent = t.yes;
    parts.no.textContent = t.no;
    banner.setAttribute('aria-label', t.q);
  }

  function focusEl(node) {
    if (node && typeof node.focus === 'function') {
      try { node.focus(); } catch (e) { /* elemento fora do DOM */ }
    }
  }

  function hide() {
    if (!banner || banner.hidden) return;
    var returnFocus = isModal || (isCourse && banner.contains(d.activeElement));
    banner.hidden = true;
    var restore = prevFocus;
    prevFocus = null;
    if (!returnFocus) return;
    if (isCourse && !restore) restore = d.querySelector('nav[aria-label="Principal"] a[href]');
    if (restore && restore !== d.body) focusEl(restore);
  }

  function notify(v) {
    try {
      if (typeof window.dispatchEvent === 'function' && typeof window.CustomEvent === 'function') {
        window.dispatchEvent(new window.CustomEvent('guifav-consent', { detail: v }));
      }
    } catch (e) { /* sem CustomEvent */ }
  }

  function choose(v) {
    write(v);
    consent(v);
    hide();
    notify(v);
    if (v === 'granted') {
      if (typeof window.guifavClarity === 'function') window.guifavClarity();
    } else {
      clearCookies();
      // O Clarity não para depois de carregado: se ele está rodando nesta página (só carrega depois de um Sim),
      // recarrega para ela voltar sem ele. Não depende do que estava gravado (storage bloqueado, outra aba).
      if (window.clarity) location.reload();
    }
  }

  function el(tag, attrs, parent) {
    var e = d.createElement(tag);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }

  function isPolicyPage() {
    try {
      var p = String((location && location.pathname) || '');
      return p === '/privacidade' || p.indexOf('/privacidade/') === 0;
    } catch (e) {
      return false;
    }
  }

  function show(opener) {
    var wasHidden = !banner || banner.hidden;
    if (!banner) {
      var bar = isCourse || isPolicyPage();
      isModal = !bar;
      banner = el('div', { 'class': bar ? 'consent consent-bar' : 'consent', role: isCourse ? 'region' : 'dialog', 'aria-live': 'polite' });
      if (isModal) banner.setAttribute('aria-modal', 'true');
      var card = el('div', { 'class': 'consent-card' }, banner);
      var p = el('p', {}, card);
      parts = { q: el('span', {}, p) };
      p.appendChild(d.createTextNode(' '));
      parts.policy = el('a', { href: POLICY }, p);
      var btns = el('div', { 'class': 'consent-btns' }, card);
      parts.yes = el('button', { type: 'button', 'class': 'consent-yes' }, btns);
      parts.no = el('button', { type: 'button', 'class': 'consent-no' }, btns);
      parts.yes.addEventListener('click', function () { choose('granted'); });
      parts.no.addEventListener('click', function () { choose('denied'); });
      if (!isCourse) d.body.appendChild(banner);
    }
    if (isCourse) {
      // Na primeira visita a barra vem antes do conteúdo. O link Cookies
      // traz a mesma barra para junto do rodapé, mesmo se já estiver aberta.
      if (opener) {
        prevFocus = opener;
        d.body.appendChild(banner);
      } else {
        d.body.prepend(banner);
      }
    }
    if (isModal && wasHidden) {
      var cur = d.activeElement;
      prevFocus = cur && cur !== parts.policy && cur !== parts.yes && cur !== parts.no ? cur : null;
    }
    paint();
    banner.hidden = false;
    if (isModal || (isCourse && opener)) focusEl(parts.yes);
  }

  d.addEventListener('keydown', function (e) {
    if (!banner || banner.hidden || !e) return;
    if (e.key === 'Escape') {
      hide();
      return;
    }
    if (isModal && e.key === 'Tab' && parts) {
      var items = [parts.policy, parts.yes, parts.no];
      var idx = items.indexOf(d.activeElement);
      if (e.shiftKey) {
        if (idx <= 0) {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          focusEl(items[items.length - 1]);
        }
      } else if (idx === -1 || idx === items.length - 1) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        focusEl(items[0]);
      }
    }
  });

  d.addEventListener('click', function (e) {
    var t = e.target;
    var a = t && t.closest ? t.closest('[data-consent-open]') : null;
    if (a) {
      if (e.preventDefault) e.preventDefault();
      show(a);
      return;
    }
    // Depois do handler do seletor de idioma (que roda no próprio botão), o texto acompanha.
    if (t && t.closest && t.closest('#lang-toggle')) paint();
  });

  if (!read()) show();
})();
