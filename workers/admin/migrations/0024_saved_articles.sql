-- Área logada /conta/ (issue #284, corte 3): artigos salvos do blog pelo usuário autenticado.
--
-- `saved_articles`: guarda os slugs de posts de `/blog/<slug>/` salvos pela conta Google (email normalizado em
-- minúsculas, extraído exclusivamente do ID token verificado no Worker) e o estado de leitura (`read` 0 ou 1).
-- O teto de 500 artigos por conta é imposto atomicamente pelo Worker em `PUT /conta/salvos`.
-- Remoção (LGPD): `blog-src/scripts/conversoes_sync.py --forget --apply` apaga todas as linhas do email.
CREATE TABLE IF NOT EXISTS saved_articles (
  email TEXT NOT NULL
    CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(email)),
  slug TEXT NOT NULL
    -- Mesmo padrão de `/blog/<slug>/` em `workers/admin/src/catalogo.ts` e `scripts/check_site.py`, com GLOBs <= 50 chars.
    CHECK (
      length(slug) BETWEEN 1 AND 180
      AND slug NOT GLOB '*[^a-z0-9-]*'
      AND substr(slug, 1, 1) GLOB '[a-z0-9]'
    ),
  read INTEGER NOT NULL DEFAULT 0
    CHECK (read IN (0, 1)),
  saved_at TEXT NOT NULL
    -- Mesmo formato dos demais carimbos (AAAA-MM-DDTHH:MM:SS.mmmZ), em GLOBs de até 50 caracteres (limite do D1; 0015).
    CHECK (
      length(saved_at) = 24
      AND substr(saved_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND substr(saved_at, 11, 9) GLOB 'T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]'
      AND substr(saved_at, 20, 5) GLOB '.[0-9][0-9][0-9]Z'
    ),
  updated_at TEXT NOT NULL
    CHECK (
      length(updated_at) = 24
      AND substr(updated_at, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND substr(updated_at, 11, 9) GLOB 'T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]'
      AND substr(updated_at, 20, 5) GLOB '.[0-9][0-9][0-9]Z'
    ),
  PRIMARY KEY (email, slug)
);

CREATE INDEX IF NOT EXISTS saved_articles_email_saved
  ON saved_articles (email, saved_at DESC, slug ASC);
