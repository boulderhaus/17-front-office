BEGIN;

-- One-time repair (review 11-30). For about a day the server switched the morning recap text and the Sunday email
-- on, at 9 AM, for every existing shop whenever it read that shop's settings, and any save in that time (Settings,
-- a billing pause or restore, a word clip, the alerts switch) stored it. The server now reads these settings exactly
-- as stored, so those shops would keep a daily text and a Sunday email their owner never turned on.
--
-- A setting is put back to what it was (off, 7 AM) only when all of this is true:
--   - it is on, at 9 AM, and the owner has not set it themselves since (no "SetByOwner" mark);
--   - the shop was created before that change was merged (2026-11-30 18:10:25 UTC), so it was not created with
--     the new defaults;
--   - we never queued that recap or Sunday email for the shop before then, which would show the owner had it on.
-- Shops created since, and every owner's own choice, stay as they are.

UPDATE business_configs c
SET config = c.config || '{"ownerDailySmsEnabled": false, "ownerDailySmsHour": 7}'::jsonb, updated_at = now()
WHERE c.config->>'ownerDailySmsEnabled' = 'true'
  AND c.config->>'ownerDailySmsHour' = '9'
  AND COALESCE(c.config->>'ownerDailySmsSetByOwner', 'false') <> 'true'
  AND EXISTS (SELECT 1 FROM owner_accounts a WHERE a.tenant_id = c.tenant_id AND a.created_at < TIMESTAMPTZ '2026-11-30 18:10:25+00')
  AND NOT EXISTS (
    SELECT 1 FROM notification_outbox n
    WHERE n.tenant_id = c.tenant_id AND starts_with(n.idempotency_key, 'owner-daily-digest:' || c.tenant_id || ':')
      AND n.created_at < TIMESTAMPTZ '2026-11-30 18:10:25+00');

UPDATE business_configs c
SET config = c.config || '{"ownerWeeklyEmailEnabled": false, "ownerWeeklyEmailHour": 7}'::jsonb, updated_at = now()
WHERE c.config->>'ownerWeeklyEmailEnabled' = 'true'
  AND c.config->>'ownerWeeklyEmailHour' = '9'
  AND COALESCE(c.config->>'ownerWeeklyEmailSetByOwner', 'false') <> 'true'
  AND EXISTS (SELECT 1 FROM owner_accounts a WHERE a.tenant_id = c.tenant_id AND a.created_at < TIMESTAMPTZ '2026-11-30 18:10:25+00')
  AND NOT EXISTS (
    SELECT 1 FROM notification_outbox n
    WHERE n.tenant_id = c.tenant_id AND starts_with(n.idempotency_key, 'owner-weekly-email:' || c.tenant_id || ':')
      AND n.created_at < TIMESTAMPTZ '2026-11-30 18:10:25+00');

COMMIT;
