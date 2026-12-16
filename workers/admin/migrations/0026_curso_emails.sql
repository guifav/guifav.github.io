-- #306. Dados mínimos para repetir o mesmo envio depois de uma falha.
-- O conteúdo é resolvido pelo catálogo, nunca se guarda o link assinado.
ALTER TABLE curso_email_envio ADD COLUMN modelo TEXT CHECK (modelo IN
  ('boas-vindas','aula','nudge','urgency','fomo','self-investment','farewell','conclusao'));
ALTER TABLE curso_email_envio ADD COLUMN aula INTEGER CHECK (aula BETWEEN 1 AND 31);
ALTER TABLE curso_email_envio ADD COLUMN feitas INTEGER CHECK (feitas BETWEEN 0 AND 31);
ALTER TABLE curso_email_envio ADD COLUMN iniciado_em TEXT;
-- Descadastro ou nova opção invalida links de confirmação anteriores.
ALTER TABLE curso_inscricao ADD COLUMN opcao_em TEXT;

-- O retry de um diário de ontem também ocupa o dia de hoje em São Paulo.
-- Os outros modelos usam NULL e podem coexistir com o diário.
ALTER TABLE curso_email_envio ADD COLUMN dia_envio TEXT;
CREATE UNIQUE INDEX curso_diario_dia ON curso_email_envio(curso,email,dia_envio);
