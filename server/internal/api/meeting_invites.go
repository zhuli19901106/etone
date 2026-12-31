package api

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"etone/server/internal/realtime"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

func meetingInviteTimeout() time.Duration {
	if v := strings.TrimSpace(os.Getenv("ETONE_MEETING_INVITE_TIMEOUT_SECONDS")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return time.Duration(n) * time.Second
		}
	}
	return 30 * time.Second
}

type MeetingInviteInfo struct {
	ID               string    `json:"id"`
	MeetingID        string    `json:"meeting_id"`
	FromUser         UserInfo  `json:"from_user"`
	ToUserID         string    `json:"to_user_id"`
	Title            string    `json:"title"`
	ConversationID   string    `json:"conversation_id"`
	ConversationName string    `json:"conversation_name"`
	Media            string    `json:"media"`
	DirectCall       bool      `json:"direct_call,omitempty"`
	TimeoutSeconds   int       `json:"timeout_seconds"`
	CreatedAt        time.Time `json:"created_at"`
}

const inviteInfoSelect = `
	SELECT i.id, i.meeting_id, i.to_user_id, m.title, m.conversation_id,
	       COALESCE(NULLIF(c.name, ''), '会议'), m.media, m.direct_call, i.created_at,
	       fu.id, fu.username, fu.display_name, fu.avatar_color
	FROM meeting_invites i
	JOIN meetings m ON m.id = i.meeting_id
	JOIN conversations c ON c.id = m.conversation_id
	JOIN users fu ON fu.id = i.from_user_id`

func scanInviteInfo(row interface{ Scan(...any) error }) (*MeetingInviteInfo, error) {
	var info MeetingInviteInfo
	err := row.Scan(&info.ID, &info.MeetingID, &info.ToUserID, &info.Title, &info.ConversationID, &info.ConversationName,
		&info.Media, &info.DirectCall, &info.CreatedAt, &info.FromUser.ID, &info.FromUser.Username, &info.FromUser.DisplayName, &info.FromUser.AvatarColor)
	if err != nil {
		return nil, err
	}
	info.TimeoutSeconds = int(meetingInviteTimeout() / time.Second)
	return &info, nil
}

func (s *Server) scheduleInviteTimeout(inviteID string) {
	s.inviteMu.Lock()
	if s.inviteTimers == nil {
		s.inviteTimers = map[string]*time.Timer{}
	}
	if t, ok := s.inviteTimers[inviteID]; ok {
		t.Stop()
	}
	s.inviteTimers[inviteID] = time.AfterFunc(meetingInviteTimeout(), func() {
		s.inviteMu.Lock()
		delete(s.inviteTimers, inviteID)
		s.inviteMu.Unlock()
		s.expireMeetingInvite(inviteID)
	})
	s.inviteMu.Unlock()
}

func (s *Server) cancelInviteTimer(inviteID string) {
	s.inviteMu.Lock()
	if t, ok := s.inviteTimers[inviteID]; ok {
		t.Stop()
		delete(s.inviteTimers, inviteID)
	}
	s.inviteMu.Unlock()
}

// expireMeetingInvite marks a still-ringing invite as missed (timeout) and
// notifies both the invitee (close ringing) and the caller (no answer).
func (s *Server) expireMeetingInvite(inviteID string) {
	ctx := context.Background()
	var orgID string
	err := s.DB.QueryRow(ctx, `
		UPDATE meeting_invites SET status = 'missed', responded_at = now()
		WHERE id = $1 AND status = 'ringing' RETURNING org_id`, inviteID).Scan(&orgID)
	if err != nil {
		return // already accepted / rejected / cancelled
	}
	info, err := s.loadInviteInfo(ctx, inviteID)
	if err != nil {
		return
	}
	s.Hub.SendToUser(orgID, info.ToUserID, realtime.Event{Type: "meeting.invite.updated", Data: map[string]any{
		"invite_id": inviteID, "meeting_id": info.MeetingID, "status": "missed", "reason": "timeout",
	}})
	toName := ""
	_ = s.DB.QueryRow(ctx, `SELECT display_name FROM users WHERE id = $1`, info.ToUserID).Scan(&toName)
	s.Hub.SendToUser(orgID, info.FromUser.ID, realtime.Event{Type: "meeting.invite.result", Data: map[string]any{
		"invite_id": inviteID, "meeting_id": info.MeetingID, "to_user_id": info.ToUserID,
		"to_name": toName, "status": "missed", "reason": "timeout",
	}})
	s.finishUnansweredDirectCall(ctx, info.MeetingID, "missed", info.ToUserID)
}

