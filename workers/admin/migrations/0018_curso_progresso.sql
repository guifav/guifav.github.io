-- Inscrição e aulas assistidas dos cursos estáticos do guifav.dev (issue #221, parte 2; épico #197).
-- Para que serve: guarda o progresso de quem entrou com a conta do site num curso servido pelo próprio site (hoje,
-- `sutskever-30`), para mostrar à pessoa as aulas assistidas e para o heating do curso (contexto `curso:<slug>`).
-- É dado do produto, separado de `engagement_events` (que perde os eventos com mais de 365 dias): o job do heating lê
-- daqui como lê o Firestore do curso ChatGPT no dia a dia.
-- Uma linha por (curso, email, aula). `aula = 0` é a inscrição: gravada no primeiro login feito dentro do curso (clique
-- no vídeo ou no material). `aula` de 1 a 999 é uma aula assistida (80% do vídeo de fato assistido); o teto de cada
-- curso fica no catálogo do Worker. `assistida_em` da linha 0 é a data da inscrição.
-- Quem grava: Worker `blog-newsletter` (`POST /curso/progresso`), com o ID token do Firebase verificado no tenant
-- `guifav-dev-g6dp4` e sem marca em `curso_esquecido` para o curso. A oposição em `heating_optout` não barra: no curso
-- ela vale só para a nota (o progresso é dado do curso, separado dos dados do site; decisão do Gui de 30/11).
-- Quem lê: o mesmo Worker (`GET /curso/progresso`, só as linhas do email do token) e `blog-src/scripts/heating_sync.py`.
-- Remoção: `heating_sync.py --forget-curso` (só as linhas do curso) e o job diário com a marca de `curso_esquecido`.
-- O `conversoes_sync.py --forget` (dados do site) e o `--optout` não tocam aqui: dados de curso e do site são
-- apagados separadamente (política de privacidade).
CREATE TABLE IF NOT EXISTS curso_progresso (
  curso TEXT NOT NULL
    CHECK (length(curso) BETWEEN 1 AND 64 AND curso GLOB '[a-z0-9]*' AND curso NOT GLOB '*[^a-z0-9-]*'),
  email TEXT NOT NULL
    CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(email)),
  aula INTEGER NOT NULL
    CHECK (typeof(aula) = 'integer' AND aula BETWEEN 0 AND 999),
  uid TEXT NOT NULL
    CHECK (length(uid) BETWEEN 1 AND 128 AND uid NOT GLOB '*[^0-9A-Za-z]*'),
  assistida_em TEXT NOT NULL
    -- Mesmo formato dos outros carimbos (AAAA-MM-DDTHH:MM:SS.mmmZ), em GLOBs de até 50 caracteres (limite do D1; 0015).
    CHECK (
      length(assistida_em) = 24 AND substr(assistida_em, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND substr(assistida_em, 11, 9) GLOB 'T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]' AND substr(assistida_em, 20, 5) GLOB '.[0-9][0-9][0-9]Z'
    ),
  PRIMARY KEY (curso, email, aula)
);
CREATE INDEX IF NOT EXISTS curso_progresso_email ON curso_progresso (email);
