package api

import (
	"context"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	globalSearchDefaultLimit = 5
	globalSearchMaxLimit     = 20
)

type SearchPerson struct {
	OrgMember
	DepartmentPaths []string `json:"department_paths"`
}

type SearchGroup struct {
	ID             string    `json:"id"`
	Name           string    `json:"name"`
	MemberCount    int       `json:"member_count"`
	LastActivityAt time.Time `json:"last_activity_at"`
	CreatedAt      time.Time `json:"created_at"`
}

type SearchDepartment struct {
	Department
	Path               string   `json:"path"`
	PathNames          []string `json:"path_names"`
	Depth              int      `json:"depth"`
	SubtreeMemberCount int      `json:"subtree_member_count"`
}

type SearchSection struct {
	Items      any  `json:"items"`
	Total      int  `json:"total"`
	HasMore    bool `json:"has_more"`
	NextOffset int  `json:"next_offset"`
}

type GlobalSearchResponse struct {
	Query       string        `json:"query"`
	People      SearchSection `json:"people"`
	Groups      SearchSection `json:"groups"`
	Departments SearchSection `json:"departments"`
	Docs        SearchSection `json:"docs"`
}

type GlobalSearchSectionResponse struct {
	Query string `json:"query"`
	Type  string `json:"type"`
	SearchSection
}

func makeSearchSection(items any, total, offset, count int) SearchSection {
	next := offset + count
	return SearchSection{
		Items:      items,
		Total:      total,
		HasMore:    next < total,
		NextOffset: next,
	}
}

func emptySearchSection() SearchSection {
	return makeSearchSection([]any{}, 0, 0, 0)
}

func parseSearchOffsetLimit(r *http.Request) (int, int) {
	offset, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("offset")))
	if offset < 0 {
		offset = 0
	}
	limit, _ := strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("limit")))
	if limit <= 0 {
		limit = globalSearchDefaultLimit
	}
	if limit > globalSearchMaxLimit {
		limit = globalSearchMaxLimit
	}
	return offset, limit
}

func sliceRange(total, offset, limit int) (int, int) {
	if offset > total {
		offset = total
	}
	end := offset + limit
	if end > total {
		end = total
	}
	return offset, end
}

// buildDepartmentPaths returns each department's full hierarchy path (root ->
// leaf) and direct member id sets.
func buildDepartmentPaths(depts []Department) (map[string]Department, map[string][]string, map[string]string, map[string]map[string]bool) {
	byID := make(map[string]Department, len(depts))
	for _, d := range depts {
		byID[d.ID] = d
	}
	pathNames := make(map[string][]string, len(depts))
	paths := make(map[string]string, len(depts))
	var resolve func(id string, seen map[string]bool) []string
	resolve = func(id string, seen map[string]bool) []string {
		if names, ok := pathNames[id]; ok {
			return names
		}
		d, ok := byID[id]
		if !ok || seen[id] {
			return nil
		}
		seen[id] = true
		names := []string{}
		if d.ParentID != nil && *d.ParentID != "" {
			names = append(names, resolve(*d.ParentID, seen)...)
		}
		names = append(names, d.Name)
		pathNames[id] = names
		paths[id] = strings.Join(names, " / ")
		return names
	}
	for _, d := range depts {
		resolve(d.ID, map[string]bool{})
	}

	children := map[string][]string{}
	for _, d := range depts {
		if d.ParentID != nil && *d.ParentID != "" {
			children[*d.ParentID] = append(children[*d.ParentID], d.ID)
		}
	}
	memo := map[string]map[string]bool{}
	var collect func(id string) map[string]bool
	collect = func(id string) map[string]bool {
		if set, ok := memo[id]; ok {
			return set
		}
		set := map[string]bool{}
		if d, ok := byID[id]; ok {
			for _, uid := range d.MemberIDs {
				set[uid] = true
			}
		}
		for _, cid := range children[id] {
			for uid := range collect(cid) {
				set[uid] = true
			}
		}
		memo[id] = set
		return set
	}
	for _, d := range depts {
		collect(d.ID)
	}
	return byID, pathNames, paths, memo
}

