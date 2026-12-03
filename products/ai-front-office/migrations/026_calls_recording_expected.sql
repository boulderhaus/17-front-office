BEGIN;
-- Never queue behind a long lock on calls: fail fast and run again.
SET LOCAL lock_timeout = '5s';

-- Call recordings (12-02, review round 5): whether a call may have been recorded, set with the call's first write
-- from the shop's recordings switch at that moment and never cleared. The retention pass registers such calls that
-- have no call_recordings row (a registration that failed at the call's start), whatever the switch says later.
-- A constant default: no table rewrite.
ALTER TABLE calls ADD COLUMN IF NOT EXISTS recording_expected boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS calls_recording_expected_started_idx ON calls(started_at) WHERE recording_expected;

COMMIT;