// finishUnansweredDirectCall ends a pending 1:1 call (rejected / timed out /
// cancelled) and leaves a call status message in the original conversation so
// both sides keep a visible record. It returns true only when this call
// actually transitioned the meeting to ended.
func (s *Server) finishUnansweredDirectCall(ctx context.Context, meetingID, status, calleeID string) bool {
	var orgID, convID, callerID, media, mstatus string
	var direct bool
	err := s.DB.QueryRow(ctx, `
		SELECT org_id, conversation_id, created_by, media, direct_call, status
		FROM meetings WHERE id = $1`, meetingID).Scan(&orgID, &convID, &callerID, &media, &direct, &mstatus)
	if err != nil || !direct || mstatus != "active" {
		return false
	}
	tag, err := s.DB.Exec(ctx, `
		UPDATE meetings SET status = 'ended', ended_at = now()
		WHERE id = $1 AND status = 'active' AND direct_call = TRUE
		  AND (SELECT count(*) FROM meeting_participants WHERE meeting_id = $1 AND left_at IS NULL) <= 1`, meetingID)
	if err != nil || tag.RowsAffected() == 0 {
		return false
	}
	if calleeID == "" {
		_ = s.DB.QueryRow(ctx, `SELECT to_user_id FROM meeting_invites WHERE meeting_id = $1 ORDER BY created_at DESC LIMIT 1`, meetingID).Scan(&calleeID)
	}
	var callerName, calleeName string
	_ = s.DB.QueryRow(ctx, `SELECT display_name FROM users WHERE id = $1`, callerID).Scan(&callerName)
	if calleeID != "" {
		_ = s.DB.QueryRow(ctx, `SELECT display_name FROM users WHERE id = $1`, calleeID).Scan(&calleeName)
	}
	content := map[string]any{
		"status":      status,
		"media":       media,
		"caller_id":   callerID,
		"caller_name": callerName,
		"callee_id":   calleeID,
		"callee_name": calleeName,
	}
	if msg, members, e := s.insertMessage(ctx, convID, callerID, "call", content, nil); e == nil {
		s.Hub.Broadcast(orgID, members, realtime.Event{Type: "message.new", Data: msg})
	}
	return true
}

func (s *Server) loadInviteInfo(ctx context.Context, inviteID string) (*MeetingInviteInfo, error) {
	return scanInviteInfo(s.DB.QueryRow(ctx, inviteInfoSelect+` WHERE i.id = $1`, inviteID))
}

func (s *Server) handleInviteMeetingMembers(w http.ResponseWriter, r *http.Request) {
	meetingID := r.PathValue("id")
	if !validUUID(meetingID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	m, err := s.loadMeetingOwner(ctx, meetingID)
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
	var isParticipant bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2 AND left_at IS NULL)`, meetingID, u.ID).Scan(&isParticipant)
	if !isParticipant {
		writeErr(w, http.StatusForbidden, "你不在会议中，无法邀请成员")
		return
	}
	var req struct {
		UserIDs []string `json:"user_ids"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	seen := map[string]bool{}
	infos := []MeetingInviteInfo{}
	for _, targetID := range req.UserIDs {
		if !validUUID(targetID) || targetID == u.ID || seen[targetID] {
			continue
		}
		seen[targetID] = true
		var inOrg, alreadyIn bool
		_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id = $1 AND user_id = $2)`, o.ID, targetID).Scan(&inOrg)
		if !inOrg {
			continue
		}
		_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM meeting_participants WHERE meeting_id = $1 AND user_id = $2 AND left_at IS NULL)`, meetingID, targetID).Scan(&alreadyIn)
		if alreadyIn {
			continue
		}
		inviteID := uuid.NewString()
		err := s.DB.QueryRow(ctx, `
			INSERT INTO meeting_invites(id, meeting_id, org_id, from_user_id, to_user_id, status, created_at, responded_at)
			VALUES($1, $2, $3, $4, $5, 'ringing', now(), NULL)
			ON CONFLICT (meeting_id, to_user_id) DO UPDATE
			SET status = 'ringing', from_user_id = EXCLUDED.from_user_id, created_at = now(), responded_at = NULL
			RETURNING id`, inviteID, meetingID, o.ID, u.ID, targetID).Scan(&inviteID)
		if err != nil {
			continue
		}
		info, err := s.loadInviteInfo(ctx, inviteID)
		if err != nil {
			continue
		}
		infos = append(infos, *info)
		s.scheduleInviteTimeout(inviteID)
		s.Hub.SendToUser(o.ID, targetID, realtime.Event{Type: "meeting.invite", Data: &infos[len(infos)-1]})
	}
	writeJSON(w, http.StatusOK, map[string]any{"invites": infos})
}

func (s *Server) handleListMyMeetingInvites(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	rows, err := s.DB.Query(ctx, inviteInfoSelect+`
		WHERE i.to_user_id = $1 AND i.org_id = $2 AND i.status = 'ringing' AND m.status = 'active'
		ORDER BY i.created_at ASC`, u.ID, o.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议邀请失败")
		return
	}
	defer rows.Close()
	invites := []MeetingInviteInfo{}
	for rows.Next() {
		info, err := scanInviteInfo(rows)
		if err != nil {
			continue
		}
		invites = append(invites, *info)
	}
	writeJSON(w, http.StatusOK, invites)
}

