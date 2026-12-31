package api

import (
	"crypto/rand"
	"errors"
	"math/big"
	"net/http"
	"strings"
	"time"

	"etone/server/internal/db"
	"etone/server/internal/realtime"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func (s *Server) notifyOrgChanged(orgID string) {
	s.Hub.BroadcastOrg(orgID, realtime.Event{Type: "org.member.changed", Data: map[string]any{"org_id": orgID}})
}

func (s *Server) kickFromOrg(orgID, userID string) {
	s.Hub.SendToUser(orgID, userID, realtime.Event{Type: "org.removed", Data: map[string]any{"org_id": orgID}})
	s.Hub.KickUser(orgID, userID)
	s.notifyOrgChanged(orgID)
}

// ---------- invitations ----------

type OrgInvite struct {
	ID        string     `json:"id"`
	OrgID     string     `json:"org_id"`
	Code      string     `json:"code"`
	CreatedBy string     `json:"created_by"`
	MaxUses   int        `json:"max_uses"`
	UsedCount int        `json:"used_count"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	Revoked   bool       `json:"revoked"`
	CreatedAt time.Time  `json:"created_at"`
}

func generateInviteCode() string {
	const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
	b := make([]byte, 8)
	for i := range b {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(alphabet))))
		if err != nil {
			b[i] = alphabet[0]
			continue
		}
		b[i] = alphabet[n.Int64()]
	}
	return string(b)
}

func (s *Server) handleListInvites(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	rows, err := s.DB.Query(r.Context(), `
		SELECT id, org_id, code, created_by, max_uses, used_count, expires_at, revoked, created_at
		FROM org_invites WHERE org_id = $1 ORDER BY created_at DESC`, currentOrg(r).ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询邀请失败")
		return
	}
	defer rows.Close()
	invites := []OrgInvite{}
	for rows.Next() {
		var inv OrgInvite
		if err := rows.Scan(&inv.ID, &inv.OrgID, &inv.Code, &inv.CreatedBy, &inv.MaxUses, &inv.UsedCount, &inv.ExpiresAt, &inv.Revoked, &inv.CreatedAt); err != nil {
			writeErr(w, http.StatusInternalServerError, "查询邀请失败")
			return
		}
		invites = append(invites, inv)
	}
	writeJSON(w, http.StatusOK, invites)
}

func (s *Server) handleCreateInvite(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	var req struct {
		MaxUses        int `json:"max_uses"`
		ExpiresInHours int `json:"expires_in_hours"`
	}
	_ = decodeJSON(r, &req)
	if req.MaxUses < 0 {
		req.MaxUses = 0
	}
	if req.ExpiresInHours < 0 {
		req.ExpiresInHours = 0
	}
	if req.MaxUses > 100000 {
		req.MaxUses = 100000
	}
	if req.ExpiresInHours > 24*365 {
		req.ExpiresInHours = 24 * 365
	}
	var expiresAt *time.Time
	if req.ExpiresInHours > 0 {
		t := time.Now().Add(time.Duration(req.ExpiresInHours) * time.Hour)
		expiresAt = &t
	}
	u := currentUser(r)
	o := currentOrg(r)
	inv := OrgInvite{
		ID: uuid.NewString(), OrgID: o.ID, Code: generateInviteCode(), CreatedBy: u.ID,
		MaxUses: req.MaxUses, ExpiresAt: expiresAt,
	}
	err := s.DB.QueryRow(r.Context(), `
		INSERT INTO org_invites(id, org_id, code, created_by, max_uses, expires_at)
		VALUES($1, $2, $3, $4, $5, $6) RETURNING created_at`,
		inv.ID, inv.OrgID, inv.Code, inv.CreatedBy, inv.MaxUses, inv.ExpiresAt).Scan(&inv.CreatedAt)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "创建邀请失败")
		return
	}
	writeJSON(w, http.StatusCreated, inv)
}

func (s *Server) handleRevokeInvite(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	tag, err := s.DB.Exec(r.Context(), `UPDATE org_invites SET revoked = TRUE WHERE id = $1 AND org_id = $2`, id, currentOrg(r).ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "撤销邀请失败")
		return
	}
	if tag.RowsAffected() == 0 {
		writeErr(w, http.StatusNotFound, "邀请不存在")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleRedeemInvite(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	var req struct {
		Code string `json:"code"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	code := strings.ToUpper(strings.TrimSpace(req.Code))
	if code == "" {
		writeErr(w, http.StatusBadRequest, "请输入邀请码")
		return
	}
	ctx := r.Context()
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "加入组织失败")
		return
	}
	defer tx.Rollback(ctx)

	var invID, orgID, orgName string
	var isPersonal bool
	var maxUses, usedCount int
	var expiresAt *time.Time
	var revoked bool
	err = tx.QueryRow(ctx, `
		SELECT i.id, i.org_id, o.name, o.is_personal, i.max_uses, i.used_count, i.expires_at, i.revoked
		FROM org_invites i JOIN orgs o ON o.id = i.org_id
		WHERE i.code = $1 FOR UPDATE OF i`, code).
		Scan(&invID, &orgID, &orgName, &isPersonal, &maxUses, &usedCount, &expiresAt, &revoked)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "邀请码无效")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "校验邀请失败")
		return
	}
	if revoked {
		writeErr(w, http.StatusBadRequest, "邀请已失效")
		return
	}
	if expiresAt != nil && expiresAt.Before(time.Now()) {
		writeErr(w, http.StatusBadRequest, "邀请已过期")
		return
	}
	if maxUses > 0 && usedCount >= maxUses {
		writeErr(w, http.StatusBadRequest, "邀请使用次数已用完")
		return
	}

	var existingRole string
	err = tx.QueryRow(ctx, `SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`, orgID, u.ID).Scan(&existingRole)
	if err == nil {
		if err := tx.Commit(ctx); err != nil {
			writeErr(w, http.StatusInternalServerError, "加入组织失败")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"org":            OrgInfo{ID: orgID, Name: orgName, IsPersonal: isPersonal, Role: existingRole},
			"already_member": true,
		})
		return
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusInternalServerError, "加入组织失败")
		return
	}
	if _, err := tx.Exec(ctx, `INSERT INTO org_members(org_id, user_id, role) VALUES($1, $2, 'member')`, orgID, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "加入组织失败")
		return
	}
	if _, err := tx.Exec(ctx, `UPDATE org_invites SET used_count = used_count + 1 WHERE id = $1`, invID); err != nil {
		writeErr(w, http.StatusInternalServerError, "加入组织失败")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "加入组织失败")
		return
	}
	s.notifyOrgChanged(orgID)
	writeJSON(w, http.StatusOK, map[string]any{
		"org":            OrgInfo{ID: orgID, Name: orgName, IsPersonal: isPersonal, Role: "member"},
		"already_member": false,
	})
}

