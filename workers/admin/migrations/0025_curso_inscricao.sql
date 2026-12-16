-- #306. O uid original identifica os eventos de heating, mesmo se o login
-- no site gerar outro uid. Retenção de produto, remoção por --forget-curso.
CREATE TABLE curso_inscricao (
  curso TEXT NOT NULL CHECK (length(curso) BETWEEN 1 AND 64 AND curso GLOB '[a-z0-9]*' AND curso NOT GLOB '*[^a-z0-9-]*'),
  email TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(trim(email))),
  status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'unsubscribed', 'bounced', 'churned', 'lead')),
  emails INTEGER NOT NULL DEFAULT 0 CHECK (emails IN (0, 1) AND (emails = 0 OR status = 'active')),
  fonte TEXT NOT NULL CHECK (fonte IN ('web_email_form', 'google_login', 'site')),
  nome TEXT,
  uid TEXT CHECK (length(uid) BETWEEN 1 AND 128 AND uid NOT GLOB '*[^0-9A-Za-z]*'),
  -- O primeiro uid confirmado na origem substitui o da prévia. Logins
  -- posteriores nunca alteram essa referência dos eventos de heating.
  uid_importado INTEGER NOT NULL DEFAULT 0 CHECK (uid_importado IN (0,1) AND (uid_importado=0 OR uid IS NOT NULL)),
  criada_em TEXT NOT NULL CHECK (length(criada_em) = 24 AND criada_em IS strftime('%Y-%m-%dT%H:%M:%fZ', criada_em)),
  -- Na virada, uma decisão no site prevalece sobre o delta do Firestore.
  -- Um bit por aula (1..31), inclusive quando a linha de progresso já foi apagada.
  aulas_locais INTEGER NOT NULL DEFAULT 0 CHECK (typeof(aulas_locais) = 'integer' AND aulas_locais BETWEEN 0 AND 2147483647),
  sem_praticar INTEGER NOT NULL DEFAULT 0 CHECK (typeof(sem_praticar) = 'integer' AND sem_praticar >= 0),
  proxima_aula INTEGER CHECK (proxima_aula IS NULL OR
    (uid IS NULL AND typeof(proxima_aula) = 'integer' AND proxima_aula BETWEEN 1 AND 32)),
  ultimo_email_em TEXT CHECK (ultimo_email_em IS NULL OR
    (length(ultimo_email_em) = 24 AND ultimo_email_em IS strftime('%Y-%m-%dT%H:%M:%fZ', ultimo_email_em))),
  -- Mesmas restrições da 0006 e do validador origem.ts.
  origin_channel TEXT CHECK (origin_channel IN ('busca','assistente','social','email','pago','outro_site','direto','desconhecida')),
  origin_source TEXT CHECK (origin_source IN ('google','bing','chatgpt','perplexity','claude','copilot','gemini','linkedin','youtube','github','outro')),
  utm_source TEXT CHECK (length(utm_source) BETWEEN 1 AND 64 AND utm_source NOT GLOB '*[^a-z0-9._-]*'),
  utm_medium TEXT CHECK (length(utm_medium) BETWEEN 1 AND 64 AND utm_medium NOT GLOB '*[^a-z0-9._-]*'),
  utm_campaign TEXT CHECK (length(utm_campaign) BETWEEN 1 AND 64 AND utm_campaign NOT GLOB '*[^a-z0-9._-]*'),
  landing_path TEXT CHECK (length(landing_path) BETWEEN 1 AND 200 AND substr(landing_path, 1, 1) = '/'
    AND instr(landing_path, '//') = 0 AND landing_path NOT GLOB '*[^A-Za-z0-9/._-]*'),
  PRIMARY KEY (curso, email)
);
CREATE INDEX curso_inscricao_envios ON curso_inscricao (curso, status, emails, ultimo_email_em);

-- A remoção da inscrição elimina também as reservas pendentes.
CREATE TABLE curso_email_envio (
  curso TEXT NOT NULL,
  email TEXT NOT NULL,
  chave TEXT NOT NULL CHECK (length(chave) BETWEEN 1 AND 64),
  estado TEXT NOT NULL CHECK (estado IN ('reservado','enviado','falhou')),
  tentativas INTEGER NOT NULL CHECK (typeof(tentativas) = 'integer' AND tentativas >= 1),
  atualizado_em TEXT NOT NULL CHECK (length(atualizado_em) = 24 AND atualizado_em IS strftime('%Y-%m-%dT%H:%M:%fZ', atualizado_em)),
  PRIMARY KEY (curso, email, chave),
  FOREIGN KEY (curso, email) REFERENCES curso_inscricao (curso, email) ON DELETE CASCADE
);
CREATE INDEX curso_email_envio_pendentes ON curso_email_envio (curso, estado, atualizado_em);
