-- #321. A versão nula identifica reservas anteriores à troca de remetente.
-- Sem backfill. O Worker antigo pode continuar a inserir com as colunas nulas.
ALTER TABLE curso_email_envio ADD COLUMN versao_email INTEGER
  CHECK (typeof(versao_email) = 'integer' AND versao_email > 0 OR versao_email IS NULL);

-- Uma marca por aula no instante da reserva. NULL é a sequência sem conta.
ALTER TABLE curso_email_envio ADD COLUMN aulas_marcadas INTEGER
  CHECK (typeof(aulas_marcadas) = 'integer' AND aulas_marcadas BETWEEN 0 AND 2147483647 OR aulas_marcadas IS NULL);

-- Identificador e recorte público do catálogo, sem URL. O hash dos bytes
-- enviados é gravado com a autorização, antes da primeira chamada.
ALTER TABLE curso_email_envio ADD COLUMN dia_id TEXT
  CHECK (length(dia_id) BETWEEN 1 AND 64 AND dia_id NOT GLOB '*[^a-z0-9-]*');
ALTER TABLE curso_email_envio ADD COLUMN dados_aula TEXT
  CHECK (dados_aula IS NULL OR (length(dados_aula) BETWEEN 2 AND 2048 AND json_valid(dados_aula)));
ALTER TABLE curso_email_envio ADD COLUMN payload_sha256 TEXT
  CHECK (length(payload_sha256) = 64 AND payload_sha256 NOT GLOB '*[^0-9a-f]*');

-- A limpeza também vale para cancelamentos durante uma chamada, sem
-- apagar a chave ou impedir o registro do resultado que já está em voo.
CREATE TRIGGER curso_email_limpar_render AFTER UPDATE OF iniciado_em, estado ON curso_email_envio
WHEN NEW.curso='chatgpt-no-dia-a-dia' AND NEW.versao_email IS NOT NULL
  AND (NEW.iniciado_em IS NULL OR NEW.estado='enviado' OR (NEW.estado='falhou' AND NEW.tentativas>=4))
BEGIN
  UPDATE curso_email_envio SET aulas_marcadas=NULL, dia_id=NULL, dados_aula=NULL, payload_sha256=NULL
    WHERE curso=NEW.curso AND email=NEW.email AND chave=NEW.chave;
END;

-- A nova reserva do POST já inclui a aula a inserir. As anteriores, sem
-- esse bit, perdem a validade na mesma transação, inclusive no sync.
CREATE TRIGGER curso_email_nova_aula AFTER INSERT ON curso_progresso
WHEN NEW.curso='chatgpt-no-dia-a-dia' AND NEW.aula BETWEEN 1 AND 31
BEGIN
  UPDATE curso_email_envio SET iniciado_em=NULL
    WHERE curso=NEW.curso AND email=NEW.email AND versao_email IS NOT NULL
      AND iniciado_em IS NOT NULL AND estado!='enviado'
      AND (coalesce(aulas_marcadas,0) & (1 << (NEW.aula-1)))=0;
END;

-- Revogação, bloqueio, união de contas ou vínculo da sequência sem login.
CREATE TRIGGER curso_email_mudou_opcao AFTER UPDATE OF opcao_versao, uid ON curso_inscricao
WHEN NEW.curso='chatgpt-no-dia-a-dia'
  AND (NEW.opcao_versao!=OLD.opcao_versao OR NEW.uid IS NOT OLD.uid)
BEGIN
  UPDATE curso_email_envio SET iniciado_em=NULL
    WHERE curso=NEW.curso AND email=NEW.email AND versao_email IS NOT NULL
      AND iniciado_em IS NOT NULL AND estado!='enviado'
      AND (opcao_versao!=NEW.opcao_versao OR aulas_marcadas IS NULL);
END;
