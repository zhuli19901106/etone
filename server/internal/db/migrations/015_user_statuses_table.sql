-- Personal statuses live in their own small table: only users that currently
-- have a status have a row. Expiry sweeps never touch the users table.
CREATE TABLE IF NOT EXISTS user_statuses (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  expires_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_statuses_expires_idx
  ON user_statuses(expires_at) WHERE expires_at IS NOT NULL;

-- Move any statuses previously stored on users (migration 014), then drop the
-- status columns from the users table.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'status_text'
  ) THEN
    INSERT INTO user_statuses(user_id, emoji, text, expires_at, updated_at)
    SELECT id, status_emoji, status_text, status_expires_at, now()
    FROM users
    WHERE status_text <> ''
    ON CONFLICT (user_id) DO NOTHING;
  END IF;
END $$;

ALTER TABLE users DROP COLUMN IF EXISTS status_emoji;
ALTER TABLE users DROP COLUMN IF EXISTS status_text;
ALTER TABLE users DROP COLUMN IF EXISTS status_expires_at;
