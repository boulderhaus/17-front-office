BEGIN;

-- Short call-back links in owner texts (11-30): /c/<code>, a 10-character random code (base62, about 59.5 bits)
-- in place of the 48-character signed token. A code opens one call in one shop, with no sign-in, until it expires
-- 7 days after the text. It holds no caller details: only which call it opens. Deleting the call (retention, the
-- owner, or the whole shop) deletes its links.
CREATE TABLE IF NOT EXISTS call_links (
  code text PRIMARY KEY CHECK (code ~ '^[0-9A-Za-z]{10}$'),
  tenant_id text NOT NULL,
  call_id uuid NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS call_links_call_id_idx ON call_links(call_id);

COMMIT;
