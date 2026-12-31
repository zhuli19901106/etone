package api

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"etone/server/internal/realtime"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type CalendarEvent struct {
	ID              string     `json:"id"`
	OrgID           string     `json:"org_id"`
	Title           string     `json:"title"`
	Description     string     `json:"description"`
	Location        string     `json:"location"`
	StartAt         time.Time  `json:"start_at"`
	EndAt           time.Time  `json:"end_at"`
	AllDay          bool       `json:"all_day"`
	ReminderMinutes int        `json:"reminder_minutes"`
	Color           string     `json:"color"`
	CreatedBy       string     `json:"created_by"`
	Creator         *UserInfo  `json:"creator,omitempty"`
	Participants    []UserInfo `json:"participants"`
	CanEdit         bool       `json:"can_edit"`
	SourceType      string     `json:"source_type,omitempty"`
	SourceID        *string    `json:"source_id,omitempty"`
	SourceKey       string     `json:"source_key,omitempty"`
	ReminderSentAt  *time.Time `json:"reminder_sent_at,omitempty"`
	CreatedAt       time.Time  `json:"created_at"`
	UpdatedAt       time.Time  `json:"updated_at"`
}

type Todo struct {
	ID          string     `json:"id"`
	OrgID       string     `json:"org_id"`
	Title       string     `json:"title"`
	Description string     `json:"description"`
	AssigneeID  *string    `json:"assignee_id"`
	Assignee    *UserInfo  `json:"assignee,omitempty"`
	CreatedBy   string     `json:"created_by"`
	Creator     *UserInfo  `json:"creator,omitempty"`
	DueAt       *time.Time `json:"due_at"`
	DueAllDay   bool       `json:"due_all_day"`
	Priority    string     `json:"priority"`
	Status      string     `json:"status"`
	SourceType  string     `json:"source_type,omitempty"`
	SourceID    *string    `json:"source_id,omitempty"`
	SourceKey   string     `json:"source_key,omitempty"`
	CompletedAt *time.Time `json:"completed_at,omitempty"`
	CreatedAt   time.Time  `json:"created_at"`
	UpdatedAt   time.Time  `json:"updated_at"`
	CanEdit     bool       `json:"can_edit"`
	CanComplete bool       `json:"can_complete"`
}

func normalizeCalendarColor(c string) string {
	switch strings.ToLower(strings.TrimSpace(c)) {
	case "blue", "green", "orange", "purple", "red", "teal":
		return strings.ToLower(strings.TrimSpace(c))
	default:
		return "blue"
	}
}

func validCalendarReminder(n int) bool {
	return n >= -1 && n <= 43200
}

func (s *Server) normalizeEventParticipantIDs(ctx context.Context, orgID, creatorID string, ids []string) ([]string, error) {
	seen := map[string]bool{}
	out := make([]string, 0, len(ids))
	for _, raw := range ids {
		id := strings.TrimSpace(raw)
		if id == "" || id == creatorID || seen[id] {
			continue
		}
		if !validUUID(id) {
			return nil, errors.New("参与人信息无效")
		}
		seen[id] = true
		out = append(out, id)
		if len(out) > 200 {
			return nil, errors.New("参与人数不能超过 200 人")
		}
	}
	if len(out) == 0 {
		return out, nil
	}
	var memberCount int
	err := s.DB.QueryRow(ctx, `
		SELECT count(*) FROM org_members
		WHERE org_id = $1 AND user_id = ANY(string_to_array($2, ',')::uuid[])`,
		orgID, strings.Join(out, ",")).Scan(&memberCount)
	if err != nil {
		return nil, err
	}
	if memberCount != len(out) {
		return nil, errors.New("参与人必须是当前组织成员")
	}
	return out, nil
}

