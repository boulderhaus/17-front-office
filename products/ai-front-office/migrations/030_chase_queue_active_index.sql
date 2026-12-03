-- Chase (12-02): a STOP from any shop's caller, or Chase turned off, looks up the chases still to come or in flight
-- (waiting or calling) by number. Built concurrently so live writes to chase_queue never wait on it. One statement and
-- no BEGIN: the runner sends the file as one query, which Postgres runs outside a transaction block, as CREATE INDEX
-- CONCURRENTLY requires. No lock_timeout here: a SET in the same file would make it a multi-statement query, which
-- Postgres wraps in a transaction and refuses; and a timeout partway through would leave an invalid index behind that
-- IF NOT EXISTS then skips on every later deploy.
CREATE INDEX CONCURRENTLY IF NOT EXISTS chase_queue_active_idx ON chase_queue(phone_hash) WHERE status IN ('waiting', 'calling')
