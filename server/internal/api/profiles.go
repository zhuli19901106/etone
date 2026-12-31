package api

import (
	"net/http"
	"strings"
	"unicode/utf8"

	"etone/server/internal/auth"
)

type profileUpdateReq struct {
	Title          string `json:"title"`
	EmployeeNo     string `json:"employee_no"`
	EmploymentType string `json:"employment_type"`
	WorkEmail      string `json:"work_email"`
	Phone          string `json:"phone"`
	Signature      string `json:"signature"`
	ManagerID      string `json:"manager_id"`
}

var allowedEmploymentTypes = map[string]bool{
	"": true, "正式": true, "试用": true, "实习": true, "外包": true, "顾问": true,
}

func cleanProfileReq(req *profileUpdateReq) string {
	req.Title = strings.TrimSpace(req.Title)
	req.EmployeeNo = strings.TrimSpace(req.EmployeeNo)
	req.EmploymentType = strings.TrimSpace(req.EmploymentType)
	req.WorkEmail = strings.TrimSpace(req.WorkEmail)
	req.Phone = strings.TrimSpace(req.Phone)
	req.Signature = strings.TrimSpace(req.Signature)
	req.ManagerID = strings.TrimSpace(req.ManagerID)
	if utf8.RuneCountInString(req.Title) > 32 {
		return "职位最长 32 个字"
	}
	if utf8.RuneCountInString(req.EmployeeNo) > 32 {
		return "工号最长 32 个字"
	}
	if !allowedEmploymentTypes[req.EmploymentType] {
		return "人员类型不合法"
	}
	if utf8.RuneCountInString(req.WorkEmail) > 100 {
		return "企业邮箱过长"
	}
	if req.WorkEmail != "" && (!strings.Contains(req.WorkEmail, "@") || strings.ContainsAny(req.WorkEmail, " \t\r\n")) {
		return "企业邮箱格式不正确"
	}
	if utf8.RuneCountInString(req.Phone) > 32 {
		return "手机号过长"
	}
	if utf8.RuneCountInString(req.Signature) > 100 {
		return "个性签名最长 100 个字"
	}
	if req.ManagerID != "" && !validUUID(req.ManagerID) {
		return "直属上级不合法"
	}
	return ""
}

// PATCH /api/org/members/{id}/profile — org owner/admin edits a member's org profile.
func (s *Server) handleUpdateMemberProfile(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdmin(w, r) {
		return
	}
	o := currentOrg(r)
	uid := r.PathValue("id")
	if !validUUID(uid) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	var req profileUpdateReq
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if msg := cleanProfileReq(&req); msg != "" {
		writeErr(w, http.StatusBadRequest, msg)
		return
	}
	ctx := r.Context()
	var exists bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2)`, o.ID, uid).Scan(&exists)
	if !exists {
		writeErr(w, http.StatusNotFound, "成员不存在")
		return
	}
	if req.ManagerID != "" {
		if req.ManagerID == uid {
			writeErr(w, http.StatusBadRequest, "直属上级不能是自己")
			return
		}
		var ok bool
		_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2)`, o.ID, req.ManagerID).Scan(&ok)
		if !ok {
			writeErr(w, http.StatusBadRequest, "直属上级必须是本组织成员")
			return
		}
	}
	var manager any
	if req.ManagerID != "" {
		manager = req.ManagerID
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "保存资料失败")
		return
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `
		UPDATE org_members SET title = $3, employee_no = $4, employment_type = $5, work_email = $6, manager_id = $7
		WHERE org_id = $1 AND user_id = $2`,
		o.ID, uid, req.Title, req.EmployeeNo, req.EmploymentType, req.WorkEmail, manager); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存资料失败")
		return
	}
	if _, err := tx.Exec(ctx, `UPDATE users SET phone = $2, signature = $3 WHERE id = $1`, uid, req.Phone, req.Signature); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存资料失败")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存资料失败")
		return
	}
	s.notifyOrgChanged(o.ID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// PATCH /api/me/profile — any user edits their own phone & signature.
func (s *Server) handleUpdateMyProfile(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	var req struct {
		Phone     string `json:"phone"`
		Signature string `json:"signature"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	req.Phone = strings.TrimSpace(req.Phone)
	req.Signature = strings.TrimSpace(req.Signature)
	if utf8.RuneCountInString(req.Phone) > 32 {
		writeErr(w, http.StatusBadRequest, "手机号过长")
		return
	}
	if utf8.RuneCountInString(req.Signature) > 100 {
		writeErr(w, http.StatusBadRequest, "个性签名最长 100 个字")
		return
	}
	ctx := r.Context()
	if _, err := s.DB.Exec(ctx, `UPDATE users SET phone = $2, signature = $3 WHERE id = $1`, u.ID, req.Phone, req.Signature); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存资料失败")
		return
	}
	rows, err := s.DB.Query(ctx, `SELECT org_id FROM org_members WHERE user_id = $1`, u.ID)
	if err == nil {
		orgIDs := []string{}
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil {
				orgIDs = append(orgIDs, id)
			}
		}
		rows.Close()
		for _, id := range orgIDs {
			s.notifyOrgChanged(id)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// POST /api/me/password — change own login password.
func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	var req struct {
		OldPassword string `json:"old_password"`
		NewPassword string `json:"new_password"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if len(req.NewPassword) < 6 || len(req.NewPassword) > 72 {
		writeErr(w, http.StatusBadRequest, "新密码长度需为 6-72 位")
		return
	}
	ctx := r.Context()
	var hash string
	if err := s.DB.QueryRow(ctx, `SELECT password_hash FROM users WHERE id = $1`, u.ID).Scan(&hash); err != nil {
		writeErr(w, http.StatusInternalServerError, "修改密码失败")
		return
	}
	if !auth.CheckPassword(hash, req.OldPassword) {
		writeErr(w, http.StatusBadRequest, "当前密码不正确")
		return
	}
	newHash, err := auth.HashPassword(req.NewPassword)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "修改密码失败")
		return
	}
	if _, err := s.DB.Exec(ctx, `UPDATE users SET password_hash = $2 WHERE id = $1`, u.ID, newHash); err != nil {
		writeErr(w, http.StatusInternalServerError, "修改密码失败")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}


