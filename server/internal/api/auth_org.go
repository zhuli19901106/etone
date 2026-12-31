package api

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"etone/server/internal/auth"
	"etone/server/internal/db"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type authResponse struct {
	Token string    `json:"token"`
	User  UserInfo  `json:"user"`
	Orgs  []OrgInfo `json:"orgs"`
}

func (s *Server) listUserOrgs(ctx context.Context, userID string) ([]OrgInfo, error) {
	rows, err := s.DB.Query(ctx, `
		SELECT o.id, o.name, o.is_personal, om.role
		FROM org_members om JOIN orgs o ON o.id = om.org_id
		WHERE om.user_id = $1
		ORDER BY o.is_personal ASC, om.joined_at ASC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	orgs := []OrgInfo{}
	for rows.Next() {
		var o OrgInfo
		if err := rows.Scan(&o.ID, &o.Name, &o.IsPersonal, &o.Role); err != nil {
			return nil, err
		}
		orgs = append(orgs, o)
	}
	return orgs, rows.Err()
}

func normalizeLoginUsername(in string) string {
	trimmed := strings.TrimSpace(in)
	key := strings.ToLower(strings.NewReplacer(" ", "", "_", "", "-", "").Replace(trimmed))
	if key == "superadmin" {
		return "superadmin"
	}
	return trimmed
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Username    string `json:"username"`
		Password    string `json:"password"`
		DisplayName string `json:"display_name"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	req.Username = strings.TrimSpace(req.Username)
	req.DisplayName = strings.TrimSpace(req.DisplayName)
	if normalizeLoginUsername(req.Username) == "superadmin" {
		writeErr(w, http.StatusBadRequest, "该用户名为系统保留，请换一个")
		return
	}
	if !usernameRe.MatchString(req.Username) {
		writeErr(w, http.StatusBadRequest, "用户名需为 3-32 位字母、数字、下划线、点或短横线")
		return
	}
	if len(req.Password) < 6 || len(req.Password) > 72 {
		writeErr(w, http.StatusBadRequest, "密码长度需为 6-72 位")
		return
	}
	if req.DisplayName == "" {
		req.DisplayName = req.Username
	}
	if utf8.RuneCountInString(req.DisplayName) > 32 {
		writeErr(w, http.StatusBadRequest, "昵称最长 32 个字")
		return
	}
	hash, err := auth.HashPassword(req.Password)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "密码加密失败")
		return
	}
	ctx := r.Context()
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "数据库错误")
		return
	}
	defer tx.Rollback(ctx)

	userID := uuid.NewString()
	var userCount int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM users`).Scan(&userCount); err != nil {
		writeErr(w, http.StatusInternalServerError, "注册失败")
		return
	}
	isPlatformAdmin := userCount == 0
	_, err = tx.Exec(ctx, `
		INSERT INTO users(id, username, display_name, password_hash, avatar_color, is_platform_admin)
		VALUES($1, $2, $3, $4, $5, $6)`,
		userID, req.Username, req.DisplayName, hash, auth.AvatarColor(req.Username), isPlatformAdmin)
	if err != nil {
		if db.IsUniqueViolation(err) {
			writeErr(w, http.StatusConflict, "用户名已被占用")
			return
		}
		writeErr(w, http.StatusInternalServerError, "创建用户失败")
		return
	}
	orgID := uuid.NewString()
	_, err = tx.Exec(ctx, `INSERT INTO orgs(id, name, is_personal, created_by) VALUES($1, $2, true, $3)`,
		orgID, req.DisplayName+"的组织", userID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "创建个人组织失败")
		return
	}
	_, err = tx.Exec(ctx, `INSERT INTO org_members(org_id, user_id, role) VALUES($1, $2, 'owner')`, orgID, userID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "加入个人组织失败")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "注册失败")
		return
	}
	token, _ := auth.NewToken(userID, s.Secret)
	user, _ := s.loadUser(ctx, userID)
	orgs, _ := s.listUserOrgs(ctx, userID)
	writeJSON(w, http.StatusCreated, authResponse{Token: token, User: *user, Orgs: orgs})
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	req.Username = normalizeLoginUsername(req.Username)
	var hash string
	var userID string
	ctx := r.Context()
	err := s.DB.QueryRow(ctx, `SELECT id, password_hash FROM users WHERE username = $1`, req.Username).Scan(&userID, &hash)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !auth.CheckPassword(hash, req.Password)) {
		writeErr(w, http.StatusUnauthorized, "用户名或密码错误")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "登录失败")
		return
	}
	token, _ := auth.NewToken(userID, s.Secret)
	user, _ := s.loadUser(ctx, userID)
	orgs, _ := s.listUserOrgs(ctx, userID)
	writeJSON(w, http.StatusOK, authResponse{Token: token, User: *user, Orgs: orgs})
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	orgs, err := s.listUserOrgs(r.Context(), u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询组织失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"user": u, "orgs": orgs})
}

func (s *Server) handleCreateOrg(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	var req struct {
		Name string `json:"name"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" || utf8.RuneCountInString(req.Name) > 64 {
		writeErr(w, http.StatusBadRequest, "组织名称需为 1-64 个字")
		return
	}
	ctx := r.Context()
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "数据库错误")
		return
	}
	defer tx.Rollback(ctx)
	orgID := uuid.NewString()
	if _, err := tx.Exec(ctx, `INSERT INTO orgs(id, name, is_personal, created_by) VALUES($1, $2, false, $3)`, orgID, req.Name, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建组织失败")
		return
	}
	if _, err := tx.Exec(ctx, `INSERT INTO org_members(org_id, user_id, role) VALUES($1, $2, 'owner')`, orgID, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建组织失败")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建组织失败")
		return
	}
	writeJSON(w, http.StatusCreated, OrgInfo{ID: orgID, Name: req.Name, IsPersonal: false, Role: "owner"})
}

