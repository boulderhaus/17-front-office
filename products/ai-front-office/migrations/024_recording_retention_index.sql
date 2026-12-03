BEGIN;

-- Call recordings add-on (12-02): recordings are kept 90 days, then deleted at the provider while the call keeps its
-- transcript. The hourly retention pass looks up calls that still hold a recording link, oldest first, across shops.
CREATE INDEX IF NOT EXISTS calls_with_recording_started_idx ON calls(started_at) WHERE recording_url_ciphertext IS NOT NULL;

COMMIT;
