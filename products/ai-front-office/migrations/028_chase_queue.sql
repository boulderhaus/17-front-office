BEGIN;

-- Never wait long on a lock at deploy: fail fast and let the next deploy retry.
SET LOCAL lock_timeout = '5s';

-- Chase (12-02, a paid add-on, off unless CHASE_ENABLED): when a caller didn't get handled (hung up before giving
-- details, a call under 15 seconds, a dropped call, or the owner asked), Otto calls them back for the shop. One row
-- per missed call holds the next step's due time, so the wait survives deploys and restarts (a sweep picks up due
-- rows, locked per call). The number is stored encrypted with the timeline; phone_hash (the store's keyed lookup
-- hash) lets one number be chased at most once per window however often it calls. Deleting the missed call deletes
-- its row; deleting the chase call's own record only unlinks it.
CREATE TABLE IF NOT EXISTS chase_queue (
  call_id uuid PRIMARY KEY REFERENCES calls(id) ON DELETE CASCADE,
  tenant_id text NOT NULL,
  phone_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('waiting', 'calling', 'done', 'stopped')),
  reason text NOT NULL CHECK (reason IN ('short', 'no_details', 'dropped', 'owner_asked')),
  mode text NOT NULL CHECK (mode IN ('intake', 'book', 'notify')),
  max_attempts integer NOT NULL CHECK (max_attempts BETWEEN 1 AND 3),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0 AND attempts <= max_attempts),
  due_at timestamptz,
  chase_call_id uuid REFERENCES calls(id) ON DELETE SET NULL,
  detail_ciphertext text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chase_queue_due_idx ON chase_queue(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS chase_queue_number_idx ON chase_queue(tenant_id, phone_hash, created_at);
-- The dials in flight or live, found by number (a STOP from any shop's caller) or shop (Chase turned off) to hang up.
CREATE INDEX IF NOT EXISTS chase_queue_calling_idx ON chase_queue(phone_hash) WHERE status = 'calling';
CREATE UNIQUE INDEX IF NOT EXISTS chase_queue_chase_call_idx ON chase_queue(chase_call_id) WHERE chase_call_id IS NOT NULL;

-- Numbers that asked not to be called back (said so on a call, or on Otto's call back): never chased again by that
-- shop. Durable and never evicted; one row per shop and number (the store's keyed lookup hash, never the number).
-- Kept when the call is deleted; deleted with the shop.
CREATE TABLE IF NOT EXISTS chase_do_not_call (
  tenant_id text NOT NULL REFERENCES business_configs(tenant_id) ON DELETE CASCADE,
  phone_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, phone_hash)
);

COMMIT;
