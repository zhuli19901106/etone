package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"etone/server/internal/realtime"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type mentionPerson struct {
	ID    string
	Name  string
	ascii bool
}

func isMentionWordByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_'
}

func isASCIIWordName(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		b := name[i]
		if b >= 128 || !(isMentionWordByte(b) || b == ' ' || b == '.' || b == '-') {
			return false
		}
	}
	return true
}

func mentionLink(name, userID string) string {
	clean := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(name), "@"))
	clean = strings.NewReplacer("[", "", "]", "", "\r", " ", "\n", " ").Replace(clean)
	if clean == "" {
		clean = "成员"
	}
	if strings.TrimSpace(userID) == "" {
		return "@" + clean
	}
	return "[@" + clean + "](etone://user/" + strings.TrimSpace(userID) + ")"
}

func (s *Server) meetingMentionRoster(ctx context.Context, meetingID string) []mentionPerson {
	rows, err := s.DB.Query(ctx, `
		SELECT u.id, u.display_name
		FROM meetings m
		JOIN org_members om ON om.org_id = m.org_id
		JOIN users u ON u.id = om.user_id
		WHERE m.id = $1
		ORDER BY char_length(u.display_name) DESC, u.display_name`, meetingID)
	if err != nil {
		return nil
	}
	defer rows.Close()
	all := []mentionPerson{}
	counts := map[string]int{}
	for rows.Next() {
		var id, name string
		if rows.Scan(&id, &name) != nil {
			continue
		}
		name = strings.TrimSpace(name)
		if name == "" || strings.ContainsAny(name, "[]\r\n") {
			continue
		}
		all = append(all, mentionPerson{ID: id, Name: name, ascii: isASCIIWordName(name)})
		counts[name]++
	}
	out := make([]mentionPerson, 0, len(all))
	for _, p := range all {
		if counts[p.Name] == 1 {
			out = append(out, p)
		}
	}
	return out
}

func annotatePlainMentions(segment string, roster []mentionPerson) string {
	if segment == "" || len(roster) == 0 {
		return segment
	}
	var b strings.Builder
	b.Grow(len(segment) + 32)
	for i := 0; i < len(segment); {
		matched := false
		at := segment[i] == '@'
		nameStart := i
		if at {
			nameStart++
		}
		for _, p := range roster {
			if nameStart+len(p.Name) > len(segment) {
				continue
			}
			if !strings.EqualFold(segment[nameStart:nameStart+len(p.Name)], p.Name) {
				continue
			}
			end := nameStart + len(p.Name)
			if p.ascii {
				if i > 0 && isMentionWordByte(segment[i-1]) {
					continue
				}
				if end < len(segment) && isMentionWordByte(segment[end]) {
					continue
				}
			}
			b.WriteString(mentionLink(p.Name, p.ID))
			i = end
			matched = true
			break
		}
		if matched {
			continue
		}
		b.WriteByte(segment[i])
		i++
	}
	return b.String()
}

var markdownMentionProtectedRe = regexp.MustCompile(`\[[^\]]*\]\([^)\s]+\)|` + "`[^`]*`")

// annotateMentions turns participant names (and @Name forms) into internal
// Markdown user-mention links so the document renderer can show @ chips that
// open the member profile. Existing links, inline code and code fences are
// left untouched.
func annotateMentions(markdown string, roster []mentionPerson) string {
	if markdown == "" || len(roster) == 0 {
		return markdown
	}
	var out strings.Builder
	lines := strings.Split(strings.ReplaceAll(markdown, "\r\n", "\n"), "\n")
	inCode := false
	for idx, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") {
			inCode = !inCode
			out.WriteString(line)
			if idx < len(lines)-1 {
				out.WriteByte('\n')
			}
			continue
		}
		if inCode {
			out.WriteString(line)
			if idx < len(lines)-1 {
				out.WriteByte('\n')
			}
			continue
		}
		pos := 0
		for _, loc := range markdownMentionProtectedRe.FindAllStringIndex(line, -1) {
			if loc[0] > pos {
				out.WriteString(annotatePlainMentions(line[pos:loc[0]], roster))
			}
			out.WriteString(line[loc[0]:loc[1]])
			pos = loc[1]
		}
		if pos < len(line) {
			out.WriteString(annotatePlainMentions(line[pos:], roster))
		}
		if idx < len(lines)-1 {
			out.WriteByte('\n')
		}
	}
	return out.String()
}

