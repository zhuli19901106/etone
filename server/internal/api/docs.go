package api

import (
	"context"
	"errors"
	"net/http"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"etone/server/internal/realtime"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type DocSpace struct {
	ID          string    `json:"id"`
	OrgID       string    `json:"org_id"`
	Name        string    `json:"name"`
	Description string    `json:"description"`
	Kind        string    `json:"kind"`
	CreatedBy   string    `json:"created_by"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
	Role        string    `json:"role,omitempty"`
	MemberCount int       `json:"member_count"`
	DocCount    int       `json:"doc_count"`
}

type DocSpaceMember struct {
	UserID      string    `json:"user_id"`
	Username    string    `json:"username"`
	DisplayName string    `json:"display_name"`
	AvatarColor string    `json:"avatar_color"`
	Role        string    `json:"role"`
	JoinedAt    time.Time `json:"joined_at"`
}

type DocBreadcrumb struct {
	ID    string `json:"id"`
	Title string `json:"title"`
	Type  string `json:"type"`
}

type DocNode struct {
	ID        string     `json:"id"`
	OrgID     string     `json:"org_id"`
	SpaceID   string     `json:"space_id"`
	ParentID  *string    `json:"parent_id"`
	Type      string     `json:"type"`
	Title     string     `json:"title"`
	Content   string     `json:"content,omitempty"`
	CreatedBy *string    `json:"created_by,omitempty"`
	UpdatedBy *string    `json:"updated_by,omitempty"`
	MeetingID *string    `json:"meeting_id,omitempty"`
	CreatedAt time.Time  `json:"created_at"`
	UpdatedAt time.Time  `json:"updated_at"`
	Role      string     `json:"role,omitempty"`
	Children  []*DocNode `json:"children,omitempty"`
}

type DocNodeDetail struct {
	DocNode
	SpaceName      string             `json:"space_name"`
	SpaceKind      string             `json:"space_kind"`
	CanEdit        bool               `json:"can_edit"`
	CanManage      bool               `json:"can_manage"`
	Creator        *UserInfo          `json:"creator,omitempty"`
	UpdatedByUser  *UserInfo          `json:"updated_by_user,omitempty"`
	Breadcrumb     []DocBreadcrumb    `json:"breadcrumb"`
	Permissions    []DocPermission    `json:"permissions,omitempty"`
	OrgPermissions []DocOrgPermission `json:"org_permissions,omitempty"`
}

type DocPermission struct {
	UserID      string    `json:"user_id"`
	Username    string    `json:"username"`
	DisplayName string    `json:"display_name"`
	AvatarColor string    `json:"avatar_color"`
	Role        string    `json:"role"`
	GrantedBy   *string   `json:"granted_by,omitempty"`
	CreatedAt   time.Time `json:"created_at"`
}

// DocOrgPermission is a grant attached to a node in the organization's
// department tree instead of an individual user.
type DocOrgPermission struct {
	DepartmentID string    `json:"department_id"`
	Name         string    `json:"name"`
	ParentID     *string   `json:"parent_id,omitempty"`
	Role         string    `json:"role"`
	GrantedBy    *string   `json:"granted_by,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
}

type DocNodeSummary struct {
	ID        string    `json:"id"`
	SpaceID   string    `json:"space_id"`
	SpaceName string    `json:"space_name"`
	SpaceKind string    `json:"space_kind"`
	ParentID  *string   `json:"parent_id"`
	Type      string    `json:"type"`
	Title     string    `json:"title"`
	Role      string    `json:"role"`
	Shared    bool      `json:"shared"`
	MeetingID *string   `json:"meeting_id,omitempty"`
	UpdatedAt time.Time `json:"updated_at"`
	Snippet   string    `json:"snippet,omitempty"`
}

func docRoleRank(role string) int {
	switch role {
	case "owner":
		return 4
	case "editor":
		return 3
	case "viewer":
		return 2
	default:
		return 0
	}
}

func docRoleAtLeast(role, need string) bool {
	return docRoleRank(role) >= docRoleRank(need)
}

func spaceRoleToNodeRole(role string) string {
	switch role {
	case "owner", "admin":
		return "owner"
	case "editor":
		return "editor"
	case "viewer":
		return "viewer"
	default:
		return ""
	}
}

func (s *Server) spaceMemberRole(ctx context.Context, spaceID, userID string) (string, error) {
	var role string
	err := s.DB.QueryRow(ctx, `SELECT role FROM doc_space_members WHERE space_id = $1 AND user_id = $2`, spaceID, userID).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return role, err
}

func maxDocRole(roles ...string) string {
	best := ""
	for _, r := range roles {
		if docRoleRank(r) > docRoleRank(best) {
			best = r
		}
	}
	return best
}

func spaceRoleRank(role string) int {
	return docRoleRank(spaceRoleToNodeRole(role))
}

// userDeptLineage returns the user's departments plus all of their ancestors
// in the organization department tree. Organization grants attached to any of
// these departments apply to the user.
func (s *Server) userDeptLineage(ctx context.Context, orgID, userID string) ([]string, error) {
	rows, err := s.DB.Query(ctx, `SELECT id, parent_id FROM departments WHERE org_id = $1`, orgID)
	if err != nil {
		return nil, err
	}
	parents := map[string]*string{}
	for rows.Next() {
		var id string
		var parentID *string
		if err := rows.Scan(&id, &parentID); err != nil {
			rows.Close()
			return nil, err
		}
		parents[id] = parentID
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	mrows, err := s.DB.Query(ctx, `SELECT department_id FROM department_members WHERE org_id = $1 AND user_id = $2`, orgID, userID)
	if err != nil {
		return nil, err
	}
	myDepts := []string{}
	for mrows.Next() {
		var id string
		if err := mrows.Scan(&id); err != nil {
			mrows.Close()
			return nil, err
		}
		myDepts = append(myDepts, id)
	}
	mrows.Close()
	if err := mrows.Err(); err != nil {
		return nil, err
	}
	out := []string{}
	seen := map[string]bool{}
	for _, start := range myDepts {
		cur := start
		for i := 0; i < 100 && cur != "" && !seen[cur]; i++ {
			parent, ok := parents[cur]
			if !ok {
				break
			}
			seen[cur] = true
			out = append(out, cur)
			if parent == nil || *parent == "" {
				break
			}
			cur = *parent
		}
	}
	return out, nil
}

// effectiveSpaceRole merges direct space membership with organization-tree
// grants attached to the space (union, highest permission wins).
func (s *Server) effectiveSpaceRole(ctx context.Context, spaceID, userID string) (string, error) {
	direct, err := s.spaceMemberRole(ctx, spaceID, userID)
	if err != nil {
		return "", err
	}
	var orgID string
	if err := s.DB.QueryRow(ctx, `SELECT org_id FROM doc_spaces WHERE id = $1`, spaceID).Scan(&orgID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return direct, nil
		}
		return "", err
	}
	deptIDs, err := s.userDeptLineage(ctx, orgID, userID)
	if err != nil {
		return "", err
	}
	if len(deptIDs) == 0 {
		return direct, nil
	}
	rows, err := s.DB.Query(ctx, `
		SELECT role FROM doc_space_org_permissions
		WHERE space_id = $1 AND department_id = ANY(string_to_array($2, ',')::uuid[])`,
		spaceID, strings.Join(deptIDs, ","))
	if err != nil {
		return "", err
	}
	defer rows.Close()
	best := direct
	for rows.Next() {
		var r string
		if err := rows.Scan(&r); err != nil {
			return "", err
		}
		if docRoleRank(r) > spaceRoleRank(best) {
			best = r
		}
	}
	return best, rows.Err()
}

// effectiveDocRole resolves a user's effective role on a node by taking the
// union (max role) of every grant that applies: the user's space role, every
// personal and organization-tree grant on the node and all of its ancestor
// folders. Higher permission wins; write beats read.
func (s *Server) effectiveDocRole(ctx context.Context, nodeID, userID string) (string, error) {
	var orgID, spaceID string
	chain := []string{}
	seen := map[string]bool{}
	cur := nodeID
	for i := 0; i < 200 && cur != "" && !seen[cur]; i++ {
		seen[cur] = true
		var parentID *string
		var sid, oid string
		err := s.DB.QueryRow(ctx, `SELECT parent_id, space_id, org_id FROM doc_nodes WHERE id = $1`, cur).Scan(&parentID, &sid, &oid)
		if errors.Is(err, pgx.ErrNoRows) {
			if cur == nodeID {
				return "", nil
			}
			break
		}
		if err != nil {
			return "", err
		}
		if cur == nodeID {
			orgID, spaceID = oid, sid
		}
		chain = append(chain, cur)
		if parentID == nil || *parentID == "" {
			break
		}
		cur = *parentID
	}
	if len(chain) == 0 {
		return "", nil
	}
	spaceRaw, err := s.effectiveSpaceRole(ctx, spaceID, userID)
	if err != nil {
		return "", err
	}
	best := spaceRoleToNodeRole(spaceRaw)
	deptIDs, err := s.userDeptLineage(ctx, orgID, userID)
	if err != nil {
		return "", err
	}
	deptCSV := strings.Join(deptIDs, ",")
	for _, nid := range chain {
		var personal string
		err := s.DB.QueryRow(ctx, `SELECT role FROM doc_node_permissions WHERE node_id = $1 AND user_id = $2`, nid, userID).Scan(&personal)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return "", err
		}
		best = maxDocRole(best, personal)
		if deptCSV != "" {
			rows, err := s.DB.Query(ctx, `
				SELECT role FROM doc_node_org_permissions
				WHERE node_id = $1 AND department_id = ANY(string_to_array($2, ',')::uuid[])`, nid, deptCSV)
			if err != nil {
				return "", err
			}
			for rows.Next() {
				var r string
				if err := rows.Scan(&r); err != nil {
					rows.Close()
					return "", err
				}
				best = maxDocRole(best, r)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return "", err
			}
		}
	}
	return best, nil
}