func (s *Server) handleAcceptMeetingInvite(w http.ResponseWriter, r *http.Request) {
	inviteID := r.PathValue("id")
	if !validUUID(inviteID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	var meetingID, toUserID, inviteOrgID, fromUserID, status string
	err := s.DB.QueryRow(ctx, `SELECT meeting_id, to_user_id, org_id, from_user_id, status FROM meeting_invites WHERE id = $1`, inviteID).
		Scan(&meetingID, &toUserID, &inviteOrgID, &fromUserID, &status)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && (toUserID != u.ID || inviteOrgID != o.ID)) {
		writeErr(w, http.StatusNotFound, "邀请不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询邀请失败")
		return
	}
	if status != "ringing" {
		writeErr(w, http.StatusConflict, "邀请已失效（已拒绝或已超时）")
		return
	}
	m, err := s.loadMeetingOwner(ctx, meetingID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	if m.Status != "active" {
		_, _ = s.DB.Exec(ctx, `UPDATE meeting_invites SET status = 'missed', responded_at = now() WHERE id = $1 AND status = 'ringing'`, inviteID)
		s.cancelInviteTimer(inviteID)
		writeErr(w, http.StatusConflict, "会议已结束")
		return
	}
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "加入会议失败")
		return
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `UPDATE meeting_invites SET status = 'accepted', responded_at = now() WHERE id = $1 AND status = 'ringing'`, inviteID); err != nil {
		writeErr(w, http.StatusInternalServerError, "加入会议失败")
		return
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO meeting_participants(meeting_id, user_id, joined_at, left_at)
		VALUES($1, $2, now(), NULL)
		ON CONFLICT (meeting_id, user_id) DO UPDATE SET joined_at = now(), left_at = NULL`, meetingID, u.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "加入会议失败")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "加入会议失败")
		return
	}
	s.cancelInviteTimer(inviteID)
	s.Hub.Broadcast(o.ID, s.meetingAudienceIDs(ctx, meetingID, m.ConversationID), realtime.Event{Type: "meeting.participant", Data: map[string]any{
		"meeting_id": meetingID, "action": "joined", "user": u,
	}})
	full, err := s.loadMeeting(ctx, meetingID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询会议失败")
		return
	}
	if full.DirectCall {
		// The 1:1 call is accepted and now becomes a normal meeting (which can
		// invite more members). Clear pending-call semantics before posting the
		// meeting card and broadcasting meeting.started.
		_, _ = s.DB.Exec(ctx, `UPDATE meetings SET direct_call = FALSE WHERE id = $1`, meetingID)
		full.DirectCall = false
		content := map[string]any{"meeting_id": meetingID, "title": full.Title, "media": full.Media}
		if msg, convMembers, e := s.insertMessage(ctx, m.ConversationID, fromUserID, "meeting", content, nil); e == nil {
			s.Hub.Broadcast(o.ID, convMembers, realtime.Event{Type: "message.new", Data: msg})
			s.Hub.Broadcast(o.ID, s.meetingAudienceIDs(ctx, meetingID, m.ConversationID), realtime.Event{Type: "meeting.started", Data: full})
		}
	}
	s.Hub.SendToUser(o.ID, fromUserID, realtime.Event{Type: "meeting.invite.result", Data: map[string]any{
		"invite_id": inviteID, "meeting_id": meetingID, "to_user_id": u.ID,
		"to_name": u.DisplayName, "status": "accepted", "meeting": full,
	}})
	writeJSON(w, http.StatusOK, full)
}

func (s *Server) handleRejectMeetingInvite(w http.ResponseWriter, r *http.Request) {
	inviteID := r.PathValue("id")
	if !validUUID(inviteID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	u := currentUser(r)
	o := currentOrg(r)
	var meetingID, toUserID, inviteOrgID, fromUserID, status string
	err := s.DB.QueryRow(ctx, `SELECT meeting_id, to_user_id, org_id, from_user_id, status FROM meeting_invites WHERE id = $1`, inviteID).
		Scan(&meetingID, &toUserID, &inviteOrgID, &fromUserID, &status)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && (toUserID != u.ID || inviteOrgID != o.ID)) {
		writeErr(w, http.StatusNotFound, "邀请不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询邀请失败")
		return
	}
	if status == "ringing" {
		_, _ = s.DB.Exec(ctx, `UPDATE meeting_invites SET status = 'rejected', responded_at = now() WHERE id = $1 AND status = 'ringing'`, inviteID)
		s.cancelInviteTimer(inviteID)
		s.Hub.SendToUser(o.ID, fromUserID, realtime.Event{Type: "meeting.invite.result", Data: map[string]any{
			"invite_id": inviteID, "meeting_id": meetingID, "to_user_id": u.ID, "to_name": u.DisplayName, "status": "rejected",
		}})
		s.finishUnansweredDirectCall(ctx, meetingID, "rejected", u.ID)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