func meetingDocTitle(m *meetingOwner) string {
	base := strings.TrimSpace(m.Title)
	if base == "" || base == "会议" || base == "语音会议" || base == "视频会议" {
		return "会议纪要 · " + m.CreatedAt.Local().Format("2006-01-02 15:04")
	}
	return base + " · 会议纪要"
}

func (s *Server) buildMeetingDocContent(ctx context.Context, meetingID, summary, status string) string {
	var sb strings.Builder
	roster := s.meetingMentionRoster(ctx, meetingID)
	summary = annotateMentions(strings.TrimSpace(summary), roster)
	switch {
	case summary != "":
		sb.WriteString(summary)
	case status == "failed":
		sb.WriteString("大模型摘要生成失败，已保留完整会议发言记录。")
	case status == "no_llm":
		sb.WriteString("本次会议未开启智能摘要，已保留完整会议发言记录。")
	default:
		sb.WriteString("本次会议暂无摘要。")
	}
	sb.WriteString("\n\n## 会议记录\n\n")
	rows, err := s.DB.Query(ctx, `
		SELECT user_id, speaker_name, text, started_at, created_at
		FROM meeting_segments WHERE meeting_id = $1
		ORDER BY COALESCE(started_at, created_at) ASC, created_at ASC`, meetingID)
	if err != nil {
		sb.WriteString("暂无发言记录。\n")
		return sb.String()
	}
	defer rows.Close()
	count := 0
	for rows.Next() {
		var userID, speaker, text string
		var startedAt *time.Time
		var createdAt time.Time
		if err := rows.Scan(&userID, &speaker, &text, &startedAt, &createdAt); err != nil {
			continue
		}
		t := createdAt
		if startedAt != nil {
			t = *startedAt
		}
		clean := strings.TrimSpace(text)
		if clean == "" {
			continue
		}
		// single line per segment keeps the document compact and easy to scan
		clean = annotateMentions(strings.ReplaceAll(clean, "\n", " "), roster)
		sb.WriteString(fmt.Sprintf("%s（%s）：%s\n\n", mentionLink(speaker, userID), t.Local().Format("15:04:05"), clean))
		count++
	}
	if count == 0 {
		sb.WriteString("暂无发言记录。\n")
	}
	return strings.TrimSpace(sb.String()) + "\n"
}

func (s *Server) ensureMeetingSpace(ctx context.Context, orgID, creatorID string) (string, error) {
	var spaceID string
	err := s.DB.QueryRow(ctx, `SELECT id FROM doc_spaces WHERE org_id = $1 AND kind = 'meeting'`, orgID).Scan(&spaceID)
	if err == nil {
		return spaceID, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	spaceID = uuid.NewString()
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `
		INSERT INTO doc_spaces(id, org_id, name, description, kind, created_by)
		VALUES($1, $2, '会议纪要', '会议录音转写与会议纪要自动沉淀空间', 'meeting', $3)
		ON CONFLICT (org_id) WHERE kind = 'meeting' DO NOTHING`, spaceID, orgID, creatorID); err != nil {
		return "", err
	}
	// Make organization owners able to manage the shared meeting space; regular
	// members only see meeting docs explicitly shared with them.
	if _, err := tx.Exec(ctx, `
		INSERT INTO doc_space_members(space_id, user_id, role)
		SELECT $1, user_id, 'owner' FROM org_members WHERE org_id = $2 AND role = 'owner'
		ON CONFLICT (space_id, user_id) DO NOTHING`, spaceID, orgID); err != nil {
		return "", err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", err
	}
	if err := s.DB.QueryRow(ctx, `SELECT id FROM doc_spaces WHERE org_id = $1 AND kind = 'meeting'`, orgID).Scan(&spaceID); err != nil {
		return "", err
	}
	return spaceID, nil
}

