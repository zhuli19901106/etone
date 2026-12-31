package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"etone/server/internal/realtime"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type Meeting struct {
	ID             string     `json:"id"`
	OrgID          string     `json:"org_id"`
	ConversationID string     `json:"conversation_id"`
	Title          string     `json:"title"`
	Media          string     `json:"media"`
	Status         string     `json:"status"`
	CreatedBy      string     `json:"created_by"`
	DirectCall     bool       `json:"direct_call,omitempty"`
	CreatedAt      time.Time  `json:"created_at"`
	EndedAt        *time.Time `json:"ended_at,omitempty"`
	Participants   []UserInfo `json:"participants"`
}

func (s *Server) loadMeeting(ctx context.Context, id string) (*Meeting, error) {
	var m Meeting
	err := s.DB.QueryRow(ctx, `
		SELECT id, org_id, conversation_id, title, media, status, created_by, direct_call, created_at, ended_at
		FROM meetings WHERE id = $1`, id).
		Scan(&m.ID, &m.OrgID, &m.ConversationID, &m.Title, &m.Media, &m.Status, &m.CreatedBy, &m.DirectCall, &m.CreatedAt, &m.EndedAt)
	if err != nil {
		return nil, err
	}
	rows, err := s.DB.Query(ctx, `
		SELECT u.id, u.username, u.display_name, u.avatar_color
		FROM meeting_participants mp JOIN users u ON u.id = mp.user_id
		WHERE mp.meeting_id = $1 AND mp.left_at IS NULL
		ORDER BY mp.joined_at, u.display_name`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	m.Participants = []UserInfo{}
	for rows.Next() {
		var u UserInfo
		if err := rows.Scan(&u.ID, &u.Username, &u.DisplayName, &u.AvatarColor); err != nil {
			return nil, err
		}
		m.Participants = append(m.Participants, u)
	}
	return &m, rows.Err()
}

func (s *Server) handleCreateMeeting(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	o := currentOrg(r)
	ctx := r.Context()
	var req struct {
		ConversationID string `json:"conversation_id"`
		Title          string `json:"title"`
		Media          string `json:"media"`
		DirectCall     bool   `json:"direct_call"`
	}
	if err := decodeJSON(r, &req); err != nil || !validUUID(req.ConversationID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	if !s.isConversationMember(ctx, req.ConversationID, u.ID) {
		writeErr(w, http.StatusForbidden, "你不在该会话中")
		return
	}
	if req.Media != "audio" && req.Media != "video" {
		req.Media = "video"
	}
	req.Title = strings.TrimSpace(req.Title)
	if req.Title == "" {
		req.Title = "会议"
	}
	if utf8.RuneCountInString(req.Title) > 64 {
		writeErr(w, http.StatusBadRequest, "会议标题最长 64 个字")
		return
	}
	meetingID := uuid.NewString()
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "创建会议失败")
		return
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `
		INSERT INTO meetings(id, org_id, conversation_id, title, media, created_by, direct_call)
		VALUES($1, $2, $3, $4, $5, $6, $7)`, meetingID, o.ID, req.ConversationID, req.Title, req.Media, u.ID, req.DirectCall); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建会议失败")
		return
	}
	if _, err := tx.Exec(ctx, `INSERT INTO meeting_participants(meeting_id, user_id) VALUES($1, $2)`, meetingID, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建会议失败")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建会议失败")
		return
	}
	m, err := s.loadMeeting(ctx, meetingID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	if req.DirectCall {
		// A 1:1 call is not a started meeting yet: only after the callee
		// accepts does it become a normal meeting (message + meeting.started).
		writeJSON(w, http.StatusCreated, m)
		return
	}
	content := map[string]any{"meeting_id": meetingID, "title": req.Title, "media": req.Media}
	msg, members, err := s.insertMessage(ctx, req.ConversationID, u.ID, "meeting", content, nil)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "发送会议消息失败")
		return
	}
	s.Hub.Broadcast(o.ID, members, realtime.Event{Type: "message.new", Data: msg})
	s.Hub.Broadcast(o.ID, members, realtime.Event{Type: "meeting.started", Data: m})
	writeJSON(w, http.StatusCreated, m)
}

