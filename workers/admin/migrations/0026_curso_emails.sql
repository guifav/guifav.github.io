-- #306. Dados mínimos para repetir o mesmo envio depois de uma falha.
-- O conteúdo é resolvido pelo catálogo, nunca se guarda o link assinado.
ALTER TABLE curso_email_envio ADD COLUMN modelo TEXT CHECK (modelo IN
  ('boas-vindas','aula','nudge','urgency','fomo','self-investment','farewell','conclusao'));
ALTER TABLE curso_email_envio ADD COLUMN aula INTEGER CHECK (aula BETWEEN 1 AND 31);
ALTER TABLE curso_email_envio ADD COLUMN feitas INTEGER CHECK (feitas BETWEEN 0 AND 31);
ALTER TABLE curso_email_envio ADD COLUMN iniciado_em TEXT;
-- Descadastro ou nova opção invalida links de confirmação anteriores.
ALTER TABLE curso_inscricao ADD COLUMN opcao_em TEXT;
-- Duas mudanças podem chegar no mesmo milissegundo. O contador identifica
-- a opção vigente sem depender da resolução nem da ordem dos relógios.
ALTER TABLE curso_inscricao ADD COLUMN opcao_versao INTEGER NOT NULL DEFAULT 0;
ALTER TABLE curso_email_envio ADD COLUMN opcao_versao INTEGER NOT NULL DEFAULT 0;

-- O retry de um diário de ontem também ocupa o dia de hoje em São Paulo.
-- Os outros modelos usam NULL e podem coexistir com o diário.
ALTER TABLE curso_email_envio ADD COLUMN dia_envio TEXT;
CREATE UNIQUE INDEX curso_diario_dia ON curso_email_envio(curso,email,dia_envio);

-- Uma saída antes da primeira confirmação não pode criar inscrição nem
-- deixar o link de 48 h válido. Só guardamos o HMAC e a data da saída.
CREATE TABLE curso_confirmacao_cancelada (
  email_hmac TEXT PRIMARY KEY NOT NULL CHECK(length(email_hmac)=64),
  cancelada_em TEXT NOT NULL
);
CREATE TRIGGER curso_limpar_confirmacao AFTER INSERT ON curso_esquecido
WHEN NEW.context='curso:chatgpt-no-dia-a-dia'
BEGIN
  DELETE FROM curso_confirmacao_cancelada WHERE email_hmac=NEW.email_hmac;
END;