// ensureMeetingDoc creates or updates the document backing a meeting, and
// syncs permissions: meeting creator = owner, participants = viewer.
// When postMessage is true it also (re)posts the structured meeting document
// card into the conversation.
func (s *Server) ensureMeetingDoc(ctx context.Context, meetingID, summary, status string, postMessage bool) (string, string, error) {
	m, err := s.loadMeetingOwner(ctx, meetingID)
	if err != nil {
		return "", "", err
	}
	if s.meetingHasNoContent(ctx, meetingID, summary) {
		return "", "", nil
	}
	spaceID, err := s.ensureMeetingSpace(ctx, m.OrgID, m.CreatedBy)
	if err != nil {
		return "", "", err
	}
	content := s.buildMeetingDocContent(ctx, meetingID, summary, status)
	title := meetingDocTitle(m)
	var docID string
	err = s.DB.QueryRow(ctx, `SELECT id FROM doc_nodes WHERE meeting_id = $1`, meetingID).Scan(&docID)
	if errors.Is(err, pgx.ErrNoRows) {
		docID = uuid.NewString()
		_, err = s.DB.Exec(ctx, `
			INSERT INTO doc_nodes(id, org_id, space_id, type, title, content, created_by, updated_by, meeting_id)
			VALUES($1, $2, $3, 'doc', $4, $5, $6, $6, $7)`,
			docID, m.OrgID, spaceID, title, content, m.CreatedBy, meetingID)
		if err != nil {
			return "", "", err
		}
	} else if err != nil {
		return "", "", err
	} else {
		_, err = s.DB.Exec(ctx, `UPDATE doc_nodes SET title = $2, content = $3, updated_by = $4, updated_at = now() WHERE id = $1`,
			docID, title, content, m.CreatedBy)
		if err != nil {
			return "", "", err
		}
	}
	// owner = meeting creator
	if _, err := s.DB.Exec(ctx, `
		INSERT INTO doc_node_permissions(node_id, user_id, role, granted_by) VALUES($1, $2, 'owner', $2)
		ON CONFLICT (node_id, user_id) DO NOTHING`, docID, m.CreatedBy); err != nil {
		return "", "", err
	}
	// participants = read only (do not downgrade manually granted higher roles)
	rows, err := s.DB.Query(ctx, `
		SELECT DISTINCT user_id FROM meeting_participants WHERE meeting_id = $1 AND user_id <> $2`, meetingID, m.CreatedBy)
	if err == nil {
		ids := []string{}
		for rows.Next() {
			var uid string
			if rows.Scan(&uid) == nil {
				ids = append(ids, uid)
			}
		}
		rows.Close()
		for _, uid := range ids {
			_, _ = s.DB.Exec(ctx, `
				INSERT INTO doc_node_permissions(node_id, user_id, role, granted_by) VALUES($1, $2, 'viewer', $3)
				ON CONFLICT (node_id, user_id) DO NOTHING`, docID, uid, m.CreatedBy)
		}
	}
	if postMessage {
		if err := s.postMeetingDocMessage(ctx, m, docID, spaceID, summary, status); err != nil {
			return docID, spaceID, err
		}
	}
	s.broadcastDocsChanged(ctx, m.OrgID, map[string]any{"space_id": spaceID, "node_id": docID, "meeting_id": meetingID, "action": "meeting_doc_updated"})
	return docID, spaceID, nil
}

