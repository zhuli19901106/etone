-- Direct (1:1) calls stay ringing until the callee accepts; only then does the
-- meeting start and become a normal expandable meeting.
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS direct_call BOOLEAN NOT NULL DEFAULT FALSE;

-- Query helpers for large-platform admin pagination and department trees.
CREATE INDEX IF NOT EXISTS org_members_user_idx ON org_members(user_id);
CREATE INDEX IF NOT EXISTS departments_org_parent_idx ON departments(org_id, parent_id);
CREATE INDEX IF NOT EXISTS department_members_dept_idx ON department_members(department_id);
CREATE INDEX IF NOT EXISTS users_created_idx ON users(created_at DESC, id);