func (s *Server) loadCalendarEventByID(ctx context.Context, orgID, eventID, viewerID string) (*CalendarEvent, error) {
	row := s.DB.QueryRow(ctx, `
		SELECT e.id::text, e.org_id::text, e.title, e.description, e.location,
		       e.start_at, e.end_at, e.all_day, e.reminder_offset_minutes, e.color,
		       e.created_by::text, e.source_type, e.source_id::text, e.source_key,
		       e.reminder_sent_at, e.created_at, e.updated_at
		FROM calendar_events e
		WHERE e.id = $1 AND e.org_id = $2`, eventID, orgID)
	ev, err := scanCalendarEvent(row)
	if err != nil {
		return nil, err
	}
	ev.CanEdit = ev.CreatedBy == viewerID
	items := []CalendarEvent{ev}
	if err := s.hydrateCalendarEvents(ctx, items, viewerID); err != nil {
		return nil, err
	}
	return &items[0], nil
}

func scanCalendarEvent(row pgx.Row) (CalendarEvent, error) {
	var ev CalendarEvent
	var sourceID *string
	err := row.Scan(
		&ev.ID, &ev.OrgID, &ev.Title, &ev.Description, &ev.Location,
		&ev.StartAt, &ev.EndAt, &ev.AllDay, &ev.ReminderMinutes, &ev.Color,
		&ev.CreatedBy, &ev.SourceType, &sourceID, &ev.SourceKey,
		&ev.ReminderSentAt, &ev.CreatedAt, &ev.UpdatedAt,
	)
	ev.SourceID = sourceID
	ev.Participants = []UserInfo{}
	return ev, err
}

func (s *Server) hydrateCalendarEvents(ctx context.Context, events []CalendarEvent, viewerID string) error {
	if len(events) == 0 {
		return nil
	}
	ids := make([]string, 0, len(events))
	eventIndex := map[string]int{}
	creatorIDs := map[string]bool{}
	for i := range events {
		events[i].CanEdit = events[i].CreatedBy == viewerID
		events[i].Participants = []UserInfo{}
		ids = append(ids, events[i].ID)
		eventIndex[events[i].ID] = i
		creatorIDs[events[i].CreatedBy] = true
	}
	creatorCache := map[string]*UserInfo{}
	for id := range creatorIDs {
		if u, err := s.loadUser(ctx, id); err == nil {
			creatorCache[id] = u
		}
	}
	for i := range events {
		events[i].Creator = creatorCache[events[i].CreatedBy]
	}
	rows, err := s.DB.Query(ctx, `
		SELECT p.event_id::text, u.id::text, u.username, u.display_name, u.avatar_color
		FROM calendar_event_participants p
		JOIN users u ON u.id = p.user_id
		WHERE p.event_id = ANY(string_to_array($1, ',')::uuid[])
		ORDER BY u.display_name ASC, u.id ASC`, strings.Join(ids, ","))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var eventID string
		var u UserInfo
		if err := rows.Scan(&eventID, &u.ID, &u.Username, &u.DisplayName, &u.AvatarColor); err != nil {
			return err
		}
		if idx, ok := eventIndex[eventID]; ok {
			events[idx].Participants = append(events[idx].Participants, u)
		}
	}
	return rows.Err()
}

func (s *Server) loadCalendarEvents(ctx context.Context, orgID, userID string, start, end time.Time) ([]CalendarEvent, error) {
	rows, err := s.DB.Query(ctx, `
		SELECT e.id::text, e.org_id::text, e.title, e.description, e.location,
		       e.start_at, e.end_at, e.all_day, e.reminder_offset_minutes, e.color,
		       e.created_by::text, e.source_type, e.source_id::text, e.source_key,
		       e.reminder_sent_at, e.created_at, e.updated_at
		FROM calendar_events e
		WHERE e.org_id = $1 AND e.start_at < $3 AND e.end_at > $2
		  AND (e.created_by = $4 OR EXISTS (
		        SELECT 1 FROM calendar_event_participants p
		        WHERE p.event_id = e.id AND p.user_id = $4))
		ORDER BY e.all_day DESC, e.start_at ASC, e.created_at ASC`,
		orgID, start, end, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	events := []CalendarEvent{}
	for rows.Next() {
		ev, err := scanCalendarEvent(rows)
		if err != nil {
			return nil, err
		}
		events = append(events, ev)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := s.hydrateCalendarEvents(ctx, events, userID); err != nil {
		return nil, err
	}
	return events, nil
}

func (s *Server) handleListCalendarEvents(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	o := currentOrg(r)
	ctx := r.Context()
	start, end := time.Now().AddDate(0, -1, 0), time.Now().AddDate(0, 2, 0)
	if v := strings.TrimSpace(r.URL.Query().Get("start")); v != "" {
		t, err := time.Parse(time.RFC3339, v)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "开始时间格式无效")
			return
		}
		start = t
	}
	if v := strings.TrimSpace(r.URL.Query().Get("end")); v != "" {
		t, err := time.Parse(time.RFC3339, v)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "结束时间格式无效")
			return
		}
		end = t
	}
	if !end.After(start) {
		writeErr(w, http.StatusBadRequest, "结束时间必须晚于开始时间")
		return
	}
	events, err := s.loadCalendarEvents(ctx, o.ID, u.ID, start, end)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询日程失败")
		return
	}
	writeJSON(w, http.StatusOK, events)
}

