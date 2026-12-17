-- União de contas de emails diferentes (#304, Entrega 2): vínculos permanentes
-- entre um email principal e até 3 emails adicionais, além dos pedidos de
-- confirmação por link único.
CREATE TABLE conta_email (
  email TEXT PRIMARY KEY NOT NULL CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(trim(email))),
  principal TEXT NOT NULL CHECK (length(principal) BETWEEN 3 AND 254 AND principal = lower(trim(principal))),
  confirmado_em TEXT NOT NULL CHECK (length(confirmado_em) = 24 AND confirmado_em IS strftime('%Y-%m-%dT%H:%M:%fZ', confirmado_em)),
  CHECK (email <> principal)
);
CREATE INDEX conta_email_principal ON conta_email (principal);

-- Um principal nunca é adicional, um adicional nunca é principal, e são no máximo 3 por conta.
CREATE TRIGGER conta_email_insere BEFORE INSERT ON conta_email
BEGIN
  SELECT RAISE(ABORT, 'conta_email:cadeia') WHERE EXISTS (SELECT 1 FROM conta_email WHERE email = NEW.principal OR principal = NEW.email);
  SELECT RAISE(ABORT, 'conta_email:limite') WHERE (SELECT count(*) FROM conta_email WHERE principal = NEW.principal) >= 3;
END;
CREATE TRIGGER conta_email_muda BEFORE UPDATE ON conta_email
BEGIN
  SELECT RAISE(ABORT, 'conta_email:cadeia') WHERE EXISTS (SELECT 1 FROM conta_email WHERE email = NEW.principal OR principal = NEW.email);
  SELECT RAISE(ABORT, 'conta_email:limite') WHERE NEW.principal <> OLD.principal AND (SELECT count(*) FROM conta_email WHERE principal = NEW.principal) >= 3;
END;

CREATE TABLE conta_email_pedido (
  token_hash TEXT PRIMARY KEY NOT NULL CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  principal TEXT NOT NULL CHECK (length(principal) BETWEEN 3 AND 254 AND principal = lower(trim(principal))),
  email TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(trim(email))),
  criado_em TEXT NOT NULL CHECK (length(criado_em) = 24 AND criado_em IS strftime('%Y-%m-%dT%H:%M:%fZ', criado_em)),
  expira_em TEXT NOT NULL CHECK (length(expira_em) = 24 AND expira_em IS strftime('%Y-%m-%dT%H:%M:%fZ', expira_em)),
  usado_em TEXT CHECK (usado_em IS NULL OR (length(usado_em) = 24 AND usado_em IS strftime('%Y-%m-%dT%H:%M:%fZ', usado_em))),
  CHECK (email <> principal)
);
CREATE INDEX conta_email_pedido_conta ON conta_email_pedido (principal, criado_em);