func (s *Server) broadcastDocsChanged(ctx context.Context, orgID string, data map[string]any) {
	ids, err := s.orgUserIDs(ctx, orgID)
	if err != nil || len(ids) == 0 {
		return
	}
	s.Hub.Broadcast(orgID, ids, realtime.Event{Type: "docs.changed", Data: data})
}

func (s *Server) orgUserIDs(ctx context.Context, orgID string) ([]string, error) {
	rows, err := s.DB.Query(ctx, `SELECT user_id FROM org_members WHERE org_id = $1`, orgID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err == nil {
			ids = append(ids, id)
		}
	}
	return ids, rows.Err()
}

func (s *Server) loadDocNode(ctx context.Context, id, orgID string) (*DocNode, string, string, error) {
	var n DocNode
	var spaceName, spaceKind string
	err := s.DB.QueryRow(ctx, `
		SELECT n.id, n.org_id, n.space_id, n.parent_id, n.type, n.title, n.content,
		       n.created_by, n.updated_by, n.meeting_id, n.created_at, n.updated_at,
		       sp.name, sp.kind
		FROM doc_nodes n JOIN doc_spaces sp ON sp.id = n.space_id
		WHERE n.id = $1 AND n.org_id = $2`, id, orgID).
		Scan(&n.ID, &n.OrgID, &n.SpaceID, &n.ParentID, &n.Type, &n.Title, &n.Content,
			&n.CreatedBy, &n.UpdatedBy, &n.MeetingID, &n.CreatedAt, &n.UpdatedAt, &spaceName, &spaceKind)
	if err != nil {
		return nil, "", "", err
	}
	return &n, spaceName, spaceKind, nil
}

func (s *Server) loadDocBreadcrumb(ctx context.Context, n *DocNode) []DocBreadcrumb {
	out := []DocBreadcrumb{}
	seen := map[string]bool{}
	cur := n
	for cur != nil && !seen[cur.ID] {
		seen[cur.ID] = true
		out = append(out, DocBreadcrumb{ID: cur.ID, Title: cur.Title, Type: cur.Type})
		if cur.ParentID == nil || *cur.ParentID == "" {
			break
		}
		parent, _, _, err := s.loadDocNode(ctx, *cur.ParentID, n.OrgID)
		if err != nil {
			break
		}
		cur = parent
	}
	// reverse to root -> node
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out
}