type calendarEventInput struct {
	Title           string   `json:"title"`
	Description     string   `json:"description"`
	Location        string   `json:"location"`
	StartAt         string   `json:"start_at"`
	EndAt           string   `json:"end_at"`
	AllDay          bool     `json:"all_day"`
	ReminderMinutes *int     `json:"reminder_minutes"`
	Color           string   `json:"color"`
	ParticipantIDs  []string `json:"participant_ids"`
}

func parseCalendarEventInput(in calendarEventInput, existingReminder *int) (title, desc, location string, start, end time.Time, allDay bool, reminder int, color string, err error) {
	title = strings.TrimSpace(in.Title)
	desc = strings.TrimSpace(in.Description)
	location = strings.TrimSpace(in.Location)
	if title == "" {
		err = errors.New("标题不能为空")
		return
	}
	if utf8.RuneCountInString(title) > 120 {
		err = errors.New("标题不能超过 120 字")
		return
	}
	if utf8.RuneCountInString(desc) > 2000 {
		err = errors.New("简述不能超过 2000 字")
		return
	}
	if utf8.RuneCountInString(location) > 200 {
		err = errors.New("地点不能超过 200 字")
		return
	}
	start, err = time.Parse(time.RFC3339, strings.TrimSpace(in.StartAt))
	if err != nil {
		err = errors.New("开始时间格式无效")
		return
	}
	end, err = time.Parse(time.RFC3339, strings.TrimSpace(in.EndAt))
	if err != nil {
		err = errors.New("结束时间格式无效")
		return
	}
	if !end.After(start) {
		err = errors.New("结束时间必须晚于开始时间")
		return
	}
	if end.Sub(start) > 366*24*time.Hour {
		err = errors.New("日程时长不能超过 366 天")
		return
	}
	allDay = in.AllDay
	if in.ReminderMinutes != nil {
		reminder = *in.ReminderMinutes
	} else if existingReminder != nil {
		reminder = *existingReminder
	} else {
		reminder = -1
	}
	if !validCalendarReminder(reminder) {
		err = errors.New("提醒时间无效")
		return
	}
	color = normalizeCalendarColor(in.Color)
	return
}

