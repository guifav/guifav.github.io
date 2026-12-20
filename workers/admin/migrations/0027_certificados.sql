-- Certificados de conclusão dos cursos do site (issue #305).
-- Para que serve: guarda os certificados emitidos para quem concluiu 100% das aulas de um curso em `curso_progresso`,
-- permitindo página pública em `/certificados/<codigo>` (quando `publico = 1`) e publicação/compartilhamento no LinkedIn.
--
-- Quem escreve: Worker `blog-newsletter` (`POST /conta/certificados`, `PATCH /conta/certificados/<codigo>`).
-- Quem lê: o mesmo Worker (`GET /conta/certificados`, `GET /certificados/<codigo>`) e a remoção de curso.
-- Índices não únicos em `(curso, email)`: a união de contas (#304) pode transferir certificados do mesmo curso
-- para o email principal mantendo ambos válidos e com os mesmos códigos/endereços públicos.
-- Remoção (LGPD): `blog-src/scripts/heating_sync.py --forget-curso <slug> --apply` e o job diário com `curso_esquecido`
-- apagam os certificados daquele curso para o titular; `conversoes_sync.py --forget` não toca nesta tabela.
CREATE TABLE IF NOT EXISTS certificado (
  codigo TEXT PRIMARY KEY
    CHECK (length(codigo) = 22 AND codigo NOT GLOB '*[^0-9A-Za-z]*'),
  curso TEXT NOT NULL
    CHECK (length(curso) BETWEEN 1 AND 64 AND curso GLOB '[a-z0-9]*' AND curso NOT GLOB '*[^a-z0-9-]*'),
  email TEXT NOT NULL
    CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(email)),
  nome TEXT NOT NULL
    CHECK (length(nome) BETWEEN 2 AND 120 AND nome = trim(nome)),
  concluido_em TEXT NOT NULL
    -- Mesmo formato dos demais carimbos (AAAA-MM-DDTHH:MM:SS.mmmZ), em GLOBs de até 50 caracteres (limite do D1; 0015).
    CHECK (
      length(concluido_em) = 24
      AND substr(concluido_em, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND substr(concluido_em, 11, 9) GLOB 'T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]'
      AND substr(concluido_em, 20, 5) GLOB '.[0-9][0-9][0-9]Z'
    ),
  emitido_em TEXT NOT NULL
    CHECK (
      length(emitido_em) = 24
      AND substr(emitido_em, 1, 10) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND substr(emitido_em, 11, 9) GLOB 'T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]'
      AND substr(emitido_em, 20, 5) GLOB '.[0-9][0-9][0-9]Z'
    ),
  publico INTEGER NOT NULL DEFAULT 1
    CHECK (publico IN (0, 1))
);

CREATE INDEX IF NOT EXISTS certificado_curso_email
  ON certificado (curso, email, emitido_em ASC, codigo ASC);

CREATE INDEX IF NOT EXISTS certificado_email
  ON certificado (email, emitido_em DESC, codigo ASC);
