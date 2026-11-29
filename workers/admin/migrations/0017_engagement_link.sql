-- Destino do link clicado nos emails (issue #226, épico #197). Só para `email_clicado` gravado pelo webhook do Resend
-- (workers/newsletter/src/resend-webhook.ts): esquema, host e caminho, sem consulta, fragmento nem usuário; nulo nos
-- demais sinais e quando o destino não cabe na regra. Só ASCII visível (a URL já serializada), sem `?`, `#` nem `@`,
-- para nenhum email ou token de link assinado chegar aqui.
ALTER TABLE engagement_events ADD COLUMN link TEXT
  CHECK (
    link IS NULL OR (
      length(link) BETWEEN 10 AND 2048
      AND (substr(link, 1, 8) = 'https://' OR substr(link, 1, 7) = 'http://')
      AND link NOT GLOB '*[^!-~]*'
      AND link NOT GLOB '*[?#@]*'
    )
  );
