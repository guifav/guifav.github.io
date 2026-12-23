// Confirmação da união de contas em /conta/unir/ (#304, PR 2B):
// - Lê o token #t=... do fragmento na entrada, limpa a URL imediatamente e guarda o token apenas na memória.
// - Sem sessão: abre o login por window.guifavAuthGate.require().
// - Com outra conta (403): oferece sair (signOut) e entrar novamente.
// - Nunca confirma automaticamente: só envia POST /conta/vinculos/confirmar no clique em "Unir contas".
// - O pedido e a confirmação levam a conta lida em GET /conta/vinculos: se ela mudar no caminho, o servidor recusa (#350).
(function () {
  var w = window;
  var d = document;
  var API_BASE = 'https://insights.guifav.dev';
  var VINCULOS_URL = API_BASE + '/conta/vinculos';
  var PEDIDO_URL = API_BASE + '/conta/vinculos/pedido';
  var CONFIRMAR_URL = API_BASE + '/conta/vinculos/confirmar';
  var GATE_WAIT_MS = 5000;

  // Primeira operação síncrona: ler #t=... só para memória e limpar o fragmento da URL antes de carregar auth.js.
  var token = '';
  try {
    var rawHash = (w.location && typeof w.location.hash === 'string') ? w.location.hash : '';
    var hashBody = rawHash.replace(/^#/, '');
    if (hashBody) {
      if (typeof URLSearchParams === 'function') {
        token = new URLSearchParams(hashBody).get('t') || '';
      } else {
        var pairs = hashBody.split('&');
        for (var hi = 0; hi < pairs.length; hi++) {
          var eq = pairs[hi].indexOf('=');
          var key = eq >= 0 ? pairs[hi].slice(0, eq) : pairs[hi];
          if (key === 't') {
            token = eq >= 0 ? decodeURIComponent(pairs[hi].slice(eq + 1)) : '';
            break;
          }
        }
      }
      token = typeof token === 'string' ? token.trim() : '';
    }
  } catch (e) {
    token = '';
  }
  try {
    if (w.location && w.location.hash) {
      if (w.history && typeof w.history.replaceState === 'function') {
        w.history.replaceState(null, '', (w.location.pathname || '/conta/unir/') + (w.location.search || ''));
      } else {
        w.location.hash = '';
      }
    }
  } catch (e) { /* ignora */ }

  var mainEl = d.getElementById('unir-main');
  if (!mainEl) return;

  var carregandoEl = d.getElementById('unir-carregando');
  var entrarEl = d.getElementById('unir-entrar');
  var entrarBtn = d.getElementById('unir-btn-entrar');
  var entrarStatusEl = d.getElementById('unir-entrar-status');
  var outraContaEl = d.getElementById('unir-outra-conta');
  var outraContaMsgEl = d.getElementById('unir-outra-conta-msg');
  var trocarBtn = d.getElementById('unir-btn-trocar');
  var outraContaStatusEl = d.getElementById('unir-outra-conta-status');
  var revisarEl = d.getElementById('unir-revisar');
  var emailAdicionalEl = d.getElementById('unir-email-adicional');
  var emailPrincipalEl = d.getElementById('unir-email-principal');
  var outrosWrapEl = d.getElementById('unir-outros-wrap');
  var outrosOrigemEl = d.getElementById('unir-outros-origem');
  var outrosListaEl = d.getElementById('unir-outros-lista');
  var resumoListaEl = d.getElementById('unir-resumo-lista');
  var confirmarErroEl = d.getElementById('unir-confirmar-erro');
  var confirmarBtn = d.getElementById('unir-btn-confirmar');
  var sucessoEl = d.getElementById('unir-sucesso');
  var sucessoMsgEl = d.getElementById('unir-sucesso-msg');
  var erroEl = d.getElementById('unir-erro');
  var erroTituloEl = d.getElementById('unir-erro-titulo');
  var erroMsgEl = d.getElementById('unir-erro-msg');
  var tentarBtn = d.getElementById('unir-btn-tentar');

  var gate = null;
  var gateTimer = null;
  var currentUid = null;
  var conta = ''; // conta do resumo na tela, só na memória
  var pedidoReqSeq = 0;
  var pedidoLoading = false;
  var pedidoLoaded = false;
  var confirmReqSeq = 0;
  var confirming = false;
  var confirmed = false;
  var terminalError = false;
  var switchingAccount = false;

  var ERROR_SPECS = {
    pedido_invalido: {
      titulo: 'Pedido não encontrado',
      msg: 'Este link não é válido ou o pedido não foi encontrado. Confira o link no email ou peça um novo na sua conta.',
      retry: false,
      terminal: true
    },
    outra_conta_logada: {
      titulo: 'Outra conta aberta',
      msg: 'Você está logado em outra conta. Saia e entre com a conta que fez o pedido para continuar.',
      retry: false,
      terminal: false
    },
    ja_na_conta: {
      titulo: 'Email já unido',
      msg: 'Este email já faz parte desta conta.',
      retry: false,
      terminal: true
    },
    pedido_expirado: {
      titulo: 'Link expirado ou já usado',
      msg: 'Este link expirou ou já foi usado. Peça um novo na sua conta.',
      retry: false,
      terminal: true
    },
    outra_conta: {
      titulo: 'Email em outra conta',
      msg: 'Este email já está unido a outra conta.',
      retry: false,
      terminal: true
    },
    limite: {
      titulo: 'Limite de emails atingido',
      msg: 'A união ultrapassa o limite de 3 emails adicionais.',
      retry: false,
      terminal: true
    },
    restricao: {
      titulo: 'Não foi possível unir',
      msg: 'Não é possível unir estes emails por uma restrição de histórico ou remoção em uma das contas. Escreva para contact@guifav.dev.',
      retry: false,
      terminal: true
    },
    erro_interno: {
      titulo: 'Erro temporário',
      msg: 'Não foi possível verificar o pedido de união agora. Tente novamente em instantes.',
      retry: true,
      terminal: false
    }
  };

  function showPanel(target) {
    var all = [carregandoEl, entrarEl, outraContaEl, revisarEl, sucessoEl, erroEl];
    for (var i = 0; i < all.length; i++) {
      if (all[i]) all[i].hidden = all[i] !== target;
    }
  }

  function clearChildren(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function setStatus(el, msg) {
    if (!el) return;
    el.textContent = msg || '';
    el.hidden = !msg;
  }

  function parseJsonSafe(res) {
    if (!res || typeof res.json !== 'function') return Promise.resolve(null);
    return Promise.resolve(res.json()).catch(function () { return null; });
  }

  function contaMudou(res, data) {
    return Boolean(res && res.status === 409 && data && data.codigo === 'conta_mudou');
  }

  function describeError(data, status) {
    var code = data && typeof data.codigo === 'string' ? data.codigo : '';
    var spec = Object.prototype.hasOwnProperty.call(ERROR_SPECS, code) ? ERROR_SPECS[code] : null;
    var serverMsg = (data && typeof data.erro === 'string' && data.erro) ? data.erro : '';
    if (spec) {
      return {
        codigo: code,
        titulo: spec.titulo,
        msg: serverMsg || spec.msg,
        retry: spec.retry,
        terminal: spec.terminal
      };
    }
    if (status === 429) {
      return {
        codigo: '429',
        titulo: 'Muitas tentativas',
        msg: serverMsg || 'Muitas requisições. Tente novamente em instantes.',
        retry: true,
        terminal: false
      };
    }
    if (status === 404) {
      return {
        codigo: 'pedido_invalido',
        titulo: ERROR_SPECS.pedido_invalido.titulo,
        msg: serverMsg || ERROR_SPECS.pedido_invalido.msg,
        retry: false,
        terminal: true
      };
    }
    if (status === 410) {
      return {
        codigo: 'pedido_expirado',
        titulo: ERROR_SPECS.pedido_expirado.titulo,
        msg: serverMsg || ERROR_SPECS.pedido_expirado.msg,
        retry: false,
        terminal: true
      };
    }
    return {
      codigo: code || 'desconhecido',
      titulo: 'Não foi possível continuar',
      msg: serverMsg || 'Não foi possível verificar o pedido agora. Tente novamente em instantes.',
      retry: true,
      terminal: false
    };
  }

  function showErrorPanel(info) {
    if (info && info.terminal) {
      terminalError = true;
      token = '';
    }
    if (erroTituloEl) erroTituloEl.textContent = (info && info.titulo) || 'Não foi possível continuar';
    if (erroMsgEl) erroMsgEl.textContent = (info && info.msg) || 'Não foi possível verificar o pedido agora.';
    if (tentarBtn) {
      tentarBtn.hidden = !(info && info.retry);
      tentarBtn.disabled = false;
    }
    showPanel(erroEl);
  }

  function buildSummaryRow(text) {
    var li = d.createElement('li');
    li.setAttribute('class', 'conta-row');
    var div = d.createElement('div');
    div.setAttribute('class', 'conta-row-t');
    div.textContent = text;
    li.appendChild(div);
    return li;
  }

  function renderResumo(data) {
    if (emailAdicionalEl) emailAdicionalEl.textContent = data.email;
    if (emailPrincipalEl) emailPrincipalEl.textContent = data.principal;

    var outros = Array.isArray(data.outros) ? data.outros : [];
    clearChildren(outrosListaEl);
    if (outros.length > 0 && outrosWrapEl && outrosListaEl) {
      if (outrosOrigemEl) outrosOrigemEl.textContent = data.email;
      for (var i = 0; i < outros.length; i++) {
        if (typeof outros[i] === 'string' && outros[i].trim()) {
          outrosListaEl.appendChild(buildSummaryRow(outros[i].trim()));
        }
      }
      outrosWrapEl.hidden = outrosListaEl.children.length === 0;
    } else if (outrosWrapEl) {
      outrosWrapEl.hidden = true;
    }

    var resumo = (data && data.resumo && typeof data.resumo === 'object') ? data.resumo : {};
    var aulas = typeof resumo.aulas === 'number' && resumo.aulas > 0 ? resumo.aulas : 0;
    var salvos = typeof resumo.salvos === 'number' && resumo.salvos > 0 ? resumo.salvos : 0;
    var temPerfil = Boolean(resumo.perfil);

    clearChildren(resumoListaEl);
    if (resumoListaEl) {
      resumoListaEl.appendChild(
        buildSummaryRow(
          aulas === 0
            ? 'Nenhuma aula concluída para transferir'
            : (aulas === 1 ? '1 aula concluída nos cursos' : aulas + ' aulas concluídas nos cursos')
        )
      );
      resumoListaEl.appendChild(
        buildSummaryRow(
          salvos === 0
            ? 'Nenhum artigo salvo para transferir'
            : (salvos === 1 ? '1 artigo salvo' : salvos + ' artigos salvos')
        )
      );
      resumoListaEl.appendChild(
        buildSummaryRow(
          temPerfil
            ? 'Dados de perfil preenchidos (preenchem campos em branco na conta principal)'
            : 'Nenhum dado de perfil para preencher'
        )
      );
    }

    setStatus(confirmarErroEl, '');
    if (confirmarBtn) {
      confirmarBtn.disabled = false;
      confirmarBtn.textContent = 'Unir contas';
    }
    showPanel(revisarEl);
  }

  function clearReviewDom() {
    if (emailAdicionalEl) emailAdicionalEl.textContent = '';
    if (emailPrincipalEl) emailPrincipalEl.textContent = '';
    if (outrosOrigemEl) outrosOrigemEl.textContent = '';
    if (sucessoMsgEl) sucessoMsgEl.textContent = '';
    if (outraContaMsgEl) outraContaMsgEl.textContent = '';
    setStatus(confirmarErroEl, '');
    clearChildren(outrosListaEl);
    clearChildren(resumoListaEl);
    if (outrosWrapEl) outrosWrapEl.hidden = true;
  }

  function invalidateConfirm() {
    confirmReqSeq += 1;
    confirming = false;
    clearReviewDom();
    if (!confirmed && confirmarBtn) {
      confirmarBtn.disabled = false;
      confirmarBtn.textContent = 'Unir contas';
    }
  }

  function showEntrarPanel(msg) {
    setStatus(entrarStatusEl, msg || '');
    if (entrarBtn) entrarBtn.disabled = false;
    showPanel(entrarEl);
  }

  function showOutraContaPanel(msg) {
    if (outraContaMsgEl) outraContaMsgEl.textContent = msg || ERROR_SPECS.outra_conta_logada.msg;
    setStatus(outraContaStatusEl, '');
    if (trocarBtn) trocarBtn.disabled = false;
    showPanel(outraContaEl);
  }

  function loadPedido(uid, aviso, relido) {
    if (confirmed || terminalError || !token || !gate || !gate.logged()) return;
    if (typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') {
      showErrorPanel({
        titulo: 'Erro no navegador',
        msg: 'Não foi possível verificar o pedido neste navegador.',
        retry: false,
        terminal: false
      });
      return;
    }

    var reqSeq = ++pedidoReqSeq;
    pedidoLoading = true;
    pedidoLoaded = false;
    conta = '';
    showPanel(carregandoEl);
    function atual() {
      return reqSeq === pedidoReqSeq && uid === currentUid && !confirmed && !terminalError && token && gate && gate.logged();
    }

    Promise.resolve(gate.idToken()).then(function (idToken) {
      if (!atual()) return;
      if (!idToken) {
        showEntrarPanel('Sua sessão expirou. Entre novamente.');
        return;
      }
      return w.fetch(VINCULOS_URL, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + idToken }
      }).then(function (res) {
        return parseJsonSafe(res).then(function (data) {
          if (!atual()) return;
          if (res && res.status === 401) {
            showEntrarPanel('Sua sessão expirou. Entre novamente.');
            return;
          }
          if (!res || !res.ok || !data || typeof data.conta !== 'string' || !data.conta) {
            // Falha da leitura, não do pedido: o link continua valendo para tentar de novo.
            showErrorPanel(describeError(null, res && res.status === 429 ? 429 : 0));
            return;
          }
          conta = data.conta;
          return w.fetch(PEDIDO_URL, {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + idToken,
              'Content-Type': 'application/json',
              'x-conta-esperada': conta
            },
            body: JSON.stringify({ token: token })
          });
        });
      }).then(function (res) {
        if (!res || !atual()) return;
        return parseJsonSafe(res).then(function (data) {
          if (!atual()) return;
          if (res && res.ok && data && typeof data.principal === 'string' && data.principal && typeof data.email === 'string' && data.email) {
            pedidoLoaded = true;
            renderResumo(data);
            if (aviso) setStatus(confirmarErroEl, aviso);
            return;
          }
          if (res && res.status === 401) {
            showEntrarPanel('Sua sessão expirou. Entre novamente.');
            return;
          }
          // A conta mudou entre a leitura e o pedido: relê uma vez. Se a recusa se repetir, mostra o erro comum, porque a
          // mensagem do servidor manda recarregar a página, e o link se perderia.
          if (contaMudou(res, data)) {
            if (!relido) {
              loadPedido(uid, aviso, true);
              return;
            }
            data = null;
          }
          var info = describeError(data, res ? res.status : 0);
          if (info.codigo === 'outra_conta_logada' || (res && res.status === 403 && info.codigo !== 'restricao')) {
            showOutraContaPanel(info.msg);
            return;
          }
          showErrorPanel(info);
        });
      });
    }).catch(function () {
      if (reqSeq !== pedidoReqSeq || uid !== currentUid || confirmed || terminalError) return;
      showErrorPanel({
        titulo: 'Falha de conexão',
        msg: 'Não foi possível verificar o pedido agora. Confira sua conexão e tente novamente.',
        retry: true,
        terminal: false
      });
    }).finally(function () {
      if (reqSeq === pedidoReqSeq) {
        pedidoLoading = false;
      }
    });
  }

  function syncAuth() {
    var logged = Boolean(gate && gate.logged());
    if (!logged) {
      if (switchingAccount && !confirmed && !terminalError) return;
      invalidateConfirm();
      currentUid = null;
      pedidoLoaded = false;
      if (confirmed || terminalError || !token) {
        showErrorPanel({
          titulo: 'Sessão encerrada',
          msg: 'Você saiu da conta. Feche esta página ou volte para a área da conta.',
          retry: false,
          terminal: false
        });
        return;
      }
      showEntrarPanel('');
      return;
    }
    var uid = typeof gate.uid === 'function' ? gate.uid() : '__logged__';
    if (confirmed || terminalError || !token) {
      if (uid && uid === currentUid) return;
      invalidateConfirm();
      currentUid = uid;
      pedidoLoaded = false;
      showErrorPanel({
        titulo: 'Conta alterada',
        msg: 'Você trocou de conta após encerrar este pedido. Feche esta página ou volte para a área da conta.',
        retry: false,
        terminal: false
      });
      return;
    }
    if (uid && uid === currentUid) {
      if (pedidoLoaded) {
        showPanel(revisarEl);
        return;
      }
      if (pedidoLoading) return;
    }
    invalidateConfirm();
    currentUid = uid;
    pedidoLoaded = false;
    loadPedido(uid);
  }

  function bindGate(g) {
    if (gate || !g || terminalError || !token) return;
    gate = g;
    if (gateTimer) {
      clearTimeout(gateTimer);
      gateTimer = null;
    }
    var readyPromise = typeof gate.ready === 'function'
      ? Promise.resolve(gate.ready())
      : Promise.resolve(Boolean(typeof gate.logged === 'function' && gate.logged()));
    readyPromise.then(syncAuth, syncAuth);
  }

  if (entrarBtn) {
    entrarBtn.addEventListener('click', function () {
      if (confirmed || terminalError || !token) return;
      if (!gate || typeof gate.require !== 'function') {
        setStatus(entrarStatusEl, 'O login está disponível apenas em guifav.dev.');
        return;
      }
      entrarBtn.disabled = true;
      setStatus(entrarStatusEl, 'Abrindo o login...');
      Promise.resolve(gate.require()).then(function (ok) {
        if (ok) {
          setStatus(entrarStatusEl, '');
          syncAuth();
        } else {
          entrarBtn.disabled = false;
          setStatus(entrarStatusEl, 'O login não foi concluído. Tente de novo.');
        }
      }, function () {
        entrarBtn.disabled = false;
        setStatus(entrarStatusEl, 'O login não foi concluído. Tente de novo.');
      });
    });
  }

  if (trocarBtn) {
    trocarBtn.addEventListener('click', function () {
      if (confirmed || terminalError || !token || !gate) return;
      if (typeof gate.signOut !== 'function' || typeof gate.require !== 'function') {
        setStatus(outraContaStatusEl, 'Use o menu da conta no topo da página para sair.');
        return;
      }
      switchingAccount = true;
      trocarBtn.disabled = true;
      setStatus(outraContaStatusEl, 'Saindo da conta atual...');
      var signedOut = false;
      Promise.resolve(gate.signOut())
        .then(function () {
          signedOut = true;
          setStatus(outraContaStatusEl, 'Abrindo o login...');
          return gate.require();
        })
        .then(function (ok) {
          switchingAccount = false;
          if (ok && gate.logged()) {
            setStatus(outraContaStatusEl, '');
            invalidateConfirm();
            currentUid = null;
            pedidoLoaded = false;
            syncAuth();
          } else if (signedOut && !gate.logged()) {
            invalidateConfirm();
            currentUid = null;
            pedidoLoaded = false;
            trocarBtn.disabled = false;
            showEntrarPanel('O login não foi concluído. Entre com a conta que fez o pedido para continuar.');
          } else {
            trocarBtn.disabled = false;
            setStatus(outraContaStatusEl, 'O login não foi concluído. Tente de novo.');
          }
        })
        .catch(function () {
          switchingAccount = false;
          trocarBtn.disabled = false;
          if (signedOut && !gate.logged()) {
            invalidateConfirm();
            currentUid = null;
            pedidoLoaded = false;
            showEntrarPanel('O login não foi concluído. Entre com a conta que fez o pedido para continuar.');
          } else {
            setStatus(outraContaStatusEl, 'Não foi possível trocar de conta. Tente de novo.');
          }
        });
    });
  }

  if (confirmarBtn) {
    confirmarBtn.addEventListener('click', function () {
      if (confirming || confirmed || terminalError || !token || !gate || !gate.logged()) return;
      if (typeof gate.idToken !== 'function' || typeof w.fetch !== 'function') {
        setStatus(confirmarErroEl, 'Não foi possível confirmar a união neste navegador.');
        return;
      }
      var reqSeq = ++confirmReqSeq;
      var uid = currentUid;
      confirming = true;
      confirmarBtn.disabled = true;
      confirmarBtn.textContent = 'Unindo...';
      setStatus(confirmarErroEl, '');

      Promise.resolve(gate.idToken()).then(function (idToken) {
        if (reqSeq !== confirmReqSeq || confirmed || terminalError || uid !== currentUid || !gate || !gate.logged()) return;
        if (!idToken) {
          showEntrarPanel('Sua sessão expirou. Entre novamente.');
          return;
        }
        return w.fetch(CONFIRMAR_URL, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + idToken,
            'Content-Type': 'application/json',
            'x-conta-esperada': conta
          },
          body: JSON.stringify({ token: token })
        }).then(function (res) {
          if (reqSeq !== confirmReqSeq || confirmed || terminalError || uid !== currentUid || !gate || !gate.logged()) return;
          return parseJsonSafe(res).then(function (data) {
            if (reqSeq !== confirmReqSeq || confirmed || terminalError || uid !== currentUid || !gate || !gate.logged()) return;
            if (res && res.ok && data && data.ok) {
              confirmed = true;
              token = '';
              var principal = typeof data.principal === 'string' && data.principal ? data.principal : '';
              var extras = Array.isArray(data.adicionais)
                ? data.adicionais.map(function (it) { return it && it.email; }).filter(Boolean)
                : [];
              if (sucessoMsgEl) {
                sucessoMsgEl.textContent = principal
                  ? ('Os emails foram unidos na conta principal ' + principal
                    + (extras.length ? ' (adicionais: ' + extras.join(', ') + ')' : '')
                    + '. Você pode entrar com qualquer um deles para acessar os mesmos dados.')
                  : 'As contas foram unidas com sucesso.';
              }
              showPanel(sucessoEl);
              return;
            }
            if (res && res.status === 401) {
              showEntrarPanel('Sua sessão expirou. Entre novamente.');
              return;
            }
            if (contaMudou(res, data)) {
              // Mostra o resumo da conta atual e espera um novo clique.
              invalidateConfirm();
              loadPedido(uid, 'A conta deste login mudou e a união não foi feita. Confira os dados antes de tentar de novo.');
              return;
            }
            var info = describeError(data, res ? res.status : 0);
            if (info.codigo === 'outra_conta_logada' || (res && res.status === 403 && info.codigo !== 'restricao')) {
              showOutraContaPanel(info.msg);
              return;
            }
            if (info.terminal) {
              showErrorPanel(info);
              return;
            }
            setStatus(confirmarErroEl, info.msg);
          });
        });
      }).catch(function () {
        if (reqSeq !== confirmReqSeq || confirmed || terminalError || uid !== currentUid) return;
        setStatus(confirmarErroEl, 'Não foi possível confirmar a união agora. Confira sua conexão e tente novamente.');
      }).finally(function () {
        if (reqSeq !== confirmReqSeq || uid !== currentUid) return;
        confirming = false;
        if (!confirmed && confirmarBtn) {
          confirmarBtn.disabled = false;
          confirmarBtn.textContent = 'Unir contas';
        }
      });
    });
  }

  if (tentarBtn) {
    tentarBtn.addEventListener('click', function () {
      if (confirmed || terminalError || !token) return;
      invalidateConfirm();
      currentUid = null;
      pedidoLoaded = false;
      syncAuth();
    });
  }

  if (!token) {
    showErrorPanel(ERROR_SPECS.pedido_invalido);
    return;
  }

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
  } else {
    gateTimer = setTimeout(function () {
      gateTimer = null;
      if (!gate && !terminalError && !confirmed) {
        showErrorPanel({
          titulo: 'Login indisponível',
          msg: 'O login está disponível apenas em guifav.dev.',
          retry: false,
          terminal: false
        });
      }
    }, GATE_WAIT_MS);
  }
})();
