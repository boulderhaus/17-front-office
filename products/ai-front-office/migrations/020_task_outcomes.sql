BEGIN;

-- Calls "Done" (walk 11-30): what the owner says happened when they close or put off a caller's follow-up.
-- owner_outcome: booked, callback_later, handled, declined or spam (null: a plain Done, or closed by the system).
-- booked_for: the visit time the owner picked with "Booked", when they picked one.
ALTER TABLE callback_tasks
  ADD COLUMN IF NOT EXISTS owner_outcome text,
  ADD COLUMN IF NOT EXISTS booked_for timestamptz;

ALTER TABLE callback_tasks DROP CONSTRAINT IF EXISTS callback_tasks_owner_outcome_check;
ALTER TABLE callback_tasks ADD CONSTRAINT callback_tasks_owner_outcome_check
  CHECK (owner_outcome IS NULL OR owner_outcome IN ('booked', 'callback_later', 'handled', 'declined', 'spam'));

COMMIT;
