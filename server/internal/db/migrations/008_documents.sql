-- Knowledge base / documents: spaces, tree folders & docs, hierarchical permissions.
CREATE TABLE IF NOT EXISTS doc_spaces (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'team',
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS doc_spaces_org ON doc_spaces(org_id);
CREATE UNIQUE INDEX IF NOT EXISTS doc_spaces_meeting_unique
  ON doc_spaces(org_id) WHERE kind = 'meeting';

CREATE TABLE IF NOT EXISTS doc_space_members (
  space_id UUID NOT NULL REFERENCES doc_spaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('owner','admin','editor','viewer')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (space_id, user_id)
);
CREATE INDEX IF NOT EXISTS doc_space_members_user ON doc_space_members(user_id);

CREATE TABLE IF NOT EXISTS doc_nodes (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  space_id UUID NOT NULL REFERENCES doc_spaces(id) ON DELETE CASCADE,
  parent_id UUID REFERENCES doc_nodes(id) ON DELETE CASCADE,
  type TEXT NOT NULL DEFAULT 'doc' CHECK (type IN ('folder','doc')),
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  created_by UUID REFERENCES users(id),
  updated_by UUID REFERENCES users(id),
  meeting_id UUID REFERENCES meetings(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS doc_nodes_space_parent ON doc_nodes(space_id, parent_id);
CREATE INDEX IF NOT EXISTS doc_nodes_org ON doc_nodes(org_id);
CREATE UNIQUE INDEX IF NOT EXISTS doc_nodes_meeting_unique
  ON doc_nodes(meeting_id) WHERE meeting_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS doc_node_permissions (
  node_id UUID NOT NULL REFERENCES doc_nodes(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','editor','viewer')),
  granted_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (node_id, user_id)
);
CREATE INDEX IF NOT EXISTS doc_node_permissions_user ON doc_node_permissions(user_id);

ALTER TABLE meeting_minutes ADD COLUMN IF NOT EXISTS summarized_segment_count INT NOT NULL DEFAULT 0;
