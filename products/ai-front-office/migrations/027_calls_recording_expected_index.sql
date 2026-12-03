-- Call recordings (12-02): the retention pass's lookup of calls that may have been recorded. Built concurrently so
-- live writes to calls never wait on it. One statement and no BEGIN: the runner sends the file as one query, which
-- Postgres runs outside a transaction block, as CREATE INDEX CONCURRENTLY requires.
CREATE INDEX CONCURRENTLY IF NOT EXISTS calls_recording_expected_started_idx ON calls(started_at) WHERE recording_expected
