-- Split status details from the expiration queue:
--   user_statuses        -> status details only (rows only for users with a status)
--   user_status_expirations -> tiny scheduling queue (user_id + expires_at only)
CREATE TABLE IF NOT EXISTS user_status_expirations (
  user_id UUID PRIMARY KEY REFERENCES user_statuses(user_id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS user_status_expirations_due_idx
  ON user_status_expirations(expires_at);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'user_statuses' AND column_name = 'expires_at'
  ) THEN
    INSERT INTO user_status_expirations(user_id, expires_at)
    SELECT user_id, expires_at FROM user_statuses WHERE expires_at IS NOT NULL
    ON CONFLICT (user_id) DO NOTHING;
  END IF;
END $$;

ALTER TABLE user_statuses DROP COLUMN IF EXISTS expires_at;
ALTER TABLE user_statuses DROP COLUMN IF EXISTS updated_at;
