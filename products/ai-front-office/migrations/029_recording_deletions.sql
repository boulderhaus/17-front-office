BEGIN;
-- Never queue behind a long lock: fail fast and run again.
SET LOCAL lock_timeout = '5s';

-- Call recordings (12-02, review round 8): deleting a call or a whole shop removes the call's rows, including the
-- call_recordings row that would retry a deletion, but Telnyx can still finish a recording after that. A deletion
-- job keeps the call's provider id (no foreign key, so it outlives the call and the shop) and the hourly pass deletes
-- again until Telnyx has none, at least an hour after the call, or the window ends.
-- A new, empty table: its CHECKs scan nothing. Constraints added later to an existing table use NOT VALID and a
-- separate VALIDATE CONSTRAINT (migration 026's CHECK scanned calls under its lock; calls was tiny then).
CREATE TABLE IF NOT EXISTS recording_deletions (
  call_id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  provider_call_id text NOT NULL,
  ended_at timestamptz NOT NULL,
  give_up_at timestamptz NOT NULL,
  next_attempt_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  outcome text CHECK (outcome IS NULL OR outcome IN ('deleted', 'gave_up')),
  done_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS recording_deletions_due_idx ON recording_deletions(next_attempt_at) WHERE done_at IS NULL;

COMMIT;
