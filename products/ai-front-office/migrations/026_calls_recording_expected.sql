BEGIN;
-- Never queue behind a long lock on calls: fail fast and run again.
SET LOCAL lock_timeout = '5s';

-- Call recordings (12-02, review round 5): whether a call may have been recorded, set with the call's first write
-- from the shop's recordings switch at that moment and never cleared. The retention pass registers such calls that
-- have no call_recordings row (a registration that failed at the call's start), whatever the switch says later.
-- A constant default: no table rewrite.
ALTER TABLE calls ADD COLUMN IF NOT EXISTS recording_expected boolean NOT NULL DEFAULT false;
-- What to do with that audio, decided at the same moment: keep 90 days (recordings on) or delete at once (an Off
-- change not yet confirmed). Null for calls that weren't recorded. Nullable without a default: no rewrite either.
ALTER TABLE calls ADD COLUMN IF NOT EXISTS recording_retention text CHECK (recording_retention IS NULL OR recording_retention IN ('keep_90d', 'delete_now'));
-- The index is built in 027, concurrently, outside this transaction.

COMMIT;
