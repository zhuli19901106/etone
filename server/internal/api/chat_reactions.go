package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"unicode/utf8"

	"etone/server/internal/realtime"

	"github.com/jackc/pgx/v5"
)

type memberReadState struct {
	UserID      string
	LastReadSeq int64
}

func (s *Server) conversationReadStates(ctx context.Context, convID string) ([]memberReadState, error) {
	rows, err := s.DB.Query(ctx, `
		SELECT user_id, last_read_seq FROM conversation_members
		WHERE conversation_id = $1 ORDER BY joined_at, user_id`, convID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	states := []memberReadState{}
	for rows.Next() {
		var st memberReadState
		if err := rows.Scan(&st.UserID, &st.LastReadSeq); err != nil {
			return nil, err
		}
		states = append(states, st)
	}
	return states, rows.Err()
}

func (s *Server) loadMessageReactions(ctx context.Context, messageIDs []string) (map[string][]MessageReaction, error) {
	out := map[string][]MessageReaction{}
	if len(messageIDs) == 0 {
		return out, nil
	}
	placeholders := make([]string, len(messageIDs))
	args := make([]any, len(messageIDs))
	for i, id := range messageIDs {
		placeholders[i] = fmt.Sprintf("$%d", i+1)
		args[i] = id
	}
	rows, err := s.DB.Query(ctx, `
		SELECT r.message_id, r.emoji, u.id, u.username, u.display_name, u.avatar_color
		FROM message_reactions r JOIN users u ON u.id = r.user_id
		WHERE r.message_id IN (`+strings.Join(placeholders, ",")+`)
		ORDER BY r.created_at ASC, u.display_name ASC`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var msgID, emoji string
		var u UserInfo
		if err := rows.Scan(&msgID, &emoji, &u.ID, &u.Username, &u.DisplayName, &u.AvatarColor); err != nil {
			return nil, err
		}
		list := out[msgID]
		idx := -1
		for i := range list {
			if list[i].Emoji == emoji {
				idx = i
				break
			}
		}
		if idx == -1 {
			list = append(list, MessageReaction{Emoji: emoji, Users: []UserInfo{}})
			idx = len(list) - 1
		}
		list[idx].Users = append(list[idx].Users, u)
		out[msgID] = list
	}
	return out, rows.Err()
}

// enrichMessages attaches reactions for all messages, and read receipts only
// for messages authored by viewerID (the sender is the only person allowed to
// see who has read their message).
func (s *Server) enrichMessages(ctx context.Context, viewerID, convID string, msgs []Message) {
	if len(msgs) == 0 {
		return
	}
	if states, err := s.conversationReadStates(ctx, convID); err == nil {
		for i := range msgs {
			m := &msgs[i]
			if m.Sender == nil || m.Sender.ID != viewerID {
				continue
			}
			readers := []string{}
			for _, st := range states {
				if st.UserID == viewerID || st.UserID == m.Sender.ID {
					continue
				}
				if st.LastReadSeq >= m.Seq {
					readers = append(readers, st.UserID)
				}
			}
			if len(readers) > 0 {
				m.ReadBy = readers
			}
		}
	}
	ids := make([]string, 0, len(msgs))
	for i := range msgs {
		ids = append(ids, msgs[i].ID)
	}
	if reactions, err := s.loadMessageReactions(ctx, ids); err == nil {
		for i := range msgs {
			if list := reactions[msgs[i].ID]; len(list) > 0 {
				msgs[i].Reactions = list
			}
		}
	}
}

// POST /api/messages/{id}/reactions — toggle the current user's emoji reaction.
func (s *Server) handleToggleMessageReaction(w http.ResponseWriter, r *http.Request) {
	msgID := r.PathValue("id")
	if !validUUID(msgID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	var req struct {
		Emoji string `json:"emoji"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	req.Emoji = strings.TrimSpace(req.Emoji)
	if req.Emoji == "" || utf8.RuneCountInString(req.Emoji) > 16 {
		writeErr(w, http.StatusBadRequest, "表情格式错误")
		return
	}
	var convID, orgID string
	err := s.DB.QueryRow(ctx, `SELECT conversation_id, org_id FROM messages WHERE id = $1`, msgID).Scan(&convID, &orgID)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && orgID != o.ID) {
		writeErr(w, http.StatusNotFound, "消息不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询消息失败")
		return
	}
	if !s.isConversationMember(ctx, convID, u.ID) {
		writeErr(w, http.StatusForbidden, "你不在该会话中")
		return
	}
	var exists bool
	if err := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM message_reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3)`, msgID, u.ID, req.Emoji).Scan(&exists); err != nil {
		writeErr(w, http.StatusInternalServerError, "查询表情回复失败")
		return
	}
	if exists {
		if _, err := s.DB.Exec(ctx, `DELETE FROM message_reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3`, msgID, u.ID, req.Emoji); err != nil {
			writeErr(w, http.StatusInternalServerError, "移除表情回复失败")
			return
		}
	} else {
		if _, err := s.DB.Exec(ctx, `INSERT INTO message_reactions(message_id, user_id, emoji) VALUES($1, $2, $3) ON CONFLICT DO NOTHING`, msgID, u.ID, req.Emoji); err != nil {
			writeErr(w, http.StatusInternalServerError, "添加表情回复失败")
			return
		}
	}
	reactions := []MessageReaction{}
	if loaded, err := s.loadMessageReactions(ctx, []string{msgID}); err == nil {
		if list := loaded[msgID]; len(list) > 0 {
			reactions = list
		}
	}
	payload := map[string]any{
		"conversation_id": convID,
		"message_id":      msgID,
		"reactions":       reactions,
	}
	members, _ := s.memberIDs(ctx, convID)
	s.Hub.Broadcast(o.ID, members, realtime.Event{Type: "message.reactions", Data: payload})
	writeJSON(w, http.StatusOK, payload)
}
