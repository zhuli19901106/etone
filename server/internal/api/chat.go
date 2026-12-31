package api

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"etone/server/internal/realtime"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type Message struct {
	ID             string         `json:"id"`
	ConversationID string         `json:"conversation_id"`
	Seq            int64          `json:"seq"`
	Sender         *UserInfo      `json:"sender"`
	Kind           string         `json:"kind"`
	Content        map[string]any `json:"content"`
	FileID         *string        `json:"file_id,omitempty"`
	CreatedAt      time.Time      `json:"created_at"`
	// ReadBy is only populated for messages sent by the requesting user:
	// group/direct read receipts are private to the sender.
	ReadBy    []string          `json:"read_by,omitempty"`
	Reactions []MessageReaction `json:"reactions,omitempty"`
}

type MessageReaction struct {
	Emoji string     `json:"emoji"`
	Users []UserInfo `json:"users"`
}

type Conversation struct {
	ID          string     `json:"id"`
	OrgID       string     `json:"org_id"`
	Type        string     `json:"type"`
	Name        string     `json:"name"`
	Members     []UserInfo `json:"members"`
	LastMessage *Message   `json:"last_message,omitempty"`
	LastSeq     int64      `json:"last_seq"`
	LastReadSeq int64      `json:"last_read_seq"`
	Unread      int        `json:"unread"`
	Muted       bool       `json:"muted"`
	Pinned      bool       `json:"pinned"`
	CreatedAt   time.Time  `json:"created_at"`
}

