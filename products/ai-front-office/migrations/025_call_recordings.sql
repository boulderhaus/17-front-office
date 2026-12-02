BEGIN;
-- Never queue behind a long lock on calls (the foreign key below): fail fast and run again.
SET LOCAL lock_timeout = '5s';

-- Call recordings add-on (12-02, review P1): which calls may have audio at Telnyx, apart from the call's link. A
-- recording can land after the call ends, a lookup can fail, a delete can fail: each call that may have a recording
-- gets a row, and the hourly pass looks again (and deletes, when due) until Telnyx confirms none is left. Deleting the
-- call deletes its row (the call's own deletion deletes the audio first).
CREATE TABLE IF NOT EXISTS call_recordings (
  call_id uuid PRIMARY KEY REFERENCES calls(id) ON DELETE CASCADE,
  tenant_id text NOT NULL,
  provider_call_id text NOT NULL,
  ended_at timestamptz NOT NULL,
  -- Kept until this time (recordings on: 90 days after the call); null: delete as soon as possible (recordings off).
  keep_until timestamptz,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done')),
  next_check_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS call_recordings_due_idx ON call_recordings(next_check_at) WHERE state = 'open';

COMMIT;
