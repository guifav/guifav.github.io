-- Session ID do GA4 no pedido de material, para ligar o evento material_download (Measurement Protocol)
-- à sessão original do visitante no GA4 (só com consentimento de cookies).
ALTER TABLE conversions ADD COLUMN ga_session_id TEXT
  CHECK (ga_session_id IS NULL OR (length(ga_session_id) BETWEEN 1 AND 20 AND ga_session_id NOT GLOB '*[^0-9]*'));