func (s *Server) handleCreateCalendarEvent(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	o := currentOrg(r)
	var in calendarEventInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	title, desc, location, start, end, allDay, reminder, color, err := parseCalendarEventInput(in, nil)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx := r.Context()
	participants, err := s.normalizeEventParticipantIDs(ctx, o.ID, u.ID, in.ParticipantIDs)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	eventID := uuid.NewString()
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "创建日程失败")
		return
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `
		INSERT INTO calendar_events(id, org_id, created_by, title, description, location, start_at, end_at, all_day, reminder_offset_minutes, color)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
		eventID, o.ID, u.ID, title, desc, location, start, end, allDay, reminder, color); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建日程失败")
		return
	}
	for _, uid := range participants {
		if _, err := tx.Exec(ctx, `INSERT INTO calendar_event_participants(event_id, user_id) VALUES($1,$2)`, eventID, uid); err != nil {
			writeErr(w, http.StatusInternalServerError, "保存参与人失败")
			return
		}
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建日程失败")
		return
	}
	ev, err := s.loadCalendarEventByID(ctx, o.ID, eventID, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取日程失败")
		return
	}
	audience := append([]string{u.ID}, participants...)
	s.Hub.Broadcast(o.ID, dedupeStringIDs(audience), realtime.Event{Type: "calendar.changed", Data: map[string]any{
		"event_id": eventID, "action": "created", "title": title, "invited_user_ids": participants,
	}})
	writeJSON(w, http.StatusCreated, ev)
}

func (s *Server) handleUpdateCalendarEvent(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	o := currentOrg(r)
	eventID := r.PathValue("id")
	if !validUUID(eventID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	var in calendarEventInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	ctx := r.Context()
	var creatorID string
	var oldStart, oldEnd time.Time
	var oldAllDay bool
	var oldReminder int
	err := s.DB.QueryRow(ctx, `
		SELECT created_by::text, start_at, end_at, all_day, reminder_offset_minutes
		FROM calendar_events WHERE id=$1 AND org_id=$2`, eventID, o.ID).
		Scan(&creatorID, &oldStart, &oldEnd, &oldAllDay, &oldReminder)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "日程不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询日程失败")
		return
	}
	if creatorID != u.ID {
		writeErr(w, http.StatusForbidden, "只有创建人可以编辑日程")
		return
	}
	title, desc, location, start, end, allDay, reminder, color, err := parseCalendarEventInput(in, &oldReminder)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	participants, err := s.normalizeEventParticipantIDs(ctx, o.ID, u.ID, in.ParticipantIDs)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	oldAudience := s.calendarAudienceIDs(ctx, eventID, creatorID)
	oldParticipantSet := map[string]bool{}
	for _, id := range oldAudience {
		if id != creatorID {
			oldParticipantSet[id] = true
		}
	}
	invited := []string{}
	for _, id := range participants {
		if !oldParticipantSet[id] {
			invited = append(invited, id)
		}
	}
	resetReminder := !oldStart.Equal(start) || !oldEnd.Equal(end) || oldAllDay != allDay || oldReminder != reminder
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "更新日程失败")
		return
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `
		UPDATE calendar_events SET title=$3, description=$4, location=$5, start_at=$6, end_at=$7,
		       all_day=$8, reminder_offset_minutes=$9, color=$10,
		       reminder_sent_at = CASE WHEN $11 THEN NULL ELSE reminder_sent_at END,
		       updated_at = now()
		WHERE id=$1 AND org_id=$2`,
		eventID, o.ID, title, desc, location, start, end, allDay, reminder, color, resetReminder); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新日程失败")
		return
	}
	if _, err := tx.Exec(ctx, `DELETE FROM calendar_event_participants WHERE event_id=$1`, eventID); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新参与人失败")
		return
	}
	for _, uid := range participants {
		if _, err := tx.Exec(ctx, `INSERT INTO calendar_event_participants(event_id, user_id) VALUES($1,$2)`, eventID, uid); err != nil {
			writeErr(w, http.StatusInternalServerError, "更新参与人失败")
			return
		}
	}
	if err := tx.Commit(ctx); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新日程失败")
		return
	}
	ev, err := s.loadCalendarEventByID(ctx, o.ID, eventID, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取日程失败")
		return
	}
	newAudience := append(append([]string{}, oldAudience...), participants...)
	newAudience = append(newAudience, u.ID)
	s.Hub.Broadcast(o.ID, dedupeStringIDs(newAudience), realtime.Event{Type: "calendar.changed", Data: map[string]any{
		"event_id": eventID, "action": "updated", "title": title, "invited_user_ids": invited,
	}})
	writeJSON(w, http.StatusOK, ev)
}

func (s *Server) handleDeleteCalendarEvent(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	o := currentOrg(r)
	eventID := r.PathValue("id")
	if !validUUID(eventID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	var creatorID string
	err := s.DB.QueryRow(ctx, `SELECT created_by::text FROM calendar_events WHERE id=$1 AND org_id=$2`, eventID, o.ID).Scan(&creatorID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "日程不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询日程失败")
		return
	}
	if creatorID != u.ID {
		writeErr(w, http.StatusForbidden, "只有创建人可以删除日程")
		return
	}
	audience := s.calendarAudienceIDs(ctx, eventID, creatorID)
	if _, err := s.DB.Exec(ctx, `DELETE FROM calendar_events WHERE id=$1 AND org_id=$2`, eventID, o.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "删除日程失败")
		return
	}
	s.Hub.Broadcast(o.ID, dedupeStringIDs(audience), realtime.Event{Type: "calendar.changed", Data: map[string]any{
		"event_id": eventID, "action": "deleted",
	}})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) calendarAudienceIDs(ctx context.Context, eventID, creatorID string) []string {
	out := []string{creatorID}
	rows, err := s.DB.Query(ctx, `SELECT user_id::text FROM calendar_event_participants WHERE event_id=$1`, eventID)
	if err == nil {
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil && id != "" {
				out = append(out, id)
			}
		}
		rows.Close()
	}
	return dedupeStringIDs(out)
}

func dedupeStringIDs(ids []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	return out
}

// ---------------------------------------------------------------------------
// Todos
// ---------------------------------------------------------------------------

func normalizeTodoPriority(p string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case "", "normal":
		return "normal", true
	case "low", "high":
		return strings.ToLower(strings.TrimSpace(p)), true
	default:
		return "", false
	}
}

func parseTodoDueAt(raw string) (*time.Time, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	t, err := time.Parse(time.RFC3339, raw)
	if err != nil {
		return nil, errors.New("截止时间格式无效")
	}
	return &t, nil
}

func (s *Server) normalizeTodoAssignee(ctx context.Context, orgID, raw string) (*string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	if !validUUID(raw) {
		return nil, errors.New("负责人无效")
	}
	var exists bool
	if err := s.DB.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM org_members WHERE org_id=$1 AND user_id=$2)`, orgID, raw).Scan(&exists); err != nil {
		return nil, err
	}
	if !exists {
		return nil, errors.New("负责人必须是当前组织成员")
	}
	return &raw, nil
}

