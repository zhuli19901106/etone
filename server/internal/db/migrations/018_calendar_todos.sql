-- Calendar events, participants and lightweight todos.
-- Source fields are reserved for the upcoming meeting-notes -> todo/calendar sync.
CREATE TABLE IF NOT EXISTS calendar_events (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  start_at TIMESTAMPTZ NOT NULL,
  end_at TIMESTAMPTZ NOT NULL,
  all_day BOOLEAN NOT NULL DEFAULT FALSE,
  reminder_offset_minutes INT NOT NULL DEFAULT -1,
  reminder_sent_at TIMESTAMPTZ,
  color TEXT NOT NULL DEFAULT 'blue',
  source_type TEXT NOT NULL DEFAULT 'manual',
  source_id UUID,
  source_key TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS calendar_events_org_range_idx
  ON calendar_events(org_id, start_at, end_at);
CREATE INDEX IF NOT EXISTS calendar_events_reminder_idx
  ON calendar_events(reminder_sent_at, start_at)
  WHERE reminder_sent_at IS NULL AND reminder_offset_minutes >= 0;

CREATE TABLE IF NOT EXISTS calendar_event_participants (
  event_id UUID NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, user_id)
);
CREATE INDEX IF NOT EXISTS calendar_event_participants_user_idx
  ON calendar_event_participants(user_id, event_id);

CREATE TABLE IF NOT EXISTS todos (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  assignee_id UUID REFERENCES users(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  due_at TIMESTAMPTZ,
  due_all_day BOOLEAN NOT NULL DEFAULT FALSE,
  priority TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL DEFAULT 'open',
  source_type TEXT NOT NULL DEFAULT 'manual',
  source_id UUID,
  source_key TEXT NOT NULL DEFAULT '',
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS todos_org_assignee_idx ON todos(org_id, assignee_id, status, due_at);
CREATE INDEX IF NOT EXISTS todos_org_creator_idx ON todos(org_id, created_by, status, due_at);
