-- Organization (department-tree) grants for documents/folders and spaces.
-- Effective access is the union (max role) of personal and organization grants
-- along both the document hierarchy and the user's department ancestry.
CREATE TABLE IF NOT EXISTS doc_node_org_permissions (
  node_id UUID NOT NULL REFERENCES doc_nodes(id) ON DELETE CASCADE,
  department_id UUID NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('editor','viewer')),
  granted_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (node_id, department_id)
);
CREATE INDEX IF NOT EXISTS doc_node_org_permissions_dept ON doc_node_org_permissions(department_id);

CREATE TABLE IF NOT EXISTS doc_space_org_permissions (
  space_id UUID NOT NULL REFERENCES doc_spaces(id) ON DELETE CASCADE,
  department_id UUID NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('editor','viewer')),
  granted_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (space_id, department_id)
);
CREATE INDEX IF NOT EXISTS doc_space_org_permissions_dept ON doc_space_org_permissions(department_id);