func scanTodo(row pgx.Row) (Todo, error) {
	var t Todo
	var assigneeID string
	err := row.Scan(
		&t.ID, &t.OrgID, &t.Title, &t.Description, &assigneeID, &t.CreatedBy,
		&t.DueAt, &t.DueAllDay, &t.Priority, &t.Status,
		&t.SourceType, &t.SourceID, &t.SourceKey,
		&t.CompletedAt, &t.CreatedAt, &t.UpdatedAt,
	)
	if assigneeID != "" {
		t.AssigneeID = &assigneeID
	}
	return t, err
}

func (s *Server) hydrateTodoUsers(ctx context.Context, todos []Todo, viewerID string) {
	cache := map[string]*UserInfo{}
	load := func(id string) *UserInfo {
		if id == "" {
			return nil
		}
		if u, ok := cache[id]; ok {
			return u
		}
		u, err := s.loadUser(ctx, id)
		if err != nil {
			return nil
		}
		cache[id] = u
		return u
	}
	for i := range todos {
		todos[i].Creator = load(todos[i].CreatedBy)
		if todos[i].AssigneeID != nil {
			todos[i].Assignee = load(*todos[i].AssigneeID)
		}
		todos[i].CanEdit = todos[i].CreatedBy == viewerID
		todos[i].CanComplete = todos[i].CreatedBy == viewerID || (todos[i].AssigneeID != nil && *todos[i].AssigneeID == viewerID)
	}
}

const todoSelect = `
	SELECT t.id::text, t.org_id::text, t.title, t.description,
	       COALESCE(t.assignee_id::text, ''), t.created_by::text,
	       t.due_at, t.due_all_day, t.priority, t.status,
	       t.source_type, t.source_id::text, t.source_key,
	       t.completed_at, t.created_at, t.updated_at
	FROM todos t`