func (s *Server) meetingHasNoContent(ctx context.Context, meetingID, summary string) bool {
	if strings.TrimSpace(summary) != "" {
		return false
	}
	var hasDoc bool
	_ = s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM doc_nodes WHERE meeting_id = $1)`, meetingID).Scan(&hasDoc)
	if hasDoc {
		return false
	}
	var count int
	_ = s.DB.QueryRow(ctx, `SELECT count(*) FROM meeting_segments WHERE meeting_id = $1`, meetingID).Scan(&count)
	return count == 0
}

// ensureDirectConversation returns (creating if needed) the 1:1 conversation
// between two org members. Used to deliver ad-hoc meeting summaries directly
// to each participant.
func (s *Server) ensureDirectConversation(ctx context.Context, orgID, aID, bID string) (string, error) {
	if aID == "" || bID == "" || aID == bID {
		return "", errors.New("invalid direct conversation")
	}
	lo, hi := aID, bID
	if lo > hi {
		lo, hi = hi, lo
	}
	key := lo + ":" + hi
	var id string
	err := s.DB.QueryRow(ctx, `SELECT id FROM conversations WHERE org_id = $1 AND direct_key = $2`, orgID, key).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	id = uuid.NewString()
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `INSERT INTO conversations(id, org_id, type, direct_key, created_by) VALUES($1, $2, 'direct', $3, $4)`, id, orgID, key, aID); err != nil {
		tx.Rollback(ctx)
		if e := s.DB.QueryRow(ctx, `SELECT id FROM conversations WHERE org_id = $1 AND direct_key = $2`, orgID, key).Scan(&id); e == nil {
			return id, nil
		}
		return "", err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO conversation_members(conversation_id, user_id, role) VALUES($1, $2, 'owner'), ($1, $3, 'member')`, id, aID, bID); err != nil {
		return "", err
	}
	if err := tx.Commit(ctx); err != nil {
		return "", err
	}
	if c, err := s.loadConversation(ctx, id, aID); err == nil {
		s.Hub.Broadcast(orgID, []string{aID, bID}, realtime.Event{Type: "conversation.new", Data: map[string]any{"conversation": c}})
	}
	return id, nil
}

