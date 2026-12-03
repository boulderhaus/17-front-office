BEGIN;

-- Never wait long on a lock at deploy: fail fast and let the next deploy retry. A new table touches no other.
SET LOCAL lock_timeout = '5s';

-- Creator access (12-02, off unless CREATOR_ACCESS_ENABLED): free, pre-approved plans for UGC creators, added by
-- email on the founder admin page with an end date. The first shop whose owner proves that email (Google, Microsoft,
-- an email link, or our own email confirmation, at that moment) claims it, if the shop has no billing history: that
-- shop is on the plan with no card and no Stripe customer until ends_at, or until the grant is removed (revoked_at).
-- One grant, one shop (claimed_tenant_id). The email is stored trimmed and lowercased; it is never logged.
CREATE TABLE IF NOT EXISTS creator_access_grants (
  id uuid PRIMARY KEY,
  email_normalized text NOT NULL UNIQUE CHECK (email_normalized = lower(btrim(email_normalized)) AND length(email_normalized) BETWEEN 3 AND 254),
  plan text NOT NULL DEFAULT 'solo' CHECK (plan IN ('solo', 'team', 'fleet')),
  ends_at timestamptz NOT NULL,
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  claimed_tenant_id text,
  claimed_at timestamptz,
  -- When, and why, the grant was done with its shop: its date passed, it was removed, or the shop started paying.
  -- Cleared when the grant is added again or claimed again.
  ended_at timestamptz,
  ended_reason text CHECK (ended_reason IN ('ended', 'removed', 'converted_to_paid')),
  CHECK ((claimed_tenant_id IS NULL) = (claimed_at IS NULL)),
  CHECK ((ended_at IS NULL) = (ended_reason IS NULL))
);

-- The hourly pass: claimed grants not yet ended, due by date (or removed).
CREATE INDEX IF NOT EXISTS creator_access_grants_due_idx ON creator_access_grants(ends_at, id) WHERE claimed_tenant_id IS NOT NULL AND ended_at IS NULL;

COMMIT;
