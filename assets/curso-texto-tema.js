// O site.js já aplicou o tema e registrou o clique, inclusive na página de arquivos.
(function () {
  'use strict';
  const root = document.documentElement;
  const button = document.getElementById('theme-toggle');
  if (!button || root.lang !== 'pt-BR' || root.dataset.cursoTexto !== 'chatgpt-no-dia-a-dia') return;

  function label() {
    const dark = document.body.getAttribute('data-theme') === 'dark';
    button.setAttribute('aria-label', dark ? 'Usar tema claro' : 'Usar tema escuro');
  }
  label();
  button.addEventListener('click', label);
})();