func (s *Server) handleGetOrg(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, currentOrg(r))
}

type OrgMember struct {
	UserInfo
	Role           string   `json:"role"`
	DepartmentIDs  []string `json:"department_ids"`
	Title          string   `json:"title"`
	EmployeeNo     string   `json:"employee_no"`
	EmploymentType string   `json:"employment_type"`
	WorkEmail      string   `json:"work_email"`
	ManagerID      *string  `json:"manager_id"`
	Phone          string   `json:"phone"`
	Signature      string   `json:"signature"`
}

func (s *Server) handleListMembers(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	o := currentOrg(r)
	rows, err := s.DB.Query(ctx, `
		SELECT u.id, u.username, u.display_name, u.avatar_color, u.is_platform_admin, u.is_super_admin,
		       COALESCE(us.emoji, ''), COALESCE(us.text, ''), se.expires_at, om.role,
		       u.phone, u.signature, om.title, om.employee_no, om.employment_type, om.work_email, om.manager_id
		FROM org_members om JOIN users u ON u.id = om.user_id
		LEFT JOIN user_statuses us ON us.user_id = u.id
		LEFT JOIN user_status_expirations se ON se.user_id = us.user_id
		WHERE om.org_id = $1
		ORDER BY CASE om.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.display_name`, o.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询成员失败")
		return
	}
	defer rows.Close()
	members := []OrgMember{}
	index := map[string]int{}
	for rows.Next() {
		m := OrgMember{DepartmentIDs: []string{}}
		var statusEmoji, statusText string
		var statusExpires *time.Time
		if err := rows.Scan(&m.ID, &m.Username, &m.DisplayName, &m.AvatarColor, &m.IsPlatformAdmin, &m.IsSuperAdmin,
			&statusEmoji, &statusText, &statusExpires, &m.Role,
			&m.Phone, &m.Signature, &m.Title, &m.EmployeeNo, &m.EmploymentType, &m.WorkEmail, &m.ManagerID); err != nil {
			writeErr(w, http.StatusInternalServerError, "查询成员失败")
			return
		}
		m.Status = activeUserStatus(statusEmoji, statusText, statusExpires)
		index[m.ID] = len(members)
		members = append(members, m)
	}
	drows, err := s.DB.Query(ctx, `SELECT department_id, user_id FROM department_members WHERE org_id = $1`, o.ID)
	if err == nil {
		defer drows.Close()
		for drows.Next() {
			var deptID, uid string
			if err := drows.Scan(&deptID, &uid); err == nil {
				if i, ok := index[uid]; ok {
					members[i].DepartmentIDs = append(members[i].DepartmentIDs, deptID)
				}
			}
		}
	}
	writeJSON(w, http.StatusOK, members)
}

func (s *Server) handleAddMember(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	var req struct {
		Username string `json:"username"`
		Role     string `json:"role"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	req.Username = strings.TrimSpace(req.Username)
	if req.Username == "" {
		writeErr(w, http.StatusBadRequest, "请输入用户名")
		return
	}
	if req.Role != "admin" && req.Role != "member" {
		req.Role = "member"
	}
	ctx := r.Context()
	o := currentOrg(r)
	var target UserInfo
	err := s.DB.QueryRow(ctx, `SELECT id, username, display_name, avatar_color FROM users WHERE username = $1`, req.Username).
		Scan(&target.ID, &target.Username, &target.DisplayName, &target.AvatarColor)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "用户不存在，请让对方先注册")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询用户失败")
		return
	}
	_, err = s.DB.Exec(ctx, `INSERT INTO org_members(org_id, user_id, role) VALUES($1, $2, $3)`, o.ID, target.ID, req.Role)
	if err != nil {
		if db.IsUniqueViolation(err) {
			writeErr(w, http.StatusConflict, "该用户已在组织中")
			return
		}
		writeErr(w, http.StatusInternalServerError, "添加成员失败")
		return
	}
	s.notifyOrgChanged(o.ID)
	writeJSON(w, http.StatusCreated, OrgMember{UserInfo: target, Role: req.Role, DepartmentIDs: []string{}})
}

func (s *Server) handleRemoveMember(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	uid := r.PathValue("id")
	if !validUUID(uid) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	o := currentOrg(r)
	var role string
	err := s.DB.QueryRow(ctx, `SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`, o.ID, uid).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "成员不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询成员失败")
		return
	}
	if role == "owner" {
		writeErr(w, http.StatusBadRequest, "不能移除组织所有者")
		return
	}
	_, _ = s.DB.Exec(ctx, `DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, o.ID, uid)
	_, _ = s.DB.Exec(ctx, `DELETE FROM department_members WHERE org_id = $1 AND user_id = $2`, o.ID, uid)
	s.kickFromOrg(o.ID, uid)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type Department struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	ParentID  *string  `json:"parent_id"`
	LeaderID  *string  `json:"leader_id"`
	MemberIDs []string `json:"member_ids"`
}