func (s *Server) handleGetMeeting(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	m, err := s.loadMeeting(r.Context(), id)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && m.OrgID != currentOrg(r).ID) {
		writeErr(w, http.StatusNotFound, "会议不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	writeJSON(w, http.StatusOK, m)
}

func (s *Server) handleJoinMeeting(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	u := currentUser(r)
	o := currentOrg(r)
	ctx := r.Context()
	m, err := s.loadMeeting(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && m.OrgID != o.ID) {
		writeErr(w, http.StatusNotFound, "会议不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	if m.Status != "active" {
		writeErr(w, http.StatusConflict, "会议已结束")
		return
	}
	if _, err := s.DB.Exec(ctx, `
		INSERT INTO meeting_participants(meeting_id, user_id, joined_at, left_at)
		VALUES($1, $2, now(), NULL)
		ON CONFLICT (meeting_id, user_id) DO UPDATE SET joined_at = now(), left_at = NULL`, id, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "加入会议失败")
		return
	}
	if rows, err := s.DB.Query(ctx, `UPDATE meeting_invites SET status = 'accepted', responded_at = now() WHERE meeting_id = $1 AND to_user_id = $2 AND status = 'ringing' RETURNING id`, id, u.ID); err == nil {
		for rows.Next() {
			var invID string
			if rows.Scan(&invID) == nil {
				s.cancelInviteTimer(invID)
			}
		}
		rows.Close()
	}
	m, err = s.loadMeeting(ctx, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	s.Hub.Broadcast(o.ID, s.meetingAudienceIDs(ctx, id, m.ConversationID), realtime.Event{Type: "meeting.participant", Data: map[string]any{
		"meeting_id": id, "action": "joined", "user": u,
	}})
	writeJSON(w, http.StatusOK, m)
}

func (s *Server) handleLeaveMeeting(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	u := currentUser(r)
	o := currentOrg(r)
	ctx := r.Context()
	m, err := s.loadMeeting(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && m.OrgID != o.ID) {
		writeErr(w, http.StatusNotFound, "会议不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	if _, err := s.DB.Exec(ctx, `UPDATE meeting_participants SET left_at = now() WHERE meeting_id = $1 AND user_id = $2 AND left_at IS NULL`, id, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "离开会议失败")
		return
	}
	s.Hub.Broadcast(o.ID, s.meetingAudienceIDs(ctx, id, m.ConversationID), realtime.Event{Type: "meeting.participant", Data: map[string]any{
		"meeting_id": id, "action": "left", "user_id": u.ID,
	}})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleEndMeeting(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validUUID(id) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	u := currentUser(r)
	o := currentOrg(r)
	ctx := r.Context()
	m, err := s.loadMeeting(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && m.OrgID != o.ID) {
		writeErr(w, http.StatusNotFound, "会议不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	if m.CreatedBy != u.ID && o.Role != "owner" && o.Role != "admin" {
		writeErr(w, http.StatusForbidden, "只有会议发起人或管理员可以结束会议")
		return
	}
	if m.DirectCall && m.Status == "active" {
		// Caller hung up before the callee answered: record the cancelled call.
		s.finishUnansweredDirectCall(ctx, id, "cancelled", "")
	}
	if _, err := s.DB.Exec(ctx, `UPDATE meetings SET status = 'ended', ended_at = now() WHERE id = $1 AND status = 'active'`, id); err != nil {
		writeErr(w, http.StatusInternalServerError, "结束会议失败")
		return
	}
	m, err = s.loadMeeting(ctx, id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	s.Hub.Broadcast(o.ID, s.meetingAudienceIDs(ctx, id, m.ConversationID), realtime.Event{Type: "meeting.updated", Data: map[string]any{
		"meeting_id": id, "status": "ended",
	}})
	// Stop periodic incremental summaries. If audio transcription is still in
	// flight, the last upload completion will schedule the single final summary;
	// otherwise schedule it shortly after ending.
	s.cancelIncrementalSummary(id)
	if s.meetingASRActiveCount(id) == 0 {
		s.scheduleMeetingSummary(id, time.Second)
	}
	// Cancel any still-ringing invites for this meeting.
	rows, err := s.DB.Query(ctx, `UPDATE meeting_invites SET status = 'missed', responded_at = now() WHERE meeting_id = $1 AND status = 'ringing' RETURNING id, to_user_id`, id)
	if err == nil {
		type cancelled struct{ id, to string }
		list := []cancelled{}
		for rows.Next() {
			var c cancelled
			if rows.Scan(&c.id, &c.to) == nil {
				list = append(list, c)
			}
		}
		rows.Close()
		for _, c := range list {
			s.cancelInviteTimer(c.id)
			s.Hub.SendToUser(o.ID, c.to, realtime.Event{Type: "meeting.invite.updated", Data: map[string]any{
				"invite_id": c.id, "meeting_id": id, "status": "missed",
			}})
		}
	}
	writeJSON(w, http.StatusOK, m)
}

var _ = json.Marshal