// ---------- org-level role management ----------

func (s *Server) handleUpdateMemberRole(w http.ResponseWriter, r *http.Request) {
	o := currentOrg(r)
	if o.Role != "owner" {
		writeErr(w, http.StatusForbidden, "只有组织所有者可以调整成员角色")
		return
	}
	uid := r.PathValue("id")
	if !validUUID(uid) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	var req struct {
		Role string `json:"role"`
	}
	if err := decodeJSON(r, &req); err != nil || (req.Role != "admin" && req.Role != "member") {
		writeErr(w, http.StatusBadRequest, "角色不合法")
		return
	}
	ctx := r.Context()
	var current string
	err := s.DB.QueryRow(ctx, `SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`, o.ID, uid).Scan(&current)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "成员不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询成员失败")
		return
	}
	if current == "owner" {
		writeErr(w, http.StatusBadRequest, "不能修改所有者角色")
		return
	}
	if _, err := s.DB.Exec(ctx, `UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2`, o.ID, uid, req.Role); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新角色失败")
		return
	}
	s.notifyOrgChanged(o.ID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---------- platform admin console ----------

type AdminUser struct {
	UserInfo
	CreatedAt     time.Time `json:"created_at"`
	Orgs          []OrgInfo `json:"orgs"`
	DepartmentIDs []string  `json:"department_ids,omitempty"`
}

type AdminOrg struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	IsPersonal  bool      `json:"is_personal"`
	CreatedBy   string    `json:"created_by"`
	CreatedAt   time.Time `json:"created_at"`
	MemberCount int       `json:"member_count"`
}