func (s *Server) upsertMeetingDocCard(ctx context.Context, m *meetingOwner, conversationID string, content map[string]any) error {
	raw, err := json.Marshal(content)
	if err != nil {
		return err
	}
	var existingID string
	err = s.DB.QueryRow(ctx, `
		SELECT id FROM messages
		WHERE conversation_id = $1 AND kind = 'meeting_doc' AND content->>'meeting_id' = $2
		ORDER BY seq DESC LIMIT 1`, conversationID, m.ID).Scan(&existingID)
	if err == nil {
		if _, err := s.DB.Exec(ctx, `UPDATE messages SET content = $2 WHERE id = $1`, existingID, raw); err != nil {
			return err
		}
		msg, err := scanMessage(s.DB.QueryRow(ctx, messageSelect+` WHERE m.id = $1`, existingID))
		if err != nil {
			return err
		}
		if members, err := s.memberIDs(ctx, conversationID); err == nil {
			s.Hub.Broadcast(m.OrgID, members, realtime.Event{Type: "message.updated", Data: msg})
		}
		return nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	msg, members, err := s.insertMessage(ctx, conversationID, m.CreatedBy, "meeting_doc", content, nil)
	if err != nil {
		return err
	}
	s.Hub.Broadcast(m.OrgID, members, realtime.Event{Type: "message.new", Data: msg})
	return nil
}

func (s *Server) postMeetingDocMessage(ctx context.Context, m *meetingOwner, docID, spaceID, summary, status string) error {
	participants := []UserInfo{}
	rows, err := s.DB.Query(ctx, `
		SELECT u.id, u.username, u.display_name, u.avatar_color
		FROM users u
		WHERE u.id = $2 OR u.id IN (SELECT user_id FROM meeting_participants WHERE meeting_id = $1)
		ORDER BY u.display_name`, m.ID, m.CreatedBy)
	if err == nil {
		for rows.Next() {
			var u UserInfo
			if rows.Scan(&u.ID, &u.Username, &u.DisplayName, &u.AvatarColor) == nil {
				participants = append(participants, u)
			}
		}
		rows.Close()
	}
	mentions := make([]map[string]string, 0, len(participants))
	for _, p := range participants {
		mentions = append(mentions, map[string]string{"id": p.ID, "name": p.DisplayName})
	}
	excerpt := strings.TrimSpace(summary)
	if excerpt == "" {
		switch status {
		case "no_llm":
			excerpt = "本次会议未开启智能摘要，已保存完整会议发言记录。"
		case "failed":
			excerpt = "摘要暂时生成失败，已保存完整会议发言记录。"
		default:
			excerpt = "本次会议已生成会议文档，包含完整发言记录与会议纪要。"
		}
	}
	excerpt = truncateRunes(excerpt, 360)
	excerpt = annotateMentions(excerpt, s.meetingMentionRoster(ctx, m.ID))
	var transcriptCount int
	_ = s.DB.QueryRow(ctx, `SELECT count(*) FROM meeting_segments WHERE meeting_id = $1`, m.ID).Scan(&transcriptCount)
	_, _ = s.DB.Exec(ctx, `DELETE FROM messages WHERE kind = 'meeting_summary' AND content->>'meeting_id' = $1`, m.ID)

	content := map[string]any{
		"meeting_id":       m.ID,
		"doc_id":           docID,
		"space_id":         spaceID,
		"title":            meetingDocTitle(m),
		"meeting_title":    m.Title,
		"summary_excerpt":  excerpt,
		"transcript_count": transcriptCount,
		"participants":     participants,
		"mentions":         mentions,
	}

	// Delivery rules:
	// - Group meeting started in a group chat: post one card in that group.
	//   Participants outside the group still receive an individual DM.
	// - Meeting in a 1:1 conversation (1:1 call, or a direct call expanded with
	//   more invitees): deliver individually to every participant from the
	//   meeting creator, so each person gets their own card even without a
	//   group chat.
	var baseType string
	_ = s.DB.QueryRow(ctx, `SELECT type FROM conversations WHERE id = $1`, m.ConversationID).Scan(&baseType)
	baseMembers := map[string]bool{}
	if ids, err := s.memberIDs(ctx, m.ConversationID); err == nil {
		for _, id := range ids {
			baseMembers[id] = true
		}
	}
	participantIDs := []string{m.CreatedBy}
	if rows, err := s.DB.Query(ctx, `SELECT user_id FROM meeting_participants WHERE meeting_id = $1 ORDER BY joined_at, user_id`, m.ID); err == nil {
		seen := map[string]bool{m.CreatedBy: true}
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil && !seen[id] {
				seen[id] = true
				participantIDs = append(participantIDs, id)
			}
		}
		rows.Close()
	}
	targets := []string{}
	seenTargets := map[string]bool{}
	addTarget := func(id string) {
		if id != "" && !seenTargets[id] {
			seenTargets[id] = true
			targets = append(targets, id)
		}
	}
	if baseType == "group" {
		addTarget(m.ConversationID)
		for _, uid := range participantIDs {
			if uid == m.CreatedBy || baseMembers[uid] {
				continue
			}
			if cid, err := s.ensureDirectConversation(ctx, m.OrgID, m.CreatedBy, uid); err == nil {
				addTarget(cid)
			}
		}
	} else {
		hasOther := false
		for _, uid := range participantIDs {
			if uid == m.CreatedBy {
				continue
			}
			hasOther = true
			if cid, err := s.ensureDirectConversation(ctx, m.OrgID, m.CreatedBy, uid); err == nil {
				addTarget(cid)
			}
		}
		if !hasOther {
			addTarget(m.ConversationID)
		}
	}
	if len(targets) == 0 {
		addTarget(m.ConversationID)
	}
	var firstErr error
	for _, convID := range targets {
		if err := s.upsertMeetingDocCard(ctx, m, convID, content); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func (s *Server) finalizeMeetingDoc(ctx context.Context, meetingID, summary, status string) {
	if _, _, err := s.ensureMeetingDoc(ctx, meetingID, summary, status, true); err != nil {
		// log only; document creation must not break summary APIs
		_ = err
	}
}
