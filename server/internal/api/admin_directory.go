package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func parsePageQuery(r *http.Request, defaultSize int) (page, size, offset int) {
	page, _ = strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("page")))
	if page < 1 {
		page = 1
	}
	size, _ = strconv.Atoi(strings.TrimSpace(r.URL.Query().Get("page_size")))
	if size <= 0 {
		size = defaultSize
	}
	if size > 100 {
		size = 100
	}
	offset = (page - 1) * size
	return page, size, offset
}

func likePattern(q string) string {
	esc := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(strings.TrimSpace(q))
	return "%" + esc + "%"
}

func rawJSONString(raw json.RawMessage) (string, bool) {
	if len(raw) == 0 || strings.TrimSpace(string(raw)) == "null" {
		return "", true
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", false
	}
	return strings.TrimSpace(s), true
}

// patchDepartment applies a partial/full update (name / parent_id / leader_id)
// to a department within orgID. It returns an HTTP status and error message.
func (s *Server) patchDepartment(ctx context.Context, orgID, deptID string, raw map[string]json.RawMessage) (int, string) {
	var name string
	var parentID, leaderID *string
	err := s.DB.QueryRow(ctx, `SELECT name, parent_id, leader_id FROM departments WHERE id = $1 AND org_id = $2`, deptID, orgID).
		Scan(&name, &parentID, &leaderID)
	if errors.Is(err, pgx.ErrNoRows) {
		return http.StatusNotFound, "部门不存在"
	}
	if err != nil {
		return http.StatusInternalServerError, "查询部门失败"
	}
	if v, ok := raw["name"]; ok {
		n, valid := rawJSONString(v)
		if !valid || n == "" || utf8.RuneCountInString(n) > 64 {
			return http.StatusBadRequest, "部门名称需为 1-64 个字"
		}
		name = n
	}
	if v, ok := raw["parent_id"]; ok {
		p, valid := rawJSONString(v)
		if !valid {
			return http.StatusBadRequest, "上级部门错误"
		}
		if p == "" {
			parentID = nil
		} else {
			if !validUUID(p) || p == deptID {
				return http.StatusBadRequest, "上级部门不合法"
			}
			var exists bool
			_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM departments WHERE id = $1 AND org_id = $2)`, p, orgID).Scan(&exists)
			if !exists {
				return http.StatusBadRequest, "上级部门不存在"
			}
			cur := p
			for i := 0; i < 200; i++ {
				if cur == deptID {
					return http.StatusBadRequest, "不能将部门移动到自身或其子部门"
				}
				var pp *string
				e := s.DB.QueryRow(ctx, `SELECT parent_id FROM departments WHERE id = $1 AND org_id = $2`, cur, orgID).Scan(&pp)
				if e != nil || pp == nil || *pp == "" {
					break
				}
				cur = *pp
			}
			pv := p
			parentID = &pv
		}
	}
	if v, ok := raw["leader_id"]; ok {
		l, valid := rawJSONString(v)
		if !valid {
			return http.StatusBadRequest, "负责人不合法"
		}
		if l == "" {
			leaderID = nil
		} else {
			if !validUUID(l) {
				return http.StatusBadRequest, "负责人不合法"
			}
			var inOrg bool
			_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2)`, orgID, l).Scan(&inOrg)
			if !inOrg {
				return http.StatusBadRequest, "部门负责人必须是本组织成员"
			}
			lv := l
			leaderID = &lv
		}
	}
	if _, err := s.DB.Exec(ctx, `UPDATE departments SET name = $3, parent_id = $4, leader_id = $5 WHERE id = $1 AND org_id = $2`,
		deptID, orgID, name, parentID, leaderID); err != nil {
		return http.StatusInternalServerError, "更新部门失败"
	}
	return http.StatusOK, ""
}

