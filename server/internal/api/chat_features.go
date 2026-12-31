package api

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"unicode/utf8"

	"etone/server/internal/realtime"

	"github.com/jackc/pgx/v5"
)

// GET /api/conversations/{id}/search?q=&kind= — fast non-AI keyword search
// within a conversation (message text, file names, meeting titles, sender).
func (s *Server) handleSearchMessages(w http.ResponseWriter, r *http.Request) {
	convID := r.PathValue("id")
	if !validUUID(convID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	if !s.isConversationMember(ctx, convID, u.ID) {
		writeErr(w, http.StatusForbidden, "你不在该会话中")
		return
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if q == "" {
		writeJSON(w, http.StatusOK, []Message{})
		return
	}
	kind := r.URL.Query().Get("kind")
	limit := 50
	if v := r.URL.Query().Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n <= 100 {
			limit = n
		}
	}
	var cleared int64
	_ = s.DB.QueryRow(ctx, `SELECT cleared_before_seq FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, convID, u.ID).Scan(&cleared)
	args := []any{convID, q}
	add := func(v any) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args))
	}
	query := messageSelect + `
		WHERE m.conversation_id = $1 AND m.seq > ` + add(cleared) + `
		  AND (
		    strpos(lower(coalesce(m.content->>'text', '')), lower($2)) > 0 OR
		    strpos(lower(coalesce(m.content->'file'->>'name', '')), lower($2)) > 0 OR
		    strpos(lower(coalesce(m.content->>'title', '')), lower($2)) > 0 OR
		    strpos(lower(coalesce(m.content->>'summary', '')), lower($2)) > 0 OR
		    strpos(lower(coalesce(m.content->>'summary_excerpt', '')), lower($2)) > 0 OR
		    strpos(lower(coalesce(u.display_name, '')), lower($2)) > 0 OR
		    strpos(lower(coalesce(u.username, '')), lower($2)) > 0
		  )`
	if kind == "text" || kind == "file" {
		query += ` AND m.kind = ` + add(kind)
	} else if kind == "meeting" {
		query += ` AND m.kind IN ('meeting', 'meeting_summary', 'meeting_doc')`
	}
	query += ` ORDER BY m.seq DESC LIMIT ` + strconv.Itoa(limit)
	rows, err := s.DB.Query(ctx, query, args...)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "搜索失败")
		return
	}
	defer rows.Close()
	msgs := []Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "搜索失败")
			return
		}
		msgs = append(msgs, *m)
	}
	s.enrichMessages(ctx, u.ID, convID, msgs)
	writeJSON(w, http.StatusOK, msgs)
}

// POST /api/conversations/{id}/members — add members to a group, or turn a
// direct chat into a group chat in place (preserving message history).
func (s *Server) handleAddConversationMembers(w http.ResponseWriter, r *http.Request) {
	convID := r.PathValue("id")
	if !validUUID(convID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	if !s.isConversationMember(ctx, convID, u.ID) {
		writeErr(w, http.StatusForbidden, "你不在该会话中")
		return
	}
	var req struct {
		UserIDs []string `json:"user_ids"`
		Name    string   `json:"name"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	var convType, convName, orgID string
	var nextSeq int64
	err := s.DB.QueryRow(ctx, `SELECT type, name, org_id, next_seq FROM conversations WHERE id = $1`, convID).
		Scan(&convType, &convName, &orgID, &nextSeq)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && orgID != o.ID) {
		writeErr(w, http.StatusNotFound, "会话不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会话失败")
		return
	}

	existing := map[string]bool{}
	existingNames := []string{}
	rows, err := s.DB.Query(ctx, `
		SELECT cm.user_id, u.display_name
		FROM conversation_members cm JOIN users u ON u.id = cm.user_id
		WHERE cm.conversation_id = $1 ORDER BY cm.joined_at, u.display_name`, convID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询成员失败")
		return
	}
	for rows.Next() {
		var id, name string
		if err := rows.Scan(&id, &name); err != nil {
			rows.Close()
			writeErr(w, http.StatusInternalServerError, "查询成员失败")
			return
		}
		existing[id] = true
		existingNames = append(existingNames, name)
	}
	rows.Close()

	seen := map[string]bool{}
	newIDs := []string{}
	newNames := []string{}
	for _, id := range req.UserIDs {
		if !validUUID(id) || seen[id] || existing[id] {
			continue
		}
		seen[id] = true
		var name string
		var isOrgMember bool
		err := s.DB.QueryRow(ctx, `
			SELECT u.display_name, EXISTS(SELECT 1 FROM org_members om WHERE om.org_id = $2 AND om.user_id = u.id)
			FROM users u WHERE u.id = $1`, id, orgID).Scan(&name, &isOrgMember)
		if errors.Is(err, pgx.ErrNoRows) {
			continue
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "查询用户失败")
			return
		}
		if !isOrgMember {
			writeErr(w, http.StatusBadRequest, "所选成员不在当前组织中")
			return
		}
		newIDs = append(newIDs, id)
		newNames = append(newNames, name)
	}
	if len(newIDs) == 0 {
		writeErr(w, http.StatusBadRequest, "请选择要添加的成员")
		return
	}

	finalName := convName
	if convType == "direct" {
		if n := strings.TrimSpace(req.Name); n != "" {
			finalName = n
		} else {
			all := append(append([]string{}, existingNames...), newNames...)
			if len(all) > 3 {
				finalName = strings.Join(all[:3], "、") + "等" + strconv.Itoa(len(all)) + "人"
			} else {
				finalName = strings.Join(all, "、")
			}
			if finalName == "" {
				finalName = "群聊"
			}
		}
		if utf8.RuneCountInString(finalName) > 64 {
			finalName = string([]rune(finalName)[:64])
		}
	}

	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "添加成员失败")
		return
	}
	defer tx.Rollback(ctx)
	if convType == "direct" {
		if _, err := tx.Exec(ctx, `UPDATE conversations SET type = 'group', direct_key = NULL, name = $2 WHERE id = $1`, convID, finalName); err != nil {
			writeErr(w, http.StatusInternalServerError, "创建群聊失败")
			return
		}
	}
	for _, id := range newIDs {
		if _, err := tx.Exec(ctx, `
			INSERT INTO conversation_members(conversation_id, user_id, role, last_read_seq)
			VALUES($1, $2, 'member', $3)`, convID, id, nextSeq); err != nil {
			writeErr(w, http.StatusInternalServerError, "添加成员失败")
			return
		}
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "添加成员失败")
		return
	}

	text := u.DisplayName + " 邀请 " + strings.Join(newNames, "、") + " 加入了群聊"
	mentions := []map[string]string{{"id": u.ID, "name": u.DisplayName}}
	for i, id := range newIDs {
		mentions = append(mentions, map[string]string{"id": id, "name": newNames[i]})
	}
	if msg, members, err := s.insertMessage(ctx, convID, u.ID, "system", map[string]any{"text": text, "mentions": mentions}, nil); err == nil {
		s.Hub.Broadcast(o.ID, members, realtime.Event{Type: "message.new", Data: msg})
		s.Hub.Broadcast(o.ID, members, realtime.Event{Type: "conversation.updated", Data: map[string]any{"conversation_id": convID}})
	}
	c, err := s.loadConversation(ctx, convID, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会话失败")
		return
	}
	writeJSON(w, http.StatusOK, c)
}

