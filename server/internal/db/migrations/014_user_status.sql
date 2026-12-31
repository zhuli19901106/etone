-- Per-user personal status (Feishu-like): icon + text + optional auto-expire.
-- Only the user themselves can change their own status via PUT /api/me/status.
ALTER TABLE users ADD COLUMN IF NOT EXISTS status_emoji TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS status_text TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS status_expires_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS users_status_expires_idx ON users(status_expires_at) WHERE status_expires_at IS NOT NULL;
