package api

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"etone/server/internal/realtime"

	"github.com/gorilla/websocket"
)

var upgrader = websocket.Upgrader{
	ReadBufferSize:  4096,
	WriteBufferSize: 4096,
	CheckOrigin:     func(r *http.Request) bool { return true },
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	token := r.URL.Query().Get("token")
	if token == "" {
		if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
			token = strings.TrimSpace(strings.TrimPrefix(h, "Bearer "))
		}
	}
	if token == "" {
		writeErr(w, http.StatusUnauthorized, "未登录")
		return
	}
	userID, err := parseToken(token, s.Secret)
	if err != nil {
		writeErr(w, http.StatusUnauthorized, "登录已失效")
		return
	}
	orgID := r.URL.Query().Get("org")
	if !validUUID(orgID) {
		writeErr(w, http.StatusBadRequest, "缺少组织上下文")
		return
	}
	var isMember bool
	_ = s.DB.QueryRow(r.Context(), `SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2)`, orgID, userID).Scan(&isMember)
	if !isMember {
		writeErr(w, http.StatusForbidden, "你不是该组织成员")
		return
	}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	s.Hub.ServeWS(orgID, userID, ws)
}

func (s *Server) HandleWSMessage(orgID, userID string, raw []byte) {
	var in struct {
		Type      string          `json:"type"`
		ToUserID  string          `json:"to_user_id"`
		MeetingID string          `json:"meeting_id"`
		UserIDs   []string        `json:"user_ids"`
		Data      json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return
	}
	switch in.Type {
	case "status.subscribe":
		s.updateStatusSubscriptions(orgID, userID, in.UserIDs)
	case "rtc.signal":
		if !validUUID(in.ToUserID) || !validUUID(in.MeetingID) || in.ToUserID == userID {
			return
		}
		var ok bool
		_ = s.DB.QueryRow(context.Background(), `
			SELECT EXISTS(SELECT 1 FROM meetings WHERE id = $1 AND org_id = $2)`, in.MeetingID, orgID).Scan(&ok)
		if !ok {
			return
		}
		s.Hub.SendToUser(orgID, in.ToUserID, realtime.Event{Type: "rtc.signal", Data: map[string]any{
			"from_user_id": userID,
			"meeting_id":   in.MeetingID,
			"data":         in.Data,
		}})
	}
}
