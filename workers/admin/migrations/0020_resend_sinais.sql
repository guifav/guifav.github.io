-- Sinais do Resend, corte A (issue #250, épico #197): o webhook passa a gravar devolução permanente (`email_bounce`),
-- descadastro e reinscrição (`email_descadastro`, `email_reinscricao`, por escopo em `ref`: `conta` ou `topico`) e,
-- em cada evento de email, o disparo de origem (`campanha`, o `broadcast_id` do Resend, UUID em minúsculas) e o
-- Message-ID do envio (`mensagem`, para ligar respostas no corte D, #253). No clique, `ua_classe` guarda só a classe do
-- navegador (`navegador`, `scanner` ou `desconhecido`), nunca o user agent nem o IP. Colunas novas anuláveis: as linhas
-- antigas ficam com nulo. O CHECK de `signal` não muda sem recriar a tabela no SQLite: mesmo padrão atômico da 0019 (cria
-- a nova com os mesmos CHECKs, copia, apaga a antiga, renomeia e recria os índices). Nenhum trigger nesta tabela.

CREATE TABLE engagement_events_new (
  id TEXT PRIMARY KEY NOT NULL
    CHECK (length(id) BETWEEN 1 AND 128 AND id NOT GLOB '*[^0-9A-Za-z:_.-]*'),
  context TEXT NOT NULL
    CHECK (
      context = 'site'
      OR (
        context GLOB 'curso:[a-z0-9]*'
        AND length(context) BETWEEN 7 AND 70
        AND substr(context, 7) NOT GLOB '*[^a-z0-9-]*'
      )
    ),
  email TEXT NOT NULL
    CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(email)),
  signal TEXT NOT NULL
    CHECK (signal IN (
      'email_entregue', 'email_aberto', 'email_clicado', 'email_spam',
      'newsletter_confirmada', 'material_pedido', 'material_baixado',
      'curso_cadastro', 'curso_aula', 'curso_aula_aberta', 'curso_prompt',
      'site_visita', 'site_engajada', 'site_agende', 'site_contato',
      'email_bounce', 'email_descadastro', 'email_reinscricao'
    )),
  source TEXT NOT NULL
    CHECK (source IN ('resend', 'conversoes', 'curso', 'ga4')),
  ref TEXT
    CHECK (length(ref) BETWEEN 1 AND 128 AND ref NOT GLOB '*[^0-9A-Za-z:_.-]*'),
  occurred_at TEXT NOT NULL
    CHECK (
      length(occurred_at) = 24 AND substr(occurred_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND substr(occurred_at, 11, 9) GLOB 'T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]' AND substr(occurred_at, 20, 5) GLOB '.[0-9][0-9][0-9]Z'
    ),
  recorded_at TEXT NOT NULL
    CHECK (
      length(recorded_at) = 24 AND substr(recorded_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND substr(recorded_at, 11, 9) GLOB 'T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]' AND substr(recorded_at, 20, 5) GLOB '.[0-9][0-9][0-9]Z'
    ),
  link TEXT
    CHECK (
      link IS NULL OR (
        length(link) BETWEEN 10 AND 2048
        AND (substr(link, 1, 8) = 'https://' OR substr(link, 1, 7) = 'http://')
        AND link NOT GLOB '*[^!-~]*'
        AND link NOT GLOB '*[?#@]*'
      )
    ),
  campanha TEXT
    CHECK (
      campanha IS NULL OR (
        length(campanha) = 36
        AND campanha NOT GLOB '*[^0-9a-f-]*'
        AND substr(campanha, 9, 1) = '-' AND substr(campanha, 14, 1) = '-'
        AND substr(campanha, 19, 1) = '-' AND substr(campanha, 24, 1) = '-'
      )
    ),
  mensagem TEXT
    CHECK (
      mensagem IS NULL OR (
        length(mensagem) BETWEEN 5 AND 300
        AND substr(mensagem, 1, 1) = '<' AND substr(mensagem, -1, 1) = '>'
        AND mensagem NOT GLOB '*[^!-~]*'
        AND mensagem GLOB '<*@*>'
      )
    ),
  ua_classe TEXT
    CHECK (ua_classe IS NULL OR ua_classe IN ('navegador', 'scanner', 'desconhecido'))
);

INSERT INTO engagement_events_new (id, context, email, signal, source, ref, link, occurred_at, recorded_at)
SELECT id, context, email, signal, source, ref, link, occurred_at, recorded_at FROM engagement_events;

DROP TABLE engagement_events;
ALTER TABLE engagement_events_new RENAME TO engagement_events;

CREATE INDEX IF NOT EXISTS engagement_events_context_email_occurred ON engagement_events (context, email, occurred_at);
CREATE INDEX IF NOT EXISTS engagement_events_email ON engagement_events (email);
CREATE INDEX IF NOT EXISTS engagement_events_signal_ref ON engagement_events (signal, ref);
CREATE INDEX IF NOT EXISTS engagement_events_mensagem ON engagement_events (mensagem) WHERE mensagem IS NOT NULL;
CREATE INDEX IF NOT EXISTS engagement_events_campanha ON engagement_events (campanha) WHERE campanha IS NOT NULL;