func (s *Server) searchPeople(ctx context.Context, orgID, q string, offset, limit int) ([]SearchPerson, int, error) {
	pattern := likePattern(q)
	const where = `
		FROM org_members om JOIN users u ON u.id = om.user_id
		WHERE om.org_id = $1 AND (
			u.username ILIKE $2 ESCAPE '\' OR u.display_name ILIKE $2 ESCAPE '\' OR
			COALESCE(om.title, '') ILIKE $2 ESCAPE '\' OR
			COALESCE(om.employee_no, '') ILIKE $2 ESCAPE '\' OR
			COALESCE(om.work_email, '') ILIKE $2 ESCAPE '\' OR
			EXISTS (
				SELECT 1 FROM department_members dm JOIN departments d ON d.id = dm.department_id
				WHERE dm.org_id = om.org_id AND dm.user_id = u.id AND d.name ILIKE $2 ESCAPE '\'
			)
		)`
	var total int
	if err := s.DB.QueryRow(ctx, `SELECT count(*)`+where, orgID, pattern).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.DB.Query(ctx, `
		SELECT u.id, u.username, u.display_name, u.avatar_color, u.is_platform_admin, u.is_super_admin, om.role,
		       u.phone, u.signature, om.title, om.employee_no, om.employment_type, om.work_email, om.manager_id`+where+`
		ORDER BY CASE WHEN lower(u.display_name) = lower($3) THEN 0 WHEN lower(u.username) = lower($3) THEN 1 ELSE 2 END,
		         CASE om.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
		         u.display_name, u.id
		LIMIT $4 OFFSET $5`, orgID, pattern, q, limit, offset)
	if err != nil {
		return nil, 0, err
	}
	people := []SearchPerson{}
	ids := []string{}
	for rows.Next() {
		p := SearchPerson{OrgMember: OrgMember{DepartmentIDs: []string{}}, DepartmentPaths: []string{}}
		if err := rows.Scan(&p.ID, &p.Username, &p.DisplayName, &p.AvatarColor, &p.IsPlatformAdmin, &p.IsSuperAdmin, &p.Role,
			&p.Phone, &p.Signature, &p.Title, &p.EmployeeNo, &p.EmploymentType, &p.WorkEmail, &p.ManagerID); err != nil {
			rows.Close()
			return nil, 0, err
		}
		people = append(people, p)
		ids = append(ids, p.ID)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	if len(ids) == 0 {
		return people, total, nil
	}

	index := map[string]int{}
	for i := range people {
		index[people[i].ID] = i
	}
	drows, err := s.DB.Query(ctx, `
		SELECT user_id, department_id FROM department_members
		WHERE org_id = $1 AND user_id = ANY(string_to_array($2, ',')::uuid[])`, orgID, strings.Join(ids, ","))
	if err == nil {
		for drows.Next() {
			var uid, did string
			if drows.Scan(&uid, &did) == nil {
				if i, ok := index[uid]; ok {
					people[i].DepartmentIDs = append(people[i].DepartmentIDs, did)
				}
			}
		}
		drows.Close()
	}
	depts, err := s.loadDepartments(ctx, orgID)
	if err != nil {
		return nil, 0, err
	}
	_, _, paths, _ := buildDepartmentPaths(depts)
	for i := range people {
		seen := map[string]bool{}
		pathsList := []string{}
		for _, did := range people[i].DepartmentIDs {
			if path, ok := paths[did]; ok && !seen[did] {
				seen[did] = true
				pathsList = append(pathsList, path)
			}
		}
		sort.Strings(pathsList)
		people[i].DepartmentPaths = pathsList
	}
	return people, total, nil
}

func (s *Server) searchGroups(ctx context.Context, orgID, userID, q string, offset, limit int) ([]SearchGroup, int, error) {
	pattern := likePattern(q)
	const where = `
		FROM conversations c
		JOIN conversation_members me ON me.conversation_id = c.id AND me.user_id = $2
		WHERE c.org_id = $1 AND c.type = 'group' AND (
			(c.name <> '' AND c.name ILIKE $3 ESCAPE '\') OR
			EXISTS (
				SELECT 1 FROM conversation_members cm JOIN users u ON u.id = cm.user_id
				WHERE cm.conversation_id = c.id AND (
					u.display_name ILIKE $3 ESCAPE '\' OR u.username ILIKE $3 ESCAPE '\'
				)
			)
		)`
	var total int
	if err := s.DB.QueryRow(ctx, `SELECT count(*)`+where, orgID, userID, pattern).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.DB.Query(ctx, `
		SELECT c.id, c.name, c.created_at,
		       (SELECT count(*) FROM conversation_members cm2 WHERE cm2.conversation_id = c.id),
		       COALESCE((SELECT max(m.created_at) FROM messages m WHERE m.conversation_id = c.id), c.created_at)`+where+`
		ORDER BY CASE WHEN lower(c.name) = lower($4) THEN 0 ELSE 1 END,
		         COALESCE((SELECT max(m.created_at) FROM messages m WHERE m.conversation_id = c.id), c.created_at) DESC,
		         c.created_at DESC, c.id
		LIMIT $5 OFFSET $6`, orgID, userID, pattern, q, limit, offset)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	groups := []SearchGroup{}
	for rows.Next() {
		var g SearchGroup
		if err := rows.Scan(&g.ID, &g.Name, &g.CreatedAt, &g.MemberCount, &g.LastActivityAt); err != nil {
			return nil, 0, err
		}
		groups = append(groups, g)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	return groups, total, nil
}

func (s *Server) searchDepartments(ctx context.Context, orgID, q string, offset, limit int) ([]SearchDepartment, int, error) {
	depts, err := s.loadDepartments(ctx, orgID)
	if err != nil {
		return nil, 0, err
	}
	_, pathNames, paths, memberSets := buildDepartmentPaths(depts)
	lowQ := strings.ToLower(q)
	trimLowQ := strings.TrimSpace(lowQ)
	matches := []SearchDepartment{}
	for _, d := range depts {
		path := paths[d.ID]
		if !strings.Contains(strings.ToLower(d.Name), lowQ) && !strings.Contains(strings.ToLower(path), lowQ) {
			continue
		}
		names := pathNames[d.ID]
		if names == nil {
			names = []string{d.Name}
		}
		matches = append(matches, SearchDepartment{
			Department:         d,
			Path:               path,
			PathNames:          names,
			Depth:              len(names) - 1,
			SubtreeMemberCount: len(memberSets[d.ID]),
		})
	}
	sort.SliceStable(matches, func(i, j int) bool {
		ei := strings.EqualFold(matches[i].Name, trimLowQ)
		ej := strings.EqualFold(matches[j].Name, trimLowQ)
		if ei != ej {
			return ei
		}
		pi := strings.HasPrefix(strings.ToLower(matches[i].Name), trimLowQ)
		pj := strings.HasPrefix(strings.ToLower(matches[j].Name), trimLowQ)
		if pi != pj {
			return pi
		}
		if matches[i].Depth != matches[j].Depth {
			return matches[i].Depth < matches[j].Depth
		}
		if matches[i].Path != matches[j].Path {
			return matches[i].Path < matches[j].Path
		}
		return matches[i].ID < matches[j].ID
	})
	total := len(matches)
	start, end := sliceRange(total, offset, limit)
	return matches[start:end], total, nil
}

func (s *Server) searchGlobalDocs(ctx context.Context, orgID, userID, q string, offset, limit int) ([]DocNodeSummary, int, error) {
	metas, err := s.accessibleDocMetas(ctx, orgID, userID)
	if err != nil {
		return nil, 0, err
	}
	lowerQ := strings.ToLower(q)
	matches := []DocNodeSummary{}
	for _, m := range metas {
		var content string
		contentMatch := false
		if m.Type != "sheet" {
			_ = s.DB.QueryRow(ctx, `SELECT content FROM doc_nodes WHERE id=$1`, m.ID).Scan(&content)
			contentMatch = strings.Contains(strings.ToLower(content), lowerQ)
		}
		titleMatch := strings.Contains(strings.ToLower(m.Title), lowerQ) ||
			strings.Contains(strings.ToLower(m.SpaceName), lowerQ)
		if !titleMatch && !contentMatch {
			continue
		}
		m.Snippet = ""
		if m.Type != "sheet" {
			m.Snippet = docSnippet(content, q, 140)
		}
		matches = append(matches, m)
	}
	total := len(matches)
	start, end := sliceRange(total, offset, limit)
	return matches[start:end], total, nil
}

// GET /api/search?q=&type=&offset=&limit=
// Without type, returns the first page of all four sections:
// people -> groups -> departments -> docs. With type set to people / groups /
// departments / docs, returns one section page for "load more" requests.
func (s *Server) handleGlobalSearch(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	typ := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("type")))
	offset, limit := parseSearchOffsetLimit(r)

	if q == "" {
		if typ == "" {
			writeJSON(w, http.StatusOK, GlobalSearchResponse{
				Query:       "",
				People:      emptySearchSection(),
				Groups:      emptySearchSection(),
				Departments: emptySearchSection(),
				Docs:        emptySearchSection(),
			})
			return
		}
		writeJSON(w, http.StatusOK, GlobalSearchSectionResponse{Query: "", Type: typ, SearchSection: emptySearchSection()})
		return
	}

	peopleSection := func() (SearchSection, error) {
		items, total, err := s.searchPeople(ctx, o.ID, q, offset, limit)
		if err != nil {
			return SearchSection{}, err
		}
		return makeSearchSection(items, total, offset, len(items)), nil
	}
	groupsSection := func() (SearchSection, error) {
		items, total, err := s.searchGroups(ctx, o.ID, u.ID, q, offset, limit)
		if err != nil {
			return SearchSection{}, err
		}
		return makeSearchSection(items, total, offset, len(items)), nil
	}
	departmentsSection := func() (SearchSection, error) {
		items, total, err := s.searchDepartments(ctx, o.ID, q, offset, limit)
		if err != nil {
			return SearchSection{}, err
		}
		return makeSearchSection(items, total, offset, len(items)), nil
	}
	docsSection := func() (SearchSection, error) {
		items, total, err := s.searchGlobalDocs(ctx, o.ID, u.ID, q, offset, limit)
		if err != nil {
			return SearchSection{}, err
		}
		return makeSearchSection(items, total, offset, len(items)), nil
	}

	if typ != "" {
		var (
			sec SearchSection
			err error
		)
		switch typ {
		case "people":
			sec, err = peopleSection()
		case "groups":
			sec, err = groupsSection()
		case "departments":
			sec, err = departmentsSection()
		case "docs":
			sec, err = docsSection()
		default:
			writeErr(w, http.StatusBadRequest, "搜索类型错误")
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "搜索失败，请稍后重试")
			return
		}
		writeJSON(w, http.StatusOK, GlobalSearchSectionResponse{Query: q, Type: typ, SearchSection: sec})
		return
	}

	// Initial unified search always takes the first page of each section.
	offset = 0
	people, err := peopleSection()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "搜索联系人失败")
		return
	}
	groups, err := groupsSection()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "搜索群聊失败")
		return
	}
	departments, err := departmentsSection()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "搜索组织架构失败")
		return
	}
	docs, err := docsSection()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "搜索文档失败")
		return
	}
	writeJSON(w, http.StatusOK, GlobalSearchResponse{
		Query:       q,
		People:      people,
		Groups:      groups,
		Departments: departments,
		Docs:        docs,
	})
}