// PATCH /api/conversations/{id} — rename a group conversation.
func (s *Server) handleRenameConversation(w http.ResponseWriter, r *http.Request) {
	convID := r.PathValue("id")
	if !validUUID(convID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	if !s.isConversationMember(ctx, convID, u.ID) {
		writeErr(w, http.StatusForbidden, "你不在该会话中")
		return
	}
	var req struct {
		Name string `json:"name"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if req.Name == "" || utf8.RuneCountInString(req.Name) > 64 {
		writeErr(w, http.StatusBadRequest, "群名称需为 1-64 个字")
		return
	}
	var convType string
	if err := s.DB.QueryRow(ctx, `SELECT type FROM conversations WHERE id = $1`, convID).Scan(&convType); err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会话失败")
		return
	}
	if convType != "group" {
		writeErr(w, http.StatusBadRequest, "单聊不支持修改名称")
		return
	}
	if _, err := s.DB.Exec(ctx, `UPDATE conversations SET name = $2 WHERE id = $1`, convID, req.Name); err != nil {
		writeErr(w, http.StatusInternalServerError, "修改群名称失败")
		return
	}
	members, _ := s.memberIDs(ctx, convID)
	s.Hub.Broadcast(o.ID, members, realtime.Event{Type: "conversation.updated", Data: map[string]any{"conversation_id": convID}})
	c, err := s.loadConversation(ctx, convID, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会话失败")
		return
	}
	writeJSON(w, http.StatusOK, c)
}

// PATCH /api/conversations/{id}/settings — per-user preferences: mute, pin, clear history.
func (s *Server) handleUpdateConversationSettings(w http.ResponseWriter, r *http.Request) {
	convID := r.PathValue("id")
	if !validUUID(convID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	if !s.isConversationMember(ctx, convID, u.ID) {
		writeErr(w, http.StatusForbidden, "你不在该会话中")
		return
	}
	var req struct {
		Muted        *bool `json:"muted"`
		Pinned       *bool `json:"pinned"`
		ClearHistory bool  `json:"clear_history"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if req.ClearHistory {
		var nextSeq int64
		if err := s.DB.QueryRow(ctx, `SELECT next_seq FROM conversations WHERE id = $1`, convID).Scan(&nextSeq); err != nil {
			writeErr(w, http.StatusInternalServerError, "清空聊天记录失败")
			return
		}
		if _, err := s.DB.Exec(ctx, `
			UPDATE conversation_members SET cleared_before_seq = $3, last_read_seq = GREATEST(last_read_seq, $3)
			WHERE conversation_id = $1 AND user_id = $2`, convID, u.ID, nextSeq); err != nil {
			writeErr(w, http.StatusInternalServerError, "清空聊天记录失败")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	if req.Muted == nil && req.Pinned == nil {
		writeErr(w, http.StatusBadRequest, "没有需要更新的设置")
		return
	}
	if req.Muted != nil {
		if _, err := s.DB.Exec(ctx, `UPDATE conversation_members SET muted = $3 WHERE conversation_id = $1 AND user_id = $2`, convID, u.ID, *req.Muted); err != nil {
			writeErr(w, http.StatusInternalServerError, "更新设置失败")
			return
		}
	}
	if req.Pinned != nil {
		if _, err := s.DB.Exec(ctx, `UPDATE conversation_members SET pinned = $3 WHERE conversation_id = $1 AND user_id = $2`, convID, u.ID, *req.Pinned); err != nil {
			writeErr(w, http.StatusInternalServerError, "更新设置失败")
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// POST /api/conversations/{id}/leave — leave a group conversation.
func (s *Server) handleLeaveConversation(w http.ResponseWriter, r *http.Request) {
	convID := r.PathValue("id")
	if !validUUID(convID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	if !s.isConversationMember(ctx, convID, u.ID) {
		writeErr(w, http.StatusForbidden, "你不在该会话中")
		return
	}
	var convType string
	var role string
	if err := s.DB.QueryRow(ctx, `SELECT type FROM conversations WHERE id = $1`, convID).Scan(&convType); err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会话失败")
		return
	}
	if convType != "group" {
		writeErr(w, http.StatusBadRequest, "单聊不支持退出")
		return
	}
	_ = s.DB.QueryRow(ctx, `SELECT role FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, convID, u.ID).Scan(&role)
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "退出群聊失败")
		return
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, convID, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "退出群聊失败")
		return
	}
	if role == "owner" {
		_, _ = tx.Exec(ctx, `
			UPDATE conversation_members SET role = 'owner'
			WHERE conversation_id = $1 AND user_id = (
				SELECT user_id FROM conversation_members WHERE conversation_id = $1 ORDER BY joined_at ASC LIMIT 1
			)`, convID)
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "退出群聊失败")
		return
	}
	members, _ := s.memberIDs(ctx, convID)
	if len(members) > 0 {
		content := map[string]any{
			"text":     u.DisplayName + " 退出了群聊",
			"mentions": []map[string]string{{"id": u.ID, "name": u.DisplayName}},
		}
		if msg, ids, err := s.insertMessage(ctx, convID, u.ID, "system", content, nil); err == nil {
			s.Hub.Broadcast(o.ID, ids, realtime.Event{Type: "message.new", Data: msg})
			s.Hub.Broadcast(o.ID, ids, realtime.Event{Type: "conversation.updated", Data: map[string]any{"conversation_id": convID}})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