func (s *Server) loadDepartments(ctx context.Context, orgID string) ([]Department, error) {
	rows, err := s.DB.Query(ctx, `SELECT id, name, parent_id, leader_id FROM departments WHERE org_id = $1 ORDER BY created_at, name`, orgID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	depts := []Department{}
	index := map[string]int{}
	for rows.Next() {
		var d Department
		d.MemberIDs = []string{}
		if err := rows.Scan(&d.ID, &d.Name, &d.ParentID, &d.LeaderID); err != nil {
			return nil, err
		}
		index[d.ID] = len(depts)
		depts = append(depts, d)
	}
	mrows, err := s.DB.Query(ctx, `SELECT department_id, user_id FROM department_members WHERE org_id = $1 ORDER BY user_id`, orgID)
	if err != nil {
		return nil, err
	}
	defer mrows.Close()
	for mrows.Next() {
		var did, uid string
		if err := mrows.Scan(&did, &uid); err != nil {
			return nil, err
		}
		if i, ok := index[did]; ok {
			depts[i].MemberIDs = append(depts[i].MemberIDs, uid)
		}
	}
	return depts, nil
}

func (s *Server) handleListDepartments(w http.ResponseWriter, r *http.Request) {
	depts, err := s.loadDepartments(r.Context(), currentOrg(r).ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询部门失败")
		return
	}
	writeJSON(w, http.StatusOK, depts)
}

func (s *Server) handleCreateDepartment(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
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
	o := currentOrg(r)
	if req.ParentID != nil && *req.ParentID == "" {
		req.ParentID = nil
	}
	if req.ParentID != nil {
		if !validUUID(*req.ParentID) {
			writeErr(w, http.StatusBadRequest, "上级部门错误")
			return
		}
		var exists bool
		_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM departments WHERE id = $1 AND org_id = $2)`, *req.ParentID, o.ID).Scan(&exists)
		if !exists {
			writeErr(w, http.StatusBadRequest, "上级部门不存在")
			return
		}
	}
	id := uuid.NewString()
	if _, err := s.DB.Exec(ctx, `INSERT INTO departments(id, org_id, parent_id, name) VALUES($1, $2, $3, $4)`, id, o.ID, req.ParentID, req.Name); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建部门失败")
		return
	}
	writeJSON(w, http.StatusCreated, Department{ID: id, Name: req.Name, ParentID: req.ParentID, LeaderID: nil, MemberIDs: []string{}})
}

func (s *Server) handleDeleteDepartment(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	tag, err := s.DB.Exec(r.Context(), `DELETE FROM departments WHERE id = $1 AND org_id = $2`, id, currentOrg(r).ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "删除部门失败")
		return
	}
	if tag.RowsAffected() == 0 {
		writeErr(w, http.StatusNotFound, "部门不存在")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAddDeptMember(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	deptID := r.PathValue("id")
	var req struct {
		UserID string `json:"user_id"`
	}
	if err := decodeJSON(r, &req); err != nil || !validUUID(deptID) || !validUUID(req.UserID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	o := currentOrg(r)
	var ok bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM departments WHERE id = $1 AND org_id = $2)`, deptID, o.ID).Scan(&ok)
	if !ok {
		writeErr(w, http.StatusNotFound, "部门不存在")
		return
	}
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2)`, o.ID, req.UserID).Scan(&ok)
	if !ok {
		writeErr(w, http.StatusBadRequest, "成员不在组织中")
		return
	}
	if _, err := s.DB.Exec(ctx, `INSERT INTO department_members(department_id, user_id, org_id) VALUES($1, $2, $3) ON CONFLICT DO NOTHING`, deptID, req.UserID, o.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "加入部门失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleRemoveDeptMember(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	deptID := r.PathValue("id")
	uid := r.PathValue("uid")
	if !validUUID(deptID) || !validUUID(uid) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	_, _ = s.DB.Exec(r.Context(), `DELETE FROM department_members WHERE department_id = $1 AND user_id = $2 AND org_id = $3`, deptID, uid, currentOrg(r).ID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleOnline(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"user_ids": s.Hub.Online(currentOrg(r).ID)})
}

var _ = time.Now
var _ = db.IsUniqueViolation