func (s *Server) loadTodoByID(ctx context.Context, orgID, todoID, viewerID string) (*Todo, error) {
	t, err := scanTodo(s.DB.QueryRow(ctx, todoSelect+` WHERE t.id=$1 AND t.org_id=$2`, todoID, orgID))
	if err != nil {
		return nil, err
	}
	items := []Todo{t}
	s.hydrateTodoUsers(ctx, items, viewerID)
	return &items[0], nil
}

func (s *Server) handleListTodos(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	o := currentOrg(r)
	rows, err := s.DB.Query(r.Context(), todoSelect+`
		WHERE t.org_id=$1 AND (t.assignee_id=$2 OR t.created_by=$2)
		ORDER BY CASE WHEN t.status='done' THEN 1 ELSE 0 END, t.due_at ASC NULLS LAST, t.created_at DESC
		LIMIT 500`, o.ID, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询待办失败")
		return
	}
	defer rows.Close()
	todos := []Todo{}
	for rows.Next() {
		t, err := scanTodo(rows)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "查询待办失败")
			return
		}
		todos = append(todos, t)
	}
	if err := rows.Err(); err != nil {
		writeErr(w, http.StatusInternalServerError, "查询待办失败")
		return
	}
	s.hydrateTodoUsers(r.Context(), todos, u.ID)
	writeJSON(w, http.StatusOK, todos)
}

type todoCreateInput struct {
	Title       string `json:"title"`
	Description string `json:"description"`
	AssigneeID  string `json:"assignee_id"`
	DueAt       string `json:"due_at"`
	DueAllDay   bool   `json:"due_all_day"`
	Priority    string `json:"priority"`
}

func validateTodoCore(title, desc string) (string, string, error) {
	title = strings.TrimSpace(title)
	desc = strings.TrimSpace(desc)
	if title == "" {
		return "", "", errors.New("待办标题不能为空")
	}
	if utf8.RuneCountInString(title) > 120 {
		return "", "", errors.New("标题不能超过 120 字")
	}
	if utf8.RuneCountInString(desc) > 2000 {
		return "", "", errors.New("简述不能超过 2000 字")
	}
	return title, desc, nil
}