func scanMessage(row interface{ Scan(...any) error }) (*Message, error) {
	var m Message
	var senderID, senderName, senderUsername, senderColor *string
	var content []byte
	var fileID *string
	err := row.Scan(&m.ID, &m.ConversationID, &m.Seq, &senderID, &senderUsername, &senderName, &senderColor, &m.Kind, &content, &fileID, &m.CreatedAt)
	if err != nil {
		return nil, err
	}
	m.FileID = fileID
	if len(content) > 0 {
		_ = json.Unmarshal(content, &m.Content)
	}
	if m.Content == nil {
		m.Content = map[string]any{}
	}
	if senderID != nil {
		m.Sender = &UserInfo{
			ID:          *senderID,
			Username:    deref(senderUsername),
			DisplayName: deref(senderName),
			AvatarColor: deref(senderColor),
		}
	}
	return &m, nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

const messageSelect = `
	SELECT m.id, m.conversation_id, m.seq, m.sender_id,
	       u.username, u.display_name, u.avatar_color,
	       m.kind, m.content, m.file_id, m.created_at
	FROM messages m LEFT JOIN users u ON u.id = m.sender_id`

func (s *Server) loadConversation(ctx context.Context, convID, userID string) (*Conversation, error) {
	ctx2, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	c := Conversation{OrgID: "", Members: []UserInfo{}}
	var cleared int64
	err := s.DB.QueryRow(ctx2, `
		SELECT c.id, c.org_id, c.type, c.name, c.created_at, cm.last_read_seq, cm.muted, cm.pinned, cm.cleared_before_seq
		FROM conversations c JOIN conversation_members cm ON cm.conversation_id = c.id
		WHERE c.id = $1 AND cm.user_id = $2`, convID, userID).
		Scan(&c.ID, &c.OrgID, &c.Type, &c.Name, &c.CreatedAt, &c.LastReadSeq, &c.Muted, &c.Pinned, &cleared)
	if err != nil {
		return nil, err
	}
	c.Members, err = s.conversationMembers(ctx2, convID)
	if err != nil {
		return nil, err
	}
	m, err := scanMessage(s.DB.QueryRow(ctx2, messageSelect+` WHERE m.conversation_id = $1 AND m.seq > $2 ORDER BY m.seq DESC LIMIT 1`, convID, cleared))
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	if err == nil {
		c.LastMessage = m
		c.LastSeq = m.Seq
	}
	if err := s.DB.QueryRow(ctx2, `
		SELECT count(*) FROM messages
		WHERE conversation_id = $1 AND seq > GREATEST($2::bigint, $3::bigint) AND (sender_id IS NULL OR sender_id <> $4::uuid)`,
		convID, c.LastReadSeq, cleared, userID).Scan(&c.Unread); err != nil {
		log.Printf("loadConversation unread failed: %v", err)
		return nil, err
	}
	return &c, nil
}

func (s *Server) conversationMembers(ctx context.Context, convID string) ([]UserInfo, error) {
	rows, err := s.DB.Query(ctx, `
		SELECT u.id, u.username, u.display_name, u.avatar_color,
		       COALESCE(us.emoji, ''), COALESCE(us.text, ''), se.expires_at
		FROM conversation_members cm JOIN users u ON u.id = cm.user_id
		LEFT JOIN user_statuses us ON us.user_id = u.id
		LEFT JOIN user_status_expirations se ON se.user_id = us.user_id
		WHERE cm.conversation_id = $1
		ORDER BY cm.joined_at, u.display_name`, convID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	members := []UserInfo{}
	for rows.Next() {
		var u UserInfo
		var statusEmoji, statusText string
		var statusExpires *time.Time
		if err := rows.Scan(&u.ID, &u.Username, &u.DisplayName, &u.AvatarColor, &statusEmoji, &statusText, &statusExpires); err != nil {
			return nil, err
		}
		u.Status = activeUserStatus(statusEmoji, statusText, statusExpires)
		members = append(members, u)
	}
	return members, rows.Err()
}

func (s *Server) memberIDs(ctx context.Context, convID string) ([]string, error) {
	rows, err := s.DB.Query(ctx, `SELECT user_id FROM conversation_members WHERE conversation_id = $1`, convID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func (s *Server) isConversationMember(ctx context.Context, convID, userID string) bool {
	var ok bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2)`, convID, userID).Scan(&ok)
	return ok
}

func (s *Server) handleListConversations(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	rows, err := s.DB.Query(ctx, `
		SELECT c.id FROM conversations c JOIN conversation_members cm ON cm.conversation_id = c.id
		WHERE c.org_id = $1 AND cm.user_id = $2
		ORDER BY c.created_at DESC`, o.ID, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会话失败")
		return
	}
	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			writeErr(w, http.StatusInternalServerError, "查询会话失败")
			return
		}
		ids = append(ids, id)
	}
	rows.Close()
	list := make([]*Conversation, 0, len(ids))
	for _, id := range ids {
		c, err := s.loadConversation(ctx, id, u.ID)
		if err != nil {
			continue
		}
		list = append(list, c)
	}
	sort.SliceStable(list, func(i, j int) bool {
		ti := list[i].CreatedAt
		if list[i].LastMessage != nil {
			ti = list[i].LastMessage.CreatedAt
		}
		tj := list[j].CreatedAt
		if list[j].LastMessage != nil {
			tj = list[j].LastMessage.CreatedAt
		}
		return ti.After(tj)
	})
	writeJSON(w, http.StatusOK, list)
}

func (s *Server) handleGetConversation(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	c, err := s.loadConversation(r.Context(), id, currentUser(r).ID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "会话不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会话失败")
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleDirectConversation(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	o := currentOrg(r)
	var req struct {
		UserID string `json:"user_id"`
	}
	if err := decodeJSON(r, &req); err != nil || !validUUID(req.UserID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	if req.UserID == u.ID {
		writeErr(w, http.StatusBadRequest, "不能和自己发起会话")
		return
	}
	ctx := r.Context()
	var targetOK bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2)`, o.ID, req.UserID).Scan(&targetOK)
	if !targetOK {
		writeErr(w, http.StatusBadRequest, "对方不在当前组织中")
		return
	}
	a, b := u.ID, req.UserID
	if a > b {
		a, b = b, a
	}
	key := a + ":" + b
	var convID string
	err := s.DB.QueryRow(ctx, `SELECT id FROM conversations WHERE org_id = $1 AND direct_key = $2`, o.ID, key).Scan(&convID)
	if errors.Is(err, pgx.ErrNoRows) {
		convID = uuid.NewString()
		tx, err := s.DB.Begin(ctx)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "创建会话失败")
			return
		}
		if _, err := tx.Exec(ctx, `INSERT INTO conversations(id, org_id, type, direct_key, created_by) VALUES($1, $2, 'direct', $3, $4)`, convID, o.ID, key, u.ID); err != nil {
			tx.Rollback(ctx)
			if errors.Is(err, pgx.ErrNoRows) {
				writeErr(w, http.StatusInternalServerError, "创建会话失败")
				return
			}
			_ = s.DB.QueryRow(ctx, `SELECT id FROM conversations WHERE org_id = $1 AND direct_key = $2`, o.ID, key).Scan(&convID)
			if convID == "" {
				writeErr(w, http.StatusInternalServerError, "创建会话失败")
				return
			}
		} else {
			if _, err := tx.Exec(ctx, `INSERT INTO conversation_members(conversation_id, user_id, role) VALUES($1, $2, 'owner'), ($1, $3, 'member')`, convID, u.ID, req.UserID); err != nil {
				tx.Rollback(ctx)
				writeErr(w, http.StatusInternalServerError, "创建会话失败")
				return
			}
			if err := tx.Commit(ctx); err != nil {
				writeErr(w, http.StatusInternalServerError, "创建会话失败")
				return
			}
			if c, err := s.loadConversation(ctx, convID, u.ID); err == nil {
				s.Hub.Broadcast(o.ID, []string{u.ID, req.UserID}, realtime.Event{Type: "conversation.new", Data: map[string]any{"conversation": c}})
			}
		}
	} else if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会话失败")
		return
	}
	c, err := s.loadConversation(ctx, convID, u.ID)
	if err != nil {
		log.Printf("direct conv loadConversation failed: %v", err)
		writeErr(w, http.StatusInternalServerError, "查询会话失败")
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleGroupConversation(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	o := currentOrg(r)
	var req struct {
		Name      string   `json:"name"`
		MemberIDs []string `json:"member_ids"`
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
	seen := map[string]bool{u.ID: true}
	ids := []string{u.ID}
	for _, id := range req.MemberIDs {
		if !validUUID(id) || seen[id] {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
	}
	if len(ids) > 500 {
		writeErr(w, http.StatusBadRequest, "群成员过多")
		return
	}
	ctx := r.Context()
	for _, id := range ids[1:] {
		var ok bool
		_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2)`, o.ID, id).Scan(&ok)
		if !ok {
			writeErr(w, http.StatusBadRequest, "所选成员不在当前组织中")
			return
		}
	}
	convID := uuid.NewString()
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "创建群聊失败")
		return
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `INSERT INTO conversations(id, org_id, type, name, created_by) VALUES($1, $2, 'group', $3, $4)`, convID, o.ID, req.Name, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建群聊失败")
		return
	}
	for i, id := range ids {
		role := "member"
		if i == 0 {
			role = "owner"
		}
		if _, err := tx.Exec(ctx, `INSERT INTO conversation_members(conversation_id, user_id, role) VALUES($1, $2, $3)`, convID, id, role); err != nil {
			writeErr(w, http.StatusInternalServerError, "创建群聊失败")
			return
		}
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建群聊失败")
		return
	}
	c, err := s.loadConversation(ctx, convID, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会话失败")
		return
	}
	s.Hub.Broadcast(o.ID, ids, realtime.Event{Type: "conversation.new", Data: map[string]any{"conversation": c}})
	writeJSON(w, http.StatusCreated, c)
}

func (s *Server) handleListMessages(w http.ResponseWriter, r *http.Request) {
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
	var before int64
	if v := r.URL.Query().Get("before"); v != "" {
		before, _ = strconv.ParseInt(v, 10, 64)
	}
	var around int64
	if v := r.URL.Query().Get("around"); v != "" {
		around, _ = strconv.ParseInt(v, 10, 64)
	}
	var cleared int64
	_ = s.DB.QueryRow(ctx, `SELECT cleared_before_seq FROM conversation_members WHERE conversation_id = $1 AND user_id = $2`, convID, u.ID).Scan(&cleared)
	if around > 0 {
		start := around - 20
		if start < 1 {
			start = 1
		}
		end := around + 20
		rows, err := s.DB.Query(ctx, messageSelect+`
			WHERE m.conversation_id = $1 AND m.seq > $2 AND m.seq >= $3 AND m.seq <= $4
			ORDER BY m.seq ASC LIMIT 80`, convID, cleared, start, end)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "查询消息失败")
			return
		}
		defer rows.Close()
		msgs := []Message{}
		for rows.Next() {
			m, err := scanMessage(rows)
			if err != nil {
				writeErr(w, http.StatusInternalServerError, "查询消息失败")
				return
			}
			msgs = append(msgs, *m)
		}
		s.enrichMessages(ctx, u.ID, convID, msgs)
		writeJSON(w, http.StatusOK, msgs)
		return
	}
	limit := int64(50)
	if v := r.URL.Query().Get("limit"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 && n <= 100 {
			limit = n
		}
	}
	rows, err := s.DB.Query(ctx, messageSelect+`
		WHERE m.conversation_id = $1 AND ($2 = 0 OR m.seq < $2) AND m.seq > $4
		ORDER BY m.seq DESC LIMIT $3`, convID, before, limit, cleared)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询消息失败")
		return
	}
	defer rows.Close()
	msgs := []Message{}
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "查询消息失败")
			return
		}
		msgs = append(msgs, *m)
	}
	for i, j := 0, len(msgs)-1; i < j; i, j = i+1, j-1 {
		msgs[i], msgs[j] = msgs[j], msgs[i]
	}
	s.enrichMessages(ctx, u.ID, convID, msgs)
	writeJSON(w, http.StatusOK, msgs)
}

func (s *Server) insertMessage(ctx context.Context, convID, senderID, kind string, content map[string]any, fileID *string) (*Message, []string, error) {
	raw, err := json.Marshal(content)
	if err != nil {
		return nil, nil, err
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return nil, nil, err
	}
	defer tx.Rollback(ctx)
	var seq int64
	var orgID string
	if err := tx.QueryRow(ctx, `UPDATE conversations SET next_seq = next_seq + 1 WHERE id = $1 RETURNING next_seq, org_id`, convID).Scan(&seq, &orgID); err != nil {
		return nil, nil, err
	}
	msgID := uuid.NewString()
	var fid any
	if fileID != nil {
		fid = *fileID
	}
	if _, err := tx.Exec(ctx, `INSERT INTO messages(id, conversation_id, org_id, sender_id, seq, kind, content, file_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
		msgID, convID, orgID, senderID, seq, kind, raw, fid); err != nil {
		return nil, nil, err
	}
	if _, err := tx.Exec(ctx, `UPDATE conversation_members SET last_read_seq = GREATEST(last_read_seq, $3) WHERE conversation_id = $1 AND user_id = $2`, convID, senderID, seq); err != nil {
		return nil, nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, nil, err
	}
	msg, err := scanMessage(s.DB.QueryRow(ctx, messageSelect+` WHERE m.id = $1`, msgID))
	if err != nil {
		return nil, nil, err
	}
	members, _ := s.memberIDs(ctx, convID)
	return msg, members, nil
}

// extractMentions detects "@成员显示名" in a text message and returns the
// mentioned conversation members so clients can render clickable, highlighted
// mentions and notify the mentioned user.
func (s *Server) extractMentions(ctx context.Context, convID, text string) []map[string]string {
	members, err := s.conversationMembers(ctx, convID)
	if err != nil || len(members) == 0 {
		return nil
	}
	out := []map[string]string{}
	seen := map[string]bool{}
	for _, m := range members {
		name := strings.TrimSpace(m.DisplayName)
		if name == "" || seen[m.ID] {
			continue
		}
		if strings.Contains(text, "@"+name) {
			seen[m.ID] = true
			out = append(out, map[string]string{"id": m.ID, "name": name})
		}
	}
	return out
}

func (s *Server) handleSendMessage(w http.ResponseWriter, r *http.Request) {
	convID := r.PathValue("id")
	if !validUUID(convID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	u := currentUser(r)
	o := currentOrg(r)
	ctx := r.Context()
	if !s.isConversationMember(ctx, convID, u.ID) {
		writeErr(w, http.StatusForbidden, "你不在该会话中")
		return
	}
	var req struct {
		Kind      string `json:"kind"`
		Text      string `json:"text"`
		FileID    string `json:"file_id"`
		MeetingID string `json:"meeting_id"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if req.Kind == "" {
		req.Kind = "text"
	}
	var content map[string]any
	var fileID *string
	switch req.Kind {
	case "text":
		req.Text = strings.TrimSpace(req.Text)
		if req.Text == "" {
			writeErr(w, http.StatusBadRequest, "消息不能为空")
			return
		}
		if utf8.RuneCountInString(req.Text) > 10000 {
			writeErr(w, http.StatusBadRequest, "消息过长")
			return
		}
		content = map[string]any{"text": req.Text}
		if mentions := s.extractMentions(ctx, convID, req.Text); len(mentions) > 0 {
			content["mentions"] = mentions
		}
	case "file":
		if !validUUID(req.FileID) {
			writeErr(w, http.StatusBadRequest, "文件不存在")
			return
		}
		var fm struct {
			ID   string `json:"id"`
			Name string `json:"name"`
			Mime string `json:"mime"`
			Size int64  `json:"size"`
		}
		err := s.DB.QueryRow(ctx, `SELECT id, name, mime, size FROM files WHERE id = $1 AND org_id = $2`, req.FileID, o.ID).
			Scan(&fm.ID, &fm.Name, &fm.Mime, &fm.Size)
		if errors.Is(err, pgx.ErrNoRows) {
			writeErr(w, http.StatusBadRequest, "文件不存在")
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "查询文件失败")
			return
		}
		fileID = &fm.ID
		content = map[string]any{"file": fm}
	case "meeting":
		if !validUUID(req.MeetingID) {
			writeErr(w, http.StatusBadRequest, "会议不存在")
			return
		}
		var title, media string
		err := s.DB.QueryRow(ctx, `SELECT title, media FROM meetings WHERE id = $1 AND conversation_id = $2 AND org_id = $3`, req.MeetingID, convID, o.ID).
			Scan(&title, &media)
		if errors.Is(err, pgx.ErrNoRows) {
			writeErr(w, http.StatusBadRequest, "会议不存在")
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "查询会议失败")
			return
		}
		content = map[string]any{"meeting_id": req.MeetingID, "title": title, "media": media}
	default:
		writeErr(w, http.StatusBadRequest, "不支持的消息类型")
		return
	}
	msg, members, err := s.insertMessage(ctx, convID, u.ID, req.Kind, content, fileID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "发送消息失败")
		return
	}
	s.Hub.Broadcast(o.ID, members, realtime.Event{Type: "message.new", Data: msg})
	writeJSON(w, http.StatusCreated, msg)
}

func (s *Server) handleMarkRead(w http.ResponseWriter, r *http.Request) {
	convID := r.PathValue("id")
	if !validUUID(convID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	u := currentUser(r)
	o := currentOrg(r)
	ctx := r.Context()
	if !s.isConversationMember(ctx, convID, u.ID) {
		writeErr(w, http.StatusForbidden, "你不在该会话中")
		return
	}
	var req struct {
		Seq int64 `json:"seq"`
	}
	if err := decodeJSON(r, &req); err != nil || req.Seq < 0 {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	var seq int64
	err := s.DB.QueryRow(ctx, `UPDATE conversation_members SET last_read_seq = GREATEST(last_read_seq, $3) WHERE conversation_id = $1 AND user_id = $2 RETURNING last_read_seq`, convID, u.ID, req.Seq).Scan(&seq)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "更新已读失败")
		return
	}
	members, _ := s.memberIDs(ctx, convID)
	s.Hub.Broadcast(o.ID, members, realtime.Event{Type: "read.updated", Data: map[string]any{
		"conversation_id": convID, "user_id": u.ID, "last_read_seq": seq,
	}})
	writeJSON(w, http.StatusOK, map[string]any{"last_read_seq": seq})
}