func (s *Server) loadDocPermissions(ctx context.Context, nodeID string) ([]DocPermission, error) {
	rows, err := s.DB.Query(ctx, `
		SELECT p.user_id, u.username, u.display_name, u.avatar_color, p.role, p.granted_by, p.created_at
		FROM doc_node_permissions p JOIN users u ON u.id = p.user_id
		WHERE p.node_id = $1
		ORDER BY CASE p.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, u.display_name`, nodeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DocPermission{}
	for rows.Next() {
		var p DocPermission
		if err := rows.Scan(&p.UserID, &p.Username, &p.DisplayName, &p.AvatarColor, &p.Role, &p.GrantedBy, &p.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Server) loadDocOrgPermissions(ctx context.Context, nodeID string) ([]DocOrgPermission, error) {
	rows, err := s.DB.Query(ctx, `
		SELECT p.department_id, d.name, d.parent_id, p.role, p.granted_by, p.created_at
		FROM doc_node_org_permissions p JOIN departments d ON d.id = p.department_id
		WHERE p.node_id = $1
		ORDER BY CASE p.role WHEN 'editor' THEN 0 ELSE 1 END, d.name`, nodeID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DocOrgPermission{}
	for rows.Next() {
		var p DocOrgPermission
		if err := rows.Scan(&p.DepartmentID, &p.Name, &p.ParentID, &p.Role, &p.GrantedBy, &p.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Server) loadSpaceOrgPermissions(ctx context.Context, spaceID string) ([]DocOrgPermission, error) {
	rows, err := s.DB.Query(ctx, `
		SELECT p.department_id, d.name, d.parent_id, p.role, p.granted_by, p.created_at
		FROM doc_space_org_permissions p JOIN departments d ON d.id = p.department_id
		WHERE p.space_id = $1
		ORDER BY CASE p.role WHEN 'editor' THEN 0 ELSE 1 END, d.name`, spaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DocOrgPermission{}
	for rows.Next() {
		var p DocOrgPermission
		if err := rows.Scan(&p.DepartmentID, &p.Name, &p.ParentID, &p.Role, &p.GrantedBy, &p.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// accessibleDocMetas returns every doc node in the org together with the
// caller's effective role, merging personal and organization grants across
// the document hierarchy and the department tree (highest permission wins).
func (s *Server) accessibleDocMetas(ctx context.Context, orgID, userID string) ([]DocNodeSummary, error) {
	spaceRoles := map[string]string{}
	spaceNames := map[string]string{}
	spaceKinds := map[string]string{}
	srows, err := s.DB.Query(ctx, `SELECT id, name, kind FROM doc_spaces WHERE org_id = $1`, orgID)
	if err != nil {
		return nil, err
	}
	for srows.Next() {
		var id, name, kind string
		if err := srows.Scan(&id, &name, &kind); err != nil {
			srows.Close()
			return nil, err
		}
		spaceNames[id] = name
		spaceKinds[id] = kind
	}
	srows.Close()

	// Direct space memberships.
	directSpace := map[string]string{}
	drows, err := s.DB.Query(ctx, `
		SELECT sm.space_id, sm.role FROM doc_space_members sm
		JOIN doc_spaces sp ON sp.id = sm.space_id
		WHERE sp.org_id = $1 AND sm.user_id = $2`, orgID, userID)
	if err != nil {
		return nil, err
	}
	for drows.Next() {
		var sid, role string
		if err := drows.Scan(&sid, &role); err == nil {
			directSpace[sid] = role
		}
	}
	drows.Close()
	for id := range spaceNames {
		spaceRoles[id] = directSpace[id]
	}

	deptIDs, err := s.userDeptLineage(ctx, orgID, userID)
	if err != nil {
		return nil, err
	}
	deptCSV := strings.Join(deptIDs, ",")
	if deptCSV != "" {
		orows, err := s.DB.Query(ctx, `
			SELECT osp.space_id, osp.role FROM doc_space_org_permissions osp
			JOIN doc_spaces sp ON sp.id = osp.space_id
			WHERE sp.org_id = $1 AND osp.department_id = ANY(string_to_array($2, ',')::uuid[])`, orgID, deptCSV)
		if err != nil {
			return nil, err
		}
		for orows.Next() {
			var sid, role string
			if err := orows.Scan(&sid, &role); err == nil {
				if _, ok := spaceNames[sid]; ok && docRoleRank(role) > spaceRoleRank(spaceRoles[sid]) {
					spaceRoles[sid] = role
				}
			}
		}
		orows.Close()
	}

	type meta struct {
		id, spaceID, typ, title, content string
		parentID                         *string
		meetingID                        *string
		updatedAt                        time.Time
	}
	nodes := map[string]*meta{}
	nrows, err := s.DB.Query(ctx, `
		SELECT id, space_id, parent_id, type, title, content, meeting_id, updated_at
		FROM doc_nodes WHERE org_id = $1`, orgID)
	if err != nil {
		return nil, err
	}
	for nrows.Next() {
		m := &meta{}
		if err := nrows.Scan(&m.id, &m.spaceID, &m.parentID, &m.typ, &m.title, &m.content, &m.meetingID, &m.updatedAt); err != nil {
			nrows.Close()
			return nil, err
		}
		nodes[m.id] = m
	}
	nrows.Close()

	personal := map[string]string{}
	prows, err := s.DB.Query(ctx, `
		SELECT p.node_id, p.role FROM doc_node_permissions p
		JOIN doc_nodes n ON n.id = p.node_id
		WHERE n.org_id = $1 AND p.user_id = $2`, orgID, userID)
	if err != nil {
		return nil, err
	}
	for prows.Next() {
		var nid, role string
		if err := prows.Scan(&nid, &role); err == nil {
			personal[nid] = role
		}
	}
	prows.Close()

	orgPerm := map[string]string{}
	if deptCSV != "" {
		orows, err := s.DB.Query(ctx, `
			SELECT p.node_id, p.role FROM doc_node_org_permissions p
			JOIN doc_nodes n ON n.id = p.node_id
			WHERE n.org_id = $1 AND p.department_id = ANY(string_to_array($2, ',')::uuid[])`, orgID, deptCSV)
		if err != nil {
			return nil, err
		}
		for orows.Next() {
			var nid, role string
			if err := orows.Scan(&nid, &role); err == nil {
				if docRoleRank(role) > docRoleRank(orgPerm[nid]) {
					orgPerm[nid] = role
				}
			}
		}
		orows.Close()
	}

	memo := map[string]string{}
	visiting := map[string]bool{}
	var roleOf func(id string) string
	roleOf = func(id string) string {
		if r, ok := memo[id]; ok {
			return r
		}
		if visiting[id] {
			return ""
		}
		m := nodes[id]
		if m == nil {
			return ""
		}
		visiting[id] = true
		r := maxDocRole(spaceRoleToNodeRole(spaceRoles[m.spaceID]), personal[id], orgPerm[id])
		if m.parentID != nil && *m.parentID != "" {
			if p := nodes[*m.parentID]; p != nil {
				r = maxDocRole(r, roleOf(*m.parentID))
			}
		}
		delete(visiting, id)
		memo[id] = r
		return r
	}

	docs := []DocNodeSummary{}
	for id, m := range nodes {
		if m.typ != "doc" && m.typ != "sheet" {
			continue
		}
		role := roleOf(id)
		if role == "" {
			continue
		}
		inSpace := spaceRoleToNodeRole(spaceRoles[m.spaceID]) != ""
		docs = append(docs, DocNodeSummary{
			ID: id, SpaceID: m.spaceID, SpaceName: spaceNames[m.spaceID], SpaceKind: spaceKinds[m.spaceID],
			ParentID: m.parentID, Type: m.typ, Title: m.title, Role: role, Shared: !inSpace,
			MeetingID: m.meetingID, UpdatedAt: m.updatedAt,
		})
	}
	sort.SliceStable(docs, func(i, j int) bool { return docs[i].UpdatedAt.After(docs[j].UpdatedAt) })
	return docs, nil
}

func (s *Server) handleDocsOverview(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	rows, err := s.DB.Query(ctx, `
		SELECT sp.id, sp.org_id, sp.name, sp.description, sp.kind, sp.created_by, sp.created_at, sp.updated_at,
		       (SELECT count(*) FROM doc_space_members m2 WHERE m2.space_id = sp.id),
		       (SELECT count(*) FROM doc_nodes n WHERE n.space_id = sp.id AND n.type IN ('doc','sheet'))
		FROM doc_spaces sp
		WHERE sp.org_id = $1
		ORDER BY CASE sp.kind WHEN 'meeting' THEN 1 ELSE 0 END, sp.created_at`, o.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档空间失败")
		return
	}
	spaces := []DocSpace{}
	for rows.Next() {
		var sp DocSpace
		if err := rows.Scan(&sp.ID, &sp.OrgID, &sp.Name, &sp.Description, &sp.Kind, &sp.CreatedBy, &sp.CreatedAt, &sp.UpdatedAt, &sp.MemberCount, &sp.DocCount); err != nil {
			rows.Close()
			writeErr(w, http.StatusInternalServerError, "查询文档空间失败")
			return
		}
		role, err := s.effectiveSpaceRole(ctx, sp.ID, u.ID)
		if err != nil {
			rows.Close()
			writeErr(w, http.StatusInternalServerError, "查询权限失败")
			return
		}
		if role == "" {
			continue
		}
		sp.Role = role
		spaces = append(spaces, sp)
	}
	rows.Close()
	docs, err := s.accessibleDocMetas(ctx, o.ID, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	recent := docs
	if len(recent) > 20 {
		recent = recent[:20]
	}
	shared := []DocNodeSummary{}
	for _, d := range docs {
		if d.Shared {
			shared = append(shared, d)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"spaces": spaces,
		"recent": recent,
		"shared": shared,
	})
}

func (s *Server) handleCreateDocSpace(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	var req struct {
		Name        string `json:"name"`
		Description string `json:"description"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" || utf8.RuneCountInString(req.Name) > 64 {
		writeErr(w, http.StatusBadRequest, "空间名称需为 1-64 个字")
		return
	}
	if utf8.RuneCountInString(req.Description) > 200 {
		writeErr(w, http.StatusBadRequest, "空间说明最长 200 个字")
		return
	}
	id := uuid.NewString()
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "创建空间失败")
		return
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `INSERT INTO doc_spaces(id, org_id, name, description, kind, created_by) VALUES($1,$2,$3,$4,'team',$5)`,
		id, o.ID, req.Name, strings.TrimSpace(req.Description), u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建空间失败")
		return
	}
	if _, err := tx.Exec(ctx, `INSERT INTO doc_space_members(space_id, user_id, role) VALUES($1,$2,'owner')`, id, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建空间失败")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建空间失败")
		return
	}
	sp := DocSpace{ID: id, OrgID: o.ID, Name: req.Name, Description: strings.TrimSpace(req.Description), Kind: "team", CreatedBy: u.ID, Role: "owner", MemberCount: 1, DocCount: 0}
	_ = s.DB.QueryRow(ctx, `SELECT created_at, updated_at FROM doc_spaces WHERE id = $1`, id).Scan(&sp.CreatedAt, &sp.UpdatedAt)
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": sp.ID, "action": "space_created"})
	writeJSON(w, http.StatusCreated, sp)
}

func (s *Server) handleUpdateDocSpace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	role, err := s.spaceMemberRole(ctx, id, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	if role != "owner" && role != "admin" {
		writeErr(w, http.StatusForbidden, "需要空间管理员权限")
		return
	}
	var req struct {
		Name        string `json:"name"`
		Description string `json:"description"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" || utf8.RuneCountInString(req.Name) > 64 {
		writeErr(w, http.StatusBadRequest, "空间名称需为 1-64 个字")
		return
	}
	res, err := s.DB.Exec(ctx, `UPDATE doc_spaces SET name=$3, description=$4, updated_at=now() WHERE id=$1 AND org_id=$2`,
		id, o.ID, req.Name, strings.TrimSpace(req.Description))
	if err != nil || res.RowsAffected() == 0 {
		writeErr(w, http.StatusInternalServerError, "更新空间失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": id, "action": "space_updated"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDeleteDocSpace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	var kind string
	if err := s.DB.QueryRow(ctx, `SELECT kind FROM doc_spaces WHERE id=$1 AND org_id=$2`, id, o.ID).Scan(&kind); err != nil {
		writeErr(w, http.StatusNotFound, "空间不存在")
		return
	}
	if kind == "meeting" {
		writeErr(w, http.StatusBadRequest, "会议纪要空间不可删除")
		return
	}
	role, _ := s.spaceMemberRole(ctx, id, u.ID)
	if role != "owner" {
		writeErr(w, http.StatusForbidden, "只有空间所有者可以删除空间")
		return
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM doc_spaces WHERE id=$1 AND org_id=$2`, id, o.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "删除空间失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": id, "action": "space_deleted"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleListDocSpaceMembers(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	var exists bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM doc_spaces WHERE id=$1 AND org_id=$2)`, id, o.ID).Scan(&exists)
	if !exists {
		writeErr(w, http.StatusNotFound, "空间不存在")
		return
	}
	role, err := s.effectiveSpaceRole(ctx, id, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	if role == "" {
		writeErr(w, http.StatusForbidden, "你无权访问该空间")
		return
	}
	rows, err := s.DB.Query(ctx, `
		SELECT m.user_id, u.username, u.display_name, u.avatar_color, m.role, m.created_at
		FROM doc_space_members m JOIN users u ON u.id = m.user_id
		WHERE m.space_id = $1
		ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'editor' THEN 2 ELSE 3 END, u.display_name`, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询空间成员失败")
		return
	}
	defer rows.Close()
	list := []DocSpaceMember{}
	for rows.Next() {
		var m DocSpaceMember
		if err := rows.Scan(&m.UserID, &m.Username, &m.DisplayName, &m.AvatarColor, &m.Role, &m.JoinedAt); err != nil {
			writeErr(w, http.StatusInternalServerError, "查询空间成员失败")
			return
		}
		list = append(list, m)
	}
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleAddDocSpaceMember(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	role, _ := s.spaceMemberRole(ctx, id, u.ID)
	if role != "owner" && role != "admin" {
		writeErr(w, http.StatusForbidden, "需要空间管理员权限")
		return
	}
	var req struct {
		UserID string `json:"user_id"`
		Role   string `json:"role"`
	}
	if err := decodeJSON(r, &req); err != nil || !validUUID(req.UserID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	if req.Role == "" {
		req.Role = "viewer"
	}
	if req.Role != "owner" && req.Role != "admin" && req.Role != "editor" && req.Role != "viewer" {
		writeErr(w, http.StatusBadRequest, "成员角色不合法")
		return
	}
	if req.Role == "owner" && role != "owner" {
		writeErr(w, http.StatusForbidden, "只有空间所有者可以授予所有者角色")
		return
	}
	var inOrg bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id=$1 AND user_id=$2)`, o.ID, req.UserID).Scan(&inOrg)
	if !inOrg {
		writeErr(w, http.StatusBadRequest, "该用户不在当前组织中")
		return
	}
	var spaceOK bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM doc_spaces WHERE id=$1 AND org_id=$2)`, id, o.ID).Scan(&spaceOK)
	if !spaceOK {
		writeErr(w, http.StatusNotFound, "空间不存在")
		return
	}
	if _, err := s.DB.Exec(ctx, `
		INSERT INTO doc_space_members(space_id, user_id, role) VALUES($1,$2,$3)
		ON CONFLICT (space_id, user_id) DO UPDATE SET role = EXCLUDED.role`, id, req.UserID, req.Role); err != nil {
		writeErr(w, http.StatusInternalServerError, "添加空间成员失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": id, "action": "members_changed"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleUpdateDocSpaceMember(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	uid := r.PathValue("uid")
	if !validUUID(id) || !validUUID(uid) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	role, _ := s.spaceMemberRole(ctx, id, u.ID)
	if role != "owner" && role != "admin" {
		writeErr(w, http.StatusForbidden, "需要空间管理员权限")
		return
	}
	var req struct {
		Role string `json:"role"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if req.Role != "owner" && req.Role != "admin" && req.Role != "editor" && req.Role != "viewer" {
		writeErr(w, http.StatusBadRequest, "成员角色不合法")
		return
	}
	if req.Role == "owner" && role != "owner" {
		writeErr(w, http.StatusForbidden, "只有空间所有者可以授予所有者角色")
		return
	}
	oldRole, _ := s.spaceMemberRole(ctx, id, uid)
	if oldRole == "" {
		writeErr(w, http.StatusNotFound, "成员不存在")
		return
	}
	if oldRole == "owner" && req.Role != "owner" {
		var owners int
		_ = s.DB.QueryRow(ctx, `SELECT count(*) FROM doc_space_members WHERE space_id=$1 AND role='owner'`, id).Scan(&owners)
		if owners <= 1 {
			writeErr(w, http.StatusBadRequest, "空间至少需要保留一位所有者")
			return
		}
	}
	if _, err := s.DB.Exec(ctx, `UPDATE doc_space_members SET role=$3 WHERE space_id=$1 AND user_id=$2`, id, uid, req.Role); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新成员角色失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": id, "action": "members_changed"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleRemoveDocSpaceMember(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	uid := r.PathValue("uid")
	if !validUUID(id) || !validUUID(uid) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	role, _ := s.spaceMemberRole(ctx, id, u.ID)
	if role != "owner" && role != "admin" {
		writeErr(w, http.StatusForbidden, "需要空间管理员权限")
		return
	}
	oldRole, _ := s.spaceMemberRole(ctx, id, uid)
	if oldRole == "owner" {
		var owners int
		_ = s.DB.QueryRow(ctx, `SELECT count(*) FROM doc_space_members WHERE space_id=$1 AND role='owner'`, id).Scan(&owners)
		if owners <= 1 {
			writeErr(w, http.StatusBadRequest, "空间至少需要保留一位所有者")
			return
		}
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM doc_space_members WHERE space_id=$1 AND user_id=$2`, id, uid); err != nil {
		writeErr(w, http.StatusInternalServerError, "移除空间成员失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": id, "action": "members_changed"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleGetDocSpaceTree(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	var sp DocSpace
	err := s.DB.QueryRow(ctx, `SELECT id, org_id, name, description, kind, created_by, created_at, updated_at FROM doc_spaces WHERE id=$1 AND org_id=$2`, id, o.ID).
		Scan(&sp.ID, &sp.OrgID, &sp.Name, &sp.Description, &sp.Kind, &sp.CreatedBy, &sp.CreatedAt, &sp.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "空间不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询空间失败")
		return
	}
	rawRole, err := s.effectiveSpaceRole(ctx, id, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	if rawRole == "" {
		writeErr(w, http.StatusForbidden, "你无权访问该空间")
		return
	}
	sp.Role = rawRole
	rows, err := s.DB.Query(ctx, `
		SELECT id, org_id, space_id, parent_id, type, title, created_by, updated_by, meeting_id, created_at, updated_at
		FROM doc_nodes WHERE space_id=$1 ORDER BY CASE type WHEN 'folder' THEN 0 ELSE 1 END, title`, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询目录失败")
		return
	}
	all := []*DocNode{}
	nodeMap := map[string]*DocNode{}
	for rows.Next() {
		var n DocNode
		if err := rows.Scan(&n.ID, &n.OrgID, &n.SpaceID, &n.ParentID, &n.Type, &n.Title, &n.CreatedBy, &n.UpdatedBy, &n.MeetingID, &n.CreatedAt, &n.UpdatedAt); err != nil {
			rows.Close()
			writeErr(w, http.StatusInternalServerError, "查询目录失败")
			return
		}
		cp := n
		all = append(all, &cp)
		nodeMap[cp.ID] = &cp
	}
	rows.Close()
	explicit := map[string]string{}
	prows, err := s.DB.Query(ctx, `
		SELECT p.node_id, p.role FROM doc_node_permissions p JOIN doc_nodes n ON n.id=p.node_id
		WHERE n.space_id=$1 AND p.user_id=$2`, id, u.ID)
	if err == nil {
		for prows.Next() {
			var nid, role string
			if prows.Scan(&nid, &role) == nil {
				explicit[nid] = role
			}
		}
		prows.Close()
	}
	orgExplicit := map[string]string{}
	deptIDs, _ := s.userDeptLineage(ctx, o.ID, u.ID)
	if deptCSV := strings.Join(deptIDs, ","); deptCSV != "" {
		orows, err := s.DB.Query(ctx, `
			SELECT p.node_id, p.role FROM doc_node_org_permissions p JOIN doc_nodes n ON n.id=p.node_id
			WHERE n.space_id=$1 AND p.department_id = ANY(string_to_array($2, ',')::uuid[])`, id, deptCSV)
		if err == nil {
			for orows.Next() {
				var nid, role string
				if orows.Scan(&nid, &role) == nil {
					orgExplicit[nid] = maxDocRole(orgExplicit[nid], role)
				}
			}
			orows.Close()
		}
	}
	baseRole := spaceRoleToNodeRole(rawRole)
	memo := map[string]string{}
	visiting := map[string]bool{}
	var roleOf func(id string) string
	roleOf = func(id string) string {
		if r, ok := memo[id]; ok {
			return r
		}
		if visiting[id] {
			return ""
		}
		n := nodeMap[id]
		if n == nil {
			return baseRole
		}
		visiting[id] = true
		r := maxDocRole(baseRole, explicit[id], orgExplicit[id])
		if n.ParentID != nil && *n.ParentID != "" {
			if p := nodeMap[*n.ParentID]; p != nil {
				r = maxDocRole(r, roleOf(*n.ParentID))
			}
		}
		delete(visiting, id)
		memo[id] = r
		return r
	}
	roots := []*DocNode{}
	for _, n := range all {
		n.Role = roleOf(n.ID)
		if n.ParentID == nil || *n.ParentID == "" {
			roots = append(roots, n)
		} else if p := nodeMap[*n.ParentID]; p != nil {
			p.Children = append(p.Children, n)
		} else {
			roots = append(roots, n)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"space": sp, "nodes": roots})
}

func (s *Server) handleCreateDocNode(w http.ResponseWriter, r *http.Request) {
	spaceID := r.PathValue("id")
	if !validUUID(spaceID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	var req struct {
		Type     string  `json:"type"`
		ParentID *string `json:"parent_id"`
		Title    string  `json:"title"`
		Content  string  `json:"content"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if req.Type != "folder" && req.Type != "doc" && req.Type != "sheet" {
		req.Type = "doc"
	}
	req.Title = strings.TrimSpace(req.Title)
	if req.Title == "" || utf8.RuneCountInString(req.Title) > 120 {
		writeErr(w, http.StatusBadRequest, "标题需为 1-120 个字")
		return
	}
	var spaceOrg string
	if err := s.DB.QueryRow(ctx, `SELECT org_id FROM doc_spaces WHERE id=$1`, spaceID).Scan(&spaceOrg); err != nil || spaceOrg != o.ID {
		writeErr(w, http.StatusNotFound, "空间不存在")
		return
	}
	spaceRole, _ := s.effectiveSpaceRole(ctx, spaceID, u.ID)
	canCreate := docRoleAtLeast(spaceRoleToNodeRole(spaceRole), "editor")
	var parentID *string
	if req.ParentID != nil && strings.TrimSpace(*req.ParentID) != "" {
		if !validUUID(*req.ParentID) {
			writeErr(w, http.StatusBadRequest, "上级目录不存在")
			return
		}
		parent, _, _, err := s.loadDocNode(ctx, *req.ParentID, o.ID)
		if err != nil || parent.SpaceID != spaceID || parent.Type != "folder" {
			writeErr(w, http.StatusBadRequest, "上级目录不存在")
			return
		}
		pRole, err := s.effectiveDocRole(ctx, parent.ID, u.ID)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "查询权限失败")
			return
		}
		if !docRoleAtLeast(pRole, "editor") {
			writeErr(w, http.StatusForbidden, "你无权在该目录下创建内容")
			return
		}
		canCreate = true
		pid := parent.ID
		parentID = &pid
	}
	if !canCreate {
		writeErr(w, http.StatusForbidden, "你无权在该空间创建内容")
		return
	}
	id := uuid.NewString()
	content := ""
	if req.Type == "doc" || req.Type == "sheet" {
		content = req.Content
	}
	if _, err := s.DB.Exec(ctx, `
		INSERT INTO doc_nodes(id, org_id, space_id, parent_id, type, title, content, created_by, updated_by)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8)`, id, o.ID, spaceID, parentID, req.Type, req.Title, content, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": spaceID, "node_id": id, "action": "node_created"})
	node, _, _, err := s.loadDocNode(ctx, id, o.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	role, _ := s.effectiveDocRole(ctx, id, u.ID)
	node.Role = role
	writeJSON(w, http.StatusCreated, node)
}

func (s *Server) handleGetDocNode(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	n, spaceName, spaceKind, err := s.loadDocNode(ctx, id, o.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "文档不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	role, err := s.effectiveDocRole(ctx, id, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	if !docRoleAtLeast(role, "viewer") {
		writeErr(w, http.StatusForbidden, "你无权查看该文档")
		return
	}
	detail := DocNodeDetail{
		DocNode: *n, SpaceName: spaceName, SpaceKind: spaceKind,
		CanEdit: docRoleAtLeast(role, "editor"), CanManage: docRoleAtLeast(role, "owner"),
		Breadcrumb: s.loadDocBreadcrumb(ctx, n),
	}
	if n.MeetingID != nil && strings.TrimSpace(*n.MeetingID) != "" {
		// Ensure older meeting documents also render clickable @participants.
		detail.Content = annotateMentions(detail.Content, s.meetingMentionRoster(ctx, *n.MeetingID))
	}
	detail.Role = role
	if n.CreatedBy != nil {
		if cu, err := s.loadUser(ctx, *n.CreatedBy); err == nil {
			detail.Creator = cu
		}
	}
	if n.UpdatedBy != nil {
		if uu, err := s.loadUser(ctx, *n.UpdatedBy); err == nil {
			detail.UpdatedByUser = uu
		}
	}
	if detail.CanManage {
		if perms, err := s.loadDocPermissions(ctx, id); err == nil {
			detail.Permissions = perms
		}
		if orgPerms, err := s.loadDocOrgPermissions(ctx, id); err == nil {
			detail.OrgPermissions = orgPerms
		}
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleUpdateDocNode(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	n, _, _, err := s.loadDocNode(ctx, id, o.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "文档不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	role, err := s.effectiveDocRole(ctx, id, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	if !docRoleAtLeast(role, "editor") {
		writeErr(w, http.StatusForbidden, "你无权编辑该文档")
		return
	}
	var req struct {
		Title   *string `json:"title"`
		Content *string `json:"content"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	title := n.Title
	content := n.Content
	if req.Title != nil {
		t := strings.TrimSpace(*req.Title)
		if t == "" || utf8.RuneCountInString(t) > 120 {
			writeErr(w, http.StatusBadRequest, "标题需为 1-120 个字")
			return
		}
		title = t
	}
	if req.Content != nil && (n.Type == "doc" || n.Type == "sheet") {
		if utf8.RuneCountInString(*req.Content) > 1200000 {
			writeErr(w, http.StatusBadRequest, "文档内容过长")
			return
		}
		content = *req.Content
	}
	if _, err := s.DB.Exec(ctx, `UPDATE doc_nodes SET title=$3, content=$4, updated_by=$5, updated_at=now() WHERE id=$1 AND org_id=$2`,
		id, o.ID, title, content, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存文档失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": n.SpaceID, "node_id": id, "action": "node_updated"})
	updated, _, _, err := s.loadDocNode(ctx, id, o.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	updated.Role = role
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleDeleteDocNode(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	n, _, _, err := s.loadDocNode(ctx, id, o.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "文档不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	role, err := s.effectiveDocRole(ctx, id, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	if !docRoleAtLeast(role, "owner") {
		writeErr(w, http.StatusForbidden, "只有所有者可以删除文档")
		return
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM doc_nodes WHERE id=$1 AND org_id=$2`, id, o.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "删除文档失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": n.SpaceID, "node_id": id, "action": "node_deleted"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleGetDocNodePermissions(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	if _, _, _, err := s.loadDocNode(ctx, id, o.ID); err != nil {
		writeErr(w, http.StatusNotFound, "文档不存在")
		return
	}
	role, err := s.effectiveDocRole(ctx, id, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	if !docRoleAtLeast(role, "viewer") {
		writeErr(w, http.StatusForbidden, "你无权查看该文档")
		return
	}
	perms, err := s.loadDocPermissions(ctx, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	orgPerms, err := s.loadDocOrgPermissions(ctx, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"effective_role":  role,
		"can_manage":      docRoleAtLeast(role, "owner"),
		"permissions":     perms,
		"org_permissions": orgPerms,
	})
}

func (s *Server) handleSetDocNodePermission(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	n, _, _, err := s.loadDocNode(ctx, id, o.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "文档不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	role, _ := s.effectiveDocRole(ctx, id, u.ID)
	if !docRoleAtLeast(role, "owner") {
		writeErr(w, http.StatusForbidden, "只有文档所有者可以管理权限")
		return
	}
	var req struct {
		UserID string `json:"user_id"`
		Role   string `json:"role"`
	}
	if err := decodeJSON(r, &req); err != nil || !validUUID(req.UserID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	if req.Role != "owner" && req.Role != "editor" && req.Role != "viewer" {
		writeErr(w, http.StatusBadRequest, "权限角色不合法")
		return
	}
	var inOrg bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id=$1 AND user_id=$2)`, o.ID, req.UserID).Scan(&inOrg)
	if !inOrg {
		writeErr(w, http.StatusBadRequest, "该用户不在当前组织中")
		return
	}
	if _, err := s.DB.Exec(ctx, `
		INSERT INTO doc_node_permissions(node_id, user_id, role, granted_by) VALUES($1,$2,$3,$4)
		ON CONFLICT (node_id, user_id) DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by`,
		id, req.UserID, req.Role, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "设置权限失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": n.SpaceID, "node_id": id, "action": "permissions_changed"})
	perms, _ := s.loadDocPermissions(ctx, id)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "permissions": perms})
}

func (s *Server) handleDeleteDocNodePermission(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	uid := r.PathValue("uid")
	if !validUUID(id) || !validUUID(uid) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	n, _, _, err := s.loadDocNode(ctx, id, o.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "文档不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	role, _ := s.effectiveDocRole(ctx, id, u.ID)
	if !docRoleAtLeast(role, "owner") {
		writeErr(w, http.StatusForbidden, "只有文档所有者可以管理权限")
		return
	}
	var targetRole string
	err = s.DB.QueryRow(ctx, `SELECT role FROM doc_node_permissions WHERE node_id=$1 AND user_id=$2`, id, uid).Scan(&targetRole)
	if errors.Is(err, pgx.ErrNoRows) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	if targetRole == "owner" {
		var owners int
		_ = s.DB.QueryRow(ctx, `SELECT count(*) FROM doc_node_permissions WHERE node_id=$1 AND role='owner'`, id).Scan(&owners)
		if owners <= 1 {
			writeErr(w, http.StatusBadRequest, "文档至少需要保留一位所有者")
			return
		}
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM doc_node_permissions WHERE node_id=$1 AND user_id=$2`, id, uid); err != nil {
		writeErr(w, http.StatusInternalServerError, "移除权限失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": n.SpaceID, "node_id": id, "action": "permissions_changed"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleSetDocNodeOrgPermission(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	n, _, _, err := s.loadDocNode(ctx, id, o.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "文档不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	role, err := s.effectiveDocRole(ctx, id, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	if !docRoleAtLeast(role, "owner") {
		writeErr(w, http.StatusForbidden, "只有所有者可以管理权限")
		return
	}
	var req struct {
		DepartmentID string `json:"department_id"`
		Role         string `json:"role"`
	}
	if err := decodeJSON(r, &req); err != nil || !validUUID(req.DepartmentID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	if req.Role != "editor" && req.Role != "viewer" {
		writeErr(w, http.StatusBadRequest, "组织权限只能设置为可查看或可编辑")
		return
	}
	var deptOK bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM departments WHERE id=$1 AND org_id=$2)`, req.DepartmentID, o.ID).Scan(&deptOK)
	if !deptOK {
		writeErr(w, http.StatusBadRequest, "所选组织节点不存在")
		return
	}
	if _, err := s.DB.Exec(ctx, `
		INSERT INTO doc_node_org_permissions(node_id, department_id, role, granted_by) VALUES($1,$2,$3,$4)
		ON CONFLICT (node_id, department_id) DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by`,
		id, req.DepartmentID, req.Role, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "设置组织权限失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": n.SpaceID, "node_id": id, "action": "permissions_changed"})
	orgPerms, _ := s.loadDocOrgPermissions(ctx, id)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "org_permissions": orgPerms})
}

func (s *Server) handleDeleteDocNodeOrgPermission(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	deptID := r.PathValue("deptId")
	if !validUUID(id) || !validUUID(deptID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	n, _, _, err := s.loadDocNode(ctx, id, o.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "文档不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询文档失败")
		return
	}
	role, _ := s.effectiveDocRole(ctx, id, u.ID)
	if !docRoleAtLeast(role, "owner") {
		writeErr(w, http.StatusForbidden, "只有所有者可以管理权限")
		return
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM doc_node_org_permissions WHERE node_id=$1 AND department_id=$2`, id, deptID); err != nil {
		writeErr(w, http.StatusInternalServerError, "移除组织权限失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": n.SpaceID, "node_id": id, "action": "permissions_changed"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleListDocSpaceOrgPermissions(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	var exists bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM doc_spaces WHERE id=$1 AND org_id=$2)`, id, o.ID).Scan(&exists)
	if !exists {
		writeErr(w, http.StatusNotFound, "空间不存在")
		return
	}
	role, err := s.effectiveSpaceRole(ctx, id, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询权限失败")
		return
	}
	if role == "" {
		writeErr(w, http.StatusForbidden, "你无权访问该空间")
		return
	}
	orgPerms, err := s.loadSpaceOrgPermissions(ctx, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询组织权限失败")
		return
	}
	writeJSON(w, http.StatusOK, orgPerms)
}

func (s *Server) handleSetDocSpaceOrgPermission(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	role, _ := s.spaceMemberRole(ctx, id, u.ID)
	if role != "owner" && role != "admin" {
		writeErr(w, http.StatusForbidden, "需要空间管理员权限")
		return
	}
	var exists bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM doc_spaces WHERE id=$1 AND org_id=$2)`, id, o.ID).Scan(&exists)
	if !exists {
		writeErr(w, http.StatusNotFound, "空间不存在")
		return
	}
	var req struct {
		DepartmentID string `json:"department_id"`
		Role         string `json:"role"`
	}
	if err := decodeJSON(r, &req); err != nil || !validUUID(req.DepartmentID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	if req.Role != "editor" && req.Role != "viewer" {
		writeErr(w, http.StatusBadRequest, "组织权限只能设置为可查看或可编辑")
		return
	}
	var deptOK bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM departments WHERE id=$1 AND org_id=$2)`, req.DepartmentID, o.ID).Scan(&deptOK)
	if !deptOK {
		writeErr(w, http.StatusBadRequest, "所选组织节点不存在")
		return
	}
	if _, err := s.DB.Exec(ctx, `
		INSERT INTO doc_space_org_permissions(space_id, department_id, role, granted_by) VALUES($1,$2,$3,$4)
		ON CONFLICT (space_id, department_id) DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by`,
		id, req.DepartmentID, req.Role, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "设置组织权限失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": id, "action": "members_changed"})
	orgPerms, _ := s.loadSpaceOrgPermissions(ctx, id)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "org_permissions": orgPerms})
}

func (s *Server) handleDeleteDocSpaceOrgPermission(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	deptID := r.PathValue("deptId")
	if !validUUID(id) || !validUUID(deptID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	role, _ := s.spaceMemberRole(ctx, id, u.ID)
	if role != "owner" && role != "admin" {
		writeErr(w, http.StatusForbidden, "需要空间管理员权限")
		return
	}
	var exists bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM doc_spaces WHERE id=$1 AND org_id=$2)`, id, o.ID).Scan(&exists)
	if !exists {
		writeErr(w, http.StatusNotFound, "空间不存在")
		return
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM doc_space_org_permissions WHERE space_id=$1 AND department_id=$2`, id, deptID); err != nil {
		writeErr(w, http.StatusInternalServerError, "移除组织权限失败")
		return
	}
	s.broadcastDocsChanged(ctx, o.ID, map[string]any{"space_id": id, "action": "members_changed"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func docSnippet(content, q string, max int) string {
	runes := []rune(content)
	if len(runes) <= max {
		return content
	}
	lower := strings.ToLower(content)
	idx := strings.Index(lower, strings.ToLower(q))
	if idx < 0 {
		return string(runes[:max]) + "…"
	}
	// approximate rune offset
	prefixRunes := utf8.RuneCountInString(content[:idx])
	start := prefixRunes - 40
	if start < 0 {
		start = 0
	}
	end := start + max
	if end > len(runes) {
		end = len(runes)
	}
	text := string(runes[start:end])
	if start > 0 {
		text = "…" + text
	}
	if end < len(runes) {
		text += "…"
	}
	return text
}

func (s *Server) handleSearchDocs(w http.ResponseWriter, r *http.Request) {
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	metas, err := s.accessibleDocMetas(ctx, o.ID, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "搜索文档失败")
		return
	}
	// Empty query is used by the @ mention picker to list recent accessible docs.
	if q == "" {
		if len(metas) > 40 {
			metas = metas[:40]
		}
		writeJSON(w, http.StatusOK, metas)
		return
	}
	lowerQ := strings.ToLower(q)
	results := []DocNodeSummary{}
	for _, m := range metas {
		var content string
		_ = s.DB.QueryRow(ctx, `SELECT content FROM doc_nodes WHERE id=$1`, m.ID).Scan(&content)
		if m.Type != "sheet" && (strings.Contains(strings.ToLower(m.Title), lowerQ) || strings.Contains(strings.ToLower(content), lowerQ) || strings.Contains(strings.ToLower(m.SpaceName), lowerQ)) ||
			m.Type == "sheet" && (strings.Contains(strings.ToLower(m.Title), lowerQ) || strings.Contains(strings.ToLower(m.SpaceName), lowerQ)) {
			m.Snippet = ""
			if m.Type != "sheet" {
				m.Snippet = docSnippet(content, q, 140)
			}
			results = append(results, m)
			if len(results) >= 50 {
				break
			}
		}
	}
	writeJSON(w, http.StatusOK, results)
}
