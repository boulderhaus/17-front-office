BEGIN;

-- Backup for emergencies (12-02): when a caller reports an emergency and the shop has a backup person who agreed,
-- Otto waits for the owner to show they've got it, then calls the backup. One row per emergency call holds the next
-- step's due time, so the wait survives deploys and restarts (a sweep picks up due rows). Shops without a backup
-- never get a row. Names and the timeline are encrypted like the call itself. Deleting the call deletes its row.
CREATE TABLE IF NOT EXISTS emergency_followups (
  call_id uuid PRIMARY KEY REFERENCES calls(id) ON DELETE CASCADE,
  tenant_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('waiting', 'calling_backup', 'handled', 'nobody')),
  due_at timestamptz,
  wait_minutes integer NOT NULL CHECK (wait_minutes BETWEEN 1 AND 60),
  backup_stamp text NOT NULL,
  backup_attempts integer NOT NULL DEFAULT 0,
  backup_call text NOT NULL DEFAULT 'none' CHECK (backup_call IN ('none', 'dialing', 'answered', 'failed')),
  handled_by text CHECK (handled_by IS NULL OR handled_by IN ('owner', 'backup')),
  detail_ciphertext text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS emergency_followups_due_idx ON emergency_followups(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS emergency_followups_tenant_idx ON emergency_followups(tenant_id, status);

COMMIT;
