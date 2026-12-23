/* Módulo compartilhado de certificados e publicação no LinkedIn (issue #305).
   Compatível com navegador (window.guifavCertificado) e testes em Node (module.exports). */
(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  root.guifavCertificado = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var CERTIFICADOS_API = 'https://insights.guifav.dev/conta/certificados';
  var LINKEDIN_AUTH_URL = 'https://insights.guifav.dev/linkedin/autorizar';
  var LINKEDIN_CHANNEL = 'guifav-linkedin-oauth';
  var NOME_MIN = 2;
  var NOME_MAX = 120;
  var TEXTO_MAX = 3000;
  // Controle, formatação e caracteres que não aparecem na tela (o mesmo teste de certificados.ts no Worker).
  var NOME_INVALIDO_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
  var AUTORIZACAO_MS = 10 * 60 * 1000; // o mesmo prazo do login com LinkedIn e da página /conta/linkedin/
  var AVISO_INCERTO = 'Não recebemos a confirmação do LinkedIn. O post pode ter sido publicado: confira seu perfil antes de publicar novamente.';

  var SUBTITULOS_CURSO = {
    'chatgpt-no-dia-a-dia': 'Trinta e uma aulas em texto para usar o ChatGPT em reuniões, emails, documentos e na rotina de trabalho.',
    'sutskever-30': 'Os 30 artigos da lista de leitura atribuída a Ilya Sutskever, explicados em português, na ordem dos pré-requisitos.'
  };

  function validarNome(raw) {
    if (typeof raw !== 'string') {
      return { ok: false, erro: 'Informe o nome completo.' };
    }
    if (NOME_INVALIDO_RE.test(raw)) {
      return { ok: false, erro: 'O nome contém caracteres inválidos.' };
    }
    var nome = raw.trim();
    var tamanho = Array.from(nome).length;
    if (tamanho < NOME_MIN) {
      return { ok: false, erro: 'O nome precisa ter pelo menos ' + NOME_MIN + ' caracteres.' };
    }
    if (tamanho > NOME_MAX) {
      return { ok: false, erro: 'O nome pode ter no máximo ' + NOME_MAX + ' caracteres. Encurte antes de emitir.' };
    }
    if (!/\p{L}/u.test(nome)) {
      return { ok: false, erro: 'O nome precisa ter letras.' };
    }
    return { ok: true, nome: nome };
  }

  function postSugeridoLinkedin(cert) {
    var url = cert && cert.url ? String(cert.url) : '';
    var curso = cert && cert.curso ? String(cert.curso) : '';
    var titulo = String((cert && cert.curso_titulo) || '');
    if (curso === 'sutskever-30') {
      return [
        'Concluí o curso ' + titulo + ', do Guilherme Favaron, passando pelos 30 artigos da lista atribuída a Ilya Sutskever explicados em português.',
        '',
        'Cada aula cobre o argumento completo do artigo original na ordem dos pré-requisitos, de complexidade e redes recorrentes até atenção, leis de escala e superinteligência.',
        '',
        'Certificado: ' + url
      ].join('\n');
    }
    if (curso === 'chatgpt-no-dia-a-dia') {
      return [
        'Concluí o curso ' + titulo + ', do Guilherme Favaron, com 31 aulas práticas para usar o ChatGPT no trabalho.',
        '',
        'O curso passa por reuniões, emails e documentos, e cada aula termina com um exercício para fazer na hora. É gratuito e está aberto em guifav.dev.',
        '',
        'Certificado: ' + url
      ].join('\n');
    }
    return [
      'Concluí o curso ' + titulo + ', do Guilherme Favaron, na plataforma guifav.dev.',
      '',
      'Certificado: ' + url
    ].join('\n');
  }

  function linkedinAddToProfileUrl(cert) {
    var base = 'https://www.linkedin.com/profile/add';
    var params = [
      ['startTask', 'CERTIFICATION_NAME'],
      ['name', String((cert && cert.curso_titulo) || '')],
      ['organizationName', 'Guilherme Favaron'],
      ['issueYear', String((cert && cert.concluido_ano_sp) || '')],
      ['issueMonth', String((cert && cert.concluido_mes_sp) || '')],
      ['certUrl', String((cert && cert.url) || '')],
      ['certId', String((cert && cert.codigo) || '')]
    ];
    return base + '?' + params.map(function (p) {
      return encodeURIComponent(p[0]) + '=' + encodeURIComponent(p[1]);
    }).join('&');
  }

  function linkedinShareFallbackUrl(cert) {
    var url = cert && cert.url ? String(cert.url) : 'https://guifav.dev/cursos/';
    return 'https://www.linkedin.com/sharing/share-offsite/?url=' + encodeURIComponent(url);
  }

  function gerarState() {
    var alfabeto = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_-';
    var cryptoObj = root && root.crypto;
    if (!cryptoObj || typeof cryptoObj.getRandomValues !== 'function') {
      throw new Error('crypto.getRandomValues indisponível');
    }
    var out = '';
    var buf = new Uint8Array(32);
    cryptoObj.getRandomValues(buf);
    for (var i = 0; i < buf.length; i += 1) {
      out += alfabeto[buf[i] & 63];
    }
    return out;
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function wrapLines(ctx, text, maxWidth) {
    var words = String(text || '').split(/\s+/);
    var lines = [];
    var current = '';
    for (var i = 0; i < words.length; i += 1) {
      var word = words[i];
      if (!word) continue;
      var test = current ? current + ' ' + word : word;
      if (ctx.measureText(test).width <= maxWidth) {
        current = test;
      } else {
        if (current) lines.push(current);
        if (ctx.measureText(word).width <= maxWidth) {
          current = word;
        } else {
          // Quebra palavra muito longa caractere a caractere para não estourar a margem.
          var chunk = '';
          for (var j = 0; j < word.length; j += 1) {
            var nextChunk = chunk + word[j];
            if (ctx.measureText(nextChunk).width > maxWidth && chunk) {
              lines.push(chunk);
              chunk = word[j];
            } else {
              chunk = nextChunk;
            }
          }
          current = chunk;
        }
      }
    }
    if (current) lines.push(current);
    return lines;
  }

  function drawMixedStatement(ctx, x, y, maxWidth, lineHeight, segments) {
    var tokens = [];
    for (var i = 0; i < segments.length; i += 1) {
      var seg = segments[i];
      var parts = String(seg.text || '').split(/(\s+)/);
      for (var j = 0; j < parts.length; j += 1) {
        if (parts[j]) tokens.push({ text: parts[j], bold: Boolean(seg.bold) });
      }
    }
    var lines = [[]];
    var lineW = 0;
    for (var k = 0; k < tokens.length; k += 1) {
      var tk = tokens[k];
      ctx.font = (tk.bold ? '700 ' : '400 ') + '30px Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      var w = ctx.measureText(tk.text).width;
      if (/^\s+$/.test(tk.text) && lines[lines.length - 1].length === 0) continue;
      if (lineW + w > maxWidth && lines[lines.length - 1].length > 0 && !/^\s+$/.test(tk.text)) {
        lines.push([]);
        lineW = 0;
      }
      lines[lines.length - 1].push({ text: tk.text, bold: tk.bold, width: w });
      lineW += w;
    }
    for (var ln = 0; ln < lines.length; ln += 1) {
      var cursorX = x;
      var items = lines[ln];
      for (var m = 0; m < items.length; m += 1) {
        var it = items[m];
        ctx.font = (it.bold ? '700 ' : '400 ') + '30px Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
        ctx.fillStyle = '#171717';
        ctx.fillText(it.text, cursorX, y + ln * lineHeight);
        cursorX += it.width;
      }
    }
    return y + lines.length * lineHeight;
  }

  function renderCertificadoPng(cert, doc) {
    var d = doc || (root && root.document);
    if (!d || typeof d.createElement !== 'function') {
      return Promise.reject(new Error('document indisponível para desenhar o certificado'));
    }
    var W = 1600;
    var H = 1120;
    var canvas = d.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    var ctx = canvas.getContext('2d');
    if (!ctx) {
      return Promise.reject(new Error('contexto 2D indisponível'));
    }

    var fontStack = 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    var monoStack = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

    // Fundo externo neutro
    ctx.fillStyle = '#fafafa';
    ctx.fillRect(0, 0, W, H);

    // Cartão principal
    var cardX = 64;
    var cardY = 64;
    var cardW = W - 128;
    var cardH = H - 128;

    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.08)';
    ctx.shadowBlur = 36;
    ctx.shadowOffsetY = 14;
    roundRectPath(ctx, cardX, cardY, cardW, cardH, 20);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.restore();

    // Barra superior #FFBE00 dentro do clip do cartão
    ctx.save();
    roundRectPath(ctx, cardX, cardY, cardW, cardH, 20);
    ctx.clip();
    ctx.fillStyle = '#FFBE00';
    ctx.fillRect(cardX, cardY, cardW, 14);
    ctx.restore();

    // Borda sutil
    roundRectPath(ctx, cardX, cardY, cardW, cardH, 20);
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#e5e5e5';
    ctx.stroke();

    var leftX = cardX + 92;
    var rightX = cardX + cardW - 92;
    var contentW = rightX - leftX;

    ctx.textBaseline = 'top';

    // Cabeçalho do certificado
    ctx.font = '700 18px ' + fontStack;
    ctx.fillStyle = '#525252';
    ctx.fillText('CERTIFICADO DE CONCLUSÃO', leftX, cardY + 90);

    var pillLabel = 'guifav.dev';
    ctx.font = '700 18px ' + fontStack;
    var pillTextW = ctx.measureText(pillLabel).width;
    var pillW = pillTextW + 36;
    var pillH = 38;
    var pillX = rightX - pillW;
    var pillY = cardY + 80;
    roundRectPath(ctx, pillX, pillY, pillW, pillH, 19);
    ctx.fillStyle = '#f5f5f5';
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = '#e5e5e5';
    ctx.stroke();
    ctx.fillStyle = '#171717';
    ctx.fillText(pillLabel, pillX + 18, pillY + 9);

    // Miolo
    ctx.font = '400 24px ' + fontStack;
    ctx.fillStyle = '#525252';
    ctx.fillText('Certifico que', leftX, cardY + 236);

    var nome = String((cert && cert.nome) || '');
    var nomeSize = 64;
    if (nome.length > 42) nomeSize = 52;
    if (nome.length > 72) nomeSize = 42;
    ctx.font = '800 ' + nomeSize + 'px ' + fontStack;
    ctx.fillStyle = '#171717';
    var nomeLines = wrapLines(ctx, nome, contentW).slice(0, 3);
    var nomeY = cardY + 280;
    var nomeLH = Math.round(nomeSize * 1.15);
    for (var i = 0; i < nomeLines.length; i += 1) {
      ctx.fillText(nomeLines[i], leftX, nomeY + i * nomeLH);
    }

    var stmtY = Math.max(cardY + 382, nomeY + nomeLines.length * nomeLH + 22);
    var cursoTitulo = String((cert && cert.curso_titulo) || '');
    var totalAulas = Number(cert && cert.total_aulas);
    var afterStmtY = drawMixedStatement(ctx, leftX, stmtY, Math.min(contentW, 1180), 45, [
      { text: 'concluiu o curso ', bold: false },
      { text: cursoTitulo, bold: true },
      { text: ' com 100% das ' + totalAulas + ' aulas registradas na plataforma guifav.dev.', bold: false }
    ]);

    var subtitulo = SUBTITULOS_CURSO[(cert && cert.curso) || ''] || '';
    if (subtitulo) {
      ctx.font = '400 21px ' + fontStack;
      ctx.fillStyle = '#525252';
      var subLines = wrapLines(ctx, subtitulo, Math.min(contentW, 1080)).slice(0, 3);
      for (var s = 0; s < subLines.length; s += 1) {
        ctx.fillText(subLines[s], leftX, afterStmtY + 14 + s * 32);
      }
    }

    // Rodapé do cartão
    var footLineY = cardY + cardH - 224;
    ctx.beginPath();
    ctx.moveTo(leftX, footLineY);
    ctx.lineTo(rightX, footLineY);
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#e5e5e5';
    ctx.stroke();

    var col1X = leftX;
    var col2X = leftX + Math.round(contentW * 0.36);
    var col3X = leftX + Math.round(contentW * 0.67);
    var rowTop = footLineY + 34;

    ctx.font = '700 14px ' + fontStack;
    ctx.fillStyle = '#525252';
    ctx.fillText('INSTRUTOR', col1X, rowTop);
    ctx.fillText('CONCLUÍDO EM', col2X, rowTop);
    ctx.fillText('VERIFICAÇÃO', col3X, rowTop);

    ctx.font = '600 22px ' + fontStack;
    ctx.fillStyle = '#171717';
    ctx.fillText('Guilherme Favaron', col1X, rowTop + 26);
    ctx.fillText(String((cert && cert.concluido_em_sp) || ''), col2X, rowTop + 26);

    var codigo = String((cert && cert.codigo) || '');
    ctx.font = '600 20px ' + monoStack;
    ctx.fillText(codigo, col3X, rowTop + 28);

    ctx.font = '400 15px ' + fontStack;
    ctx.fillStyle = '#525252';
    ctx.fillText('guifav.dev/cursos/' + String((cert && cert.curso) || '') + '/', col1X, rowTop + 60);
    ctx.fillText('Horário de Brasília', col2X, rowTop + 60);
    ctx.fillText('guifav.dev/certificados/' + codigo, col3X, rowTop + 60);

    ctx.font = '400 14px ' + fontStack;
    ctx.fillStyle = '#525252';
    ctx.fillText(
      'Este certificado atesta a conclusão das ' + totalAulas + ' aulas acompanhadas na plataforma guifav.dev, sem avaliação ou prova de conhecimento.',
      leftX,
      cardY + cardH - 86
    );

    return new Promise(function (resolve, reject) {
      if (typeof canvas.toBlob !== 'function') {
        reject(new Error('toBlob indisponível'));
        return;
      }
      canvas.toBlob(function (blob) {
        if (!blob) {
          reject(new Error('não foi possível gerar a imagem PNG'));
          return;
        }
        resolve(blob);
      }, 'image/png');
    });
  }

  function baixarCertificadoPng(cert, doc, win) {
    var d = doc || (root && root.document);
    var w = win || root;
    return renderCertificadoPng(cert, d).then(function (blob) {
      if (!w || !w.URL || typeof w.URL.createObjectURL !== 'function' || !d) {
        return blob;
      }
      var objUrl = w.URL.createObjectURL(blob);
      var a = d.createElement('a');
      a.href = objUrl;
      a.download = 'certificado-' + String((cert && cert.curso) || 'curso') + '-' + String((cert && cert.codigo) || 'cert') + '.png';
      if (d.body && typeof d.body.appendChild === 'function') {
        d.body.appendChild(a);
        a.click();
        d.body.removeChild(a);
      } else if (typeof a.click === 'function') {
        a.click();
      }
      setTimeout(function () {
        if (typeof w.URL.revokeObjectURL === 'function') w.URL.revokeObjectURL(objUrl);
      }, 2000);
      return blob;
    });
  }

  function makeEl(d, tag, cls, text) {
    var el = d.createElement(tag);
    if (cls) el.setAttribute('class', cls);
    if (text !== undefined && text !== null) el.textContent = text;
    return el;
  }

  function imprimirCertificadoPdf(cert, containerEl, doc, win) {
    var d = doc || (root && root.document);
    var w = win || root;
    if (!d || !containerEl) return;
    while (containerEl.firstChild) containerEl.removeChild(containerEl.firstChild);

    var card = makeEl(d, 'div', 'cert-print-card');
    card.appendChild(makeEl(d, 'div', 'cert-print-bar'));

    var inner = makeEl(d, 'div', 'cert-print-inner');
    var head = makeEl(d, 'div', 'cert-print-head');
    head.appendChild(makeEl(d, 'span', 'cert-print-eyebrow', 'Certificado de conclusão'));
    head.appendChild(makeEl(d, 'span', 'cert-print-site', 'guifav.dev'));
    inner.appendChild(head);

    inner.appendChild(makeEl(d, 'p', 'cert-print-lead', 'Certifico que'));
    inner.appendChild(makeEl(d, 'h1', 'cert-print-name', String((cert && cert.nome) || '')));

    var stmt = makeEl(d, 'p', 'cert-print-stmt');
    stmt.appendChild(d.createTextNode('concluiu o curso '));
    stmt.appendChild(makeEl(d, 'strong', '', String((cert && cert.curso_titulo) || '')));
    var totalAulas = Number(cert && cert.total_aulas);
    stmt.appendChild(d.createTextNode(' com 100% das ' + totalAulas + ' aulas registradas na plataforma guifav.dev.'));
    inner.appendChild(stmt);

    var subtitulo = SUBTITULOS_CURSO[(cert && cert.curso) || ''] || '';
    if (subtitulo) inner.appendChild(makeEl(d, 'p', 'cert-print-sub', subtitulo));

    var foot = makeEl(d, 'div', 'cert-print-foot');
    var col1 = makeEl(d, 'div');
    col1.appendChild(makeEl(d, 'div', 'cert-print-k', 'Instrutor'));
    col1.appendChild(makeEl(d, 'div', 'cert-print-v', 'Guilherme Favaron'));
    var col2 = makeEl(d, 'div');
    col2.appendChild(makeEl(d, 'div', 'cert-print-k', 'Conclusão'));
    col2.appendChild(makeEl(d, 'div', 'cert-print-v', String((cert && cert.concluido_em_sp) || '')));
    var col3 = makeEl(d, 'div');
    col3.appendChild(makeEl(d, 'div', 'cert-print-k', 'Código de verificação'));
    col3.appendChild(makeEl(d, 'div', 'cert-print-v cert-print-code', String((cert && cert.codigo) || '')));
    foot.appendChild(col1);
    foot.appendChild(col2);
    foot.appendChild(col3);
    inner.appendChild(foot);

    inner.appendChild(makeEl(
      d,
      'p',
      'cert-print-note',
      'Este certificado atesta a conclusão das ' + totalAulas + ' aulas acompanhadas na plataforma guifav.dev, sem avaliação ou prova de conhecimento.'
    ));

    card.appendChild(inner);
    containerEl.appendChild(card);

    if (w && typeof w.print === 'function') w.print();
  }

  /**
   * Fluxo completo da Entrega 2:
   * 1. Gera `state` aleatório em memória e abre o popup em `/linkedin/autorizar?state=...`.
   * 2. Recebe `{ code, state }` pelo BroadcastChannel `guifav-linkedin-oauth`.
   * 3. Confere `msg.state === state` antes de chamar o Worker; se divergir, nunca envia `POST`.
   * 4. Envia `{ code, texto, imagem PNG }` em `multipart/form-data` para `/conta/certificados/<codigo>/publicar`.
   */
  function publicarNoLinkedin(opts) {
    var o = opts || {};
    var cert = o.cert;
    var texto = typeof o.texto === 'string' ? o.texto.trim() : '';
    if (!cert || !cert.codigo) {
      return Promise.resolve({ ok: false, motivo: 'certificado_invalido', fallback: true, erro: 'Certificado inválido.' });
    }
    if (!texto || texto.length > TEXTO_MAX) {
      return Promise.resolve({ ok: false, motivo: 'texto_invalido', fallback: false, erro: 'O texto deve ter entre 1 e ' + TEXTO_MAX + ' caracteres.' });
    }
    if (!o.pngBlob) {
      return Promise.resolve({ ok: false, motivo: 'imagem_ausente', fallback: true, erro: 'Não foi possível gerar a imagem PNG do certificado.' });
    }
    // Conta que a tela mostrou: o Worker recusa a publicação se este login já resolver para outra (#350).
    if (!o.conta) {
      return Promise.resolve({ ok: false, motivo: 'sessao_expirada', fallback: false, erro: 'Sua sessão expirou. Entre novamente para publicar.' });
    }

    var state = typeof o.stateFn === 'function' ? o.stateFn() : gerarState();
    var openPopup = o.openPopup || (root && typeof root.open === 'function' ? function (u, n, f) { return root.open(u, n, f); } : null);
    var ChannelCtor = o.BroadcastChannelCtor || (root && root.BroadcastChannel);
    var fetchFn = o.fetchFn || (root && root.fetch);
    var FormDataCtor = o.FormDataCtor || (root && root.FormData);
    var timeoutMs = typeof o.timeoutMs === 'number' && o.timeoutMs > 0 ? o.timeoutMs : AUTORIZACAO_MS;

    if (typeof openPopup !== 'function' || typeof ChannelCtor !== 'function' || typeof fetchFn !== 'function' || typeof FormDataCtor !== 'function') {
      return Promise.resolve({
        ok: false,
        motivo: 'navegador_incompativel',
        fallback: true,
        erro: 'Este navegador não suporta a autorização direta. Use o compartilhamento comum.'
      });
    }

    var authUrl = LINKEDIN_AUTH_URL + '?state=' + encodeURIComponent(state);
    var popup = openPopup(authUrl, 'guifav-linkedin-oauth', 'width=600,height=720');
    if (!popup) {
      return Promise.resolve({
        ok: false,
        motivo: 'popup_bloqueado',
        fallback: true,
        erro: 'O navegador bloqueou a janela do LinkedIn. Libere popups ou use o compartilhamento comum.'
      });
    }

    return new Promise(function (resolve) {
      var settled = false;
      var ch = null;
      var authTimer = null;
      var autorizado = false;
      var enviado = false;

      function cleanup() {
        if (authTimer) { clearTimeout(authTimer); authTimer = null; }
        if (ch && typeof ch.close === 'function') {
          try { ch.close(); } catch (e) {}
        }
        ch = null;
      }

      function finish(res) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      }

      function finishIncerto(body) {
        finish({
          ok: false,
          motivo: 'post_incerto',
          possivelmente_publicado: true,
          fallback: true,
          erro: (body && body.possivelmente_publicado && body.erro) || AVISO_INCERTO
        });
      }

      authTimer = setTimeout(function () {
        finish({
          ok: false,
          motivo: 'autorizacao_expirada',
          fallback: true,
          erro: 'A autorização do LinkedIn demorou para retornar. Tente novamente ou use o compartilhamento comum.'
        });
      }, timeoutMs);

      try {
        ch = new ChannelCtor(LINKEDIN_CHANNEL);
      } catch (e) {
        finish({
          ok: false,
          motivo: 'canal_indisponivel',
          fallback: true,
          erro: 'Não foi possível abrir o retorno do LinkedIn. Use o compartilhamento comum.'
        });
        return;
      }

      function onMessage(ev) {
        var msg = ev && ev.data ? ev.data : ev;
        if (!msg || msg.tipo !== 'linkedin-oauth') return;
        // Guarda obrigatória (#305): state divergente nunca chama o Worker. É ignorado, e não encerra a tentativa,
        // porque uma aba antiga do LinkedIn repete a própria mensagem por até 10 minutos.
        if (autorizado || msg.state !== state) return;
        autorizado = true;
        try {
          if (ch && typeof ch.postMessage === 'function') {
            ch.postMessage({ tipo: 'linkedin-oauth-ok', state: state });
          }
        } catch (e) {}
        if (msg.error || !msg.code) {
          finish({
            ok: false,
            motivo: 'permissao_negada',
            fallback: true,
            erro: 'Autorização no LinkedIn não concedida. Você pode usar o compartilhamento comum.'
          });
          return;
        }

        cleanup();
        if (typeof o.aoEnviar === 'function') o.aoEnviar();
        Promise.resolve(typeof o.idToken === 'function' ? o.idToken() : o.idToken).then(function (tok) {
          if (!tok) {
            finish({
              ok: false,
              motivo: 'sessao_expirada',
              fallback: false,
              erro: 'Sua sessão expirou. Entre novamente para publicar.'
            });
            return;
          }
          var fd = new FormDataCtor();
          fd.append('code', String(msg.code));
          fd.append('texto', texto);
          fd.append('imagem', o.pngBlob, 'certificado.png');

          // Daqui em diante, sem uma resposta legível do Worker não dá para saber se o post saiu.
          enviado = true;
          return fetchFn(CERTIFICADOS_API + '/' + encodeURIComponent(cert.codigo) + '/publicar', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + tok, 'x-conta-esperada': o.conta },
            body: fd
          }).then(function (res) {
            return Promise.resolve(res && typeof res.json === 'function' ? res.json() : null)
              .catch(function () { return null; })
              .then(function (body) {
                if (res && res.ok && body && body.ok) {
                  finish({ ok: true, post_id: body.post_id || '' });
                  return;
                }
                if (res && res.status === 409 && body && body.codigo === 'conta_mudou') {
                  finish({ ok: false, motivo: 'conta_mudou', fallback: false, erro: body.erro });
                  return;
                }
                var semConfirmacao = res && (res.ok || res.status === 504 || (!body && res.status >= 500));
                if (!res || semConfirmacao || (body && body.possivelmente_publicado)) {
                  finishIncerto(body);
                  return;
                }
                finish({
                  ok: false,
                  motivo: 'api_erro',
                  fallback: true,
                  erro: (body && body.erro) || 'Não foi possível publicar diretamente no LinkedIn. Use o compartilhamento comum.'
                });
              });
          });
        }).catch(function () {
          if (enviado) {
            finishIncerto(null);
            return;
          }
          finish({
            ok: false,
            motivo: 'rede_erro',
            fallback: true,
            erro: 'Não foi possível confirmar sua sessão, e nada foi enviado ao LinkedIn. Tente novamente.'
          });
        });
      }

      if (typeof ch.addEventListener === 'function') {
        ch.addEventListener('message', onMessage);
      } else {
        ch.onmessage = onMessage;
      }

      // Quem desiste é a pessoa, pelo botão Cancelar: `popup.closed` pode responder true com a janela aberta quando
      // alguma página do LinkedIn se isola da aba que a abriu (Cross-Origin-Opener-Policy).
      if (typeof o.aoAguardar === 'function') {
        o.aoAguardar(function cancelar() {
          if (settled || autorizado) return;
          try { popup.close(); } catch (e) {}
          finish({ ok: false, motivo: 'cancelado', fallback: true, erro: 'Publicação cancelada. Nada foi enviado ao LinkedIn.' });
        });
      }
    });
  }

  return {
    CERTIFICADOS_API: CERTIFICADOS_API,
    LINKEDIN_AUTH_URL: LINKEDIN_AUTH_URL,
    LINKEDIN_CHANNEL: LINKEDIN_CHANNEL,
    NOME_MIN: NOME_MIN,
    NOME_MAX: NOME_MAX,
    TEXTO_MAX: TEXTO_MAX,
    SUBTITULOS_CURSO: SUBTITULOS_CURSO,
    validarNome: validarNome,
    postSugeridoLinkedin: postSugeridoLinkedin,
    linkedinAddToProfileUrl: linkedinAddToProfileUrl,
    linkedinShareFallbackUrl: linkedinShareFallbackUrl,
    gerarState: gerarState,
    renderCertificadoPng: renderCertificadoPng,
    baixarCertificadoPng: baixarCertificadoPng,
    imprimirCertificadoPdf: imprimirCertificadoPdf,
    publicarNoLinkedin: publicarNoLinkedin
  };
});