func (s *Server) handleCreateTodo(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	o := currentOrg(r)
	var in todoCreateInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	title, desc, err := validateTodoCore(in.Title, in.Description)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	priority, ok := normalizeTodoPriority(in.Priority)
	if !ok {
		writeErr(w, http.StatusBadRequest, "优先级无效")
		return
	}
	ctx := r.Context()
	assigneeID, err := s.normalizeTodoAssignee(ctx, o.ID, in.AssigneeID)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	dueAt, err := parseTodoDueAt(in.DueAt)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	todoID := uuid.NewString()
	if _, err := s.DB.Exec(ctx, `
		INSERT INTO todos(id, org_id, created_by, assignee_id, title, description, due_at, due_all_day, priority)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
		todoID, o.ID, u.ID, assigneeID, title, desc, dueAt, in.DueAllDay, priority); err != nil {
		writeErr(w, http.StatusInternalServerError, "创建待办失败")
		return
	}
	todo, err := s.loadTodoByID(ctx, o.ID, todoID, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取待办失败")
		return
	}
	audience := []string{u.ID}
	if assigneeID != nil {
		audience = append(audience, *assigneeID)
	}
	s.Hub.Broadcast(o.ID, dedupeStringIDs(audience), realtime.Event{Type: "todo.changed", Data: map[string]any{
		"todo_id": todoID, "action": "created",
	}})
	if assigneeID != nil && *assigneeID != u.ID {
		s.Hub.Broadcast(o.ID, []string{*assigneeID}, realtime.Event{Type: "todo.assigned", Data: todo})
	}
	writeJSON(w, http.StatusCreated, todo)
}

type todoUpdateInput struct {
	Title       *string `json:"title"`
	Description *string `json:"description"`
	AssigneeID  *string `json:"assignee_id"`
	DueAt       *string `json:"due_at"`
	DueAllDay   *bool   `json:"due_all_day"`
	Priority    *string `json:"priority"`
	Status      *string `json:"status"`
}

func (s *Server) handleUpdateTodo(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	o := currentOrg(r)
	todoID := r.PathValue("id")
	if !validUUID(todoID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	var in todoUpdateInput
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	ctx := r.Context()
	existing, err := scanTodo(s.DB.QueryRow(ctx, todoSelect+` WHERE t.id=$1 AND t.org_id=$2`, todoID, o.ID))
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "待办不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询待办失败")
		return
	}
	isCreator := existing.CreatedBy == u.ID
	isAssignee := existing.AssigneeID != nil && *existing.AssigneeID == u.ID
	if !isCreator && !isAssignee {
		writeErr(w, http.StatusForbidden, "无权操作该待办")
		return
	}
	if !isCreator {
		if in.Status == nil || in.Title != nil || in.Description != nil || in.AssigneeID != nil || in.DueAt != nil || in.DueAllDay != nil || in.Priority != nil {
			writeErr(w, http.StatusForbidden, "只有创建人可以编辑待办")
			return
		}
	}
	title, desc := existing.Title, existing.Description
	priority := existing.Priority
	assigneeID := existing.AssigneeID
	dueAt := existing.DueAt
	dueAllDay := existing.DueAllDay
	status := existing.Status
	if in.Title != nil || in.Description != nil {
		tRaw, dRaw := title, desc
		if in.Title != nil {
			tRaw = *in.Title
		}
		if in.Description != nil {
			dRaw = *in.Description
		}
		title, desc, err = validateTodoCore(tRaw, dRaw)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	if in.Priority != nil {
		var ok bool
		priority, ok = normalizeTodoPriority(*in.Priority)
		if !ok {
			writeErr(w, http.StatusBadRequest, "优先级无效")
			return
		}
	}
	if in.AssigneeID != nil {
		assigneeID, err = s.normalizeTodoAssignee(ctx, o.ID, *in.AssigneeID)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	if in.DueAt != nil {
		dueAt, err = parseTodoDueAt(*in.DueAt)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	if in.DueAllDay != nil {
		dueAllDay = *in.DueAllDay
	}
	if in.Status != nil {
		status = strings.ToLower(strings.TrimSpace(*in.Status))
		if status != "open" && status != "done" {
			writeErr(w, http.StatusBadRequest, "状态无效")
			return
		}
	}
	if _, err := s.DB.Exec(ctx, `
		UPDATE todos SET title=$3, description=$4, assignee_id=$5, due_at=$6, due_all_day=$7,
		       priority=$8, status=$9,
		       completed_at = CASE WHEN $9='done' THEN COALESCE(completed_at, now()) ELSE NULL END,
		       updated_at = now()
		WHERE id=$1 AND org_id=$2`,
		todoID, o.ID, title, desc, assigneeID, dueAt, dueAllDay, priority, status); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新待办失败")
		return
	}
	todo, err := s.loadTodoByID(ctx, o.ID, todoID, u.ID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取待办失败")
		return
	}
	audience := []string{u.ID, existing.CreatedBy}
	if existing.AssigneeID != nil {
		audience = append(audience, *existing.AssigneeID)
	}
	if assigneeID != nil {
		audience = append(audience, *assigneeID)
	}
	s.Hub.Broadcast(o.ID, dedupeStringIDs(audience), realtime.Event{Type: "todo.changed", Data: map[string]any{
		"todo_id": todoID, "action": "updated",
	}})
	newlyAssigned := assigneeID != nil && *assigneeID != existing.CreatedBy &&
		(existing.AssigneeID == nil || *existing.AssigneeID != *assigneeID)
	if newlyAssigned {
		s.Hub.Broadcast(o.ID, []string{*assigneeID}, realtime.Event{Type: "todo.assigned", Data: todo})
	}
	writeJSON(w, http.StatusOK, todo)
}

func (s *Server) handleDeleteTodo(w http.ResponseWriter, r *http.Request) {
	u := currentUser(r)
	o := currentOrg(r)
	todoID := r.PathValue("id")
	if !validUUID(todoID) {
		writeErr(w, http.StatusBadRequest, "参数错误")
		return
	}
	ctx := r.Context()
	var creatorID string
	var assigneeID *string
	err := s.DB.QueryRow(ctx, `SELECT created_by::text, assignee_id::text FROM todos WHERE id=$1 AND org_id=$2`, todoID, o.ID).
		Scan(&creatorID, &assigneeID)
	if errors.Is(err, pgx.ErrNoRows) {
		writeErr(w, http.StatusNotFound, "待办不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "查询待办失败")
		return
	}
	if creatorID != u.ID {
		writeErr(w, http.StatusForbidden, "只有创建人可以删除待办")
		return
	}
	audience := []string{creatorID}
	if assigneeID != nil {
		audience = append(audience, *assigneeID)
	}
	if _, err := s.DB.Exec(ctx, `DELETE FROM todos WHERE id=$1 AND org_id=$2`, todoID, o.ID); err != nil {
		writeErr(w, http.StatusInternalServerError, "删除待办失败")
		return
	}
	s.Hub.Broadcast(o.ID, dedupeStringIDs(audience), realtime.Event{Type: "todo.changed", Data: map[string]any{
		"todo_id": todoID, "action": "deleted",
	}})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---------------------------------------------------------------------------
// Calendar reminders
// ---------------------------------------------------------------------------

func calendarReminderInterval() time.Duration {
	if v := strings.TrimSpace(os.Getenv("ETONE_CALENDAR_REMINDER_SECONDS")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 1 {
			return time.Duration(n) * time.Second
		}
	}
	return 30 * time.Second
}

func (s *Server) startCalendarReminderSweeper() {
	go func() {
		ticker := time.NewTicker(calendarReminderInterval())
		defer ticker.Stop()
		for range ticker.C {
			s.sweepCalendarReminders(context.Background())
		}
	}()
}

func (s *Server) sweepCalendarReminders(ctx context.Context) {
	rows, err := s.DB.Query(ctx, `
		WITH due AS (
			UPDATE calendar_events e
			SET reminder_sent_at = now()
			WHERE e.reminder_sent_at IS NULL
			  AND e.reminder_offset_minutes >= 0
			  AND (
			    (CASE WHEN e.all_day THEN e.start_at + interval '9 hours' ELSE e.start_at END)
			    - make_interval(mins => e.reminder_offset_minutes)
			  ) BETWEEN now() - interval '5 minutes' AND now()
			RETURNING e.id::text, e.org_id::text, e.title, e.location, e.start_at, e.end_at,
			          e.all_day, e.created_by::text, e.reminder_offset_minutes
		)
		SELECT id, org_id, title, location, start_at, end_at, all_day, created_by, reminder_offset_minutes FROM due`)
	if err != nil {
		log.Printf("calendar reminder sweep failed: %v", err)
		return
	}
	type reminderRow struct {
		ID, OrgID, Title, Location, CreatedBy string
		StartAt, EndAt                        time.Time
		AllDay                                bool
		ReminderMinutes                       int
	}
	due := []reminderRow{}
	for rows.Next() {
		var r reminderRow
		if err := rows.Scan(&r.ID, &r.OrgID, &r.Title, &r.Location, &r.StartAt, &r.EndAt, &r.AllDay, &r.CreatedBy, &r.ReminderMinutes); err == nil {
			due = append(due, r)
		}
	}
	rows.Close()
	for _, r := range due {
		audience := s.calendarAudienceIDs(ctx, r.ID, r.CreatedBy)
		s.Hub.Broadcast(r.OrgID, audience, realtime.Event{Type: "calendar.reminder", Data: map[string]any{
			"id": r.ID, "title": r.Title, "location": r.Location,
			"start_at": r.StartAt, "end_at": r.EndAt, "all_day": r.AllDay,
			"reminder_minutes": r.ReminderMinutes,
		}})
	}
}
