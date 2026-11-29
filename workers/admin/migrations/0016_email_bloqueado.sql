-- Cópia dos emails bloqueados no Twenty (issue #214, corte 1): todos os emails das Pessoas com o campo `bloqueado`
-- marcado e os registros manuais do objeto `emailBloqueado` ("Emails bloqueados"). O `blog-src/scripts/bloqueados_sync.py`
-- copia o conjunto para cá a cada 15 minutos, na KVM, e os
-- Workers consultam esta tabela antes de enviar qualquer email (confirmação de inscrição, material). Não guarda o email
-- em claro: só o HMAC-SHA256 (64 caracteres hexadecimais minúsculos) de `bloqueado-v1\n` + email normalizado com
-- FORGET_HMAC_KEY, o mesmo segredo e o mesmo formato de `forgotten` e `heating_optout`, com prefixo próprio.
-- `incluido_em` é a data em que a linha entrou aqui (relógio do D1, ISO UTC com milissegundos), não a data do CRM.
-- Quem deixa de estar bloqueado no Twenty sai daqui no ciclo seguinte; a tabela nunca é esvaziada de uma vez (o sync só inclui o
-- que falta e retira o que saiu).
CREATE TABLE IF NOT EXISTS email_bloqueado (
  email_hmac TEXT PRIMARY KEY NOT NULL
    CHECK (length(email_hmac) = 64 AND email_hmac NOT GLOB '*[^0-9a-f]*'),
  incluido_em TEXT NOT NULL
    CHECK (length(incluido_em) = 24 AND incluido_em GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'
      AND substr(incluido_em, 11) GLOB 'T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);