func (s *Server) handleUpdateDepartment(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	o := currentOrg(r)
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	var raw map[string]json.RawMessage
	if err := decodeJSON(r, &raw); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	status, msg := s.patchDepartment(r.Context(), o.ID, id, raw)
	if status != http.StatusOK {
		writeErr(w, status, msg)
		return
	}
	s.notifyOrgChanged(o.ID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---------- org directory (org admin / member view, paginated) ----------

func (s *Server) handleOrgDirectory(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	o := currentOrg(r)
	page, size, offset := parsePageQuery(r, 20)
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	deptID := strings.TrimSpace(r.URL.Query().Get("department_id"))
	where := []string{"om.org_id = $1"}
	args := []any{o.ID}
	n := 1
	if deptID != "" {
		if !validUUID(deptID) {
			writeErr(w, http.StatusBadRequest, "部门参数错误")
			return
		}
		var exists bool
		_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM departments WHERE id = $1 AND org_id = $2)`, deptID, o.ID).Scan(&exists)
		if !exists {
			writeErr(w, http.StatusBadRequest, "部门不存在")
			return
		}
		n++
		args = append(args, deptID)
		where = append(where, fmt.Sprintf("EXISTS (SELECT 1 FROM department_members dmf WHERE dmf.user_id = u.id AND dmf.org_id = om.org_id AND dmf.department_id = $%d)", n))
	}
	if q != "" {
		n++
		args = append(args, likePattern(q))
		where = append(where, fmt.Sprintf("(u.username ILIKE $%d ESCAPE '\\' OR u.display_name ILIKE $%d ESCAPE '\\')", n, n))
	}
	fromWhere := ` FROM org_members om JOIN users u ON u.id = om.user_id WHERE ` + strings.Join(where, " AND ")
	var total int
	if err := s.DB.QueryRow(ctx, `SELECT count(*)`+fromWhere, args...).Scan(&total); err != nil {
		writeErr(w, http.StatusInternalServerError, "查询成员失败")
		return
	}
	pageArgs := append(append([]any{}, args...), size, offset)
	rows, err := s.DB.Query(ctx, `
		SELECT u.id, u.username, u.display_name, u.avatar_color, u.is_platform_admin, u.is_super_admin, om.role,
		       u.phone, u.signature, om.title, om.employee_no, om.employment_type, om.work_email, om.manager_id`+
		fromWhere+fmt.Sprintf(` ORDER BY CASE om.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.display_name, u.id LIMIT $%d OFFSET $%d`, n+1, n+2), pageArgs...)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询成员失败")
		return
	}
	members := []OrgMember{}
	ids := []string{}
	index := map[string]int{}
	for rows.Next() {
		m := OrgMember{DepartmentIDs: []string{}}
		if err := rows.Scan(&m.ID, &m.Username, &m.DisplayName, &m.AvatarColor, &m.IsPlatformAdmin, &m.IsSuperAdmin, &m.Role,
			&m.Phone, &m.Signature, &m.Title, &m.EmployeeNo, &m.EmploymentType, &m.WorkEmail, &m.ManagerID); err != nil {
			rows.Close()
			writeErr(w, http.StatusInternalServerError, "查询成员失败")
			return
		}
		index[m.ID] = len(members)
		members = append(members, m)
		ids = append(ids, m.ID)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		writeErr(w, http.StatusInternalServerError, "查询成员失败")
		return
	}
	if len(ids) > 0 {
		drows, err := s.DB.Query(ctx, `
			SELECT user_id, department_id FROM department_members
			WHERE org_id = $1 AND user_id = ANY(string_to_array($2, ',')::uuid[])`, o.ID, strings.Join(ids, ","))
		if err == nil {
			for drows.Next() {
				var uid, did string
				if drows.Scan(&uid, &did) == nil {
					if i, ok := index[uid]; ok {
						members[i].DepartmentIDs = append(members[i].DepartmentIDs, did)
					}
				}
			}
			drows.Close()
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"members": members, "total": total, "page": page, "page_size": size,
	})
}

// ---------- platform admin: global users, org departments ----------

func (s *Server) handleAdminListUsers(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	ctx := r.Context()
	page, size, offset := parsePageQuery(r, 20)
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	orgID := strings.TrimSpace(r.URL.Query().Get("org_id"))
	deptID := strings.TrimSpace(r.URL.Query().Get("department_id"))
	where := []string{"1=1"}
	args := []any{}
	n := 0
	if orgID != "" {
		if !validUUID(orgID) {
			writeErr(w, http.StatusBadRequest, "组织参数错误")
			return
		}
		n++
		args = append(args, orgID)
		where = append(where, fmt.Sprintf("EXISTS (SELECT 1 FROM org_members omf WHERE omf.user_id = u.id AND omf.org_id = $%d)", n))
	}
	if deptID != "" {
		if !validUUID(deptID) {
			writeErr(w, http.StatusBadRequest, "部门参数错误")
			return
		}
		var deptOrg string
		if err := s.DB.QueryRow(ctx, `SELECT org_id FROM departments WHERE id = $1`, deptID).Scan(&deptOrg); err != nil {
			writeErr(w, http.StatusBadRequest, "部门不存在")
			return
		}
		if orgID != "" && deptOrg != orgID {
			writeErr(w, http.StatusBadRequest, "部门不属于所选组织")
			return
		}
		n++
		args = append(args, deptID)
		where = append(where, fmt.Sprintf("EXISTS (SELECT 1 FROM department_members dmf WHERE dmf.user_id = u.id AND dmf.department_id = $%d)", n))
	}
	if q != "" {
		n++
		args = append(args, likePattern(q))
		where = append(where, fmt.Sprintf("(u.username ILIKE $%d ESCAPE '\\' OR u.display_name ILIKE $%d ESCAPE '\\')", n, n))
	}
	whereSQL := strings.Join(where, " AND ")
	var total int
	if err := s.DB.QueryRow(ctx, `SELECT count(*) FROM users u WHERE `+whereSQL, args...).Scan(&total); err != nil {
		writeErr(w, http.StatusInternalServerError, "查询用户失败")
		return
	}
	pageArgs := append(append([]any{}, args...), size, offset)
	rows, err := s.DB.Query(ctx, fmt.Sprintf(`
		SELECT u.id, u.username, u.display_name, u.avatar_color, u.is_platform_admin, u.is_super_admin, u.created_at
		FROM users u WHERE %s ORDER BY u.created_at DESC, u.id ASC LIMIT $%d OFFSET $%d`, whereSQL, n+1, n+2), pageArgs...)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询用户失败")
		return
	}
	users := []AdminUser{}
	ids := []string{}
	index := map[string]int{}
	for rows.Next() {
		var au AdminUser
		au.Orgs = []OrgInfo{}
		au.DepartmentIDs = []string{}
		if err := rows.Scan(&au.ID, &au.Username, &au.DisplayName, &au.AvatarColor, &au.IsPlatformAdmin, &au.IsSuperAdmin, &au.CreatedAt); err != nil {
			rows.Close()
			writeErr(w, http.StatusInternalServerError, "查询用户失败")
			return
		}
		index[au.ID] = len(users)
		users = append(users, au)
		ids = append(ids, au.ID)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		writeErr(w, http.StatusInternalServerError, "查询用户失败")
		return
	}
	if len(ids) > 0 {
		csv := strings.Join(ids, ",")
		mrows, err := s.DB.Query(ctx, `
			SELECT om.user_id, o.id, o.name, o.is_personal, om.role
			FROM org_members om JOIN orgs o ON o.id = om.org_id
			WHERE om.user_id = ANY(string_to_array($1, ',')::uuid[])
			ORDER BY o.is_personal ASC, o.name ASC`, csv)
		if err == nil {
			for mrows.Next() {
				var uid string
				var o OrgInfo
				if mrows.Scan(&uid, &o.ID, &o.Name, &o.IsPersonal, &o.Role) == nil {
					if i, ok := index[uid]; ok {
						users[i].Orgs = append(users[i].Orgs, o)
					}
				}
			}
			mrows.Close()
		}
		if orgID != "" {
			drows, err := s.DB.Query(ctx, `
				SELECT user_id, department_id FROM department_members
				WHERE org_id = $1 AND user_id = ANY(string_to_array($2, ',')::uuid[])`, orgID, csv)
			if err == nil {
				for drows.Next() {
					var uid, did string
					if drows.Scan(&uid, &did) == nil {
						if i, ok := index[uid]; ok {
							users[i].DepartmentIDs = append(users[i].DepartmentIDs, did)
						}
					}
				}
				drows.Close()
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"users": users, "total": total, "page": page, "page_size": size,
	})
}

func (s *Server) adminOrgExists(ctx context.Context, orgID string) bool {
	var exists bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM orgs WHERE id = $1)`, orgID).Scan(&exists)
	return exists
}

func (s *Server) handleAdminListDepartments(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	orgID := r.PathValue("id")
	if !validUUID(orgID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	if !s.adminOrgExists(r.Context(), orgID) {
		writeErr(w, http.StatusNotFound, "组织不存在")
		return
	}
	depts, err := s.loadDepartments(r.Context(), orgID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询部门失败")
		return
	}
	writeJSON(w, http.StatusOK, depts)
}

func (s *Server) handleAdminCreateDepartment(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	orgID := r.PathValue("id")
	if !validUUID(orgID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	var req struct {
		Name     string  `json:"name"`
		ParentID *string `json:"parent_id"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" || utf8.RuneCountInString(req.Name) > 64 {
		writeErr(w, http.StatusBadRequest, "部门名称需为 1-64 个字")
		return
	}
	ctx := r.Context()
	if !s.adminOrgExists(ctx, orgID) {
		writeErr(w, http.StatusNotFound, "组织不存在")
		return
	}
	var parentID *string
	if req.ParentID != nil && strings.TrimSpace(*req.ParentID) != "" {
		p := strings.TrimSpace(*req.ParentID)
		if !validUUID(p) {
			writeErr(w, http.StatusBadRequest, "上级部门错误")
			return
		}
		var exists bool
		_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM departments WHERE id = $1 AND org_id = $2)`, p, orgID).Scan(&exists)
		if !exists {
			writeErr(w, http.StatusBadRequest, "上级部门不存在")
			return
		}
		parentID = &p
	}
	id := uuid.NewString()
	if _, err := s.DB.Exec(ctx, `INSERT INTO departments(id, org_id, parent_id, name) VALUES($1,$2,$3,$4)`, id, orgID, parentID, req.Name); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建部门失败")
		return
	}
	s.notifyOrgChanged(orgID)
	writeJSON(w, http.StatusCreated, Department{ID: id, Name: req.Name, ParentID: parentID, LeaderID: nil, MemberIDs: []string{}})
}

func (s *Server) handleAdminUpdateDepartment(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	orgID := r.PathValue("id")
	deptID := r.PathValue("deptId")
	if !validUUID(orgID) || !validUUID(deptID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	var raw map[string]json.RawMessage
	if err := decodeJSON(r, &raw); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	status, msg := s.patchDepartment(r.Context(), orgID, deptID, raw)
	if status != http.StatusOK {
		writeErr(w, status, msg)
		return
	}
	s.notifyOrgChanged(orgID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAdminDeleteDepartment(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	orgID := r.PathValue("id")
	deptID := r.PathValue("deptId")
	if !validUUID(orgID) || !validUUID(deptID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	tag, err := s.DB.Exec(r.Context(), `DELETE FROM departments WHERE id = $1 AND org_id = $2`, deptID, orgID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "删除部门失败")
		return
	}
	if tag.RowsAffected() == 0 {
		writeErr(w, http.StatusNotFound, "部门不存在")
		return
	}
	s.notifyOrgChanged(orgID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAdminAddDeptMember(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	orgID := r.PathValue("id")
	deptID := r.PathValue("deptId")
	if !validUUID(orgID) || !validUUID(deptID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	var req struct {
		UserID string `json:"user_id"`
	}
	if err := decodeJSON(r, &req); err != nil || !validUUID(req.UserID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	var ok bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM departments WHERE id = $1 AND org_id = $2)`, deptID, orgID).Scan(&ok)
	if !ok {
		writeErr(w, http.StatusNotFound, "部门不存在")
		return
	}
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2)`, orgID, req.UserID).Scan(&ok)
	if !ok {
		writeErr(w, http.StatusBadRequest, "成员不在组织中")
		return
	}
	if _, err := s.DB.Exec(ctx, `INSERT INTO department_members(department_id, user_id, org_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, deptID, req.UserID, orgID); err != nil {
		writeErr(w, http.StatusInternalServerError, "加入部门失败")
		return
	}
	s.notifyOrgChanged(orgID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAdminRemoveDeptMember(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	orgID := r.PathValue("id")
	deptID := r.PathValue("deptId")
	uid := r.PathValue("uid")
	if !validUUID(orgID) || !validUUID(deptID) || !validUUID(uid) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	_, _ = s.DB.Exec(r.Context(), `DELETE FROM department_members WHERE department_id = $1 AND user_id = $2 AND org_id = $3`, deptID, uid, orgID)
	s.notifyOrgChanged(orgID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
