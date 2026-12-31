-- Meeting-minutes -> candidate todos pipeline.
-- Extraction runs once per meeting after the final summary is ready; drafts are
-- independently persisted structured records, not parsed from the editable doc.
ALTER TABLE meeting_minutes ADD COLUMN IF NOT EXISTS todos_extract_status TEXT NOT NULL DEFAULT '';
ALTER TABLE meeting_minutes ADD COLUMN IF NOT EXISTS todos_extract_error TEXT NOT NULL DEFAULT '';
ALTER TABLE meeting_minutes ADD COLUMN IF NOT EXISTS todos_extracted_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS meeting_todo_drafts (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  doc_id UUID REFERENCES doc_nodes(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  assignee_id UUID REFERENCES users(id) ON DELETE SET NULL,
  assignee_raw TEXT NOT NULL DEFAULT '',
  due_text TEXT NOT NULL DEFAULT '',
  start_at TIMESTAMPTZ,
  end_at TIMESTAMPTZ,
  all_day BOOLEAN NOT NULL DEFAULT FALSE,
  include_calendar BOOLEAN NOT NULL DEFAULT FALSE,
  source_quote TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','confirmed')),
  todo_id UUID REFERENCES todos(id) ON DELETE SET NULL,
  event_id UUID REFERENCES calendar_events(id) ON DELETE SET NULL,
  extraction_batch TEXT NOT NULL DEFAULT '',
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  confirmed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS meeting_todo_drafts_meeting_idx
  ON meeting_todo_drafts(meeting_id, state, created_at);