func (s *Server) handleAdminOverview(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	ctx := r.Context()
	orows, err := s.DB.Query(ctx, `
		SELECT o.id, o.name, o.is_personal, o.created_by, o.created_at, count(om.user_id)
		FROM orgs o LEFT JOIN org_members om ON om.org_id = o.id
		WHERE NOT o.is_personal
		GROUP BY o.id
		ORDER BY o.created_at ASC`)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询组织失败")
		return
	}
	orgs := []AdminOrg{}
	for orows.Next() {
		var ao AdminOrg
		if err := orows.Scan(&ao.ID, &ao.Name, &ao.IsPersonal, &ao.CreatedBy, &ao.CreatedAt, &ao.MemberCount); err != nil {
			orows.Close()
			writeErr(w, http.StatusInternalServerError, "查询组织失败")
			return
		}
		orgs = append(orgs, ao)
	}
	orows.Close()
	var userCount int
	_ = s.DB.QueryRow(ctx, `SELECT count(*) FROM users`).Scan(&userCount)
	writeJSON(w, http.StatusOK, map[string]any{
		"orgs": orgs, "user_count": userCount, "org_count": len(orgs),
	})
}

func (s *Server) handleAdminAddMember(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	orgID := r.PathValue("id")
	if !validUUID(orgID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	var req struct {
		UserID   string `json:"user_id"`
		Username string `json:"username"`
		Role     string `json:"role"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	if req.Role != "admin" && req.Role != "member" {
		req.Role = "member"
	}
	ctx := r.Context()
	var exists bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM orgs WHERE id = $1)`, orgID).Scan(&exists)
	if !exists {
		writeErr(w, http.StatusNotFound, "组织不存在")
		return
	}
	if !validUUID(req.UserID) {
		uname := strings.TrimSpace(req.Username)
		if uname == "" {
			writeErr(w, http.StatusBadRequest, "请输入用户名或选择用户")
			return
		}
		err := s.DB.QueryRow(ctx, `SELECT id FROM users WHERE username = $1`, uname).Scan(&req.UserID)
		if errors.Is(err, pgx.ErrNoRows) {
			writeErr(w, http.StatusNotFound, "用户不存在，请让对方先注册")
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "查询用户失败")
			return
		}
	}
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM users WHERE id = $1)`, req.UserID).Scan(&exists)
	if !exists {
		writeErr(w, http.StatusNotFound, "用户不存在")
		return
	}
	if _, err := s.DB.Exec(ctx, `INSERT INTO org_members(org_id, user_id, role) VALUES($1, $2, $3)`, orgID, req.UserID, req.Role); err != nil {
		if db.IsUniqueViolation(err) {
			writeErr(w, http.StatusConflict, "该用户已在组织中")
			return
		}
		writeErr(w, http.StatusInternalServerError, "添加成员失败")
		return
	}
	s.notifyOrgChanged(orgID)
	writeJSON(w, http.StatusCreated, map[string]any{"ok": true})
}

func (s *Server) handleAdminUpdateMemberRole(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	orgID := r.PathValue("id")
	uid := r.PathValue("uid")
	if !validUUID(orgID) || !validUUID(uid) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	var req struct {
		Role string `json:"role"`
	}
	if err := decodeJSON(r, &req); err != nil || (req.Role != "admin" && req.Role != "member") {
		writeErr(w, http.StatusBadRequest, "角色不合法")
		return
	}
	ctx := r.Context()
	var current string
	err := s.DB.QueryRow(ctx, `SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`, orgID, uid).Scan(&current)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "成员不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询成员失败")
		return
	}
	if current == "owner" {
		writeErr(w, http.StatusBadRequest, "不能修改所有者角色")
		return
	}
	if _, err := s.DB.Exec(ctx, `UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2`, orgID, uid, req.Role); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新角色失败")
		return
	}
	s.notifyOrgChanged(orgID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAdminRemoveMember(w http.ResponseWriter, r *http.Request) {
	if !s.requirePlatformAdmin(w, r) {
		return
	}
	orgID := r.PathValue("id")
	uid := r.PathValue("uid")
	if !validUUID(orgID) || !validUUID(uid) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	var role string
	err := s.DB.QueryRow(ctx, `SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2`, orgID, uid).Scan(&role)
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
	_, _ = s.DB.Exec(ctx, `DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, orgID, uid)
	_, _ = s.DB.Exec(ctx, `DELETE FROM department_members WHERE org_id = $1 AND user_id = $2`, orgID, uid)
	s.kickFromOrg(orgID, uid)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
