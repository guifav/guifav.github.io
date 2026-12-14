-- Área logada /conta/ (issue #284, corte 1): perfil do usuário (só D1 neste corte; colunas crm_* ficam nulas até o
-- corte 2) e controle de trava de 24 horas para pedidos de remoção LGPD (sem email em claro).
--
-- `user_profiles`: guarda o perfil opcional preenchido em `/conta/#perfil` (nome, cargo, empresa e site da empresa)
-- associado ao email normalizado em minúsculas extraído exclusivamente do ID token Google verificado.
-- As colunas `crm_name`, `crm_role`, `crm_company_id` e `crm_synced_at` guardam o snapshot do último valor enviado ao
-- Twenty (corte 2) para preservar edições manuais no CRM; o upsert de PUT /conta/perfil nunca as sobrescreve.
-- Remoção: `blog-src/scripts/conversoes_sync.py --forget --apply` apaga a linha pelo email.
CREATE TABLE IF NOT EXISTS user_profiles (
  email TEXT PRIMARY KEY NOT NULL
    CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(email)),
  name TEXT
    CHECK (name IS NULL OR length(name) <= 200),
  role TEXT
    CHECK (role IS NULL OR length(role) <= 200),
  company TEXT
    CHECK (company IS NULL OR length(company) <= 200),
  company_website TEXT
    CHECK (company_website IS NULL OR length(company_website) <= 255),
  updated_at TEXT NOT NULL
    -- Mesmo formato dos demais carimbos (AAAA-MM-DDTHH:MM:SS.mmmZ), em GLOBs de até 50 caracteres (limite do D1; 0015).
    CHECK (
      length(updated_at) = 24
      AND substr(updated_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND substr(updated_at, 11, 9) GLOB 'T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]'
      AND substr(updated_at, 20, 5) GLOB '.[0-9][0-9][0-9]Z'
    ),
  crm_name TEXT
    CHECK (crm_name IS NULL OR length(crm_name) <= 200),
  crm_role TEXT
    CHECK (crm_role IS NULL OR length(crm_role) <= 200),
  crm_company_id TEXT
    CHECK (crm_company_id IS NULL OR (length(crm_company_id) BETWEEN 1 AND 64 AND crm_company_id NOT GLOB '*[^0-9A-Za-z-]*')),
  crm_synced_at TEXT
    CHECK (
      crm_synced_at IS NULL OR (
        length(crm_synced_at) = 24
        AND substr(crm_synced_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
        AND substr(crm_synced_at, 11, 9) GLOB 'T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]'
        AND substr(crm_synced_at, 20, 5) GLOB '.[0-9][0-9][0-9]Z'
      )
    )
);

-- Trava de 1 pedido de remoção LGPD a cada 24 horas por titular (issue #284, corte 1).
-- Não guarda o email em claro: só o HMAC-SHA256 (64 caracteres hexadecimais minúsculos) de `lgpd-pedido-v1\n` + email
-- normalizado com FORGET_HMAC_KEY (prefixo próprio, mesmo segredo de `forgotten`, `heating_optout` e `email_bloqueado`).
-- Em POST /conta/lgpd-remocao, o Worker adquire primeiro um lease curto atômico de 60 s (`now - 24 h + 60 s`) com
-- `INSERT ... ON CONFLICT(email_hmac) DO UPDATE SET pedido_em = excluded.pedido_em WHERE lgpd_pedidos.pedido_em <= ?`
-- antes de chamar o Resend (respondendo 429 se já houver trava ou lease ativo, inclusive na virada do dia UTC),
-- envia ao Resend com prazo menor que o lease (30 s < 60 s), `Idempotency-Key` estável por titular (`lgpd-<32 hex>`,
-- TTL de 24 h no Resend) e payload estável sem data variável no corpo, trata `409 concurrent_idempotent_requests`
-- como `429` mantendo o lease curto, libera condicionalmente o lease (`DELETE FROM lgpd_pedidos WHERE email_hmac = ?
-- AND pedido_em = ?`) em outras falhas ou timeout (com expiração automática em 60 s mesmo se o DELETE falhar) e só
-- promove `pedido_em` para a trava real de 24 h (carimbo pós-2xx) após `2xx` do Resend (se a promoção pós-envio falhar no D1,
-- loga sem PII e responde 200).
-- Remoção: `blog-src/scripts/conversoes_sync.py --forget --apply` apaga a linha pelo `email_hmac`.
CREATE TABLE IF NOT EXISTS lgpd_pedidos (
  email_hmac TEXT PRIMARY KEY NOT NULL
    CHECK (length(email_hmac) = 64 AND email_hmac NOT GLOB '*[^0-9a-f]*'),
  pedido_em TEXT NOT NULL
    CHECK (
      length(pedido_em) = 24
      AND substr(pedido_em, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND substr(pedido_em, 11, 9) GLOB 'T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]'
      AND substr(pedido_em, 20, 5) GLOB '.[0-9][0-9][0-9]Z'
    )
);
